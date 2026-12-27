//! Команды модуля «Layout»: выбор папки и файла, просмотр списка, копирование образца, снятие «только для чтения».
//! Работа с файлами — в `crate::layout_sync`.

use crate::layout_editor::{self, LayoutChange, LayoutRead, LayoutWriteReport};
use crate::layout_sync::{self, ApplyReport, ScanReport};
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
const PICK_FOLDER_SCRIPT: &str = r#"
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = 'Укажите папку Layout'
$dlg.ShowNewFolderButton = $false
if ($env:TF_INITIAL -and (Test-Path -LiteralPath $env:TF_INITIAL -PathType Container)) { $dlg.SelectedPath = $env:TF_INITIAL }
if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }
$owner.Dispose()
"#;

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

/// Проводник: выбор папки Layout. `None` — окно закрыли без выбора.
#[tauri::command]
pub async fn layout_pick_folder(initial: Option<String>) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        run_picker(PICK_FOLDER_SCRIPT, initial).await
    }
    #[cfg(not(windows))]
    {
        let _ = initial;
        Err("Выбор папки доступен только в Windows".to_string())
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
        layout_editor::write(
            Path::new(path.trim()),
            &changes,
            protect,
            Some(&backups),
        )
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
            PathBuf::from("C:/Users/Dred/Documents").join("Твиноферма").join("layout_backups")
        );
    }
}
