//! Чтение и запись `systemsettings.ini` игры.
//!
//! Файл не является раскладкой: здесь только настройки клиента (разрешение, графика, звук).
//! Меняются только выбранные пользователем ключи; порядок строк, секции и переводы строк
//! сохраняются. Перед записью делается резервная копия.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SystemSettingEntry {
    pub section: String,
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SystemSettingsPreset {
    pub name: String,
    pub file_name: String,
    pub entries: Vec<SystemSettingEntry>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SystemSettingsRead {
    pub path: String,
    pub name: String,
    pub entries: Vec<SystemSettingEntry>,
    pub read_only: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemSettingUpdate {
    pub section: String,
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SystemSettingsWriteReport {
    pub path: String,
    pub changed: usize,
    pub backup: Option<String>,
    pub read_only: bool,
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn check_path(path: &Path) -> Result<fs::Metadata, String> {
    let meta = fs::metadata(path).map_err(|_| format!("Файл не найден: {}", path.display()))?;
    if !meta.is_file() {
        return Err("Нужен файл systemsettings.ini".to_string());
    }
    let is_ini = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("ini"));
    if !is_ini {
        return Err("Нужен файл .ini (systemsettings.ini)".to_string());
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err("Файл настроек слишком большой".to_string());
    }
    Ok(meta)
}

#[allow(clippy::permissions_set_readonly_false)]
fn set_read_only(path: &Path, read_only: bool) -> Result<(), String> {
    let mut perm = fs::metadata(path).map_err(|e| e.to_string())?.permissions();
    if perm.readonly() != read_only {
        perm.set_readonly(read_only);
        fs::set_permissions(path, perm).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn backup_file(path: &Path, backup_root: &Path, bytes: &[u8]) -> Result<PathBuf, String> {
    let mut millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dir = loop {
        let candidate = backup_root.join(millis.to_string());
        if !candidate.exists() {
            break candidate;
        }
        millis += 1;
    };
    fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать папку резервных копий: {e}"))?;
    let dst = dir.join(file_name(path));
    fs::write(&dst, bytes).map_err(|e| format!("Не удалось сохранить копию файла: {e}"))?;
    Ok(dst)
}

/// Разобрать `[Секция]` и пары `Ключ = Значение`, пропуская комментарии и пустые строки.
pub fn parse_entries(text: &str) -> Vec<SystemSettingEntry> {
    let mut section = String::new();
    let mut out = Vec::new();
    for raw in text.lines() {
        let line = raw.trim().trim_start_matches('\u{feff}');
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].trim().to_string();
            continue;
        }
        if section.is_empty() {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        out.push(SystemSettingEntry {
            section: section.clone(),
            key: key.to_string(),
            value: value.trim().to_string(),
        });
    }
    out
}

/// Обновить только указанные пары `[Секция] Ключ`, сохранив форматирование и переводы строк.
fn update_text(
    text: &str,
    updates: &HashMap<(String, String), (String, String, String)>,
) -> Result<(String, usize), String> {
    let mut out = String::with_capacity(text.len() + 64);
    let mut section = String::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut changed = 0usize;

    for chunk in text.split_inclusive('\n') {
        let (body, ending) = if let Some(s) = chunk.strip_suffix("\r\n") {
            (s, "\r\n")
        } else if let Some(s) = chunk.strip_suffix('\n') {
            (s, "\n")
        } else if let Some(s) = chunk.strip_suffix('\r') {
            (s, "\r")
        } else {
            (chunk, "")
        };
        let trimmed = body.trim().trim_start_matches('\u{feff}');
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            section = trimmed[1..trimmed.len() - 1].trim().to_ascii_lowercase();
            out.push_str(chunk);
            continue;
        }
        if !section.is_empty() && !trimmed.starts_with(';') && !trimmed.starts_with('#') {
            if let Some((key_part, rest)) = body.split_once('=') {
                let key = key_part.trim();
                let map_key = (section.clone(), key.to_ascii_lowercase());
                if let Some((new_value, _, _)) = updates.get(&map_key) {
                    seen.insert(map_key.clone());
                    let value_start = rest.len() - rest.trim_start().len();
                    let value_end = rest.trim_end().len();
                    let prefix = &rest[..value_start];
                    let current = &rest[value_start..value_end];
                    let suffix = &rest[value_end..];
                    if current != new_value {
                        let eq = body.find('=').unwrap_or(0);
                        out.push_str(&body[..eq + 1]);
                        out.push_str(prefix);
                        out.push_str(new_value);
                        out.push_str(suffix);
                        out.push_str(ending);
                        changed += 1;
                    } else {
                        out.push_str(chunk);
                    }
                    continue;
                }
            }
        }
        out.push_str(chunk);
    }

    for (map_key, (_, orig_section, orig_key)) in updates {
        if !seen.contains(map_key) {
            return Err(format!(
                "В файле не найдено поле [{}] {}",
                orig_section, orig_key
            ));
        }
    }
    Ok((out, changed))
}

fn build_updates(
    updates: &[SystemSettingUpdate],
) -> Result<HashMap<(String, String), (String, String, String)>, String> {
    let mut map = HashMap::new();
    for update in updates {
        let section = update.section.trim();
        let key = update.key.trim();
        if section.is_empty() || key.is_empty() {
            return Err("Не указана секция или ключ настройки".to_string());
        }
        let value = update.value.trim();
        if value.is_empty() {
            return Err(format!("Пустое значение для {} / {}", section, key));
        }
        if value.contains(['\r', '\n', '\0']) {
            return Err(format!("Недопустимое значение для {} / {}", section, key));
        }
        map.insert(
            (section.to_ascii_lowercase(), key.to_ascii_lowercase()),
            (value.to_string(), section.to_string(), key.to_string()),
        );
    }
    Ok(map)
}

/// Прочитать `systemsettings.ini` для окна настроек.
pub fn read(path: &Path) -> Result<SystemSettingsRead, String> {
    let meta = check_path(path)?;
    let bytes = fs::read(path).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    let text = String::from_utf8_lossy(&bytes);
    Ok(SystemSettingsRead {
        path: path.display().to_string(),
        name: file_name(path),
        entries: parse_entries(&text),
        read_only: meta.permissions().readonly(),
    })
}

/// Записать изменения в `systemsettings.ini`. Перед записью сохраняется копия прежнего файла.
/// Флаг «только для чтения» снимается на время записи и возвращается, если был установлен.
pub fn write(
    path: &Path,
    updates: &[SystemSettingUpdate],
    backup_root: Option<&Path>,
) -> Result<SystemSettingsWriteReport, String> {
    let meta = check_path(path)?;
    let original = fs::read(path).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    let text = String::from_utf8_lossy(&original);
    let map = build_updates(updates)?;
    let originally_ro = meta.permissions().readonly();
    if map.is_empty() {
        return Ok(SystemSettingsWriteReport {
            path: path.display().to_string(),
            changed: 0,
            backup: None,
            read_only: originally_ro,
        });
    }
    let (new_text, changed) = update_text(&text, &map)?;
    if changed == 0 {
        return Ok(SystemSettingsWriteReport {
            path: path.display().to_string(),
            changed: 0,
            backup: None,
            read_only: originally_ro,
        });
    }
    let backup = if let Some(root) = backup_root {
        Some(backup_file(path, root, &original)?.display().to_string())
    } else {
        None
    };
    if originally_ro {
        set_read_only(path, false)?;
    }
    fs::write(path, new_text.as_bytes()).map_err(|e| format!("Не удалось записать файл: {e}"))?;
    // После нашей записи файл всегда защищаем от перезаписи игрой.
    set_read_only(path, true)?;
    Ok(SystemSettingsWriteReport {
        path: path.display().to_string(),
        changed,
        backup,
        read_only: true,
    })
}

/// Сохранить копию текущего `systemsettings.ini` в папку резервных копий layout.
pub fn snapshot(path: &Path, backup_root: &Path) -> Result<String, String> {
    let _ = check_path(path)?;
    let bytes = fs::read(path).map_err(|e| format!("Не удалось прочитать systemsettings.ini: {e}"))?;
    fs::create_dir_all(backup_root)
        .map_err(|e| format!("Не удалось создать папку резервных копий: {e}"))?;
    let dst = backup_root.join("systemsettings.ini");
    fs::write(&dst, &bytes).map_err(|e| format!("Не удалось сохранить копию systemsettings.ini: {e}"))?;
    Ok(dst.display().to_string())
}

fn sanitize_preset_name(raw: &str) -> Result<String, String> {
    let mut name = raw.trim();
    if name.to_ascii_lowercase().ends_with(".ini") {
        name = name[..name.len() - 4].trim();
    }
    if name.is_empty() {
        return Err("Введите название пресета".to_string());
    }
    if name.chars().count() > 80 {
        return Err("Название пресета слишком длинное (до 80 символов)".to_string());
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Err("Название пресета не должно заканчиваться точкой или пробелом".to_string());
    }
    if name
        .chars()
        .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
    {
        return Err("В названии пресета есть недопустимые символы: / \\ : * ? \" < > |".to_string());
    }
    if name == "." || name == ".." {
        return Err("Недопустимое имя пресета".to_string());
    }
    Ok(name.to_string())
}

fn preset_ini(entries: &[SystemSettingEntry]) -> Result<String, String> {
    let mut order: Vec<String> = Vec::new();
    for entry in entries {
        let section = entry.section.trim();
        let key = entry.key.trim();
        let value = entry.value.trim();
        if section.is_empty() || key.is_empty() {
            return Err("В пресете есть пустая секция или ключ".to_string());
        }
        if value.is_empty() || value.contains(['\r', '\n', '\0']) {
            return Err(format!("Недопустимое значение для {} / {}", section, key));
        }
        if !order.iter().any(|s| s.eq_ignore_ascii_case(section)) {
            order.push(section.to_string());
        }
    }
    let mut out = String::from("; Твиноферма: пресет systemsettings.ini\r\n");
    for section in order {
        out.push_str(&format!("[{}]\r\n", section));
        for entry in entries {
            if entry.section.trim().eq_ignore_ascii_case(&section) {
                out.push_str(&format!(
                    "{} = {}\r\n",
                    entry.key.trim(),
                    entry.value.trim()
                ));
            }
        }
        out.push_str("\r\n");
    }
    Ok(out)
}

/// Список пользовательских пресетов из `Документы\Твиноферма\systemsettings\*.ini`.
pub fn list_presets(dir: &Path) -> Result<Vec<SystemSettingsPreset>, String> {
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let entries = fs::read_dir(dir).map_err(|e| format!("Не удалось прочитать папку пресетов: {e}"))?;
    for item in entries.flatten() {
        let path = item.path();
        if !path.is_file() || !path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("ini")) {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let text = String::from_utf8_lossy(&bytes);
        let file_name = file_name(&path);
        let name = path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| file_name.clone());
        out.push(SystemSettingsPreset {
            name,
            file_name,
            entries: parse_entries(&text),
        });
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

/// Сохранить пользовательский пресет в `Документы\Твиноферма\systemsettings\<имя>.ini`.
pub fn save_preset(
    dir: &Path,
    name: &str,
    entries: &[SystemSettingEntry],
) -> Result<SystemSettingsPreset, String> {
    let safe_name = sanitize_preset_name(name)?;
    if entries.is_empty() {
        return Err("В пресете нет настроек".to_string());
    }
    let content = preset_ini(entries)?;
    fs::create_dir_all(dir).map_err(|e| format!("Не удалось создать папку пресетов: {e}"))?;
    let file_name = format!("{safe_name}.ini");
    let path = dir.join(&file_name);
    fs::write(&path, content).map_err(|e| format!("Не удалось сохранить пресет: {e}"))?;
    Ok(SystemSettingsPreset {
        name: safe_name,
        file_name,
        entries: entries.to_vec(),
    })
}

/// Удалить пользовательский пресет по имени файла из папки пресетов.
pub fn delete_preset(dir: &Path, file_name: &str) -> Result<(), String> {
    let file_name = file_name.trim();
    if file_name.is_empty()
        || Path::new(file_name).components().count() != 1
        || !file_name.to_ascii_lowercase().ends_with(".ini")
        || file_name.contains(['/', '\\', '\0'])
    {
        return Err("Недопустимое имя файла пресета".to_string());
    }
    let path = dir.join(file_name);
    if !path.is_file() {
        return Err("Пресет не найден".to_string());
    }
    fs::remove_file(&path).map_err(|e| format!("Не удалось удалить пресет: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tf-systemsettings-{tag}-{}-{n}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    const SAMPLE: &str = "[Video]\r\nRenderWid = 1920\r\nRenderHei = 1080\r\nFullScreen = 0\r\n[Audio]\r\nSoundVol = 50\r\n";

    #[test]
    fn parses_entries_by_section() {
        let entries = parse_entries(SAMPLE);
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[0].section, "Video");
        assert_eq!(entries[0].key, "RenderWid");
        assert_eq!(entries[0].value, "1920");
        assert_eq!(entries[3].section, "Audio");
        assert_eq!(entries[3].key, "SoundVol");
        assert_eq!(entries[3].value, "50");
    }

    #[test]
    fn writes_only_selected_keys_and_keeps_other_lines() {
        let dir = tmp_dir("write");
        let path = dir.join("systemsettings.ini");
        fs::write(&path, SAMPLE).unwrap();
        let backups = dir.join("backups");
        let report = write(
            &path,
            &[
                SystemSettingUpdate {
                    section: "Video".into(),
                    key: "RenderWid".into(),
                    value: "2560".into(),
                },
                SystemSettingUpdate {
                    section: "Audio".into(),
                    key: "SoundVol".into(),
                    value: "80".into(),
                },
            ],
            Some(&backups),
        )
        .unwrap();
        assert_eq!(report.changed, 2);
        assert!(report.backup.is_some());
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.contains("RenderWid = 2560\r\n"));
        assert!(text.contains("SoundVol = 80\r\n"));
        assert!(text.contains("RenderHei = 1080\r\n"));
        let backup = PathBuf::from(report.backup.unwrap());
        assert_eq!(fs::read_to_string(backup).unwrap(), SAMPLE);
        // Повторная запись с тем же значением не меняет файл и не плодит копии.
        let again = write(
            &path,
            &[SystemSettingUpdate {
                section: "Video".into(),
                key: "RenderWid".into(),
                value: "2560".into(),
            }],
            Some(&backups),
        )
        .unwrap();
        assert_eq!(again.changed, 0);
        assert!(again.backup.is_none());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_unknown_keys_and_bad_values() {
        let dir = tmp_dir("reject");
        let path = dir.join("systemsettings.ini");
        fs::write(&path, SAMPLE).unwrap();
        let err = write(
            &path,
            &[SystemSettingUpdate {
                section: "Video".into(),
                key: "NoSuchKey".into(),
                value: "1".into(),
            }],
            None,
        )
        .unwrap_err();
        assert!(err.contains("NoSuchKey"));
        let err = write(
            &path,
            &[SystemSettingUpdate {
                section: "Video".into(),
                key: "FullScreen".into(),
                value: "0\r\nHack=1".into(),
            }],
            None,
        )
        .unwrap_err();
        assert!(err.contains("Недопустимое значение"));
        assert_eq!(fs::read_to_string(&path).unwrap(), SAMPLE);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn write_sets_read_only_after_write() {
        let dir = tmp_dir("readonly");
        let path = dir.join("systemsettings.ini");
        fs::write(&path, SAMPLE).unwrap();
        // Файл изначально доступен для записи — после сохранения всё равно станет read-only.
        assert!(!fs::metadata(&path).unwrap().permissions().readonly());
        let report = write(
            &path,
            &[SystemSettingUpdate {
                section: "Video".into(),
                key: "RenderHei".into(),
                value: "1440".into(),
            }],
            None,
        )
        .unwrap();
        assert!(report.read_only);
        assert!(fs::metadata(&path).unwrap().permissions().readonly());
        assert!(fs::read_to_string(&path).unwrap().contains("RenderHei = 1440"));

        // Повторная запись поверх read-only снова снимает и возвращает флаг.
        let report2 = write(
            &path,
            &[SystemSettingUpdate {
                section: "Audio".into(),
                key: "SoundVol".into(),
                value: "80".into(),
            }],
            None,
        )
        .unwrap();
        assert!(report2.read_only);
        assert!(fs::metadata(&path).unwrap().permissions().readonly());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn presets_save_list_and_delete() {
        let dir = tmp_dir("presets");
        let presets = dir.join("systemsettings");
        let entries = vec![
            SystemSettingEntry {
                section: "Video".into(),
                key: "RenderWid".into(),
                value: "1920".into(),
            },
            SystemSettingEntry {
                section: "Video".into(),
                key: "Level".into(),
                value: "2".into(),
            },
            SystemSettingEntry {
                section: "Audio".into(),
                key: "SoundVol".into(),
                value: "50".into(),
            },
        ];
        let saved = save_preset(&presets, "  Мои настройки  ", &entries).unwrap();
        assert_eq!(saved.name, "Мои настройки");
        assert_eq!(saved.file_name, "Мои настройки.ini");
        assert!(presets.join("Мои настройки.ini").is_file());
        let listed = list_presets(&presets).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "Мои настройки");
        assert_eq!(listed[0].entries, entries);
        assert!(save_preset(&presets, "bad/name", &entries).is_err());
        delete_preset(&presets, "Мои настройки.ini").unwrap();
        assert!(list_presets(&presets).unwrap().is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn snapshot_copies_current_settings() {
        let dir = tmp_dir("snapshot");
        let path = dir.join("systemsettings.ini");
        fs::write(&path, SAMPLE).unwrap();
        let backups = dir.join("layout_backups");
        let dst = snapshot(&path, &backups).unwrap();
        assert_eq!(PathBuf::from(dst), backups.join("systemsettings.ini"));
        assert_eq!(
            fs::read_to_string(backups.join("systemsettings.ini")).unwrap(),
            SAMPLE
        );
        let _ = fs::remove_dir_all(dir);
    }
}
