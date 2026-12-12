//! Учётные данные персонажей (email, пароль, телефон) в хранилище ОС:
//! Windows Credential Manager, macOS Keychain, Secret Service (Linux).
//! При отключённом vault контакты могут оставаться в state.json и его копиях.

use std::collections::HashMap;

const SERVICE: &str = crate::profile::VAULT_SERVICE;
// Не относится к пространству имён contacts:<id>: пробная запись не должна
// перезаписать или удалить контакты персонажа с необычным ID.
const PROBE_USER: &str = "vault-availability-probe";
const WRITE_PROBE_USER: &str = "vault-write-probe";
/// Предел файла диагностики: дальше он переименовывается в `.1`, чтобы не расти бесконечно.
const DIAG_MAX_BYTES: u64 = 256 * 1024;
const DIAG_TAIL_BYTES: usize = 8192;

fn entry(key: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, &user(key)).map_err(|e| e.to_string())
}

/// Имя записи, каким его строит `entry` — нужно и для запасной записи в `vault`.
fn user(key: &str) -> String {
    format!("contacts:{}", key)
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// Ошибка хранилища, которая может пройти сама: Windows ещё не готова к сессии входа.
/// Остальные ошибки (неверный формат, нет прав, слишком длинное имя) повторять бессмысленно.
fn is_transient(error: &keyring::Error) -> bool {
    matches!(error, keyring::Error::NoStorageAccess(_))
}

/// Проверяет хранилище **чтением**, с повторами: на старте Windows бывает ещё не готова
/// сессия входа, и запись падает с `ERROR_NO_SUCH_LOGON_SESSION` (1312), хотя чтение уже работает.
/// Пробную запись здесь не делаем: писать в хранилище на старте опаснее, чем читать.
fn probe_read_with(
    attempts: u32,
    gap: std::time::Duration,
    mut read: impl FnMut() -> Result<(), keyring::Error>,
) -> Result<u32, String> {
    let attempts = attempts.max(1);
    let mut last = String::new();
    for attempt in 0..attempts {
        match read() {
            // NoEntry — хранилище доступно, просто пробной записи ещё нет
            Ok(()) | Err(keyring::Error::NoEntry) => return Ok(attempt + 1),
            Err(e) if is_transient(&e) => {
                last = e.to_string();
                if attempt + 1 < attempts {
                    std::thread::sleep(gap);
                }
            }
            Err(e) => {
                // Постоянная ошибка: повтор не поможет, не тратим время пользователя.
                return Err(format!("permanent: {e}"));
            }
        }
    }
    Err(format!("transient: {last}"))
}

fn diag_path() -> Option<std::path::PathBuf> {
    std::env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .map(|dir| dir.join("com.tvinoferma.desktop").join("vault-diag.log"))
}

/// Дописывает строку с ограничением размера: старый файл уходит в `.1`, а не растёт вечно.
fn append_diag(path: &std::path::Path, line: &str) {
    if let Ok(meta) = std::fs::metadata(path) {
        if meta.len() > DIAG_MAX_BYTES {
            let backup = path.with_extension("log.1");
            let _ = std::fs::remove_file(&backup);
            let _ = std::fs::rename(path, backup);
        }
    }
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut f| {
            use std::io::Write;
            writeln!(f, "{} {}", unix_stamp(), line)
        });
}

fn unix_stamp() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Дописывает строку в `vault-diag.log`: следующее срабатывание будет с доказательством.
fn log_diag(line: &str) {
    let Some(path) = diag_path() else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    append_diag(&path, line);
}

/// Доступно ли хранилище ОС (чтение с повторами; запись проверяется при первом сохранении).
#[tauri::command]
pub async fn secrets_available() -> bool {
    blocking(|| {
        let _guard = super::state::lock_state_io()?;
        let probe = keyring::Entry::new(SERVICE, PROBE_USER).map_err(|e| e.to_string())?;
        let started = std::time::Instant::now();
        match probe_read_with(5, std::time::Duration::from_millis(400), || {
            probe.get_password().map(|_| ())
        }) {
            Ok(attempts) => {
                if attempts > 1 {
                    log_diag(&format!(
                        "vault probe ok after {} attempts ({} ms)",
                        attempts,
                        started.elapsed().as_millis()
                    ));
                }
                Ok(true)
            }
            Err(e) => {
                log_diag(&format!(
                    "vault probe failed after {} ms: {}",
                    started.elapsed().as_millis(),
                    e
                ));
                Ok(false)
            }
        }
    })
    .await
    .unwrap_or(false)
}

/// Диагностика хранилища для кнопки «Скопировать диагностику»: путь и хвост журнала.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultDiagnostics {
    pub log_path: String,
    pub log_tail: String,
    pub log_bytes: u64,
}

#[tauri::command]
pub async fn secrets_diagnostics() -> Result<VaultDiagnostics, String> {
    blocking(|| {
        let Some(path) = diag_path() else {
            return Ok(VaultDiagnostics {
                log_path: String::new(),
                log_tail: String::new(),
                log_bytes: 0,
            });
        };
        let bytes = std::fs::read(&path).unwrap_or_default();
        let tail = bytes
            .get(bytes.len().saturating_sub(DIAG_TAIL_BYTES)..)
            .map(|slice| String::from_utf8_lossy(slice).into_owned())
            .unwrap_or_default();
        Ok(VaultDiagnostics {
            log_path: path.display().to_string(),
            log_tail: tail,
            log_bytes: bytes.len() as u64,
        })
    })
    .await
}

/// Пользовательская проверка **записи**: пишет пробную запись, читает её и удаляет.
/// На старте не вызывается — только по кнопке, когда сессия Windows уже готова.
#[tauri::command]
pub async fn secrets_write_probe() -> Result<(), String> {
    blocking(|| {
        let _guard = super::state::lock_state_io()?;
        let probe = keyring::Entry::new(SERVICE, WRITE_PROBE_USER).map_err(|e| e.to_string())?;
        let value = format!("ok-{}", unix_stamp());
        let result = (|| {
            crate::vault::set_password(&probe, SERVICE, WRITE_PROBE_USER, &value)
                .map_err(|e| e.to_string())?;
            let read = probe.get_password().map_err(|e| e.to_string())?;
            if read != value {
                return Err("Пробная запись прочиталась с другим значением".to_string());
            }
            Ok(())
        })();
        let cleanup = probe.delete_credential();
        if let Err(error) = &result {
            log_diag(&format!("write probe failed: {error}"));
        } else if let Err(error) = cleanup {
            if !matches!(error, keyring::Error::NoEntry) {
                log_diag(&format!("write probe cleanup failed: {error}"));
            }
        }
        result
    })
    .await
}

/// Читает секреты по ключам. Отсутствующие ключи в ответ не попадают.
#[tauri::command]
pub async fn secrets_get_many(keys: Vec<String>) -> Result<HashMap<String, String>, String> {
    blocking(move || {
        let _guard = super::state::lock_state_io()?;
        let mut out = HashMap::new();
        for key in keys {
            match entry(&key)?.get_password() {
                Ok(value) => {
                    out.insert(key, value);
                }
                Err(keyring::Error::NoEntry) => {}
                Err(e) => return Err(format!("{}: {}", key, e)),
            }
        }
        Ok(out)
    })
    .await
}

/// Записывает секреты. Пустое значение удаляет запись.
#[tauri::command]
pub async fn secrets_set_many(items: HashMap<String, String>) -> Result<(), String> {
    blocking(move || {
        let _guard = super::state::lock_state_io()?;
        for (key, value) in items {
            let e = entry(&key)?;
            if value.is_empty() {
                match e.delete_credential() {
                    Ok(()) | Err(keyring::Error::NoEntry) => {}
                    Err(err) => return Err(format!("{}: {}", key, err)),
                }
            } else {
                crate::vault::set_password(&e, SERVICE, &user(&key), &value)
                    .map_err(|err| format!("{}: {}", key, err))?;
            }
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn secrets_delete_many(keys: Vec<String>) -> Result<(), String> {
    blocking(move || {
        let _guard = super::state::lock_state_io()?;
        for key in keys {
            match entry(&key)?.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(e) => return Err(format!("{}: {}", key, e)),
            }
        }
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::{append_diag, is_transient, probe_read_with, user, PROBE_USER, WRITE_PROBE_USER};

    #[test]
    fn availability_probe_is_outside_contact_namespace() {
        assert!(!PROBE_USER.starts_with("contacts:"));
        assert!(!WRITE_PROBE_USER.starts_with("contacts:"));
        assert_ne!(user("__probe__"), PROBE_USER);
        assert_ne!(user(PROBE_USER), PROBE_USER);
    }

    #[test]
    fn absent_probe_entry_means_the_store_is_readable() {
        let attempts = probe_read_with(5, std::time::Duration::ZERO, || {
            Err(keyring::Error::NoEntry)
        });
        assert_eq!(
            attempts,
            Ok(1),
            "NoEntry — это доступное хранилище без записи"
        );
    }

    #[test]
    fn not_ready_logon_session_is_retried() {
        let mut calls = 0;
        let attempts = probe_read_with(5, std::time::Duration::ZERO, || {
            calls += 1;
            if calls < 3 {
                Err(keyring::Error::NoStorageAccess(
                    "Windows ERROR_NO_SUCH_LOGON_SESSION (1312)".into(),
                ))
            } else {
                Ok(())
            }
        });
        assert_eq!(attempts, Ok(3));
        assert_eq!(calls, 3);
    }

    #[test]
    fn permanent_error_is_not_retried() {
        assert!(!is_transient(&keyring::Error::Invalid(
            "name".into(),
            "bad".into()
        )));
        let mut calls = 0;
        let result = probe_read_with(5, std::time::Duration::ZERO, || {
            calls += 1;
            Err(keyring::Error::Invalid("name".into(), "bad".into()))
        });
        assert!(result.is_err());
        assert_eq!(calls, 1, "постоянную ошибку повторять бессмысленно");
    }

    #[test]
    fn unavailable_store_is_reported_after_the_last_attempt() {
        let mut calls = 0;
        let result = probe_read_with(3, std::time::Duration::ZERO, || {
            calls += 1;
            Err(keyring::Error::NoStorageAccess(
                "Windows ERROR_NO_SUCH_LOGON_SESSION (1312)".into(),
            ))
        });
        assert!(result.is_err());
        assert_eq!(calls, 3);
    }

    #[test]
    fn diagnostics_log_rotates_instead_of_growing_forever() {
        let dir = std::env::temp_dir().join(format!("tf-vault-diag-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("vault-diag.log");
        let _ = std::fs::write(&path, vec![b'x'; super::DIAG_MAX_BYTES as usize + 10]);
        append_diag(&path, "new line");
        assert!(path.with_extension("log.1").is_file());
        assert!(std::fs::metadata(&path).unwrap().len() < 100);
        let _ = std::fs::remove_dir_all(dir);
    }
}
