//! Встроенный Warden Твинофермы (только нужный минимум):
//! - захват игрового трафика и расшифровка потоков;
//! - разбор ников/проходок (самоцветов грёз) и боёв Арены;
//! - отправка записей на сервер приёма.
//!
//! Owner-ключ, экспорт, список записей и скрытое шифрование входящих убраны.
//! В обычной сборке (`warden-private` выключен) команды отвечают `warden_disabled`.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

pub(crate) const PCAP_FILE: &str = "запись.pcap";
pub(crate) const KEYS_FILE: &str = "ключи.txt";
pub(crate) const DECODED_DIR: &str = "расшифровка";
const SUMMARY_RESET_FILE: &str = "_summary_reset";
const ROOT_ENV: &str = "TVINOFERMA_WARDEN_DIR";
const MAX_NAME_LEN: usize = 255;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WardenStatus {
    enabled: bool,
    root: Option<String>,
    root_exists: bool,
    admin: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WardenCaptureStatus {
    pub running: bool,
    pub admin: bool,
    pub recording: Option<String>,
    pub pcap: String,
    pub keys: String,
    pub packets: u64,
    pub bytes: u64,
    pub skipped: u64,
    pub seconds: f64,
    pub keys_count: usize,
    pub decoded_packets: u64,
}

#[derive(Debug, Clone, Serialize)]
#[allow(dead_code)]
pub struct WardenDecodeResult {
    pub recording: String,
    pub frames: u64,
    pub packets: u64,
    pub keys: usize,
    pub derived_keys: usize,
    pub decoded_dir: String,
}

pub(crate) fn enabled() -> bool {
    cfg!(feature = "warden-private")
}

pub(crate) fn ensure_enabled() -> Result<(), String> {
    if enabled() {
        Ok(())
    } else {
        Err("warden_disabled".to_string())
    }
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

/// Корень записей Твинофермы: явный env или `Документы\Твиноферма`.
pub(crate) fn root_dir(app: &AppHandle) -> Option<PathBuf> {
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

/// Папка последней записи (свежей по времени изменения) в корне.
fn latest_recording_dir(root: &Path) -> Option<(String, PathBuf)> {
    // После «Сбросить сводку» старые записи не показываются, пока не начнётся
    // новая запись (при её старте маркер удаляется).
    if root.join(SUMMARY_RESET_FILE).is_file() {
        return None;
    }
    let mut best: Option<(SystemTime, String, PathBuf)> = None;
    let Ok(days) = std::fs::read_dir(root) else {
        return None;
    };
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
            if !path.is_dir() || !path.join(DECODED_DIR).is_dir() {
                continue;
            }
            let name = rec.file_name().to_string_lossy().into_owned();
            let modified = std::fs::metadata(&path)
                .and_then(|m| m.modified())
                .unwrap_or(UNIX_EPOCH);
            let better = best.as_ref().map(|(t, _, _)| modified > *t).unwrap_or(true);
            if better {
                best = Some((modified, format!("{day_name}/{name}"), path));
            }
        }
    }
    best.map(|(_, name, path)| (name, path))
}

fn resolve_recording_dir(root: &Path, name: &str) -> Result<PathBuf, String> {
    let trimmed = name.trim().trim_matches(['/', '\\']);
    if trimmed.is_empty() || trimmed.contains("..") {
        return Err("warden_invalid_recording_name".to_string());
    }
    let dir = root.join(trimmed);
    if dir.is_dir() {
        Ok(dir)
    } else {
        Err("warden_recording_missing".to_string())
    }
}

async fn start_capture_inner(
    app: &AppHandle,
    ips: Option<Vec<String>>,
    name: Option<String>,
) -> Result<WardenCaptureStatus, String> {
    ensure_enabled()?;
    let root = root_dir(app).ok_or_else(|| "warden_root_missing".to_string())?;
    let (recording, recording_dir) = recording_location(&root, name)?;
    let ips = ips.unwrap_or_default();
    #[cfg(feature = "warden-private")]
    {
        crate::warden_private::remember_app(app.clone());
        let root_for_marker = root.clone();
        let status = tauri::async_runtime::spawn_blocking(move || {
            crate::warden_private::start_capture(&recording_dir, &recording, &ips)
        })
        .await
        .map_err(|_| "warden_capture_failed".to_string())??;
        let _ = std::fs::remove_file(root_for_marker.join(SUMMARY_RESET_FILE));
        return Ok(status);
    }
    #[cfg(not(feature = "warden-private"))]
    {
        let _ = (recording, recording_dir, ips);
        Err("warden_disabled".to_string())
    }
}

#[tauri::command]
pub async fn warden_status(app: AppHandle) -> Result<WardenStatus, String> {
    let root: Option<PathBuf> = root_dir(&app);
    Ok(WardenStatus {
        enabled: enabled(),
        root: root.as_ref().map(|p| p.display().to_string()),
        root_exists: root.as_deref().is_some_and(Path::is_dir),
        admin: {
            #[cfg(feature = "warden-private")]
            {
                crate::warden_private::is_admin()
            }
            #[cfg(not(feature = "warden-private"))]
            {
                false
            }
        },
    })
}

#[tauri::command]
pub async fn warden_capture_start(
    app: AppHandle,
    ips: Option<Vec<String>>,
    name: Option<String>,
) -> Result<WardenCaptureStatus, String> {
    start_capture_inner(&app, ips, name).await
}

/// Начало запуска персонажа/пати при включённой автозаписи Warden.
/// Если запись уже идёт — вторая не создаётся, только продлевается автостоп.
#[tauri::command]
pub async fn warden_auto_capture_begin(app: AppHandle) -> Result<WardenCaptureStatus, String> {
    ensure_enabled()?;
    #[cfg(feature = "warden-private")]
    {
        crate::warden_private::remember_app(app.clone());
        if let Some(status) = crate::warden_private::auto_capture_mark_if_running()? {
            return Ok(status);
        }
        let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
        let root_for_marker = root.clone();
        let (recording, recording_dir) = recording_location(&root, None)?;
        let started = tauri::async_runtime::spawn_blocking(move || {
            crate::warden_private::start_capture(&recording_dir, &recording, &[])
        })
        .await
        .map_err(|_| "warden_capture_failed".to_string())?;
        match started {
            Ok(status) => {
                let _ = std::fs::remove_file(root_for_marker.join(SUMMARY_RESET_FILE));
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

/// Запуск персонажа/пати завершён: отсчёт 30 с без клиентов игры начинается заново.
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
pub async fn warden_capture_stop(app: AppHandle) -> Result<Option<WardenCaptureStatus>, String> {
    ensure_enabled()?;
    let app_for_upload = app.clone();
    #[cfg(feature = "warden-private")]
    {
        let stopped = tauri::async_runtime::spawn_blocking(crate::warden_private::stop_capture)
            .await
            .map_err(|_| "warden_capture_failed".to_string())??;
        if let Some(status) = &stopped {
            if let Some(name) = &status.recording {
                crate::warden_upload::maybe_auto_upload(app_for_upload, name.clone());
            }
        }
        return Ok(stopped);
    }
    #[cfg(not(feature = "warden-private"))]
    {
        let _ = app_for_upload;
        Err("warden_disabled".to_string())
    }
}

#[tauri::command]
pub async fn warden_capture_status() -> Result<WardenCaptureStatus, String> {
    ensure_enabled()?;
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
    ensure_enabled()?;
    #[cfg(feature = "warden-private")]
    {
        return Ok(crate::warden_private::devices());
    }
    #[cfg(not(feature = "warden-private"))]
    {
        Ok(Vec::new())
    }
}

/// Сбросить показанную сводку Warden: старые записи не подставляются, пока не
/// начнётся новая запись. Сами файлы записей остаются на диске.
#[tauri::command]
pub async fn warden_summary_reset(app: AppHandle) -> Result<serde_json::Value, String> {
    ensure_enabled()?;
    let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
    std::fs::create_dir_all(&root).map_err(|_| "warden_root_write_failed".to_string())?;
    let marker = root.join(SUMMARY_RESET_FILE);
    let _ = std::fs::remove_file(&marker);
    std::fs::write(&marker, epoch_secs(SystemTime::now()).to_string())
        .map_err(|_| "warden_root_write_failed".to_string())?;
    Ok(serde_json::json!({ "ok": true }))
}

/// Сводка по записи: ники/проходки и бои Арены. Без имени — текущая или последняя.
#[tauri::command]
pub async fn warden_summary(
    app: AppHandle,
    name: Option<String>,
) -> Result<serde_json::Value, String> {
    ensure_enabled()?;
    let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
    let requested = name.unwrap_or_default();
    let target = if !requested.trim().is_empty() {
        Some((requested.clone(), resolve_recording_dir(&root, &requested)?))
    } else {
        #[cfg(feature = "warden-private")]
        {
            crate::warden_private::active_recording().or_else(|| latest_recording_dir(&root))
        }
        #[cfg(not(feature = "warden-private"))]
        {
            latest_recording_dir(&root)
        }
    };
    let Some((recording, dir)) = target else {
        return Ok(serde_json::json!({
            "ok": true,
            "recording": null,
            "characters": [],
            "arena": { "matches": [], "sessions": 0, "note": "Записей ещё нет." },
        }));
    };
    #[cfg(feature = "warden-private")]
    {
        let dir_for_parse = dir.clone();
        let parsed = tauri::async_runtime::spawn_blocking(move || {
            let characters = crate::warden_parse::gems::scan_dir(&dir_for_parse);
            let arena =
                crate::warden_parse::arena::scan_dirs(std::slice::from_ref(&dir_for_parse), "");
            (characters, arena)
        })
        .await
        .map_err(|_| "warden_summary_failed".to_string())?;
        return Ok(serde_json::json!({
            "ok": true,
            "recording": recording,
            "dir": dir.display().to_string(),
            "characters": parsed.0,
            "arena": parsed.1,
        }));
    }
    #[cfg(not(feature = "warden-private"))]
    {
        let _ = (recording, dir);
        Err("warden_disabled".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn day_folder_and_default_name_use_moscow_time() {
        let (relative, dir) =
            recording_location_at(Path::new("Z:/Documents/Твиноферма"), None, 0).unwrap();
        assert_eq!(relative, "01-01-1970/запись 03-00");
        assert_eq!(
            dir,
            Path::new("Z:/Documents/Твиноферма/01-01-1970/запись 03-00")
        );
    }

    #[test]
    fn summary_reset_marker_hides_old_recordings_until_new_one() {
        let root = std::env::temp_dir().join(format!("tf-warden-reset-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let rec = root.join("01-01-2026").join("запись 03-00");
        std::fs::create_dir_all(rec.join(DECODED_DIR)).unwrap();
        let found = latest_recording_dir(&root).expect("запись не найдена");
        assert_eq!(found.0, "01-01-2026/запись 03-00");
        std::fs::write(root.join(SUMMARY_RESET_FILE), "0").unwrap();
        assert!(latest_recording_dir(&root).is_none());
        std::fs::remove_file(root.join(SUMMARY_RESET_FILE)).unwrap();
        assert!(latest_recording_dir(&root).is_some());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn recording_name_busy_gets_suffix() {
        let root = std::env::temp_dir().join(format!("tf-warden-busy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (first, dir) = recording_location_at(&root, Some("тест".into()), 0).unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        let (second, _) = recording_location_at(&root, Some("тест".into()), 0).unwrap();
        assert_eq!(first, "01-01-1970/тест");
        assert_eq!(second, "01-01-1970/тест-2");
        let _ = std::fs::remove_dir_all(&root);
    }
}
