//! Отправка записей встроенного Warden на сервер приёма (server/warden-upload):
//! шифрует pcap и ключи публичным ключом автора (age X25519) и загружает
//! по presigned URL, как описано в docs/WARDEN-UPLOAD.md.

use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::warden::{ensure_enabled, root_dir, KEYS_FILE, PCAP_FILE};
use sha2::{Digest, Sha256};

const GAME_VERSION: &str = "1.7.6";
const CONFIG_FILE: &str = "upload_config.json";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct WardenUploadConfig {
    pub url: String,
    pub auto_send: bool,
    pub install_id: String,
}

impl Default for WardenUploadConfig {
    fn default() -> Self {
        Self {
            url: String::new(),
            auto_send: true,
            install_id: String::new(),
        }
    }
}

static UPLOADING: AtomicBool = AtomicBool::new(false);
static LAST_STATUS: Mutex<Option<Value>> = Mutex::new(None);

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn hex(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len() * 2);
    for b in data {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    hex(&digest)
}

fn new_install_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seed = format!("tf-{}-{nanos}-{}", std::process::id(), now_secs());
    format!("tf-{}", &sha256_hex(seed.as_bytes())[..24])
}

fn config_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    Some(root_dir(app)?.join(CONFIG_FILE))
}

fn load_config(app: &AppHandle) -> WardenUploadConfig {
    let mut config: WardenUploadConfig = config_path(app)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    if config.install_id.trim().len() < 8 {
        config.install_id = new_install_id();
        let _ = save_config(app, &config);
    }
    if config.url.trim().is_empty() {
        if let Ok(url) = std::env::var("TVINOFERMA_WARDEN_UPLOAD_URL") {
            config.url = url.trim().to_string();
        }
    }
    config
}

fn save_config(app: &AppHandle, config: &WardenUploadConfig) -> Result<(), String> {
    let Some(path) = config_path(app) else {
        return Err("warden_root_missing".to_string());
    };
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "warden_root_write_failed".to_string())?;
    }
    let text = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|_| "warden_upload_config_write_failed".to_string())
}

fn set_status(value: Value) {
    if let Ok(mut guard) = LAST_STATUS.lock() {
        *guard = Some(value);
    }
}

fn current_status() -> Value {
    LAST_STATUS
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .unwrap_or_else(|| json!({"state": "idle"}))
}

fn error_message(body: &str, status: u16) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.get("error")
                .and_then(|e| e.get("message").or(Some(e)))
                .and_then(|e| e.as_str().map(str::to_string))
        })
        .unwrap_or_else(|| {
            format!(
                "HTTP {status}: {}",
                body.chars().take(200).collect::<String>()
            )
        })
}

async fn response_json(resp: reqwest::Response) -> Result<Value, String> {
    let status = resp.status();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(error_message(&text, status.as_u16()));
    }
    serde_json::from_str(&text).map_err(|e| format!("ответ сервера не JSON: {e}"))
}

fn encrypt_for_public_key(public_key: &str, plaintext: &[u8]) -> Result<Vec<u8>, String> {
    #[allow(deprecated)]
    let recipient: age::x25519::Recipient = public_key
        .trim()
        .parse()
        .map_err(|_| "некорректный публичный ключ сервера приёма".to_string())?;
    age::encrypt(&recipient, plaintext).map_err(|e| format!("шифрование: {e}"))
}

struct PreparedFile {
    name: String,
    kind: &'static str,
    bytes: Vec<u8>,
    size: u64,
    sha256: String,
}

fn prepare_files(dir: &std::path::Path, public_key: &str) -> Result<Vec<PreparedFile>, String> {
    let pcap_plain = dir.join(PCAP_FILE);
    let pcap_gz = dir.join(format!("{PCAP_FILE}.gz"));
    let pcap = if pcap_plain.is_file() {
        pcap_plain
    } else if pcap_gz.is_file() {
        pcap_gz
    } else {
        return Err("warden_pcap_missing".to_string());
    };
    let keys = dir.join(KEYS_FILE);
    if !keys.is_file() {
        return Err("warden_keys_missing".to_string());
    }
    let mut out = Vec::new();
    {
        let plain = if pcap.extension().and_then(|s| s.to_str()) == Some("gz") {
            let file = std::fs::File::open(&pcap)
                .map_err(|e| format!("не удалось прочитать {}: {e}", pcap.display()))?;
            let mut decoder = flate2::read::GzDecoder::new(std::io::BufReader::new(file));
            let mut bytes = Vec::new();
            decoder
                .read_to_end(&mut bytes)
                .map_err(|e| format!("не удалось распаковать {}: {e}", pcap.display()))?;
            bytes
        } else {
            std::fs::read(&pcap)
                .map_err(|e| format!("не удалось прочитать {}: {e}", pcap.display()))?
        };
        let encrypted = encrypt_for_public_key(public_key, &plain)?;
        let sha256 = sha256_hex(&encrypted);
        let size = encrypted.len() as u64;
        out.push(PreparedFile {
            name: "recording.pcap.age".to_string(),
            kind: "pcap",
            bytes: encrypted,
            size,
            sha256,
        });
    }
    let mut sources: Vec<(&str, &'static str, std::path::PathBuf)> =
        vec![("keys.txt.age", "keys", keys)];
    let description = dir.join("описание.txt");
    if description.is_file() {
        sources.push(("description.txt.age", "description", description));
    }
    let session_start = dir.join("session_start.txt");
    if session_start.is_file() {
        sources.push(("session_start.txt.age", "session_start", session_start));
    }
    for (archive_name, kind, path) in sources {
        let plain = std::fs::read(&path)
            .map_err(|e| format!("не удалось прочитать {}: {e}", path.display()))?;
        let encrypted = encrypt_for_public_key(public_key, &plain)?;
        let sha256 = sha256_hex(&encrypted);
        let size = encrypted.len() as u64;
        out.push(PreparedFile {
            name: archive_name.to_string(),
            kind,
            bytes: encrypted,
            size,
            sha256,
        });
    }
    Ok(out)
}

async fn upload_recording_inner(app: AppHandle, recording: String) -> Result<Value, String> {
    ensure_enabled()?;
    let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
    let dir = root.join(recording.trim().trim_matches(['/', '\\']));
    if !dir.is_dir() {
        return Err("warden_recording_missing".to_string());
    }
    let config = load_config(&app);
    let base = config.url.trim().trim_end_matches('/').to_string();
    if base.is_empty() {
        return Err("warden_upload_url_missing".to_string());
    }
    if !base.starts_with("http://") && !base.starts_with("https://") {
        return Err("warden_upload_url_invalid".to_string());
    }
    set_status(json!({"state": "uploading", "recording": recording}));
    let result = (|| async {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(180))
            .build()
            .map_err(|e| e.to_string())?;
        let config_resp = client
            .get(format!("{base}/api/v1/public/config"))
            .send()
            .await
            .map_err(|e| format!("сервер приёма недоступен: {e}"))?;
        let config_json = response_json(config_resp).await?;
        let public_key = config_json
            .get("encryptionPublicKey")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if public_key.is_empty() {
            return Err("сервер приёма не настроил публичный ключ (OWNER_PUBLIC_KEY)".to_string());
        }
        let public_key_for_prepare = public_key.clone();
        let dir_for_prepare = dir.clone();
        let prepared = tauri::async_runtime::spawn_blocking(move || {
            prepare_files(&dir_for_prepare, &public_key_for_prepare)
        })
        .await
        .map_err(|_| "warden_upload_prepare_failed".to_string())??;
        let files_json: Vec<Value> = prepared
            .iter()
            .map(|file| {
                json!({
                    "name": file.name,
                    "size": file.size,
                    "sha256": file.sha256,
                })
            })
            .collect();
        let init_body = json!({
            "installId": config.install_id,
            "appVersion": env!("CARGO_PKG_VERSION"),
            "gameVersion": GAME_VERSION,
            "files": files_json,
        });
        let init_resp = client
            .post(format!("{base}/api/v1/public/recordings/init"))
            .json(&init_body)
            .send()
            .await
            .map_err(|e| format!("init: {e}"))?;
        let init_json = response_json(init_resp).await?;
        let upload_id = init_json
            .get("uploadId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if upload_id.is_empty() {
            return Err("сервер приёма не вернул uploadId".to_string());
        }
        let uploads = init_json
            .get("uploads")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let manifest_files: Vec<Value> = prepared
            .iter()
            .map(|file| {
                json!({
                    "name": file.name,
                    "kind": file.kind,
                    "size": file.size,
                    "sha256": file.sha256,
                })
            })
            .collect();
        let manifest = json!({
            "schema": 1,
            "uploadId": upload_id,
            "installId": config.install_id,
            "appVersion": env!("CARGO_PKG_VERSION"),
            "gameVersion": GAME_VERSION,
            "recording": { "name": recording },
            "files": manifest_files,
        });
        let manifest_bytes = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
        let manifest_sha = sha256_hex(&manifest_bytes);
        // Сервер уже выдал upload для manifest.json и посчитал его sha256 при complete;
        // manifest не входит в files init, поэтому его содержимое свободно.
        let _ = manifest_sha;
        for info in uploads {
            let name = info.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let url = info.get("url").and_then(|v| v.as_str()).unwrap_or("");
            if name.is_empty() || url.is_empty() {
                continue;
            }
            let method = info.get("method").and_then(|v| v.as_str()).unwrap_or("PUT");
            let body: &[u8] = if name == "manifest.json" {
                &manifest_bytes
            } else if let Some(file) = prepared.iter().find(|f| f.name == name) {
                &file.bytes
            } else {
                continue;
            };
            let method =
                reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
            let mut req = client.request(method, url).body(body.to_vec());
            if let Some(headers) = info.get("headers").and_then(|v| v.as_object()) {
                for (key, value) in headers {
                    if let Some(val) = value.as_str() {
                        req = req.header(key, val);
                    }
                }
            }
            let resp = req
                .send()
                .await
                .map_err(|e| format!("загрузка {name}: {e}"))?;
            let status = resp.status();
            if !status.is_success() {
                let text = resp.text().await.unwrap_or_default();
                return Err(format!(
                    "загрузка {name}: {}",
                    error_message(&text, status.as_u16())
                ));
            }
        }
        let complete_resp = client
            .post(format!("{base}/api/v1/public/recordings/complete"))
            .json(&json!({ "uploadId": upload_id }))
            .send()
            .await
            .map_err(|e| format!("complete: {e}"))?;
        let _ = response_json(complete_resp).await?;
        Ok::<Value, String>(json!({
            "state": "done",
            "recording": recording,
            "uploadId": upload_id,
            "message": "запись отправлена на сервер приёма",
            "at": now_secs(),
        }))
    })()
    .await;
    match &result {
        Ok(v) => set_status(v.clone()),
        Err(e) => set_status(json!({
            "state": "error",
            "recording": recording,
            "message": e,
            "at": now_secs(),
        })),
    }
    result
}

async fn upload_recording(app: AppHandle, recording: String) -> Result<Value, String> {
    if UPLOADING.swap(true, Ordering::SeqCst) {
        return Err("warden_upload_busy".to_string());
    }
    let result = upload_recording_inner(app, recording).await;
    UPLOADING.store(false, Ordering::SeqCst);
    result
}

/// Фоновая автоотправка после остановки записи (если включена и сервер задан).
pub fn maybe_auto_upload(app: AppHandle, recording: String) {
    if !crate::warden::enabled() {
        return;
    }
    let config = load_config(&app);
    if !config.auto_send || config.url.trim().is_empty() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let _ = upload_recording(app, recording).await;
    });
}

#[tauri::command]
pub fn warden_upload_config_get(app: AppHandle) -> Result<Value, String> {
    ensure_enabled()?;
    let config = load_config(&app);
    Ok(json!({
        "url": config.url,
        "autoSend": config.auto_send,
    }))
}

#[tauri::command]
pub fn warden_upload_config_set(
    app: AppHandle,
    url: String,
    auto_send: bool,
) -> Result<Value, String> {
    ensure_enabled()?;
    let mut config = load_config(&app);
    let trimmed = url.trim().trim_end_matches('/').to_string();
    if !trimmed.is_empty() && !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("warden_upload_url_invalid".to_string());
    }
    config.url = trimmed;
    config.auto_send = auto_send;
    save_config(&app, &config)?;
    Ok(json!({
        "url": config.url,
        "autoSend": config.auto_send,
    }))
}

#[tauri::command]
pub async fn warden_upload_send(app: AppHandle, name: Option<String>) -> Result<Value, String> {
    ensure_enabled()?;
    #[cfg(feature = "warden-private")]
    {
        let status = crate::warden_private::capture_status()?;
        if status.running {
            return Err("warden_capture_running".to_string());
        }
    }
    let recording = match name.filter(|n| !n.trim().is_empty()) {
        Some(name) => name,
        None => {
            let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
            latest_recording_name(&root).ok_or_else(|| "warden_recording_missing".to_string())?
        }
    };
    upload_recording(app, recording).await
}

fn latest_recording_name(root: &std::path::Path) -> Option<String> {
    let mut best: Option<(SystemTime, String)> = None;
    let days = std::fs::read_dir(root).ok()?;
    for day in days.flatten() {
        let day_path = day.path();
        if !day_path.is_dir() {
            continue;
        }
        let day_name = day.file_name().to_string_lossy().into_owned();
        if day_name.starts_with('_') {
            continue;
        }
        let Ok(recs) = std::fs::read_dir(&day_path) else {
            continue;
        };
        for rec in recs.flatten() {
            let path = rec.path();
            if !path.is_dir()
                || !(path.join(PCAP_FILE).is_file()
                    || path.join(format!("{PCAP_FILE}.gz")).is_file())
            {
                continue;
            }
            let name = rec.file_name().to_string_lossy().into_owned();
            let modified = std::fs::metadata(&path)
                .and_then(|m| m.modified())
                .unwrap_or(UNIX_EPOCH);
            if best.as_ref().map(|(t, _)| modified > *t).unwrap_or(true) {
                best = Some((modified, format!("{day_name}/{name}")));
            }
        }
    }
    best.map(|(_, name)| name)
}

#[tauri::command]
pub fn warden_upload_status() -> Value {
    current_status()
}
