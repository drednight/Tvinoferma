//! Встроенный Warden Твинофермы (только нужный минимум):
//! - захват игрового трафика со всех локальных интерфейсов и расшифровка потоков;
//! - разбор ников/проходок (самоцветов грёз), характеристик и неба;
//! - упаковка записи в локальный ZIP-архив.
//!
//! Owner-ключ, экспорт, список записей и скрытое шифрование входящих убраны.
//! Если собрать приложение без движка (`--no-default-features`), команды отвечают `warden_disabled`.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

pub(crate) const PCAP_FILE: &str = "запись.pcap";
pub(crate) const KEYS_FILE: &str = "ключи.txt";
pub(crate) const DECODED_DIR: &str = "расшифровка";
#[cfg_attr(not(feature = "warden-private"), allow(dead_code))]
pub(crate) const ARCHIVE_SUMMARY_FILE: &str = "сводка.json";
/// Версия разбора сводки. Старые архивы без неё пересобираются один раз;
/// новые читаются из сохранённой сводки без повторного разбора потоков.
pub(crate) const SUMMARY_PARSER_VERSION: u32 = 2;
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
#[serde(rename_all = "camelCase")]
pub struct WardenNetworkInfo {
    pub primary: Option<String>,
    pub all: Vec<String>,
    pub multiple: bool,
    /// Имена/описания активных VPN/TAP-адаптеров.
    pub vpn_adapters: Vec<String>,
    /// Основной маршрут проходит через VPN/TAP-адаптер.
    pub primary_is_vpn: bool,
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
    if let Ok(docs) = app.path().document_dir() {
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
    let taken =
        |name: &str| day_dir.join(name).exists() || day_dir.join(format!("{name}.zip")).exists();
    if !taken(&base) {
        return Ok((format!("{day}/{base}"), day_dir.join(base)));
    }
    for n in 2..1000 {
        let candidate = format!("{base}-{n}");
        if validate_recording_name(&candidate).is_ok() && !taken(&candidate) {
            return Ok((format!("{day}/{candidate}"), day_dir.join(candidate)));
        }
    }
    Err("warden_recording_name_busy".to_string())
}

pub(crate) fn recording_location(
    root: &Path,
    requested: Option<String>,
) -> Result<(String, PathBuf), String> {
    recording_location_at(root, requested, epoch_secs(SystemTime::now()))
}

/// Последняя запись (свежая по времени изменения) в корне: папка активной/старой
/// записи или готовый ZIP-архив.
pub(crate) fn latest_recording_path(root: &Path) -> Option<(String, PathBuf)> {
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
            let name = if path.is_dir() {
                if !path.join(DECODED_DIR).is_dir() {
                    continue;
                }
                rec.file_name().to_string_lossy().into_owned()
            } else if path.extension().and_then(|s| s.to_str()) == Some("zip") {
                path.file_stem()
                    .map(|value| value.to_string_lossy().into_owned())?
            } else {
                continue;
            };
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

/// Последняя запись для показа в сводке: после «Сбросить сводку» старые записи
/// скрыты, пока не начнётся новая (при её старте маркер удаляется).
pub(crate) fn latest_visible_recording_path(root: &Path) -> Option<(String, PathBuf)> {
    if root.join(SUMMARY_RESET_FILE).is_file() {
        return None;
    }
    latest_recording_path(root)
}

/// Путь записи по имени из сводки/настроек: папка (активная или старая) либо ZIP.
pub(crate) fn resolve_recording_path(root: &Path, name: &str) -> Result<PathBuf, String> {
    let trimmed = name.trim().trim_matches(['/', '\\']);
    if trimmed.is_empty() || trimmed.contains("..") {
        return Err("warden_invalid_recording_name".to_string());
    }
    let direct = root.join(trimmed);
    if direct.is_dir() {
        return Ok(direct);
    }
    if direct.is_file() && direct.extension().and_then(|s| s.to_str()) == Some("zip") {
        return Ok(direct);
    }
    let archive = root.join(format!("{trimmed}.zip"));
    if archive.is_file() {
        return Ok(archive);
    }
    Err("warden_recording_missing".to_string())
}

async fn start_capture_inner(
    app: &AppHandle,
    name: Option<String>,
    all_interfaces: bool,
) -> Result<WardenCaptureStatus, String> {
    ensure_enabled()?;
    let root = root_dir(app).ok_or_else(|| "warden_root_missing".to_string())?;
    let (recording, recording_dir) = recording_location(&root, name)?;
    #[cfg(feature = "warden-private")]
    {
        let root_for_marker = root.clone();
        let status = tauri::async_runtime::spawn_blocking(move || {
            crate::warden_private::start_capture(&recording_dir, &recording, all_interfaces)
        })
        .await
        .map_err(|_| "warden_capture_failed".to_string())??;
        let _ = std::fs::remove_file(root_for_marker.join(SUMMARY_RESET_FILE));
        Ok(status)
    }
    #[cfg(not(feature = "warden-private"))]
    {
        let _ = (recording, recording_dir);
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
    name: Option<String>,
    all_interfaces: Option<bool>,
) -> Result<WardenCaptureStatus, String> {
    start_capture_inner(&app, name, all_interfaces.unwrap_or(false)).await
}

/// Сетевые интерфейсы для предупреждения в интерфейсе Warden.
#[tauri::command]
pub fn warden_network_info() -> WardenNetworkInfo {
    #[cfg(feature = "warden-private")]
    {
        let overview = pwcap::capture::network_overview();
        let mut all = pwcap::capture::local_ipv4s();
        all.sort();
        all.dedup();
        let primary = overview.main_route_ip.or_else(|| all.first().copied());
        let multiple = all.len() > 1 || overview.active_interface_count > 1;
        WardenNetworkInfo {
            primary: primary.map(pwcap::net::ip_str),
            all: all.into_iter().map(pwcap::net::ip_str).collect(),
            multiple,
            vpn_adapters: overview.vpn_adapters,
            primary_is_vpn: overview.main_is_vpn,
        }
    }
    #[cfg(not(feature = "warden-private"))]
    {
        WardenNetworkInfo {
            primary: None,
            all: Vec::new(),
            multiple: false,
            vpn_adapters: Vec::new(),
            primary_is_vpn: false,
        }
    }
}

/// Начало запуска персонажа/пати при включённой автозаписи Warden.
/// Если запись уже идёт — вторая не создаётся, только продлевается автостоп.
#[tauri::command]
pub async fn warden_auto_capture_begin(
    app: AppHandle,
    all_interfaces: Option<bool>,
) -> Result<WardenCaptureStatus, String> {
    ensure_enabled()?;
    #[cfg(feature = "warden-private")]
    {
        if let Some(status) = crate::warden_private::auto_capture_mark_if_running()? {
            return Ok(status);
        }
        let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
        let root_for_marker = root.clone();
        let (recording, recording_dir) = recording_location(&root, None)?;
        let all_interfaces = all_interfaces.unwrap_or(false);
        let started = tauri::async_runtime::spawn_blocking(move || {
            crate::warden_private::start_capture(&recording_dir, &recording, all_interfaces)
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
        crate::warden_private::auto_capture_launch_end()
    }
    #[cfg(not(feature = "warden-private"))]
    {
        Err("warden_disabled".to_string())
    }
}

#[tauri::command]
pub async fn warden_capture_stop() -> Result<Option<WardenCaptureStatus>, String> {
    ensure_enabled()?;
    #[cfg(feature = "warden-private")]
    {
        tauri::async_runtime::spawn_blocking(crate::warden_private::stop_capture)
            .await
            .map_err(|_| "warden_capture_failed".to_string())?
    }
    #[cfg(not(feature = "warden-private"))]
    {
        Err("warden_disabled".to_string())
    }
}

/// Бесшовная ротация: закрыть текущий сегмент в архив и сразу начать следующий
/// на том же захвате и состоянии движка (без разрыва и перезахода в игру).
#[tauri::command]
pub async fn warden_capture_rotate(app: AppHandle) -> Result<WardenCaptureStatus, String> {
    ensure_enabled()?;
    #[cfg(feature = "warden-private")]
    {
        let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
        let (recording, recording_dir) = recording_location(&root, None)?;
        tauri::async_runtime::spawn_blocking(move || {
            crate::warden_private::rotate_capture(&recording_dir, &recording)
        })
        .await
        .map_err(|_| "warden_capture_failed".to_string())?
    }
    #[cfg(not(feature = "warden-private"))]
    {
        let _ = app;
        Err("warden_disabled".to_string())
    }
}

#[tauri::command]
pub async fn warden_capture_status() -> Result<WardenCaptureStatus, String> {
    ensure_enabled()?;
    #[cfg(feature = "warden-private")]
    {
        crate::warden_private::capture_status()
    }
    #[cfg(not(feature = "warden-private"))]
    {
        Err("warden_disabled".to_string())
    }
}

/// Открыть папку записей Warden в проводнике. Работает и при выключенном Warden.
#[tauri::command]
pub async fn warden_open_recordings(app: AppHandle) -> Result<String, String> {
    let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
    std::fs::create_dir_all(&root).map_err(|_| "warden_root_write_failed".to_string())?;
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(&root)
            .spawn()
            .map_err(|_| "warden_open_folder_failed".to_string())?;
        Ok(root.display().to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = root;
        Err("warden_open_folder_failed".to_string())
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

/// Сводка по записи: ники/проходки, характеристики и небо. Без имени — текущая
/// или последняя. Для остановленной записи читается сохранённая в ZIP сводка.
#[tauri::command]
pub async fn warden_summary(
    app: AppHandle,
    name: Option<String>,
) -> Result<serde_json::Value, String> {
    ensure_enabled()?;
    let root = root_dir(&app).ok_or_else(|| "warden_root_missing".to_string())?;
    let requested = name.unwrap_or_default();
    let target = if !requested.trim().is_empty() {
        Some((
            requested.clone(),
            resolve_recording_path(&root, &requested)?,
        ))
    } else {
        #[cfg(feature = "warden-private")]
        {
            crate::warden_private::active_recording()
                .or_else(|| latest_visible_recording_path(&root))
        }
        #[cfg(not(feature = "warden-private"))]
        {
            latest_visible_recording_path(&root)
        }
    };
    let Some((recording, path)) = target else {
        return Ok(serde_json::json!({
            "ok": true,
            "recording": null,
            "characters": [],
        }));
    };
    #[cfg(feature = "warden-private")]
    {
        if path.is_file() {
            let bytes = crate::warden_archive::read_entry(&path, ARCHIVE_SUMMARY_FILE)?
                .ok_or_else(|| "warden_summary_failed".to_string())?;
            let mut summary: serde_json::Value =
                serde_json::from_slice(&bytes).map_err(|_| "warden_summary_failed".to_string())?;
            let Some(obj) = summary.as_object_mut() else {
                return Err("warden_summary_failed".to_string());
            };
            // Продолженные архивы хранят расшифрованные потоки: старые сводки
            // пересобираем актуальным разбором, а свежие читаем как есть.
            let stored_version = obj
                .get("parserVersion")
                .and_then(|value| value.as_u64())
                .unwrap_or(0) as u32;
            if stored_version < SUMMARY_PARSER_VERSION {
                if let Some(fresh) = crate::warden_parse::gems::scan_archive(&path) {
                    if !fresh.is_empty() {
                        if let Ok(value) = serde_json::to_value(&fresh) {
                            obj.insert("characters".to_string(), value);
                        }
                    }
                }
                obj.insert(
                    "parserVersion".to_string(),
                    serde_json::json!(SUMMARY_PARSER_VERSION),
                );
            }
            obj.insert("ok".to_string(), serde_json::json!(true));
            obj.insert("recording".to_string(), serde_json::json!(recording));
            obj.insert("archive".to_string(), serde_json::json!(true));
            obj.remove("arena");
            return Ok(summary);
        }
        let _ = crate::warden_private::flush_live_output();
        let dir_for_parse = path.clone();
        let parse_started = Instant::now();
        let characters = tauri::async_runtime::spawn_blocking(move || {
            crate::warden_parse::gems::scan_dir(&dir_for_parse)
        })
        .await
        .map_err(|_| "warden_summary_failed".to_string())?;
        let scan_ms = parse_started.elapsed().as_millis() as u64;
        Ok(serde_json::json!({
            "ok": true,
            "recording": recording,
            "archive": false,
            "parserVersion": SUMMARY_PARSER_VERSION,
            "scanMs": scan_ms,
            "characters": characters,
        }))
    }
    #[cfg(not(feature = "warden-private"))]
    {
        let _ = (recording, path);
        Err("warden_disabled".to_string())
    }
}

/// Лёгкий состав группы лидера для подтверждения приглашений в сборке пати.
/// Читает только хвост потока окна `pid`, без полного разбора записи.
#[tauri::command]
pub async fn warden_live_team(app: AppHandle, pid: u32) -> Result<serde_json::Value, String> {
    ensure_enabled()?;
    #[cfg(feature = "warden-private")]
    {
        let _ = &app;
        let Some((recording, dir)) = crate::warden_private::active_recording() else {
            return Ok(serde_json::json!({
                "ok": true,
                "recording": null,
                "known": false,
                "team": null,
            }));
        };
        let _ = crate::warden_private::flush_live_output();
        let (known, team) = tauri::async_runtime::spawn_blocking(move || {
            crate::warden_parse::gems::scan_live_team(&dir, pid)
        })
        .await
        .map_err(|_| "warden_summary_failed".to_string())?;
        Ok(serde_json::json!({
            "ok": true,
            "recording": recording,
            "known": known,
            "team": team,
        }))
    }
    #[cfg(not(feature = "warden-private"))]
    {
        let _ = (app, pid);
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
        let found = latest_visible_recording_path(&root).expect("запись не найдена");
        assert_eq!(found.0, "01-01-2026/запись 03-00");
        std::fs::write(root.join(SUMMARY_RESET_FILE), "0").unwrap();
        assert!(latest_visible_recording_path(&root).is_none());
        assert!(latest_recording_path(&root).is_some());
        std::fs::remove_file(root.join(SUMMARY_RESET_FILE)).unwrap();
        assert!(latest_visible_recording_path(&root).is_some());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn recording_name_busy_gets_suffix_and_zip_archive_is_found() {
        let root = std::env::temp_dir().join(format!("tf-warden-busy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let day = root.join("01-01-1970");
        std::fs::create_dir_all(&day).unwrap();
        let (first, dir) = recording_location_at(&root, Some("тест".into()), 0).unwrap();
        std::fs::write(day.join("тест.zip"), b"zip").unwrap();
        let (second, _) = recording_location_at(&root, Some("тест".into()), 0).unwrap();
        assert_eq!(first, "01-01-1970/тест");
        assert_eq!(second, "01-01-1970/тест-2");
        assert_eq!(
            resolve_recording_path(&root, "01-01-1970/тест").unwrap(),
            day.join("тест.zip")
        );
        assert_eq!(
            latest_recording_path(&root).expect("архив не найден").1,
            day.join("тест.zip")
        );
        assert!(dir.starts_with(&day));
        let _ = std::fs::remove_dir_all(&root);
    }
}
