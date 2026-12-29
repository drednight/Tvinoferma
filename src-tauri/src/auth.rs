//! Проверка авторизации персонажа на pwonline.ru через скрытое окно его профиля.

use crate::parsers::{eval_and_wait, eval_scoped, is_scope_cancelled, navigate_scoped, tf_log};
use crate::windows::{dispose, get_or_create_hidden_window, window_is_open, window_label};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{command, AppHandle, Emitter, Manager, WebviewWindow};

const USERCP_URL: &str = "https://pwonline.ru/usercp.php";
const SCRIPT: &str = include_str!("scripts/check_auth.js");
const VISIBLE_SCRIPT: &str = include_str!("scripts/check_auth_visible.js");
const VISIBLE_PREFIX: &str = "#TF_AUTH_VISIBLE_V1_";
const IDENTITY_SCRIPT: &str = include_str!("scripts/check_account_identity.js");
static IDENTITY_ID: AtomicU64 = AtomicU64::new(1);

fn identity_script(expected_nick: &str, prefix: &str) -> String {
    let expected =
        serde_json::to_string(expected_nick.trim()).unwrap_or_else(|_| "\"\"".to_string());
    let prefix = serde_json::to_string(prefix).unwrap_or_else(|_| "\"\"".to_string());
    IDENTITY_SCRIPT
        .replace("__TF_IDENT_PREFIX__", &prefix)
        .replace("__TF_EXPECTED_NICK__", &expected)
}

/// Сверяет ник, показанный на странице сайта, с ником персонажа.
/// Возвращает только короткий код: `match` | `mismatch` | `unknown`.
pub(crate) async fn check_account_identity(
    window: &WebviewWindow,
    expected_nick: &str,
    scope: &str,
) -> &'static str {
    if expected_nick.trim().is_empty() || is_scope_cancelled(scope) {
        return "unknown";
    }
    let id = IDENTITY_ID.fetch_add(1, Ordering::Relaxed);
    let prefix = format!("#TF_IDENT_{id}_");
    let script = identity_script(expected_nick, &prefix);
    if eval_scoped(window, &script, scope).is_err() {
        return "unknown";
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
    while std::time::Instant::now() < deadline {
        if is_scope_cancelled(scope) {
            return "unknown";
        }
        if let Ok(url) = window.url() {
            if let Some(pos) = url.as_str().find(&prefix) {
                let code: String = url.as_str()[pos + prefix.len()..]
                    .chars()
                    .take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '_')
                    .collect();
                if !code.is_empty() {
                    let _ = window.eval(
                        "try{history.replaceState(null,'',location.pathname+location.search)}catch(_){}",
                    );
                    return match code.as_str() {
                        "match" => "match",
                        "mismatch" => "mismatch",
                        _ => "unknown",
                    };
                }
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    "unknown"
}

fn log_account_match(app: &AppHandle, scope: &str, account_match: Option<&str>) {
    if account_match == Some("mismatch") {
        tf_log(
            app,
            scope,
            "warn",
            "Ник на сайте не совпадает с ником персонажа — проверьте выбранный аккаунт",
        );
    }
}

/// Проверка входа в уже открытом видимом окне без перехода и нажатий.
/// Возвращает `None`, если окно не на странице сайта или состояние не распознано —
/// тогда вызывающий сохраняет прежний пропуск `window_open`.
async fn check_visible_login(
    app: &AppHandle,
    char_id: &str,
    timeout: u64,
    scope: &str,
) -> Option<(String, Option<String>)> {
    let window = app.get_webview_window(&window_label(char_id))?;
    let url = window.url().ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    if host != "pwonline.ru" && !host.ends_with(".pwonline.ru") {
        return None;
    }
    match eval_and_wait(
        &window,
        VISIBLE_SCRIPT,
        VISIBLE_PREFIX,
        timeout.clamp(2, 4),
        scope,
    )
    .await
    {
        Some((None, data)) if data.as_str() == Some("online") => Some(("online".into(), None)),
        Some((Some(err), _)) if err == "not_logged_in" => {
            Some(("offline".into(), Some("not_logged_in".into())))
        }
        _ => None,
    }
}

/// Переход на `usercp.php` в уже открытом окне профиля и чтение статуса входа.
///
/// Вынесено из команды проверки, чтобы автоматический вход мог проверить итоговую
/// сессию в том же скрытом окне, не открывая второй профиль. Возвращает статус,
/// причину и время перехода.
pub(crate) async fn check_window_login(
    window: &WebviewWindow,
    timeout: u64,
    scope: &str,
) -> Result<((String, Option<String>), u64), String> {
    let navigate_ms = navigate_scoped(window, USERCP_URL, scope).await?;
    let (status, reason) = match eval_and_wait(window, SCRIPT, "#TF_AUTH_V2_", timeout, scope).await
    {
        Some((None, data)) if data.as_str() == Some("online") => ("online", None),
        Some((err, _)) => ("offline", Some(err.unwrap_or_else(|| "unknown".into()))),
        None => ("offline", Some("timeout".to_string())),
    };
    Ok(((status.to_string(), reason), navigate_ms))
}

/// Сохраняет свежие cookies сессии в банк кук после подтверждённого входа.
pub(crate) async fn save_session_cookies(
    app: &AppHandle,
    window: &WebviewWindow,
    char_id: &str,
    scope: &str,
) {
    match crate::cookie_bank::save_from_window(app, char_id, window).await {
        Ok(n) => tf_log(
            app,
            scope,
            "info",
            format!("Сессия сохранена в банк кук ({} шт.)", n),
        ),
        Err(e) => tf_log(app, scope, "warn", format!("Банк кук: {}", e)),
    }
}

/// После явного ответа сайта «Вы не авторизованы» (выход или истёкшая сессия)
/// убирает старую сессию из банка кук, чтобы фоновые скрипты не подставляли её снова.
pub(crate) async fn forget_session_cookies(app: &AppHandle, char_id: &str, scope: &str) {
    match crate::cookie_bank::bank_forget(app.clone(), char_id.to_string()).await {
        Ok(()) => tf_log(
            app,
            scope,
            "info",
            "Сессия удалена из банка кук: сайт сообщил об отсутствии входа",
        ),
        Err(_) => tf_log(
            app,
            scope,
            "warn",
            "Не удалось удалить старую сессию из банка кук",
        ),
    }
}

/// Результат: `{ charId, status: "online" | "offline" | "skipped", reason: null | "not_logged_in" | "timeout" | "window_open" | ... }`.
/// Дублируется событием `login-status-result-global`.
#[command]
pub async fn check_login_status_http(
    app: AppHandle,
    char_id: String,
    timeout_seconds: Option<u64>,
    close_after: Option<bool>,
    char_nick: Option<String>,
) -> Result<serde_json::Value, String> {
    let timeout = timeout_seconds.unwrap_or(5).max(2);
    let scope = format!("char:{}", char_id);
    let expected_nick = char_nick
        .as_deref()
        .map(str::trim)
        .filter(|nick| !nick.is_empty());
    // Окно, в котором работает пользователь, не переключаем и не перезагружаем.
    // Если оно уже на сайте, читаем признаки входа с текущей страницы без переходов;
    // если состояние не распознано — прежний пропуск «окно занято».
    if window_is_open(&app, &char_id) {
        if let Some((status, reason)) = check_visible_login(&app, &char_id, timeout, &scope).await {
            let account_match = if status == "online" {
                match (
                    expected_nick,
                    app.get_webview_window(&window_label(&char_id)),
                ) {
                    (Some(nick), Some(window)) => {
                        Some(check_account_identity(&window, nick, &scope).await)
                    }
                    _ => None,
                }
            } else {
                None
            };
            log_account_match(&app, &scope, account_match);
            if status == "online" {
                // Проверка в видимом окне тоже должна обновлять банк кук:
                // иначе фоновые скрипты продолжат брать старую сессию.
                if let Some(window) = app.get_webview_window(&window_label(&char_id)) {
                    save_session_cookies(&app, &window, &char_id, &scope).await;
                }
            } else if status == "offline" && reason.as_deref() == Some("not_logged_in") {
                forget_session_cookies(&app, &char_id, &scope).await;
            }
            let mut payload = serde_json::json!({
                "charId": char_id, "status": status, "reason": reason
            });
            if let Some(account_match) = account_match {
                payload["accountMatch"] = serde_json::Value::String(account_match.into());
            }
            let _ = app.emit("login-status-result-global", payload.clone());
            return Ok(payload);
        }
        tf_log(&app, &scope, "warn", "окно занято, персонаж пропущен");
        let payload = serde_json::json!({
            "charId": char_id, "status": "skipped", "reason": "window_open", "skipped": true
        });
        let _ = app.emit("login-status-result-global", payload.clone());
        return Ok(payload);
    }
    // Замер по этапам: без него «проверка входа идёт 42 секунды» нечем превратить в правку.
    // Каждый этап — отдельная величина, из них складывается всё время проверки.
    let started = std::time::Instant::now();
    let (window, created_here) = get_or_create_hidden_window(&app, &char_id, USERCP_URL).await?;
    let after_window = started.elapsed().as_millis() as u64;
    // Переход возвращает своё время: ждём готовности страницы, а не слепую паузу
    let (mut checked, mut navigate_ms) = match check_window_login(&window, timeout, &scope).await {
        Ok(value) => value,
        Err(error) => {
            dispose(&window, created_here, close_after.unwrap_or(false));
            return Err(error);
        }
    };
    // Если профиль ещё не записал cookies после закрытия окна, пробуем сессию из банка:
    // туда cookies снимаются перед закрытием видимого окна. Если и она не подтвердилась,
    // ниже сработает явный ответ сайта «Вы не авторизованы» и банк очистится.
    if checked.0 != "online"
        && checked.1.as_deref() == Some("not_logged_in")
        && crate::cookie_bank::has_session(&app, &char_id)
        && crate::cookie_bank::restore_into(&app, &char_id, &window)
            .await
            .is_ok()
    {
        if let Ok((retry, retry_navigate)) = check_window_login(&window, timeout, &scope).await {
            let use_retry = retry.0 == "online";
            checked = if use_retry { retry } else { checked };
            navigate_ms = if use_retry {
                retry_navigate
            } else {
                navigate_ms
            };
        }
    }
    let (status, reason) = checked;
    let after_parse = started.elapsed().as_millis() as u64;

    // Вход подтверждён: обновляем сессию в банке кук (сайт мог переиздать куки).
    // Явный выход/истёкшая сессия: старую копию в банке убираем.
    if status == "online" {
        save_session_cookies(&app, &window, &char_id, &scope).await;
    } else if reason.as_deref() == Some("not_logged_in") {
        forget_session_cookies(&app, &char_id, &scope).await;
    }
    let after_cookies = started.elapsed().as_millis() as u64;
    let account_match = if status == "online" {
        match expected_nick {
            Some(nick) => Some(check_account_identity(&window, nick, &scope).await),
            None => None,
        }
    } else {
        None
    };
    log_account_match(&app, &scope, account_match);
    dispose(&window, created_here, close_after.unwrap_or(false));

    // Этапы считаются от начала проверки, но «переход» берём из navigate_clean: там своё
    // реальное время ожидания страницы, а не слепая пауза
    let after_navigate = after_window + navigate_ms;
    let timings = serde_json::json!({
        "totalMs": after_cookies,
        "windowMs": after_window,
        "navigateMs": navigate_ms,
        "parseMs": after_parse.saturating_sub(after_navigate),
        "cookiesMs": after_cookies.saturating_sub(after_parse),
        "windowCreated": created_here,
    });
    // Долгая проверка видна сразу: без этого эта цифра живёт только в консоли
    if after_cookies > 3_000 {
        tf_log(
            &app,
            &scope,
            "warn",
            format!(
                "Проверка заняла {} с (окно {} мс, переход {} мс, разбор {} мс, куки {} мс)",
                after_cookies / 1000,
                timings["windowMs"],
                timings["navigateMs"],
                timings["parseMs"],
                timings["cookiesMs"],
            ),
        );
    }
    debug_println!(
        "[AUTH] {} -> {} ({:?}) {} мс [окно {} / переход {} / разбор {} / куки {}]",
        char_id,
        status,
        reason,
        after_cookies,
        after_window,
        navigate_ms,
        after_parse.saturating_sub(after_navigate),
        after_cookies - after_parse,
    );
    let mut payload = serde_json::json!({
        "charId": char_id, "status": status, "reason": reason, "timings": timings
    });
    if let Some(account_match) = account_match {
        payload["accountMatch"] = serde_json::Value::String(account_match.into());
    }
    let _ = app.emit("login-status-result-global", payload.clone());
    Ok(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_script_embeds_nick_safely_and_only_reads_page() {
        let nick = "Тест \"кавычки\" \\ $(x)";
        let script = identity_script(nick, "#TF_IDENT_7_");
        assert!(script.contains(&serde_json::to_string(nick).unwrap()));
        assert!(script.contains("#TF_IDENT_7_"));
        assert!(!script.contains("__TF_IDENT_PREFIX__"));
        assert!(!script.contains("__TF_EXPECTED_NICK__"));
        assert!(script.contains("auth.nick"));
        assert!(!script.contains("location.href"));
        assert!(!script.contains("fetch("));
        assert!(!script.contains("console."));
    }

    #[test]
    fn identity_script_handles_empty_or_weird_nick_without_raw_interpolation() {
        let script = identity_script("'; alert(1); //", "#TF_IDENT_1_");
        assert!(script.contains("\"'; alert(1); //\""));
        assert!(!script.contains("const expected = ';"));
    }
}
