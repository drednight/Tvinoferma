//! Автоматический вход на сайт по сохранённым почте и паролю персонажа.
//!
//! Команда открывает скрытое окно профиля персонажа, нажимает «Войти» на pwonline.ru,
//! заполняет форму входа VK Play / VK ID / Mail и проходит подтверждение Astrum Play,
//! не создавая пароль и не меняя сохранённые контакты. Почта и пароль остаются только
//! в памяти Rust и в переданном странице скрипте; в журналы, ошибки и результаты IPC
//! они не попадают.

use crate::parsers::{
    eval_scoped, is_scope_cancelled, navigate_scoped, register_scope_window, tf_log,
};
use crate::windows::{
    close_popups_of, dispose, get_or_create_hidden_window, window_is_open, window_label,
};
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, WebviewWindow};

const SITE_HOME: &str = "https://pwonline.ru/";
const LOGIN_URL: &str = "https://account.vkplay.ru/oauth2/?client_id=pw.mail.ru&response_type=code&signup_method=email%2Cphone&signup_social=mailru%2Cvk%2Cg%2Cok%2Ctwitch%2Ctw&show_auth_btn=mailru&lang=ru_RU&gc_id=0.61&redirect_uri=https%3A%2F%2Fpwonline.ru%2Foauth2.php%3Fcontinue%3D%2F";
const AUTH_FLOW_TIMEOUT: Duration = Duration::from_secs(60);
const PAGE_CHANGED_TIMEOUT: Duration = Duration::from_secs(15);
const STEP_INTERVAL: Duration = Duration::from_millis(250);
const EVAL_TIMEOUT: Duration = Duration::from_millis(900);

static EVAL_ID: AtomicU64 = AtomicU64::new(1);

struct Sensitive(String);
impl Drop for Sensitive {
    fn drop(&mut self) {
        unsafe {
            for byte in self.0.as_mut_vec() {
                std::ptr::write_volatile(byte, 0);
            }
        }
    }
}

fn wipe_string(text: &mut String) {
    unsafe {
        for byte in text.as_mut_vec() {
            std::ptr::write_volatile(byte, 0);
        }
    }
}

fn valid_char_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_email(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 254
        && !value.chars().any(char::is_whitespace)
        && matches!(value.split_once('@'), Some((local, domain)) if !local.is_empty() && domain.contains('.') && !domain.starts_with('.'))
}

fn valid_password(value: &str) -> bool {
    !value.is_empty() && value.len() <= 1024 && !value.contains('\0')
}

fn is_pwonline_host(host: &str) -> bool {
    host == "pwonline.ru" || host.ends_with(".pwonline.ru")
}

fn is_auth_host(host: &str) -> bool {
    matches!(
        host,
        "account.vkplay.ru"
            | "account.astrum-play.ru"
            | "id.vk.ru"
            | "id.vk.com"
            | "auth-ac.vkplay.ru"
            | "auth.vkplay.ru"
            | "auth-ac.astrum-play.ru"
            | "auth.astrum-play.ru"
    )
}

fn host_and_path(window: &WebviewWindow) -> Option<(String, String, bool)> {
    let url = window.url().ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    let has_code = url.query_pairs().any(|(key, _)| key == "code");
    Some((host, url.path().to_string(), has_code))
}

fn payload(char_id: &str, status: &str, reason: Option<&str>, skipped: bool) -> serde_json::Value {
    let mut value = serde_json::json!({
        "charId": char_id,
        "status": status,
        "reason": reason,
    });
    if skipped {
        value["skipped"] = serde_json::Value::Bool(true);
    }
    value
}

/// Короткий код ответа страницы пишется в hash под уникальным префиксом,
/// чтобы не путать его с ответами парсеров и не передавать наружу значения полей.
async fn evaluate(window: &WebviewWindow, body: &str, scope: &str) -> Result<String, String> {
    if is_scope_cancelled(scope) {
        return Err("cancelled".into());
    }
    let id = EVAL_ID.fetch_add(1, Ordering::Relaxed);
    let prefix = format!("#TF_AL_{id}_");
    let prefix_literal = serde_json::to_string(&prefix).map_err(|_| "eval_failed".to_string())?;
    let mut script = format!(
        "(() => {{ const report = c => {{ location.hash = {prefix_literal} + c; }}; try {{\n{body}\n}} catch (e) {{ try {{ report('error'); }} catch (_) {{}} }} }})();"
    );
    let sent = eval_scoped(window, &script, scope);
    wipe_string(&mut script);
    sent?;
    let deadline = Instant::now() + EVAL_TIMEOUT;
    while Instant::now() < deadline {
        if is_scope_cancelled(scope) {
            return Err("cancelled".into());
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
                    return Ok(code);
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Err("eval_timeout".into())
}

fn js_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

const HOME_PROBE_BODY: &str = r#"
const body = (document.body && document.body.innerText) || '';
if (document.querySelector('.info__forumname') && /Добро пожаловать/i.test(body)) { report('online'); return; }
if (document.querySelector('.js-login, .login-button')) { report('login'); return; }
if (document.readyState === 'complete' && body.trim().length > 20) { report('other'); return; }
report('loading');
"#;

const HOME_CLICK_BODY: &str = r#"
if (window.__tfAutoAction === 'home_login') { report('skip'); return; }
const el = document.querySelector('.js-login, .login-button');
if (!el) { report('missing'); return; }
window.__tfAutoAction = 'home_login';
el.click();
report('clicked');
"#;

const PAGE_PROBE_BODY: &str = r#"
const host = location.hostname.toLowerCase();
const path = location.pathname;
const body = (document.body && document.body.innerText) || '';
const visible = el => {
  if (!el) return false;
  if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.hidden) return false;
  try {
    const style = getComputedStyle(el);
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
  } catch (_) {}
  return true;
};
const textOf = el => String((el && (el.innerText || el.value)) || '').replace(/\s+/g, ' ').trim();
const buttons = () => [...document.querySelectorAll('button, input[type="submit"], [role="button"]')].filter(visible);
const hasButton = re => buttons().some(el => re.test(textOf(el)));
const hasPassword = [...document.querySelectorAll('input[type="password"]')].some(visible);
const errorRe = /такими данными не существует|неверн[а-яё]*\s+(?:парол|логин|почт)|неправильн[а-яё]*\s+(?:парол|логин|почт)|не удалось войти|аккаунт[а-яё]*\s+не\s+(?:существует|найден)/i;
const captchaRe = /Подтвердите,\s*что\s*вы\s*не\s*робот|Введите код с картинки|Проверка безопасности/i;
const manualRe = /Введите код из|код из SMS|код из письма|Двухфактор|двухэтапн/i;
const captchaEl = [...document.querySelectorAll('iframe[src*="captcha" i], .smart-captcha, [class*="Captcha"]')].some(el => {
  try {
    const r = el.getBoundingClientRect();
    return r.width > 20 && r.height > 20;
  } catch (_) { return false; }
});

if (host === 'account.vkplay.ru' && (path === '/oauth2/login' || path.startsWith('/oauth2/login/'))) {
  if (errorRe.test(body)) { report('bad_credentials'); return; }
  if (hasPassword) { report('password'); return; }
  if (document.querySelector('input[name="login"], input[type="email"]')) { report('login_email'); return; }
  report('other'); return;
}
if (host === 'account.vkplay.ru' && (path === '/oauth2' || path === '/oauth2/' || path.startsWith('/oauth2/'))) {
  if (hasPassword) { report('password'); return; }
  if (manualRe.test(body)) { report('manual'); return; }
  report('confirm');
  return;
}
if (host === 'id.vk.ru' || host === 'id.vk.com') {
  if (captchaRe.test(body) || captchaEl) { report('captcha'); return; }
  if (errorRe.test(body)) { report('bad_credentials'); return; }
  if (hasPassword) { report('password'); return; }
  if (document.querySelector('input#email')) { report('mail_email'); return; }
  if (manualRe.test(body)) { report('manual'); return; }
  report('other'); return;
}
if (host === 'account.astrum-play.ru') {
  if (path === '/oauth2' || path === '/oauth2/' || path.startsWith('/oauth2/')) {
    if (manualRe.test(body)) { report('manual'); return; }
    report('confirm');
    return;
  }
  if (path.startsWith('/signup_terms_accept')) {
    if (hasButton(/^(?:Принять|Принимаю|Согласен|Продолжить|Accept|Agree|Continue)$/i)) {
      report('accept_terms');
      return;
    }
    report('other');
    return;
  }
  if (
    path.startsWith('/app/') ||
    /Привяжите почту|Установка пароля|Напомнить позже|Remind me later/i.test(body)
  ) {
    if (hasButton(/(?:Напомнить позже|Remind me later|Remind later|Позже|Пропустить|Skip|Настроить позже)/i)) {
      report('skip_setup');
      return;
    }
    report('other');
    return;
  }
  report('other'); return;
}
if (host === 'pwonline.ru' || host.endsWith('.pwonline.ru')) { report('portal'); return; }
report('other');
"#;

fn login_email_body(email: &str) -> String {
    format!(
        r#"
const value = {};
const input = document.querySelector('input[name="login"], input[type="email"]');
const submit = document.querySelector('button[type="submit"], input[type="submit"]') ||
  [...document.querySelectorAll('button')].find(b => b && !b.disabled && /^(?:Продолжить|Continue|Войти|Sign in|Log in)$/i.test(String(b.innerText || b.value || '').trim()));
if (!input || !submit) {{ report('wait'); return; }}
if (window.__tfAutoAction === 'login_email_submit') {{ report('skip'); return; }}
if ((input.value || '') !== value) {{
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', {{ bubbles: true }}));
  input.dispatchEvent(new Event('change', {{ bubbles: true }}));
  report('filled');
  return;
}}
if (submit.disabled) {{ report('wait'); return; }}
window.__tfAutoAction = 'login_email_submit';
submit.click();
report('submitted');
"#,
        js_string(email)
    )
}

fn password_body(password: &str) -> String {
    format!(
        r#"
const value = {};
const inputs = [...document.querySelectorAll('input[type="password"]')].filter(i => !i.disabled && !i.hidden);
const input = inputs.find(i => {{
  try {{
    const s = getComputedStyle(i);
    return s.display !== 'none' && s.visibility !== 'hidden';
  }} catch (_) {{ return true; }}
}});
const submit = document.querySelector('button[type="submit"], input[type="submit"]') ||
  [...document.querySelectorAll('button')].find(b => b && !b.disabled && /^(?:Продолжить|Continue|Войти|Sign in|Log in)$/i.test(String(b.innerText || b.value || '').trim()));
if (!input || !submit) {{ report('wait'); return; }}
if (window.__tfAutoAction === 'password_submit') {{ report('skip'); return; }}
if ((input.value || '') !== value) {{
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', {{ bubbles: true }}));
  input.dispatchEvent(new Event('change', {{ bubbles: true }}));
  report('filled');
  return;
}}
if (submit.disabled) {{ report('wait'); return; }}
window.__tfAutoAction = 'password_submit';
submit.click();
report('submitted');
"#,
        js_string(password)
    )
}

fn mail_login_body(email: &str) -> String {
    format!(
        r#"
const value = {};
const at = value.lastIndexOf('@');
const local = at > 0 ? value.slice(0, at) : value;
const suffix = at > 0 ? value.slice(at).toLowerCase() : '';
const input = document.querySelector('input#email');
if (!input) {{ report('wait'); return; }}
const domain = document.querySelector('#domain');
const currentDomain = domain ? String(domain.getAttribute('data-value') || domain.textContent || '').trim().toLowerCase() : '';
const submit = document.querySelector('button[type="submit"], input[type="submit"]') ||
  [...document.querySelectorAll('button')].find(b => b && !b.disabled && /^(?:Войти|Продолжить|Sign in|Log in|Continue)$/i.test(String(b.innerText || b.value || '').trim()));
if ((input.value || '') !== local) {{
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(input, local);
  input.dispatchEvent(new Event('input', {{ bubbles: true }}));
  input.dispatchEvent(new Event('change', {{ bubbles: true }}));
  report('filled');
  return;
}}
if (domain && suffix && currentDomain !== suffix) {{
  const option = [...document.querySelectorAll('.vkuiActionSheetItem__children, [role="option"], [role="menuitem"], [data-value]')]
    .find(el => String(el.getAttribute('data-value') || el.textContent || '').trim().toLowerCase() === suffix);
  if (option) {{
    option.click();
    report('option');
    return;
  }}
  if (window.__tfAutoAction !== 'mail_domain_open') {{
    window.__tfAutoAction = 'mail_domain_open';
    domain.click();
    report('opened');
    return;
  }}
  report('wait');
  return;
}}
if (!submit || submit.disabled) {{ report('wait'); return; }}
if (window.__tfAutoAction === 'mail_submit') {{ report('skip'); return; }}
window.__tfAutoAction = 'mail_submit';
submit.click();
report('submitted');
"#,
        js_string(email)
    )
}

const CONFIRM_BODY: &str = r#"
const visible = el => !!(el && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
const textOf = el => String((el && (el.innerText || el.value)) || '').replace(/\s+/g, ' ').trim();
const buttons = () => [...document.querySelectorAll('button, input[type="submit"], [role="button"]')];
if (window.__tfAutoAction === 'confirm') { report('skip'); return; }
const form = [...document.querySelectorAll('form')].find(candidate =>
  candidate.querySelector('input[name="token"], input[name="user_id"]') &&
  !/сменить|change/i.test(textOf(candidate))
);
const submit = form && form.querySelector('button[type="submit"], input[type="submit"], button');
let chosen = visible(submit) ? submit : null;
if (!chosen) {
  chosen = buttons().find(el => visible(el) && /^(?:Продолжить|Continue|Подтвердить|Confirm)$/i.test(textOf(el))) ||
    buttons().find(el => visible(el) && !/(?:сменить|change|друг|another|выйти|logout|отмен|cancel|назад|back)/i.test(textOf(el)));
}
if (!chosen) { report('wait'); return; }
window.__tfAutoAction = 'confirm';
chosen.click();
report('clicked');
"#;

const SKIP_SETUP_BODY: &str = r#"
const visible = el => !!(el && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
const textOf = el => String((el && (el.innerText || el.value)) || '').replace(/\s+/g, ' ').trim();
const key = 'skip:' + location.pathname;
if (window.__tfAutoAction === key) { report('skip'); return; }
const button = [...document.querySelectorAll('button, input[type="submit"], [role="button"]')].find(el =>
  visible(el) && /(?:Напомнить позже|Remind me later|Remind later|Later|Позже|Пропустить|Skip|Настроить позже)/i.test(textOf(el))
);
if (!button) { report('wait'); return; }
window.__tfAutoAction = key;
button.click();
report('clicked');
"#;

const ACCEPT_TERMS_BODY: &str = r#"
const visible = el => !!(el && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
const textOf = el => String((el && (el.innerText || el.value)) || '').replace(/\s+/g, ' ').trim();
const key = 'accept:' + location.pathname;
if (window.__tfAutoAction === key) { report('skip'); return; }
const button = [...document.querySelectorAll('button, input[type="submit"], [role="button"]')].find(el =>
  visible(el) && /^(?:Принять|Принимаю|Согласен|Продолжить|Accept|Agree|Continue)$/i.test(textOf(el))
);
if (!button) { report('wait'); return; }
window.__tfAutoAction = key;
button.click();
report('clicked');
"#;

async fn drive_auto_login(
    app: &AppHandle,
    main: &WebviewWindow,
    char_id: &str,
    email: &Sensitive,
    password: &Sensitive,
    scope: &str,
) -> Result<(String, Option<String>), String> {
    navigate_scoped(main, SITE_HOME, scope).await?;
    tf_log(app, scope, "info", "Открываю страницу входа на сайт…");

    let base_label = window_label(char_id);
    let popup_prefix = format!("popup-{base_label}-");
    let started = Instant::now();
    let deadline = started + AUTH_FLOW_TIMEOUT;
    let mut clicked_login = false;
    let mut clicked_at: Option<Instant> = None;
    let mut fallback_started = false;
    let mut saw_auth_page = false;
    let mut settled_at: Option<Instant> = None;
    let mut home_unknown_since: Option<Instant> = None;
    let mut page_unknown: Option<(String, Instant)> = None;
    let mut seen_popups: HashSet<String> = HashSet::new();
    let mut popup_guards = Vec::new();
    // _popup_guards keeps scope windows alive until cleanup.

    loop {
        if is_scope_cancelled(scope) {
            return Err("cancelled".into());
        }
        if Instant::now() >= deadline {
            return Ok(("offline".into(), Some("login_timeout".into())));
        }

        let popups: Vec<WebviewWindow> = app
            .webview_windows()
            .into_iter()
            .filter(|(label, _)| label.starts_with(&popup_prefix))
            .map(|(_, window)| window)
            .collect();
        for popup in &popups {
            let label = popup.label().to_string();
            if seen_popups.insert(label) {
                popup_guards.push(register_scope_window(popup, scope));
            }
        }

        if !clicked_login {
            let Some((host, path, _)) = host_and_path(main) else {
                tokio::time::sleep(STEP_INTERVAL).await;
                continue;
            };
            if is_pwonline_host(&host) && (path.is_empty() || path == "/" || path == "/index.php") {
                match evaluate(main, HOME_PROBE_BODY, scope).await {
                    Ok(code) if code == "online" => {
                        return Ok(("verify".into(), None));
                    }
                    Ok(code) if code == "login" => {
                        if evaluate(main, HOME_CLICK_BODY, scope).await? == "clicked" {
                            clicked_login = true;
                            clicked_at = Some(Instant::now());
                            tf_log(app, scope, "info", "Открываю окно входа VK Play / Astrum…");
                        }
                    }
                    Ok(code) if code == "other" => {
                        let since = *home_unknown_since.get_or_insert_with(Instant::now);
                        if since.elapsed() >= PAGE_CHANGED_TIMEOUT {
                            return Ok(("offline".into(), Some("login_page_changed".into())));
                        }
                    }
                    _ => home_unknown_since = None,
                }
            } else {
                navigate_scoped(main, SITE_HOME, scope).await?;
            }
            tokio::time::sleep(STEP_INTERVAL).await;
            continue;
        }

        if !fallback_started && popups.is_empty() {
            if saw_auth_page && clicked_at.is_some_and(|at| at.elapsed() > Duration::from_secs(1)) {
                break;
            }
            if clicked_at.is_some_and(|at| at.elapsed() > Duration::from_secs(5)) {
                fallback_started = true;
                navigate_scoped(main, LOGIN_URL, scope).await?;
                tf_log(
                    app,
                    scope,
                    "info",
                    "Окно входа не открылось, открываю форму напрямую…",
                );
                continue;
            }
            tokio::time::sleep(STEP_INTERVAL).await;
            continue;
        }

        let mut windows_to_drive = popups.clone();
        if fallback_started {
            windows_to_drive.push(main.clone());
        } else if let Some((host, _, _)) = host_and_path(main) {
            if is_auth_host(&host) {
                windows_to_drive.push(main.clone());
            }
        }

        let mut portal_present = false;
        let mut portal_has_code = false;
        for window in &windows_to_drive {
            let Some((host, path, has_code)) = host_and_path(window) else {
                continue;
            };
            if is_pwonline_host(&host) {
                if path == "/oauth2.php" || path == "/" || path.is_empty() || path.starts_with('/')
                {
                    portal_present = true;
                    if has_code {
                        portal_has_code = true;
                    }
                }
                continue;
            }
            if !is_auth_host(&host) {
                continue;
            }
            saw_auth_page = true;
            settled_at = None;
            let label = window.label().to_string();
            let page_key = format!("{label}|{host}|{path}");
            let probe = evaluate(window, PAGE_PROBE_BODY, scope).await?;
            let action_result = match probe.as_str() {
                "bad_credentials" => {
                    return Ok(("offline".into(), Some("bad_credentials".into())));
                }
                "captcha" => return Ok(("offline".into(), Some("login_captcha".into()))),
                "manual" => {
                    return Ok(("offline".into(), Some("login_manual_required".into())));
                }
                "login_email" => {
                    page_unknown = None;
                    let script = Sensitive(login_email_body(&email.0));
                    evaluate(window, &script.0, scope).await?
                }
                "password" => {
                    page_unknown = None;
                    let script = Sensitive(password_body(&password.0));
                    evaluate(window, &script.0, scope).await?
                }
                "mail_email" => {
                    page_unknown = None;
                    let script = Sensitive(mail_login_body(&email.0));
                    evaluate(window, &script.0, scope).await?
                }
                "confirm" => {
                    page_unknown = None;
                    evaluate(window, CONFIRM_BODY, scope).await?
                }
                "skip_setup" => {
                    page_unknown = None;
                    evaluate(window, SKIP_SETUP_BODY, scope).await?
                }
                "accept_terms" => {
                    page_unknown = None;
                    evaluate(window, ACCEPT_TERMS_BODY, scope).await?
                }
                "portal" => continue,
                _ => {
                    let since = match &page_unknown {
                        Some((key, since)) if *key == page_key => *since,
                        _ => {
                            let since = Instant::now();
                            page_unknown = Some((page_key.clone(), since));
                            since
                        }
                    };
                    if since.elapsed() >= PAGE_CHANGED_TIMEOUT {
                        return Ok(("offline".into(), Some("login_page_changed".into())));
                    }
                    tokio::time::sleep(STEP_INTERVAL).await;
                    continue;
                }
            };
            if action_result == "bad_credentials" {
                return Ok(("offline".into(), Some("bad_credentials".into())));
            }
            if action_result == "captcha" {
                return Ok(("offline".into(), Some("login_captcha".into())));
            }
            if action_result == "error" {
                // Страница могла не успеть дорисоваться; повтор на следующем проходе.
                tokio::time::sleep(STEP_INTERVAL).await;
            }
        }

        if portal_present && !portal_has_code {
            let since = *settled_at.get_or_insert_with(Instant::now);
            if since.elapsed() >= Duration::from_millis(1500) {
                break;
            }
        } else if portal_present {
            settled_at = None;
        } else if popups.is_empty()
            && saw_auth_page
            && clicked_at.is_some_and(|at| at.elapsed() > Duration::from_secs(1))
        {
            break;
        }
        tokio::time::sleep(STEP_INTERVAL).await;
    }

    Ok(("verify".into(), None))
}

async fn verify_auto_login(
    app: &AppHandle,
    main: &WebviewWindow,
    char_id: &str,
    scope: &str,
) -> (String, Option<String>) {
    for attempt in 0..2 {
        if is_scope_cancelled(scope) {
            return ("offline".into(), Some("cancelled".into()));
        }
        match crate::auth::check_window_login(main, 12, scope).await {
            Ok(((status, _reason), _)) if status == "online" => {
                crate::auth::save_session_cookies(app, main, char_id, scope).await;
                return ("online".into(), None);
            }
            Ok(((status, reason), _)) => {
                if attempt == 0 {
                    tokio::time::sleep(Duration::from_millis(1500)).await;
                    continue;
                }
                let _ = status;
                let code = if reason.as_deref() == Some("not_logged_in") {
                    "login_not_confirmed".to_string()
                } else {
                    reason.unwrap_or_else(|| "login_not_confirmed".into())
                };
                if code == "login_not_confirmed" {
                    crate::auth::forget_session_cookies(app, char_id, scope).await;
                }
                return ("offline".into(), Some(code));
            }
            Err(error) => {
                if error == "cancelled" {
                    return ("offline".into(), Some("cancelled".into()));
                }
                if attempt == 0 {
                    tokio::time::sleep(Duration::from_millis(800)).await;
                    continue;
                }
                return ("offline".into(), Some("login_timeout".into()));
            }
        }
    }
    ("offline".into(), Some("login_not_confirmed".into()))
}

#[tauri::command]
pub async fn site_auto_login(
    app: AppHandle,
    char_id: String,
    email: String,
    password: String,
) -> Result<serde_json::Value, String> {
    if !valid_char_id(&char_id) {
        return Ok(payload(&char_id, "offline", Some("bad_char"), false));
    }
    let email = Sensitive(email.trim().to_string());
    let password = Sensitive(password);
    if email.0.is_empty() || password.0.is_empty() {
        return Ok(payload(&char_id, "skipped", Some("no_credentials"), true));
    }
    if !valid_email(&email.0) || !valid_password(&password.0) {
        return Ok(payload(&char_id, "offline", Some("login_bad_data"), false));
    }
    let scope = format!("char:{}", char_id);
    if window_is_open(&app, &char_id) {
        return Ok(payload(&char_id, "skipped", Some("window_open"), true));
    }

    let (window, created_here) = match get_or_create_hidden_window(&app, &char_id, SITE_HOME).await
    {
        Ok(value) => value,
        Err(error) if error == crate::windows::ERR_WINDOW_OPEN => {
            return Ok(payload(&char_id, "skipped", Some("window_open"), true));
        }
        Err(_) => {
            return Ok(payload(
                &char_id,
                "offline",
                Some("login_window_failed"),
                false,
            ));
        }
    };
    let _scope_guard = register_scope_window(&window, &scope);

    let result = match drive_auto_login(&app, &window, &char_id, &email, &password, &scope).await {
        Ok((status, _)) if status == "verify" => {
            verify_auto_login(&app, &window, &char_id, &scope).await
        }
        Ok(value) => value,
        Err(error) if error == "cancelled" => ("offline".into(), Some("cancelled".into())),
        Err(_) => ("offline".into(), Some("login_page_failed".into())),
    };

    close_popups_of(&app, &window_label(&char_id));
    dispose(&window, created_here, true);
    let (status, reason) = result;
    Ok(payload(&char_id, &status, reason.as_deref(), false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_ids_and_contact_shape_without_logging_values() {
        assert!(valid_char_id("Alice_2"));
        assert!(!valid_char_id("a/b"));
        assert!(!valid_char_id(""));
        assert!(valid_email("player@example.com"));
        assert!(valid_email("user+tag@bk.ru"));
        assert!(!valid_email("no-at"));
        assert!(!valid_email("a@b"));
        assert!(!valid_email("a b@example.com"));
        assert!(valid_password("secret with spaces"));
        assert!(!valid_password(""));
        assert!(!valid_password("bad\0value"));
    }

    #[test]
    fn payload_reports_only_short_codes() {
        let online = payload("hero", "online", None, false);
        assert_eq!(online["status"], "online");
        assert!(online.get("skipped").is_none());
        let skipped = payload("hero", "skipped", Some("window_open"), true);
        assert_eq!(skipped["skipped"], true);
        assert_eq!(skipped["reason"], "window_open");
        let failed = payload("hero", "offline", Some("bad_credentials"), false);
        assert_eq!(failed["reason"], "bad_credentials");
    }

    #[test]
    fn login_url_stays_on_exact_vkplay_and_pwonline_hosts() {
        let url = tauri::Url::parse(LOGIN_URL).unwrap();
        assert_eq!(url.scheme(), "https");
        assert_eq!(url.host_str(), Some("account.vkplay.ru"));
        assert_eq!(url.path(), "/oauth2/");
        let redirect = url
            .query_pairs()
            .find(|(key, _)| key == "redirect_uri")
            .map(|(_, value)| value.into_owned())
            .unwrap();
        assert!(redirect.starts_with("https://pwonline.ru/oauth2.php?"));
    }

    #[test]
    fn page_probe_covers_only_exact_trusted_login_hosts() {
        assert!(PAGE_PROBE_BODY.contains("account.vkplay.ru"));
        assert!(PAGE_PROBE_BODY.contains("id.vk.ru"));
        assert!(PAGE_PROBE_BODY.contains("account.astrum-play.ru"));
        assert!(PAGE_PROBE_BODY.contains("pwonline.ru"));
        assert!(is_pwonline_host("pwonline.ru"));
        assert!(!is_pwonline_host("pwonline.ru.evil.test"));
        assert!(is_auth_host("account.vkplay.ru"));
        assert!(!is_auth_host("account.vkplay.ru.evil.test"));
    }

    #[test]
    fn generated_scripts_embed_values_safely_as_json_strings() {
        let email = "user+tag@example.com";
        let script = login_email_body(email);
        assert!(script.contains(&js_string(email)));
        let password = "quote\" and \\ slash";
        let script = password_body(password);
        assert!(script.contains(&js_string(password)));
        assert!(!script.contains("location.hash = '#TF_AL_'"));
    }
}
