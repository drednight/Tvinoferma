//! Команды модуля «Layout»: выбор папки и файла, просмотр списка, копирование образца, снятие «только для чтения».
//! Работа с файлами — в `crate::layout_sync`.

use crate::layout_editor::{self, LayoutChange, LayoutRead, LayoutWriteReport};
use crate::layout_sync::{self, ApplyReport, ScanReport};
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// Папка резервных копий layout внутри корня «Документы\Твиноферма» (рядом с записями Warden).
fn backup_dir_in(documents: &Path) -> PathBuf {
    documents.join("Твиноферма").join("layout_backups")
}

/// `Документы\Твиноферма\layout_backups` — единое место для резервных копий изменений layout.
fn layout_backup_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let documents = app.path().document_dir().map_err(|e| e.to_string())?;
    Ok(backup_dir_in(&documents))
}

/// `Документы\Твиноферма\systemsettings` — пользовательские пресеты systemsettings.ini.
fn systemsettings_presets_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let documents = app.path().document_dir().map_err(|e| e.to_string())?;
    Ok(documents.join("Твиноферма").join("systemsettings"))
}

#[cfg(windows)]
const PICK_FILE_SCRIPT: &str = r#"
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = 'Выберите свой файл layout'
$dlg.Filter = 'Файлы layout (*.ini)|*.ini'
$dlg.CheckFileExists = $true
if ($env:TF_INITIAL -and (Test-Path -LiteralPath $env:TF_INITIAL -PathType Container)) { $dlg.InitialDirectory = $env:TF_INITIAL }
if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.FileName) }
$owner.Dispose()
"#;

#[cfg(windows)]
const PICK_SYSTEMSETTINGS_SCRIPT: &str = r#"
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = 'Выберите systemsettings.ini игры'
$dlg.Filter = 'systemsettings.ini|systemsettings.ini|Файлы .ini (*.ini)|*.ini'
$dlg.CheckFileExists = $true
if ($env:TF_INITIAL -and (Test-Path -LiteralPath $env:TF_INITIAL -PathType Container)) { $dlg.InitialDirectory = $env:TF_INITIAL }
if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.FileName) }
$owner.Dispose()
"#;

#[cfg(windows)]
async fn run_picker(
    script: &'static str,
    initial: Option<String>,
) -> Result<Option<String>, String> {
    use std::process::Command;
    let out = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-NonInteractive", "-STA", "-Command", script]);
        if let Some(dir) = initial {
            cmd.env("TF_INITIAL", dir);
        }
        crate::launcher::hidden(&mut cmd)
            .output()
            .map_err(|e| format!("powershell: {e}"))
    })
    .await
    .map_err(|e| e.to_string())??;
    let text = String::from_utf8_lossy(&out.stdout);
    let path = text.trim_matches(|c: char| c == '\u{feff}' || c.is_whitespace());
    Ok((!path.is_empty()).then(|| path.to_string()))
}

/// Современный проводник Windows для выбора папки (Explorer-диалог с деревом слева,
/// адресной строкой и быстрым переходом). Старый FolderBrowserDialog из WinForms убран.
#[cfg(windows)]
fn pick_folder_dialog(initial: Option<&str>) -> Result<Option<String>, String> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, IShellItem, SHCreateItemFromParsingName,
        FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
    };

    struct Com(bool);
    impl Drop for Com {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }
    let com = Com(unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok() });
    unsafe {
        let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("Не удалось открыть диалог выбора папки: {e}"))?;
        let options = dialog
            .GetOptions()
            .map_err(|e| format!("Не удалось прочитать настройки диалога: {e}"))?;
        dialog
            .SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST)
            .map_err(|e| format!("Не удалось настроить диалог выбора папки: {e}"))?;
        let title = HSTRING::from("Выберите папку Layout игры");
        let _ = dialog.SetTitle(&title);
        let ok_label = HSTRING::from("Выбрать папку");
        let _ = dialog.SetOkButtonLabel(&ok_label);
        if let Some(initial) = initial.map(str::trim).filter(|s| !s.is_empty()) {
            let folder = HSTRING::from(initial);
            let item: windows::core::Result<IShellItem> =
                SHCreateItemFromParsingName(PCWSTR(folder.as_ptr()), None);
            if let Ok(item) = item {
                let _ = dialog.SetFolder(&item);
            }
        }
        if let Err(error) = dialog.Show(None) {
            // Отмена пользователем — не ошибка.
            return if error.code().0 as u32 == 0x8007_04C7 {
                Ok(None)
            } else {
                Err(format!("Диалог выбора папки завершился ошибкой: {error}"))
            };
        }
        let item = dialog
            .GetResult()
            .map_err(|e| format!("Не удалось получить выбранную папку: {e}"))?;
        let path = item
            .GetDisplayName(SIGDN_FILESYSPATH)
            .map_err(|e| format!("Не удалось получить путь выбранной папки: {e}"))?;
        let value = path
            .to_string()
            .map_err(|e| format!("Не удалось прочитать путь выбранной папки: {e}"))?;
        CoTaskMemFree(Some(path.0 as *const core::ffi::c_void));
        drop(com);
        Ok(Some(value))
    }
}

/// Проводник: выбор папки Layout. `None` — окно закрыли без выбора.
#[tauri::command]
pub async fn layout_pick_folder(initial: Option<String>) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || pick_folder_dialog(initial.as_deref()))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = initial;
        Err("Выбор папки доступен только в Windows".to_string())
    }
}

/// Что нашлось в выбранной папке Layout: число .ini, соседний systemsettings.ini и образец.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutProbe {
    pub ini_count: usize,
    pub system_settings: Option<String>,
    pub template: Option<String>,
}

fn probe_layout_dir_in(dir: &Path) -> Result<LayoutProbe, String> {
    if !dir.is_dir() {
        return Err(format!("Папка не найдена: {}", dir.display()));
    }
    let mut templates: Vec<(std::time::SystemTime, String)> = Vec::new();
    let mut ini_count = 0usize;
    for entry in std::fs::read_dir(dir)
        .map_err(|e| format!("Не удалось прочитать папку: {e}"))?
        .flatten()
    {
        let path = entry.path();
        if !path.is_file()
            || !path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("ini"))
        {
            continue;
        }
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        if name.eq_ignore_ascii_case("systemsettings.ini") {
            continue;
        }
        ini_count += 1;
        let modified = std::fs::metadata(&path)
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        templates.push((modified, path.display().to_string()));
    }
    templates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let system_settings = dir
        .parent()
        .map(|parent| parent.join("systemsettings.ini"))
        .filter(|path| path.is_file())
        .map(|path| path.display().to_string());
    Ok(LayoutProbe {
        ini_count,
        system_settings,
        template: templates.into_iter().next().map(|(_, path)| path),
    })
}

/// Проверить выбранную папку Layout и подсказать соседний systemsettings.ini и файл-образец.
#[tauri::command]
pub async fn layout_probe_dir(dir: String) -> Result<LayoutProbe, String> {
    tauri::async_runtime::spawn_blocking(move || probe_layout_dir_in(Path::new(dir.trim())))
        .await
        .map_err(|e| e.to_string())?
}

/// Найденные пути Layout по запущенному клиенту игры.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedLayoutPaths {
    pub layout_dir: Option<String>,
    pub system_settings: Option<String>,
    pub source: String,
}

/// Найти папку Layout и systemsettings.ini по запущенному процессу elementclient.
#[tauri::command]
pub async fn layout_detect_paths() -> DetectedLayoutPaths {
    #[cfg(windows)]
    {
        if let Ok(pids) = crate::launcher::running_client_pids() {
            for pid in pids {
                let Some(exe) = crate::launcher::process_image_path(pid) else {
                    continue;
                };
                let mut current = PathBuf::from(exe).parent().map(Path::to_path_buf);
                while let Some(dir) = current {
                    let is_element = dir
                        .file_name()
                        .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("element"));
                    let userdata = if is_element {
                        Some(dir.join("userdata"))
                    } else if dir
                        .file_name()
                        .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("userdata"))
                    {
                        Some(dir.clone())
                    } else {
                        None
                    };
                    if let Some(userdata) = userdata {
                        let layout_dir = userdata.join("Layout");
                        let system_settings = userdata.join("systemsettings.ini");
                        let system_settings = system_settings
                            .is_file()
                            .then(|| system_settings.display().to_string());
                        if layout_dir.is_dir() {
                            return DetectedLayoutPaths {
                                layout_dir: Some(layout_dir.display().to_string()),
                                system_settings,
                                source: "process".to_string(),
                            };
                        }
                    }
                    current = dir.parent().map(Path::to_path_buf);
                }
            }
        }
    }
    DetectedLayoutPaths {
        layout_dir: None,
        system_settings: None,
        source: String::new(),
    }
}

/// Проводник: выбор своего файла layout (`.ini`). `initial` — папка, с которой начать.
#[tauri::command]
pub async fn layout_pick_file(initial: Option<String>) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        run_picker(PICK_FILE_SCRIPT, initial).await
    }
    #[cfg(not(windows))]
    {
        let _ = initial;
        Err("Выбор файла доступен только в Windows".to_string())
    }
}

/// Проводник: выбор `systemsettings.ini` игры (из него берутся RenderWid/RenderHei).
#[tauri::command]
pub async fn layout_pick_systemsettings(initial: Option<String>) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        run_picker(PICK_SYSTEMSETTINGS_SCRIPT, initial).await
    }
    #[cfg(not(windows))]
    {
        let _ = initial;
        Err("Выбор файла доступен только в Windows".to_string())
    }
}

fn opt_path(s: &Option<String>) -> Option<PathBuf> {
    s.as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

/// Что будет заменено в папке. Ничего не меняет.
#[tauri::command]
pub async fn layout_scan(dir: String, template: Option<String>) -> Result<ScanReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        layout_sync::scan(Path::new(dir.trim()), opt_path(&template).as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Копирует образец поверх остальных `.ini` в папке и ставит «только для чтения».
/// Прежние файлы сохраняются в `Документы/Твиноферма/layout_backups/<время>/`.
#[tauri::command]
pub async fn layout_apply(
    app: AppHandle,
    dir: String,
    template: String,
) -> Result<ApplyReport, String> {
    let backups = layout_backup_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        layout_sync::apply(
            Path::new(dir.trim()),
            Path::new(template.trim()),
            Some(&backups),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Создать недостающие `<ID>.ini` для персонажей с известным игровым ID.
#[tauri::command]
pub async fn layout_create_missing(
    dir: String,
    template: String,
    ids: Vec<String>,
    protect: Option<bool>,
) -> Result<layout_sync::CreateMissingReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        layout_sync::create_missing(
            Path::new(dir.trim()),
            Path::new(template.trim()),
            &ids,
            protect.unwrap_or(true),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Снимает «только для чтения» с файлов layout (чтобы игра снова могла сохранять свою раскладку).
#[tauri::command]
pub async fn layout_unlock(dir: String, template: Option<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        layout_sync::unlock(Path::new(dir.trim()), opt_path(&template).as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Прочитать раскладку для визуального редактора.
/// `system_settings` — выбранный пользователем `systemsettings.ini` (RenderWid/RenderHei).
#[tauri::command]
pub async fn layout_read(
    path: String,
    system_settings: Option<String>,
) -> Result<LayoutRead, String> {
    let settings_path = opt_path(&system_settings);
    tauri::async_runtime::spawn_blocking(move || {
        layout_editor::read(Path::new(path.trim()), settings_path.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Сохранить изменения раскладки (только выбранные ключи; файл резервируется).
#[tauri::command]
pub async fn layout_write(
    app: AppHandle,
    path: String,
    changes: Vec<LayoutChange>,
    protect: Option<bool>,
) -> Result<LayoutWriteReport, String> {
    let backups = layout_backup_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        layout_editor::write(Path::new(path.trim()), &changes, protect, Some(&backups))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Размеры окон интерфейса игры для редактора раскладки.
#[tauri::command]
pub async fn layout_ui_sizes() -> Result<serde_json::Value, String> {
    serde_json::from_str(layout_editor::UI_SIZES_JSON)
        .map_err(|e| format!("Не удалось разобрать размеры окон: {e}"))
}

/// Прочитать `systemsettings.ini` игры для отдельного окна настроек.
#[tauri::command]
pub async fn systemsettings_read(
    path: String,
) -> Result<crate::system_settings::SystemSettingsRead, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::system_settings::read(Path::new(path.trim()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Записать изменения в `systemsettings.ini` (с резервной копией в `layout_backups`).
/// После записи файл получает «только для чтения».
#[tauri::command]
pub async fn systemsettings_write(
    app: AppHandle,
    path: String,
    updates: Vec<crate::system_settings::SystemSettingUpdate>,
) -> Result<crate::system_settings::SystemSettingsWriteReport, String> {
    let backups = layout_backup_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::system_settings::write(Path::new(path.trim()), &updates, Some(&backups))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Скопировать текущий `systemsettings.ini` в `layout_backups/systemsettings.ini`.
#[tauri::command]
pub async fn systemsettings_snapshot(app: AppHandle, path: String) -> Result<String, String> {
    let backups = layout_backup_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::system_settings::snapshot(Path::new(path.trim()), &backups)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Список пользовательских пресетов из `Документы\Твиноферма\systemsettings`.
#[tauri::command]
pub async fn systemsettings_presets_list(
    app: AppHandle,
) -> Result<Vec<crate::system_settings::SystemSettingsPreset>, String> {
    let dir = systemsettings_presets_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || crate::system_settings::list_presets(&dir))
        .await
        .map_err(|e| e.to_string())?
}

/// Сохранить пользовательский пресет в `Документы\Твиноферма\systemsettings`.
#[tauri::command]
pub async fn systemsettings_preset_save(
    app: AppHandle,
    name: String,
    entries: Vec<crate::system_settings::SystemSettingEntry>,
) -> Result<crate::system_settings::SystemSettingsPreset, String> {
    let dir = systemsettings_presets_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::system_settings::save_preset(&dir, &name, &entries)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Удалить пользовательский пресет из `Документы\Твиноферма\systemsettings`.
#[tauri::command]
pub async fn systemsettings_preset_delete(app: AppHandle, file_name: String) -> Result<(), String> {
    let dir = systemsettings_presets_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::system_settings::delete_preset(&dir, &file_name)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backups_live_in_documents_tvinoferma() {
        let dir = backup_dir_in(Path::new("C:/Users/Dred/Documents"));
        assert_eq!(
            dir,
            PathBuf::from("C:/Users/Dred/Documents")
                .join("Твиноферма")
                .join("layout_backups")
        );
    }
}
