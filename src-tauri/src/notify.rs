//! Всплывающие уведомления Windows.
//!
//! Зачем своя команда, если есть `tauri-plugin-notification`: плагин на Windows молча пропускает
//! показ, когда приложение не зарегистрировано как источник уведомлений. Установленная версия
//! получает регистрацию от ярлыка установщика, а сборка для разработки (`cargo run`,
//! `npm run tauri dev`) — нет: всплывающее сообщение не появляется и об ошибке ничего не сообщает.
//!
//! Здесь мы сами:
//! 1) записываем идентификатор приложения в `HKCU\Software\Classes\AppUserModelId\<id>` с именем
//!    и значком — после этого Windows считает приложение источником уведомлений;
//! 2) показываем уведомление и возвращаем причину отказа, если показ не удался.
//!
//! Идентификатор соответствует профилю сборки: тестовая и стабильная версии
//! регистрируют разные источники уведомлений. В тесте с общим профилем
//! уведомления отключены, чтобы не менять стабильную регистрацию.

use tauri::Runtime;

/// Идентификатор приложения — совпадает с `identifier` в tauri.conf.json.
pub const APP_ID: &str = crate::profile::APP_ID;

/// Имя приложения в уведомлениях и в поиске Windows.
///
/// В одной строке оба написания: пользователь ищет и «Твиноферма», и «Tvinoferma»,
/// а `DisplayName` в реестре — то, по чему Windows находит приложение в поиске и показывает
/// его в «Параметры → Уведомления».
#[cfg(not(feature = "acceptance"))]
pub const APP_NAME: &str = "Твиноферма (Tvinoferma)";
#[cfg(feature = "acceptance")]
pub const APP_NAME: &str = "Твиноферма — тестовая сборка";

/// Зарегистрировать приложение как источник уведомлений при запуске.
///
/// Раньше регистрация происходила только при отправке первого уведомления: до этого момента
/// приложения не было ни в «Параметры → Уведомления», ни в результатах поиска Windows.
/// Ошибку не показываем — регистрация не критична для работы, а причина видна в диагностике
/// (`tf_notify_check`).
pub fn register_at_startup() {
    #[cfg(windows)]
    if let Err(e) = registered() {
        debug_println!("[NOTIFY] не удалось зарегистрировать приложение в Windows: {e}");
    }
}

/// Проверка готовности уведомлений: возвращает причину, если показывать нельзя.
#[tauri::command]
pub fn tf_notify_check() -> Option<String> {
    #[cfg(windows)]
    {
        match registered() {
            Ok(()) => None,
            Err(e) => Some(format!(
                "Windows не считает приложение источником уведомлений ({e}). Проверьте: Параметры → Система → Уведомления → «Твиноферма» включено, и не включён режим «Не беспокоить»."
            )),
        }
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// Показать системное уведомление. Возвращает ошибку с причиной, если показать не удалось.
#[tauri::command]
pub async fn tf_notify<R: Runtime>(
    app: tauri::AppHandle<R>,
    title: String,
    body: String,
) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;

    #[cfg(windows)]
    if let Err(e) = registered() {
        // Регистрация — условие показа: без неё Windows отбросит уведомление
        return Err(format!(
            "не удалось зарегистрировать приложение в Windows: {e}"
        ));
    }

    app.notification()
        .builder()
        .title(if title.is_empty() {
            APP_NAME.to_string()
        } else {
            title
        })
        .body(body)
        .show()
        .map_err(|e| e.to_string())
}

/// Записать идентификатор приложения и его имя в `HKCU\Software\Classes\AppUserModelId`.
/// Идемпотентно: повторный вызов просто перезаписывает те же значения.
#[cfg(all(windows, not(feature = "acceptance-shared")))]
fn registered() -> Result<(), String> {
    use windows::core::w;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, REG_SZ,
    };

    let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
    let subkey = wide(&format!("Software\\Classes\\AppUserModelId\\{APP_ID}"));
    let mut key = HKEY::default();

    // RegCreateKeyW создаёт ключ вместе с родительскими (Classes, AppUserModelId — есть в любой Windows)
    let status = unsafe {
        RegCreateKeyW(
            HKEY_CURRENT_USER,
            windows::core::PCWSTR(subkey.as_ptr()),
            &mut key,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(format!("RegCreateKeyW: код {}", status.0));
    }

    let set = |key: HKEY, name: windows::core::PCWSTR, value: &str| -> Result<(), String> {
        let data = value
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect::<Vec<u16>>();
        let bytes = unsafe {
            std::slice::from_raw_parts(data.as_ptr() as *const u8, std::mem::size_of_val(&data[..]))
        };
        let status = unsafe { RegSetValueExW(key, name, None, REG_SZ, Some(bytes)) };
        if status != ERROR_SUCCESS {
            return Err(format!("RegSetValueExW: код {}", status.0));
        }
        Ok(())
    };

    // DisplayName — то, что видно в списке уведомлений; IconUri — значок приложения.
    // Пустой значок не записываем: пустое значение в реестре дало бы белый квадрат вместо иконки.
    let icon = icon_uri();
    let result = set(key, w!("DisplayName"), APP_NAME).and_then(|_| {
        if icon.is_empty() {
            Ok(())
        } else {
            set(key, w!("IconUri"), &icon)
        }
    });

    unsafe {
        let _ = RegCloseKey(key);
    }
    result
}

/// Путь к значку приложения: установленная версия или папка рядом с исполняемым файлом.
#[cfg(all(windows, not(feature = "acceptance-shared")))]
fn icon_uri() -> String {
    if let Ok(exe) = tauri::utils::platform::current_exe() {
        if let Some(dir) = exe.parent() {
            // В сборке рядом с exe лежит `tvinoferma.ico`; в dev-запуске иконок нет —
            // тогда лучше оставить поле пустым, чем показать битый значок
            for name in ["tvinoferma.ico", "icon.ico"] {
                let ico = dir.join(name);
                if ico.exists() {
                    return ico.display().to_string();
                }
            }
        }
    }
    String::new()
}

// Do not overwrite the stable notification registration from a test executable.
// Fail explicitly instead of falsely reporting registration or letting the plugin
// change OS notification state on behalf of the shared test build.
#[cfg(all(windows, feature = "acceptance-shared"))]
fn registered() -> Result<(), String> {
    Err("Уведомления отключены в тестовой сборке с общим профилем".into())
}

#[cfg(not(windows))]
fn registered() -> Result<(), String> {
    Ok(())
}
