//! Редактор раскладки интерфейса игры: чтение/запись `Layout\<roleid>.ini`.
//!
//! Формат файла — одна секция `[Windows]` с парами `<Имя>_x = <процент>` и
//! `<Имя>_y = <процент>` (левый верхний угол окна в процентах экрана).
//! Редактор меняет только выбранные ключи и сохраняет порядок и переводы строк
//! остальных записей. Размеры окон (для отрисовки прямоугольников) лежат в
//! `data/layout_window_sizes.json` — они извлечены из `interfaces.pck`.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Максимальный разумный размер файла раскладки.
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
/// Размеры `Win_*`/`Tmpl_*` из `interfaces.pck` (текущая версия клиента).
pub const UI_SIZES_JSON: &str = include_str!("data/layout_window_sizes.json");

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LayoutEntry {
    pub name: String,
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LayoutRead {
    pub path: String,
    pub name: String,
    pub entries: Vec<LayoutEntry>,
    pub ref_width: u32,
    pub ref_height: u32,
    pub read_only: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutChange {
    pub name: String,
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LayoutWriteReport {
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

fn is_ini(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("ini"))
}

fn check_path(path: &Path) -> Result<fs::Metadata, String> {
    let name = file_name(path);
    if name.eq_ignore_ascii_case("systemsettings.ini") {
        return Err("Файл systemsettings.ini не является раскладкой интерфейса".to_string());
    }
    if !is_ini(path) {
        return Err("Нужен файл .ini раскладки".to_string());
    }
    let meta = fs::metadata(path).map_err(|_| format!("Файл не найден: {}", path.display()))?;
    if !meta.is_file() {
        return Err("Выбранный путь не является файлом".to_string());
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err("Файл слишком большой для раскладки".to_string());
    }
    Ok(meta)
}

fn parse_num(value: &str) -> Option<f64> {
    value
        .trim()
        .replace(',', ".")
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
}

/// Разобрать `[Windows]` в список окон в порядке исходного файла.
pub fn parse_entries(text: &str) -> Vec<LayoutEntry> {
    let mut xs: HashMap<String, f64> = HashMap::new();
    let mut ys: HashMap<String, f64> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut section = String::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].trim().to_ascii_lowercase();
            continue;
        }
        if section != "windows" {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let Some(val) = parse_num(value) else {
            continue;
        };
        if let Some(name) = key.strip_suffix("_x") {
            if !xs.contains_key(name) {
                order.push(name.to_string());
            }
            xs.insert(name.to_string(), val);
        } else if let Some(name) = key.strip_suffix("_y") {
            ys.insert(name.to_string(), val);
        }
    }
    order
        .into_iter()
        .filter_map(|name| {
            let x = *xs.get(&name)?;
            let y = *ys.get(&name)?;
            Some(LayoutEntry { name, x, y })
        })
        .collect()
}

/// Найти `systemsettings.ini`: обычно это `element/userdata/systemsettings.ini`
/// рядом с папкой `Layout`, но проверяем и выше на случай перенесённой папки.
fn find_systemsettings(layout_path: &Path) -> Option<PathBuf> {
    let mut dir = layout_path.parent();
    while let Some(d) = dir {
        let candidate = d.join("systemsettings.ini");
        if candidate.is_file() {
            return Some(candidate);
        }
        dir = d.parent();
    }
    None
}

/// Размеры экрана из указанного `systemsettings.ini` (`RenderWid` / `RenderHei`).
/// Это именно тот размер, в процентах которого хранятся координаты Layout.
fn read_reference_size(settings: &Path) -> Result<(u32, u32), String> {
    let bytes = fs::read(settings).map_err(|e| {
        format!(
            "Не удалось прочитать systemsettings.ini ({}): {e}",
            settings.display()
        )
    })?;
    let text = String::from_utf8_lossy(&bytes);
    let mut width = None;
    let mut height = None;
    for raw in text.lines() {
        let line = raw.trim().trim_start_matches('\u{feff}');
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let num = value
            .trim()
            .trim_matches('"')
            .trim()
            .parse::<u32>()
            .ok();
        let key = key.trim();
        if key.eq_ignore_ascii_case("RenderWid") {
            width = num;
        } else if key.eq_ignore_ascii_case("RenderHei") {
            height = num;
        }
    }
    match (width, height) {
        (Some(w), Some(h)) if w >= 320 && h >= 240 => Ok((w, h)),
        _ => Err(format!(
            "В systemsettings.ini ({}) не найдены подходящие RenderWid/RenderHei",
            settings.display()
        )),
    }
}

/// Явно выбранный `systemsettings.ini` обязателен для редактора; без него — старый поиск
/// рядом с папкой Layout (для пресетов и совместимости) с запасными 1920×1080.
fn resolve_reference_size(
    layout_path: &Path,
    system_settings: Option<&Path>,
) -> Result<(u32, u32), String> {
    if let Some(settings) = system_settings {
        return read_reference_size(settings);
    }
    if let Some(found) = find_systemsettings(layout_path) {
        if let Ok(size) = read_reference_size(&found) {
            return Ok(size);
        }
    }
    Ok((1920, 1080))
}

/// Прочитать раскладку для редактора.
pub fn read(path: &Path, system_settings: Option<&Path>) -> Result<LayoutRead, String> {
    let meta = check_path(path)?;
    let bytes = fs::read(path).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    let text = String::from_utf8_lossy(&bytes);
    let entries = parse_entries(&text);
    let (ref_width, ref_height) = resolve_reference_size(path, system_settings)?;
    Ok(LayoutRead {
        path: path.display().to_string(),
        name: file_name(path),
        entries,
        ref_width,
        ref_height,
        read_only: meta.permissions().readonly(),
    })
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
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dir = backup_root.join(millis.to_string());
    fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать папку резервных копий: {e}"))?;
    let dst = dir.join(file_name(path));
    fs::write(&dst, bytes).map_err(|e| format!("Не удалось сохранить копию файла: {e}"))?;
    Ok(dst)
}

/// Добавить отсутствующие в файле ключи в конец секции `[Windows]`.
fn append_missing(out: &mut String, missing: &[String], updates: &HashMap<String, String>) {
    if missing.is_empty() {
        return;
    }
    let ending = if out.contains("\r\n") { "\r\n" } else { "\n" };
    let lower = out.to_ascii_lowercase();
    let header = lower.find("[windows]");
    let Some(header_pos) = header else {
        if !out.is_empty() && !out.ends_with('\n') {
            out.push_str(ending);
        }
        out.push_str("[Windows]");
        out.push_str(ending);
        for key in missing {
            out.push_str(key);
            out.push_str(" = ");
            out.push_str(&updates[key]);
            out.push_str(ending);
        }
        return;
    };
    let header_end = out[header_pos..]
        .find('\n')
        .map(|i| header_pos + i + 1)
        .unwrap_or(out.len());
    let mut insert_at = out.len();
    let mut pos = header_end;
    while pos < out.len() {
        let line_end = out[pos..]
            .find('\n')
            .map(|i| pos + i + 1)
            .unwrap_or(out.len());
        if out[pos..].trim_start().starts_with('[') {
            insert_at = pos;
            break;
        }
        pos = line_end;
    }
    let mut snippet = String::new();
    for key in missing {
        snippet.push_str(key);
        snippet.push_str(" = ");
        snippet.push_str(&updates[key]);
        snippet.push_str(ending);
    }
    if insert_at == out.len() && !out.is_empty() && !out.ends_with('\n') {
        out.push_str(ending);
    }
    out.insert_str(insert_at, &snippet);
}

/// Обновить значения выбранных окон в тексте `.ini`, сохранив остальные строки.
/// Возвращает (новый текст, сколько ключей изменилось, какие ключи придётся дописать).
fn update_text(text: &str, updates: &HashMap<String, String>) -> (String, usize, Vec<String>) {
    let mut out = String::with_capacity(text.len() + 64);
    let mut section = String::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut changed = 0usize;

    for chunk in text.split_inclusive('\n') {
        let (line, ending) = if let Some(s) = chunk.strip_suffix("\r\n") {
            (s, "\r\n")
        } else if let Some(s) = chunk.strip_suffix('\n') {
            (s, "\n")
        } else if let Some(s) = chunk.strip_suffix('\r') {
            (s, "\r")
        } else {
            (chunk, "")
        };
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            section = trimmed[1..trimmed.len() - 1].trim().to_ascii_lowercase();
        } else if section == "windows" {
            if let Some((key, old)) = line.split_once('=') {
                let key = key.trim();
                if let Some(new_value) = updates.get(key) {
                    seen.insert(key.to_string());
                    if old.trim() != new_value {
                        changed += 1;
                    }
                    out.push_str(key);
                    out.push_str(" = ");
                    out.push_str(new_value);
                    out.push_str(ending);
                    continue;
                }
            }
        }
        out.push_str(chunk);
    }
    let mut missing: Vec<String> = updates
        .keys()
        .filter(|k| !seen.contains(*k))
        .cloned()
        .collect();
    missing.sort();
    if missing.is_empty() {
        return (out, changed, missing);
    }
    append_missing(&mut out, &missing, updates);
    changed += missing.len();
    (out, changed, missing)
}

/// Записать изменения в `.ini`. `protect` — поставить ли «только для чтения» после записи
/// (`None` — оставить как было).
pub fn write(
    path: &Path,
    changes: &[LayoutChange],
    protect: Option<bool>,
    backup_root: Option<&Path>,
) -> Result<LayoutWriteReport, String> {
    let meta = check_path(path)?;
    let original = fs::read(path).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    let text = String::from_utf8_lossy(&original);
    let mut updates: HashMap<String, String> = HashMap::new();
    for c in changes {
        if c.name.trim().is_empty() || !c.x.is_finite() || !c.y.is_finite() {
            return Err("Некорректные координаты окна".to_string());
        }
        updates.insert(format!("{}_x", c.name), format!("{:.6}", c.x));
        updates.insert(format!("{}_y", c.name), format!("{:.6}", c.y));
    }
    if updates.is_empty() {
        return Ok(LayoutWriteReport {
            path: path.display().to_string(),
            changed: 0,
            backup: None,
            read_only: protect.unwrap_or_else(|| meta.permissions().readonly()),
        });
    }
    let (new_text, changed, _missing) = update_text(&text, &updates);
    let backup = if let Some(root) = backup_root {
        Some(backup_file(path, root, &original)?.display().to_string())
    } else {
        None
    };
    let originally_ro = meta.permissions().readonly();
    if originally_ro {
        set_read_only(path, false)?;
    }
    fs::write(path, new_text.as_bytes()).map_err(|e| format!("Не удалось записать файл: {e}"))?;
    let target_ro = protect.unwrap_or(originally_ro);
    if target_ro {
        set_read_only(path, true)?;
    } else if originally_ro {
        set_read_only(path, false)?;
    }
    Ok(LayoutWriteReport {
        path: path.display().to_string(),
        changed,
        backup,
        read_only: target_ro,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn tmp_dir(tag: &str) -> PathBuf {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("tf-layout-editor-{tag}-{}-{n}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    const SAMPLE: &str = "[Windows]\r\nWin_Chat_x = 0.000000\r\nWin_Chat_y = 68.285713\r\nTmpl_Msgbox_x = 44.140625\r\nTmpl_Msgbox_y = 46.357143\r\nWin_ArrangeTeam_x = 81.250000\r\nWin_ArrangeTeam_y = 53.571430\r\n";

    #[test]
    fn reads_entries_in_order_and_skips_incomplete() {
        let entries = parse_entries(SAMPLE);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].name, "Win_Chat");
        assert_eq!(entries[0].y, 68.285713);
        assert_eq!(entries[2].name, "Win_ArrangeTeam");
        assert_eq!(entries[2].x, 81.25);
    }

    #[test]
    fn updates_only_selected_keys_and_keeps_crlf() {
        let mut updates = HashMap::new();
        updates.insert("Win_Chat_x".to_string(), "10.000000".to_string());
        let (text, changed, missing) = update_text(SAMPLE, &updates);
        assert_eq!(changed, 1);
        assert!(missing.is_empty());
        assert!(text.contains("Win_Chat_x = 10.000000\r\n"));
        assert!(text.contains("Win_Chat_y = 68.285713\r\n"));
        assert!(text.contains("Win_ArrangeTeam_x = 81.250000\r\n"));
        assert!(text.starts_with("[Windows]\r\n"));
    }

    #[test]
    fn write_backs_up_and_sets_readonly() {
        let dir = tmp_dir("write");
        let layout_dir = dir.join("Layout");
        fs::create_dir_all(&layout_dir).unwrap();
        let path = layout_dir.join("1.ini");
        fs::write(&path, SAMPLE).unwrap();
        let backup_root = dir.join("backups");
        let report = write(
            &path,
            &[LayoutChange {
                name: "Win_Chat".into(),
                x: 12.5,
                y: 20.0,
            }],
            Some(true),
            Some(&backup_root),
        )
        .unwrap();
        assert_eq!(report.changed, 2);
        assert!(report.read_only);
        assert!(report.backup.is_some());
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.contains("Win_Chat_x = 12.500000"));
        assert!(text.contains("Win_Chat_y = 20.000000"));
        assert!(text.contains("Tmpl_Msgbox_x = 44.140625"));
        assert!(fs::metadata(&path).unwrap().permissions().readonly());
        let backup = PathBuf::from(report.backup.unwrap());
        assert_eq!(fs::read_to_string(backup).unwrap(), SAMPLE);
        // Повторная запись поверх read-only не должна падать.
        let report2 = write(
            &path,
            &[LayoutChange {
                name: "Win_Chat".into(),
                x: 1.0,
                y: 2.0,
            }],
            Some(false),
            Some(&backup_root),
        )
        .unwrap();
        assert!(!report2.read_only);
        assert!(!fs::metadata(&path).unwrap().permissions().readonly());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn write_readonly_unlocks_modifies_and_restores_readonly() {
        let dir = tmp_dir("readonly-roundtrip");
        let layout_dir = dir.join("Layout");
        fs::create_dir_all(&layout_dir).unwrap();
        let path = layout_dir.join("1.ini");
        fs::write(&path, SAMPLE).unwrap();
        set_read_only(&path, true).unwrap();
        assert!(fs::metadata(&path).unwrap().permissions().readonly());

        // Изменение read-only файла с protect=true: снять, записать, вернуть read-only.
        let backup_root = dir.join("backups");
        let report = write(
            &path,
            &[LayoutChange {
                name: "Win_Chat".into(),
                x: 12.5,
                y: 20.0,
            }],
            Some(true),
            Some(&backup_root),
        )
        .unwrap();
        assert!(report.read_only);
        assert!(fs::metadata(&path).unwrap().permissions().readonly());
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.contains("Win_Chat_x = 12.500000"));
        assert!(text.contains("Win_Chat_y = 20.000000"));
        assert!(report.backup.is_some());

        // protect=None сохраняет исходный read-only (после снятия на время записи).
        let report2 = write(
            &path,
            &[LayoutChange {
                name: "Win_Chat".into(),
                x: 15.0,
                y: 25.0,
            }],
            None,
            Some(&backup_root),
        )
        .unwrap();
        assert!(report2.read_only);
        assert!(fs::metadata(&path).unwrap().permissions().readonly());
        assert!(fs::read_to_string(&path)
            .unwrap()
            .contains("Win_Chat_x = 15.000000"));

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn reference_size_reads_systemsettings() {
        let dir = tmp_dir("ref");
        let layout_dir = dir.join("Layout");
        fs::create_dir_all(&layout_dir).unwrap();
        fs::write(
            dir.join("systemsettings.ini"),
            "[Video]\r\nRenderWid = 2560\r\nRenderHei = 1400\r\n",
        )
        .unwrap();
        let path = layout_dir.join("1.ini");
        fs::write(&path, SAMPLE).unwrap();
        let r = read(&path, None).unwrap();
        assert_eq!((r.ref_width, r.ref_height), (2560, 1400));
        assert_eq!(r.entries.len(), 3);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn explicit_systemsettings_path_overrides_nearby_and_can_fail() {
        let dir = tmp_dir("explicit-ref");
        let layout_dir = dir.join("Layout");
        fs::create_dir_all(&layout_dir).unwrap();
        fs::write(
            dir.join("systemsettings.ini"),
            "[Video]\r\nRenderWid = 1920\r\nRenderHei = 1080\r\n",
        )
        .unwrap();
        let custom = dir.join("other-settings.ini");
        fs::write(
            &custom,
            "[Video]\r\nRenderWid = 3440\r\nRenderHei = 1440\r\n",
        )
        .unwrap();
        let path = layout_dir.join("1.ini");
        fs::write(&path, SAMPLE).unwrap();

        let r = read(&path, Some(&custom)).unwrap();
        assert_eq!((r.ref_width, r.ref_height), (3440, 1440));

        let bad = dir.join("broken.ini");
        fs::write(&bad, "[Video]\r\nLevel=1\r\n").unwrap();
        let err = read(&path, Some(&bad)).unwrap_err();
        assert!(err.contains("RenderWid/RenderHei"));
        let missing = read(&path, Some(&dir.join("нет.ini"))).unwrap_err();
        assert!(missing.contains("systemsettings.ini"));

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn sizes_table_has_known_windows() {
        let sizes: serde_json::Value = serde_json::from_str(UI_SIZES_JSON).unwrap();
        assert_eq!(sizes["Win_ArrangeTeam"]["w"], serde_json::json!(480));
        assert_eq!(sizes["Win_ArrangeTeam"]["h"], serde_json::json!(617));
        assert_eq!(sizes["Win_ArrangeTeam"]["title"], serde_json::json!("Группа: персонажи рядом"));
        assert_eq!(sizes["Tmpl_Msgbox"]["w"], serde_json::json!(300));
        assert_eq!(sizes["Win_TeamMain"]["w"], serde_json::json!(207));
        // Мини-карта двигается и подсвечивается целиком (радар + кнопки), без обрезки по области радара.
        assert!(sizes["Win_Map"].get("box").is_none());
        assert_eq!(sizes["Win_Map"]["title"], serde_json::json!("Мини-карта"));
    }

    #[test]
    fn appends_missing_window_keys_under_windows() {
        let mut updates = HashMap::new();
        updates.insert("Win_New_x".to_string(), "50.000000".to_string());
        updates.insert("Win_New_y".to_string(), "40.000000".to_string());
        let (text, changed, missing) = update_text(SAMPLE, &updates);
        assert_eq!(changed, 2);
        assert_eq!(missing.len(), 2);
        assert!(text.contains("Win_Chat_x = 0.000000\r\n"));
        assert!(text.contains("Win_New_x = 50.000000\r\nWin_New_y = 40.000000\r\n"));
        let entries = parse_entries(&text);
        assert!(entries.iter().any(|e| e.name == "Win_New" && e.x == 50.0 && e.y == 40.0));
    }
}
