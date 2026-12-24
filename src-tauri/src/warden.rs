//! Скрытый Warden: чтение записей, статус и экспорт pcap/ключей.
//!
//! Модуль намеренно не подключён к публичному интерфейсу и внешнему API.
//! В обычной сборке (`warden-private` выключен) все команды, кроме статуса,
//! отвечают `warden_disabled`; статус сообщает `enabled: false` и не трогает
//! файловую систему. Приватная сборка: `--features warden-private`.
//!
//! Содержимое `ключи.txt` никогда не возвращается через IPC: наружу отдаются
//! только имена, размеры и факт наличия файлов.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const ROOT_ENV: &str = "TVINOFERMA_WARDEN_DIR";
const OWNER_USER: &str = "warden:owner";
#[cfg(feature = "warden-private")]
const ENCRYPTION_USER: &str = "warden:upload-identity";
static OWNER_UNLOCKED: AtomicBool = AtomicBool::new(false);
pub(crate) const PCAP_FILE: &str = "запись.pcap";
pub(crate) const KEYS_FILE: &str = "ключи.txt";
pub(crate) const DECODED_DIR: &str = "расшифровка";
const TABLES_DIR: &str = "таблицы";
const CHAT_FILE: &str = "чат_весь.csv";
const DESCRIPTION_FILE: &str = "описание.txt";
const MAX_NAME_LEN: usize = 255;
const MAX_DESCRIPTION_BYTES: u64 = 4096;
const MAX_COPY_FILES: usize = 5000;
const MAX_COPY_DEPTH: usize = 8;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WardenStatus {
    enabled: bool,
    root: Option<String>,
    root_exists: bool,
    recording_count: usize,
    owner_configured: bool,
    owner_unlocked: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WardenOwnerStatus {
    enabled: bool,
    configured: bool,
    unlocked: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WardenEncryptionStatus {
    configured: bool,
    public_key: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WardenRecording {
    name: String,
    pcap: bool,
    keys: bool,
    decoded: bool,
    tables: bool,
    chat: bool,
    size_bytes: u64,
    modified_at: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WardenFileInfo {
    name: String,
    kind: String,
    size_bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WardenRecordingDetails {
    recording: WardenRecording,
    files: Vec<WardenFileInfo>,
    description: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WardenExport {
    recording: String,
    destination: String,
    files: Vec<String>,
    total_bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WardenCaptureStatus {
    pub(crate) running: bool,
    pub(crate) admin: bool,
    pub(crate) recording: Option<String>,
    pub(crate) pcap: String,
    pub(crate) keys: String,
    pub(crate) packets: u64,
    pub(crate) bytes: u64,
    pub(crate) skipped: u64,
    pub(crate) seconds: f64,
    pub(crate) keys_count: usize,
    pub(crate) decoded_packets: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WardenDecodeResult {
    pub(crate) recording: String,
    pub(crate) frames: u64,
    pub(crate) packets: u64,
    pub(crate) keys: usize,
    pub(crate) derived_keys: usize,
    pub(crate) decoded_dir: String,
}

fn enabled() -> bool {
    cfg!(feature = "warden-private")
}

fn ensure_enabled() -> Result<(), String> {
    if enabled() {
        Ok(())
    } else {
        Err("warden_disabled".to_string())
    }
}

fn owner_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(crate::profile::VAULT_SERVICE, OWNER_USER)
        .map_err(|_| "warden_owner_unavailable".to_string())
}

fn owner_configured() -> Result<bool, String> {
    let entry = owner_entry()?;
    match entry.get_password() {
        Ok(value) if !value.is_empty() => Ok(true),
        Ok(_) | Err(keyring::Error::NoEntry) => Ok(false),
        Err(_) => Err("warden_owner_unavailable".to_string()),
    }
}

fn secret_digest(secret: &str) -> [u8; 32] {
    Sha256::digest(secret.as_bytes()).into()
}

fn secret_matches(stored: &str, provided: &str) -> bool {
    let a = secret_digest(stored);
    let b = secret_digest(provided);
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn owner_unlocked_inner() -> bool {
    enabled() && OWNER_UNLOCKED.load(Ordering::SeqCst)
}

fn ensure_owner_unlocked() -> Result<(), String> {
    ensure_enabled()?;
    if !owner_unlocked_inner() {
        return Err("warden_owner_locked".to_string());
    }
    Ok(())
}

fn owner_status() -> Result<WardenOwnerStatus, String> {
    if !enabled() {
        return Ok(WardenOwnerStatus {
            enabled: false,
            configured: false,
            unlocked: false,
        });
    }
    let configured = owner_configured().unwrap_or(false);
    Ok(WardenOwnerStatus {
        enabled: true,
        configured,
        unlocked: configured && owner_unlocked_inner(),
    })
}

#[cfg(feature = "warden-private")]
fn encryption_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(crate::profile::VAULT_SERVICE, ENCRYPTION_USER)
        .map_err(|_| "warden_encryption_unavailable".to_string())
}

#[cfg(feature = "warden-private")]
#[allow(deprecated)]
fn encryption_public_from_identity(identity: &str) -> Result<String, String> {
    let parsed: age::x25519::Identity = identity
        .parse()
        .map_err(|_| "warden_encryption_invalid".to_string())?;
    Ok(parsed.to_public().to_string())
}

#[cfg(feature = "warden-private")]
#[allow(deprecated)]
fn encryption_status_inner() -> Result<WardenEncryptionStatus, String> {
    let entry = encryption_entry()?;
    match entry.get_password() {
        Ok(value) if !value.is_empty() => Ok(WardenEncryptionStatus {
            configured: true,
            public_key: Some(encryption_public_from_identity(&value)?),
        }),
        Ok(_) | Err(keyring::Error::NoEntry) => Ok(WardenEncryptionStatus {
            configured: false,
            public_key: None,
        }),
        Err(_) => Err("warden_encryption_unavailable".to_string()),
    }
}

#[cfg(feature = "warden-private")]
#[allow(deprecated)]
fn encryption_setup_inner() -> Result<WardenEncryptionStatus, String> {
    use age::secrecy::ExposeSecret;
    let entry = encryption_entry()?;
    match entry.get_password() {
        Ok(value) if !value.is_empty() => Ok(WardenEncryptionStatus {
            configured: true,
            public_key: Some(encryption_public_from_identity(&value)?),
        }),
        Ok(_) | Err(keyring::Error::NoEntry) => {
            let identity = age::x25519::Identity::generate();
            let secret = identity.to_string();
            let public = identity.to_public().to_string();
            crate::vault::set_password(
                &entry,
                crate::profile::VAULT_SERVICE,
                ENCRYPTION_USER,
                secret.expose_secret(),
            )?;
            Ok(WardenEncryptionStatus {
                configured: true,
                public_key: Some(public),
            })
        }
        Err(_) => Err("warden_encryption_unavailable".to_string()),
    }
}

#[cfg(feature = "warden-private")]
#[allow(deprecated, dead_code)]
fn encrypt_for_public_key(public_key: &str, plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let recipient: age::x25519::Recipient = public_key
        .parse()
        .map_err(|_| "warden_encryption_invalid_public_key".to_string())?;
    age::encrypt(&recipient, plaintext).map_err(|_| "warden_encrypt_failed".to_string())
}

#[cfg(feature = "warden-private")]
#[allow(deprecated, dead_code)]
fn decrypt_with_identity(identity: &str, ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    let parsed: age::x25519::Identity = identity
        .parse()
        .map_err(|_| "warden_encryption_invalid".to_string())?;
    age::decrypt(&parsed, ciphertext).map_err(|_| "warden_decrypt_failed".to_string())
}

fn validate_recording_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > MAX_NAME_LEN
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || Path::new(name).components().count() != 1
    {
        return Err("warden_invalid_recording_name".to_string());
    }
    Ok(())
}

/// Корень записей Twinoferma: явный env или `Документы\Твиноферма`.
/// Внутри записи раскладываются по папкам дня: `<ДД-ММ-ГГГГ>\<запись>`.
fn root_dir(app: &AppHandle) -> Option<PathBuf> {
    if let Some(value) = std::env::var_os(ROOT_ENV) {
        let path = PathBuf::from(value);
        if !path.as_os_str().is_empty() {
            return Some(path);
        }
    }
    if let Some(docs) = app.path().document_dir().ok() {
        return Some(docs.join("Твиноферма"));
    }
    Some(crate::commands::data_dir(app).ok()?.join("warden"))
}

fn epoch_secs(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Дата/время по Москве (UTC+3) без внешних зависимостей.
fn msk_datetime(epoch: u64) -> (i32, u32, u32, u32, u32) {
    let secs = epoch.saturating_add(3 * 60 * 60);
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    // Howard Hinnant, civil_from_days
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    let hour = (rem / 3600) as u32;
    let minute = ((rem % 3600) / 60) as u32;
    (year as i32, m as u32, d as u32, hour, minute)
}

fn day_folder(epoch: u64) -> String {
    let (year, month, day, _, _) = msk_datetime(epoch);
    format!("{day:02}-{month:02}-{year}")
}

fn default_recording_name(epoch: u64) -> String {
    let (_, _, _, hour, minute) = msk_datetime(epoch);
    format!("запись {hour:02}-{minute:02}")
}

fn recording_location_at(
    root: &Path,
    requested: Option<String>,
    epoch: u64,
) -> Result<(String, PathBuf), String> {
    let day = day_folder(epoch);
    let base = requested
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| default_recording_name(epoch));
    validate_recording_name(&base)?;
    let day_dir = root.join(&day);
    if !day_dir.join(&base).exists() {
        return Ok((format!("{day}/{base}"), day_dir.join(base)));
    }
    for n in 2..1000 {
        let candidate = format!("{base}-{n}");
        if validate_recording_name(&candidate).is_ok() && !day_dir.join(&candidate).exists() {
            return Ok((format!("{day}/{candidate}"), day_dir.join(candidate)));
        }
    }
    Err("warden_recording_name_busy".to_string())
}

fn recording_location(root: &Path, requested: Option<String>) -> Result<(String, PathBuf), String> {
    recording_location_at(root, requested, epoch_secs(SystemTime::now()))
}

fn directory_size_bounded(dir: &Path) -> u64 {
    let mut total = 0u64;
    let mut seen = 0usize;
    let mut stack = vec![(dir.to_path_buf(), 0usize)];
    while let Some((current, depth)) = stack.pop() {
        if depth > MAX_COPY_DEPTH || seen >= MAX_COPY_FILES {
            continue;
        }
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            seen += 1;
            if seen > MAX_COPY_FILES {
                break;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                stack.push((entry.path(), depth + 1));
            } else if kind.is_file() {
                if let Ok(meta) = entry.metadata() {
                    total = total.saturating_add(meta.len());
                }
            }
        }
    }
    total
}

fn recording_from_dir(name: &str, dir: &Path) -> Option<WardenRecording> {
    let metadata = fs::metadata(dir).ok()?;
    if !metadata.is_dir() {
        return None;
    }
    let pcap = dir.join(PCAP_FILE).is_file();
    let keys = dir.join(KEYS_FILE).is_file();
    let decoded = dir.join(DECODED_DIR).is_dir();
    let tables = dir.join(TABLES_DIR).is_dir();
    let chat = dir.join(CHAT_FILE).is_file();
    if !pcap && !keys && !decoded {
        return None;
    }
    Some(WardenRecording {
        name: name.to_string(),
        pcap,
        keys,
        decoded,
        tables,
        chat,
        size_bytes: directory_size_bounded(dir),
        modified_at: epoch_secs(metadata.modified().unwrap_or(UNIX_EPOCH)),
    })
}

fn list_recordings_in(root: &Path) -> Result<Vec<WardenRecording>, String> {
    if !root.is_dir() {
        return Err("warden_root_missing".to_string());
    }
    let entries = fs::read_dir(root).map_err(|_| "warden_root_unreadable".to_string())?;
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if !kind.is_dir() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if validate_recording_name(&name).is_err() {
            continue;
        }
        // Старые/прямые записи в корне.
        if let Some(recording) = recording_from_dir(&name, &entry.path()) {
            out.push(recording);
            continue;
        }
        // Папка дня записи: внутри лежат папки самих записей.
        let Ok(children) = fs::read_dir(entry.path()) else {
            continue;
        };
        for child in children.flatten() {
            let Ok(child_kind) = child.file_type() else {
                continue;
            };
            if !child_kind.is_dir() {
                continue;
            }
            let Some(child_name) = child.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if validate_recording_name(&child_name).is_err() {
                continue;
            }
            let relative = format!("{name}/{child_name}");
            if let Some(recording) = recording_from_dir(&relative, &child.path()) {
                out.push(recording);
            }
        }
    }
    out.sort_by(|a, b| {
        b.modified_at
            .cmp(&a.modified_at)
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(out)
}

fn validate_recording_relative(name: &str) -> Result<Vec<String>, String> {
    let normalized = name.trim().replace('\\', "/");
    let parts: Vec<String> = normalized.split('/').map(str::to_string).collect();
    if parts.is_empty() || parts.len() > 2 {
        return Err("warden_invalid_recording_name".to_string());
    }
    for part in &parts {
        validate_recording_name(part)?;
    }
    Ok(parts)
}

fn resolve_recording_dir(root: &Path, name: &str) -> Result<PathBuf, String> {
    let parts = validate_recording_relative(name)?;
    let root_canon = fs::canonicalize(root).map_err(|_| "warden_root_missing".to_string())?;
    let mut candidate = root_canon.clone();
    for part in parts {
        candidate.push(part);
    }
    let recording_canon =
        fs::canonicalize(&candidate).map_err(|_| "warden_recording_missing".to_string())?;
    if !recording_canon.starts_with(&root_canon)
        || recording_canon == root_canon
        || !recording_canon.is_dir()
    {
        return Err("warden_invalid_recording_name".to_string());
    }
    Ok(recording_canon)
}

fn read_recording_in(root: &Path, name: &str) -> Result<WardenRecordingDetails, String> {
    let dir = resolve_recording_dir(root, name)?;
    let recording =
        recording_from_dir(name, &dir).ok_or_else(|| "warden_recording_missing".to_string())?;
    let mut files = Vec::new();
    let entries = fs::read_dir(&dir).map_err(|_| "warden_recording_unreadable".to_string())?;
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if !kind.is_file() {
            continue;
        }
        let Some(file_name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let size_bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
        let file_kind = match file_name.as_str() {
            PCAP_FILE => "pcap",
            KEYS_FILE => "keys",
            CHAT_FILE => "chat",
            DESCRIPTION_FILE => "description",
            _ => "other",
        };
        files.push(WardenFileInfo {
            name: file_name,
            kind: file_kind.to_string(),
            size_bytes,
        });
    }
    files.sort_by(|a, b| a.name.cmp(&b.name));
    let description = fs::metadata(dir.join(DESCRIPTION_FILE))
        .ok()
        .filter(|meta| meta.is_file() && meta.len() <= MAX_DESCRIPTION_BYTES)
        .and_then(|_| fs::read_to_string(dir.join(DESCRIPTION_FILE)).ok());
    Ok(WardenRecordingDetails {
        recording,
        files,
        description,
    })
}

fn copy_directory(
    source: &Path,
    destination: &Path,
    prefix: &str,
    copied: &mut Vec<String>,
    total_bytes: &mut u64,
    count: &mut usize,
    depth: usize,
) -> Result<(), String> {
    if depth > MAX_COPY_DEPTH {
        return Err("warden_copy_too_deep".to_string());
    }
    let entries = fs::read_dir(source).map_err(|_| "warden_export_read_failed".to_string())?;
    fs::create_dir_all(destination).map_err(|_| "warden_export_write_failed".to_string())?;
    for entry in entries.flatten() {
        *count += 1;
        if *count > MAX_COPY_FILES {
            return Err("warden_copy_too_many_files".to_string());
        }
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let relative = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        let target = destination.join(&name);
        if kind.is_dir() {
            copy_directory(
                &entry.path(),
                &target,
                &relative,
                copied,
                total_bytes,
                count,
                depth + 1,
            )?;
        } else if kind.is_file() {
            let size = fs::copy(entry.path(), &target)
                .map_err(|_| "warden_export_write_failed".to_string())?;
            *total_bytes = total_bytes.saturating_add(size);
            copied.push(relative);
        }
    }
    Ok(())
}

fn export_recording_in(
    root: &Path,
    name: &str,
    destination: &Path,
    include_decoded: bool,
) -> Result<WardenExport, String> {
    let source = resolve_recording_dir(root, name)?;
    if destination.as_os_str().is_empty() {
        return Err("warden_export_destination_required".to_string());
    }
    fs::create_dir_all(destination).map_err(|_| "warden_export_write_failed".to_string())?;
    let destination_canon = fs::canonicalize(destination)
        .map_err(|_| "warden_export_destination_invalid".to_string())?;
    if destination_canon == source {
        return Err("warden_export_same_directory".to_string());
    }
    let pcap = source.join(PCAP_FILE);
    if !pcap.is_file() {
        return Err("warden_pcap_missing".to_string());
    }
    let mut files = Vec::new();
    let mut total_bytes = 0u64;
    let pcap_size = fs::copy(&pcap, destination_canon.join(PCAP_FILE))
        .map_err(|_| "warden_export_write_failed".to_string())?;
    total_bytes = total_bytes.saturating_add(pcap_size);
    files.push(PCAP_FILE.to_string());
    let keys = source.join(KEYS_FILE);
    if keys.is_file() {
        let keys_size = fs::copy(&keys, destination_canon.join(KEYS_FILE))
            .map_err(|_| "warden_export_write_failed".to_string())?;
        total_bytes = total_bytes.saturating_add(keys_size);
        files.push(KEYS_FILE.to_string());
    }
    if include_decoded {
        let decoded = source.join(DECODED_DIR);
        if decoded.is_dir() {
            let mut count = 0usize;
            copy_directory(
                &decoded,
                &destination_canon.join(DECODED_DIR),
                DECODED_DIR,
                &mut files,
                &mut total_bytes,
                &mut count,
                0,
            )?;
        }
    }
    Ok(WardenExport {
        recording: name.to_string(),
        destination: destination_canon.display().to_string(),
        files,
        total_bytes,
    })
}

#[tauri::command]
pub fn warden_status(app: AppHandle) -> Result<WardenStatus, String> {
    if !enabled() {
        return Ok(WardenStatus {
            enabled: false,
            root: None,
            root_exists: false,
            recording_count: 0,
            owner_configured: false,
            owner_unlocked: false,
        });
    }
    let root = root_dir(&app);
    let root_exists = root.as_deref().is_some_and(Path::is_dir);
    let recording_count = root
        .as_deref()
        .filter(|dir| dir.is_dir())
        .and_then(|dir| list_recordings_in(dir).ok())
        .map(|rows| rows.len())
        .unwrap_or(0);
    let configured = owner_configured().unwrap_or(false);
    Ok(WardenStatus {
        enabled: true,
        root: root.map(|path| path.display().to_string()),
        root_exists,
        recording_count,
        owner_configured: configured,
        owner_unlocked: configured && owner_unlocked_inner(),
    })
}

#[tauri::command]
pub fn warden_owner_status() -> Result<WardenOwnerStatus, String> {
    owner_status()
}

#[tauri::command]
pub fn warden_owner_setup(secret: String) -> Result<WardenOwnerStatus, String> {
    ensure_enabled()?;
    if !(8..=256).contains(&secret.chars().count()) {
        return Err("warden_owner_weak_secret".to_string());
    }
    if owner_configured()? {
        return Err("warden_owner_already_configured".to_string());
    }
    let entry = owner_entry()?;
    crate::vault::set_password(&entry, crate::profile::VAULT_SERVICE, OWNER_USER, &secret)?;
    OWNER_UNLOCKED.store(true, Ordering::SeqCst);
    owner_status()
}

#[tauri::command]
pub fn warden_owner_unlock(secret: String) -> Result<WardenOwnerStatus, String> {
    ensure_enabled()?;
    let entry = owner_entry()?;
    let stored = match entry.get_password() {
        Ok(value) if !value.is_empty() => value,
        Ok(_) | Err(keyring::Error::NoEntry) => {
            return Err("warden_owner_not_configured".to_string())
        }
        Err(_) => return Err("warden_owner_unavailable".to_string()),
    };
    if !secret_matches(&stored, &secret) {
        return Err("warden_owner_invalid".to_string());
    }
    OWNER_UNLOCKED.store(true, Ordering::SeqCst);
    owner_status()
}

#[tauri::command]
pub fn warden_owner_lock() -> Result<WardenOwnerStatus, String> {
    ensure_enabled()?;
    OWNER_UNLOCKED.store(false, Ordering::SeqCst);
    owner_status()
}

#[tauri::command]
pub fn warden_encryption_status() -> Result<WardenEncryptionStatus, String> {
    ensure_owner_unlocked()?;
    #[cfg(feature = "warden-private")]
    {
        return encryption_status_inner();
    }
    #[cfg(not(feature = "warden-private"))]
    {
        Err("warden_disabled".to_string())
    }
}

#[tauri::command]
pub fn warden_encryption_setup() -> Result<WardenEncryptionStatus, String> {
    ensure_owner_unlocked()?;
    #[cfg(feature = "warden-private")]
    {
        return encryption_setup_inner();
    }
    #[cfg(not(feature = "warden-private"))]
    {
        Err("warden_disabled".to_string())
    }
}

#[tauri::command]
pub fn warden_list_recordings(app: AppHandle) -> Result<Vec<WardenRecording>, String> {
    ensure_owner_unlocked()?;
    let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
    list_recordings_in(&root)
}

#[tauri::command]
pub fn warden_read_recording(
    app: AppHandle,
    name: String,
) -> Result<WardenRecordingDetails, String> {
    ensure_owner_unlocked()?;
    let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
    read_recording_in(&root, &name)
}

#[tauri::command]
pub async fn warden_export_recording(
    app: AppHandle,
    name: String,
    destination: String,
    include_decoded: Option<bool>,
) -> Result<WardenExport, String> {
    ensure_owner_unlocked()?;
    let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
    let destination = destination.trim().to_string();
    if destination.is_empty() {
        return Err("warden_export_destination_required".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        export_recording_in(
            &root,
            &name,
            Path::new(&destination),
            include_decoded.unwrap_or(false),
        )
    })
    .await
    .map_err(|_| "warden_export_failed".to_string())?
}

#[tauri::command]
pub async fn warden_capture_start(
    app: AppHandle,
    ips: Option<Vec<String>>,
    name: Option<String>,
) -> Result<WardenCaptureStatus, String> {
    ensure_owner_unlocked()?;
    let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
    let (recording, recording_dir) = recording_location(&root, name)?;
    let ips = ips.unwrap_or_default();
    #[cfg(feature = "warden-private")]
    {
        let status = tauri::async_runtime::spawn_blocking(move || {
            crate::warden_private::start_capture(&recording_dir, &recording, &ips)
        })
        .await
        .map_err(|_| "warden_capture_failed".to_string())??;
        return Ok(status);
    }
    #[cfg(not(feature = "warden-private"))]
    {
        let _ = (recording, recording_dir, ips);
        Err("warden_disabled".to_string())
    }
}

#[tauri::command]
pub async fn warden_auto_capture_begin(app: AppHandle) -> Result<WardenCaptureStatus, String> {
    ensure_owner_unlocked()?;
    #[cfg(feature = "warden-private")]
    {
        if let Some(status) = crate::warden_private::auto_capture_mark_if_running()? {
            return Ok(status);
        }
        let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
        let (recording, recording_dir) = recording_location(&root, None)?;
        let started = tauri::async_runtime::spawn_blocking(move || {
            crate::warden_private::start_capture(&recording_dir, &recording, &[])
        })
        .await
        .map_err(|_| "warden_capture_failed".to_string())?;
        match started {
            Ok(status) => {
                crate::warden_private::auto_capture_launch_begin(true)?;
                Ok(status)
            }
            Err(error) if error == "warden_capture_busy" => {
                crate::warden_private::auto_capture_mark_if_running()?.ok_or(error)
            }
            Err(error) => Err(error),
        }
    }
    #[cfg(not(feature = "warden-private"))]
    {
        let _ = app;
        Err("warden_disabled".to_string())
    }
}

#[tauri::command]
pub fn warden_auto_capture_end() -> Result<(), String> {
    ensure_enabled()?;
    #[cfg(feature = "warden-private")]
    {
        return crate::warden_private::auto_capture_launch_end();
    }
    #[cfg(not(feature = "warden-private"))]
    {
        Err("warden_disabled".to_string())
    }
}

#[tauri::command]
pub async fn warden_capture_stop() -> Result<Option<WardenCaptureStatus>, String> {
    ensure_owner_unlocked()?;
    #[cfg(feature = "warden-private")]
    {
        return tauri::async_runtime::spawn_blocking(crate::warden_private::stop_capture)
            .await
            .map_err(|_| "warden_capture_failed".to_string())?;
    }
    #[cfg(not(feature = "warden-private"))]
    {
        Err("warden_disabled".to_string())
    }
}

#[tauri::command]
pub async fn warden_capture_status() -> Result<WardenCaptureStatus, String> {
    ensure_owner_unlocked()?;
    #[cfg(feature = "warden-private")]
    {
        return crate::warden_private::capture_status();
    }
    #[cfg(not(feature = "warden-private"))]
    {
        Err("warden_disabled".to_string())
    }
}

#[tauri::command]
pub async fn warden_capture_devices() -> Result<Vec<String>, String> {
    ensure_owner_unlocked()?;
    #[cfg(feature = "warden-private")]
    {
        return Ok(crate::warden_private::devices());
    }
    #[cfg(not(feature = "warden-private"))]
    {
        Ok(Vec::new())
    }
}

#[tauri::command]
pub async fn warden_decode_recording(
    app: AppHandle,
    name: String,
) -> Result<WardenDecodeResult, String> {
    ensure_owner_unlocked()?;
    let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
    let recording_dir = resolve_recording_dir(&root, &name)?;
    #[cfg(feature = "warden-private")]
    {
        return tauri::async_runtime::spawn_blocking(move || {
            crate::warden_private::decode_recording(&recording_dir)
        })
        .await
        .map_err(|_| "warden_decode_failed".to_string())?;
    }
    #[cfg(not(feature = "warden-private"))]
    {
        let _ = recording_dir;
        Err("warden_disabled".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(1);

    fn temp_root(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "tf-warden-{label}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("temp root");
        dir
    }

    fn make_recording(root: &Path, name: &str) {
        let dir = root.join(name);
        fs::create_dir_all(dir.join(DECODED_DIR)).unwrap();
        fs::write(dir.join(PCAP_FILE), b"pcap-bytes").unwrap();
        fs::write(dir.join(KEYS_FILE), "secret keys").unwrap();
        fs::write(dir.join(DESCRIPTION_FILE), "описание записи").unwrap();
        fs::write(dir.join(DECODED_DIR).join("s2c.bin"), b"decoded").unwrap();
    }

    #[test]
    fn owner_secret_comparison_is_exact_and_does_not_compare_plain_text() {
        assert!(secret_matches("owner-secret", "owner-secret"));
        assert!(!secret_matches("owner-secret", "owner-secreX"));
        assert!(!secret_matches("owner-secret", "short"));
        assert_ne!(secret_digest("owner-secret"), secret_digest("owner-secreX"));
    }

    #[cfg(feature = "warden-private")]
    #[test]
    #[allow(deprecated)]
    fn age_owner_keypair_encrypts_and_decrypts_archive() {
        use age::secrecy::ExposeSecret;
        let identity = age::x25519::Identity::generate();
        let secret = identity.to_string();
        let public = identity.to_public().to_string();
        let encrypted = encrypt_for_public_key(&public, b"pcap+keys").unwrap();
        assert_ne!(encrypted, b"pcap+keys");
        let decrypted = decrypt_with_identity(secret.expose_secret(), &encrypted).unwrap();
        assert_eq!(decrypted, b"pcap+keys");
        assert_eq!(
            encryption_public_from_identity(secret.expose_secret()).unwrap(),
            public
        );
    }

    #[test]
    fn day_folder_and_default_name_use_moscow_time() {
        // epoch 0 = 01.01.1970 03:00 по Москве (UTC+3)
        let (relative, dir) =
            recording_location_at(Path::new("Z:/Documents/Твиноферма"), None, 0).unwrap();
        assert_eq!(relative, "01-01-1970/запись 03-00");
        assert_eq!(
            dir,
            Path::new("Z:/Documents/Твиноферма/01-01-1970/запись 03-00")
        );
        let (second, _) =
            recording_location_at(Path::new("Z:/Documents/Твиноферма"), Some("своя".into()), 0)
                .unwrap();
        assert_eq!(second, "01-01-1970/своя");
    }

    #[test]
    fn lists_recordings_inside_day_folders_and_root() {
        let root = temp_root("list");
        let day = root.join("24-12-2026");
        make_recording(&day, "запись 01-30");
        make_recording(&root, "20-12-2026 19-50 Дреднайт");
        fs::create_dir_all(day.join("пустая")).unwrap();
        fs::write(root.join("файл.txt"), b"x").unwrap();
        let items = list_recordings_in(&root).unwrap();
        assert_eq!(items.len(), 2);
        assert!(items.iter().any(|r| r.name == "24-12-2026/запись 01-30"));
        assert!(items.iter().any(|r| r.name == "20-12-2026 19-50 Дреднайт"));
        let dir = resolve_recording_dir(&root, "24-12-2026/запись 01-30").unwrap();
        assert!(dir.ends_with("24-12-2026/запись 01-30"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn rejects_path_traversal_names() {
        for bad in ["", ".", "..", "a/b", "a\\b", "a\0b", "../secret"] {
            assert!(validate_recording_name(bad).is_err(), "accepted {bad:?}");
        }
        assert!(validate_recording_name("20-12-2026 19-50 Дреднайт").is_ok());
        assert!(validate_recording_relative("24-12-2026/запись 01-30").is_ok());
        for bad in ["", "/", "a/b/c", "24-12-2026/../secret", "24-12-2026/a/b"] {
            assert!(
                validate_recording_relative(bad).is_err(),
                "accepted {bad:?}"
            );
        }
    }

    #[test]
    fn lists_only_direct_recording_directories() {
        let root = temp_root("list");
        make_recording(&root, "20-12-2026 19-50 Дреднайт");
        fs::create_dir_all(root.join("пустая")).unwrap();
        fs::write(root.join("файл.txt"), b"x").unwrap();
        let items = list_recordings_in(&root).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].name, "20-12-2026 19-50 Дреднайт");
        assert!(items[0].pcap && items[0].keys && items[0].decoded);
        assert!(items[0].size_bytes > 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn details_do_not_return_key_contents() {
        let root = temp_root("details");
        make_recording(&root, "s1");
        let details = read_recording_in(&root, "s1").unwrap();
        assert_eq!(details.description.as_deref(), Some("описание записи"));
        assert!(details
            .files
            .iter()
            .any(|f| f.name == KEYS_FILE && f.kind == "keys"));
        assert!(!format!("{details:?}").contains("secret keys"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn exports_pcap_keys_and_optionally_decoded_only_to_destination() {
        let root = temp_root("export");
        let dest = temp_root("dest");
        make_recording(&root, "s1");
        let out = export_recording_in(&root, "s1", &dest, true).unwrap();
        assert!(out.files.contains(&PCAP_FILE.to_string()));
        assert!(out.files.contains(&KEYS_FILE.to_string()));
        assert!(out.files.iter().any(|f| f.ends_with("s2c.bin")));
        assert_eq!(fs::read(dest.join(PCAP_FILE)).unwrap(), b"pcap-bytes");
        assert_eq!(
            fs::read_to_string(dest.join(KEYS_FILE)).unwrap(),
            "secret keys"
        );
        assert_eq!(
            fs::read(dest.join(DECODED_DIR).join("s2c.bin")).unwrap(),
            b"decoded"
        );
        assert!(export_recording_in(&root, "../s1", &dest, false).is_err());
        assert!(export_recording_in(&root, "s1", &root.join("s1"), false).is_err());
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(dest);
    }
}
