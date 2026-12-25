//! Общая инфраструктура парсеров: журнал шагов, ожидание ответа скрипта в hash,
//! обработка «Проверки безопасности» сайта.

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, Url, WebviewWindow};

/// Scope'ы, работу по которым велено прервать (кнопка «стоп»).
///
/// Без этого «стоп» лишь переставал выдавать работу очереди, а уже выполняющийся скрипт
/// продолжал крутиться до своего таймаута — до 12 секунд на персонажа. Теперь цикл ожидания
/// ответа проверяет список на каждом круге (раз в 100 мс) и выходит сразу.
fn cancelled_scopes() -> &'static Mutex<Vec<String>> {
    static LIST: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
    LIST.get_or_init(|| Mutex::new(Vec::new()))
}

/// Пометить scope отменённым до следующего явного запуска. Не вытеснять активную отмену.
pub fn cancel_scope(scope: &str) {
    let scope = scope.trim();
    if scope.is_empty() {
        return;
    }
    if let Ok(mut list) = cancelled_scopes().lock() {
        if !list.iter().any(|s| s == scope) {
            list.push(scope.to_string());
        }
    }
}

/// Снять отметку: та же работа запускается снова и отменять её больше не надо.
pub fn clear_scope(scope: &str) {
    if let Ok(mut list) = cancelled_scopes().lock() {
        list.retain(|s| s != scope);
    }
}

pub fn is_scope_cancelled(scope: &str) -> bool {
    cancelled_scopes()
        .lock()
        .map(|list| list.iter().any(|s| s == scope))
        .unwrap_or(true)
}

/// Windows owned by active parser calls. Guards prevent cancelling a later lease.
fn active_windows() -> &'static Mutex<Vec<(u64, String, WebviewWindow)>> {
    static WINDOWS: OnceLock<Mutex<Vec<(u64, String, WebviewWindow)>>> = OnceLock::new();
    WINDOWS.get_or_init(|| Mutex::new(Vec::new()))
}

pub struct ScopeWindow(u64);
impl Drop for ScopeWindow {
    fn drop(&mut self) {
        active_windows()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|row| row.0 != self.0);
    }
}
fn interrupt_window(window: &WebviewWindow) {
    let _ = window.eval("window.__TF_STOPPED=true; window.__TF_STOP_EPOCH=(window.__TF_STOP_EPOCH||0)+1; window.stop();");
    // Unload timers/fetch/observers in hidden automation documents; never close
    // a user's visible login/game window or remove its saved session.
    if !window.is_visible().unwrap_or(true) {
        let _ = window.destroy();
    }
}
pub fn register_scope_window(window: &WebviewWindow, scope: &str) -> ScopeWindow {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    active_windows()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .push((id, scope.to_string(), window.clone()));
    if is_scope_cancelled(scope) {
        interrupt_window(window);
    }
    ScopeWindow(id)
}
/// Serialize native dispatch with Stop; no new page script after cancellation.
pub fn eval_scoped(window: &WebviewWindow, script: &str, scope: &str) -> Result<(), String> {
    let list = cancelled_scopes().lock().unwrap_or_else(|p| p.into_inner());
    if list.iter().any(|s| s == scope) {
        return Err("cancelled".into());
    }
    window
        .eval(format!("window.__TF_STOPPED=false;\n{}", script))
        .map_err(|_| "script_eval".to_string())
}
pub async fn navigate_scoped(
    window: &WebviewWindow,
    url: &str,
    scope: &str,
) -> Result<u64, String> {
    if is_scope_cancelled(scope) {
        return Err("cancelled".into());
    }
    let _guard = register_scope_window(window, scope);
    navigate_with_scope(window, url, Some(scope)).await
}

/// Прервать работу по scope прямо сейчас (кнопка «стоп»). Останавливается уже
/// выполняющийся скрипт, а не только выдача новой работы.
#[tauri::command]
pub async fn cancel_scope_command(scope: String) -> Result<(), String> {
    cancel_scope(&scope);
    // Keep ownership locked until interruption is dispatched. Otherwise an old
    // guard could disappear after a snapshot and Stop could destroy a new lease.
    let windows = active_windows().lock().unwrap_or_else(|p| p.into_inner());
    for (_, _, window) in windows.iter().filter(|row| row.1 == scope) {
        interrupt_window(window);
    }
    Ok(())
}

/// Снять отметку об отмене: та же работа запускается снова.
#[tauri::command]
pub async fn resume_scope_command(scope: String) -> Result<(), String> {
    clear_scope(&scope);
    Ok(())
}

/// Общий слой скриптов (`window.__TF`): поиск по списку селекторов с запасными вариантами, тексты, регулярные выражения.
const COMMON_JS: &str = include_str!("scripts/common.js");
/// Все селекторы, тексты и регулярные выражения парсеров. Правится здесь, а не в самих скриптах.
const SELECTORS_JSON: &str = include_str!("scripts/selectors.json");
/// Маркер в `common.js`, вместо которого подставляется `selectors.json`.
const SELECTORS_MARKER: &str = "{} /*TF_SELECTORS*/";
/// Файл обновлённых селекторов в папке данных приложения.
const SELECTORS_FILE: &str = "parser-selectors.json";
/// Откуда берётся обновление по кнопке: тот же репозиторий, отдельный файл.
pub const SELECTORS_DEFAULT_URL: &str =
    "https://raw.githubusercontent.com/drednight/Tvinoferma/main/parser-selectors.json";
const SELECTORS_MAX_BYTES: usize = 256 * 1024;

/// Загруженные с GitHub селекторы. `None` — используется встроенная версия.
fn selectors_override() -> &'static Mutex<Option<String>> {
    static OVERRIDE: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    OVERRIDE.get_or_init(|| Mutex::new(None))
}

/// Действующий JSON селекторов: обновлённый файл, если он валиден, иначе встроенный.
fn active_selectors() -> String {
    selectors_override()
        .lock()
        .ok()
        .and_then(|value| value.clone())
        .unwrap_or_else(|| SELECTORS_JSON.to_string())
}

/// Собирает скрипт для выполнения на странице: `common.js` с подставленным `selectors.json` + сам скрипт.
pub fn with_common(script: &str) -> String {
    let common = COMMON_JS.replace(SELECTORS_MARKER, active_selectors().trim());
    format!("{}\n{}", common, script)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorsInfo {
    /// `builtin` — встроенные, `override` — загруженные отдельно
    source: String,
    version: u64,
    bytes: usize,
    /// Когда файл обновлён, мс с 1970; `None` — встроенные
    updated_at: Option<u64>,
    default_url: String,
}

fn selectors_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(crate::commands::data_dir(app)?.join(SELECTORS_FILE))
}

/// Строгая проверка формата: только строки и массивы строк, чтобы обновлённый файл
/// не мог подсунуть произвольную структуру в `common.js`.
fn validate_selectors(json: &str) -> Result<(serde_json::Value, u64), String> {
    if json.len() > SELECTORS_MAX_BYTES {
        return Err("Файл селекторов слишком большой".into());
    }
    let value: serde_json::Value =
        serde_json::from_str(json).map_err(|_| "Селекторы: это не корректный JSON")?;
    let object = value.as_object().ok_or("Селекторы: ожидался JSON-объект")?;
    let version = object
        .get("version")
        .and_then(serde_json::Value::as_u64)
        .ok_or("Селекторы: нет числовой версии")?;
    for key in ["selectors", "texts", "regex"] {
        let map = object
            .get(key)
            .and_then(serde_json::Value::as_object)
            .ok_or_else(|| format!("Селекторы: нет раздела {key}"))?;
        if map.is_empty() {
            return Err(format!("Селекторы: пустой раздел {key}"));
        }
        for (name, item) in map {
            if name.is_empty() || name.len() > 160 || name.starts_with("__") {
                return Err(format!("Селекторы: недопустимое имя {name}"));
            }
            match item {
                serde_json::Value::String(text) => {
                    if text.len() > 4000 {
                        return Err(format!("Селекторы: слишком длинное значение {name}"));
                    }
                }
                serde_json::Value::Array(list) => {
                    if list.len() > 40 {
                        return Err(format!("Селекторы: слишком много вариантов {name}"));
                    }
                    for entry in list {
                        match entry.as_str() {
                            Some(text) if text.len() <= 1000 => {}
                            _ => {
                                return Err(format!("Селекторы: в {name} должен быть массив строк"))
                            }
                        }
                    }
                }
                _ => return Err(format!("Селекторы: недопустимый тип значения {name}")),
            }
        }
    }
    Ok((value, version))
}

fn write_selectors_file(app: &AppHandle, json: &str) -> Result<(), String> {
    let path = selectors_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "Не удалось создать папку данных")?;
    }
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, json).map_err(|_| "Не удалось записать селекторы")?;
    let _ = std::fs::remove_file(&path);
    std::fs::rename(&temp, &path).map_err(|_| "Не удалось заменить селекторы")?;
    Ok(())
}

fn selectors_info(app: &AppHandle) -> Result<SelectorsInfo, String> {
    let path = selectors_path(app)?;
    let active = selectors_override()
        .lock()
        .ok()
        .and_then(|value| value.clone());
    let source = if active.is_some() {
        "override"
    } else {
        "builtin"
    };
    let json = active.unwrap_or_else(|| SELECTORS_JSON.to_string());
    let (_, version) = validate_selectors(&json)?;
    let updated_at = if source == "override" {
        std::fs::metadata(&path)
            .ok()
            .and_then(|meta| meta.modified().ok())
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as u64)
    } else {
        None
    };
    Ok(SelectorsInfo {
        source: source.into(),
        version,
        bytes: json.len(),
        updated_at,
        default_url: SELECTORS_DEFAULT_URL.into(),
    })
}

/// Прочитать сохранённый файл селекторов при старте. Битый или чужой файл просто
/// игнорируется: приложение продолжает работать на встроенной версии.
pub fn load_selectors_override(app: &AppHandle) {
    let Ok(path) = selectors_path(app) else {
        return;
    };
    let Ok(json) = std::fs::read_to_string(path) else {
        return;
    };
    if validate_selectors(&json).is_err() {
        debug_println!("[PARSERS] parser-selectors.json проигнорирован: неверный формат");
        return;
    }
    if let Ok(mut value) = selectors_override().lock() {
        *value = Some(json);
    }
}

#[tauri::command]
pub fn parser_selectors_info(app: AppHandle) -> Result<SelectorsInfo, String> {
    selectors_info(&app)
}

/// Разрешённый источник селекторов: только GitHub по HTTPS.
///
/// Проверяется именно разобранный `host`, а не подстрока в строке: `github.com@evil.tld`,
/// `raw.githubusercontent.com.evil.tld` и обычный `http://` должны отвергаться, даже если
/// адрес выглядит похоже.
fn selectors_source_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw).map_err(|_| "Некорректный адрес селекторов")?;
    if parsed.scheme() != "https"
        || !matches!(
            parsed.host_str(),
            Some("raw.githubusercontent.com") | Some("github.com")
        )
    {
        return Err("Селекторы можно обновлять только с GitHub по HTTPS".into());
    }
    Ok(parsed)
}

/// Версия встроенного файла: обновление не может откатить селекторы ниже неё.
fn builtin_selectors_version() -> Result<u64, String> {
    validate_selectors(SELECTORS_JSON).map(|(_, version)| version)
}

/// Обновление принимается, только если его версия не ниже встроенной.
fn check_selectors_version(candidate: u64, builtin: u64) -> Result<(), String> {
    if candidate < builtin {
        return Err("Версия селекторов ниже встроенной: обновление отменено".into());
    }
    Ok(())
}

/// Обновить селекторы из GitHub. Разрешены только GitHub-адреса; содержимое проверяется
/// по формату, размеру и структуре. Это данные, а не код: в страницу подставляются
/// только строки-селекторы. Версия ниже встроенной не принимается — иначе старый файл
/// мог бы молча откатить рабочие селекторы.
#[tauri::command]
pub async fn parser_selectors_fetch(
    app: AppHandle,
    url: Option<String>,
) -> Result<SelectorsInfo, String> {
    let raw = url.unwrap_or_else(|| SELECTORS_DEFAULT_URL.to_string());
    let parsed = selectors_source_url(&raw)?;
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .user_agent(concat!("Tvinoferma/", env!("CARGO_PKG_VERSION")))
        .tls_backend_rustls()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .referer(false)
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| "Не удалось создать HTTP-клиент")?;
    let response = client
        .get(parsed)
        .send()
        .await
        .map_err(|_| "Не удалось скачать селекторы")?;
    if !response.status().is_success() {
        return Err(format!("GitHub ответил {}", response.status().as_u16()));
    }
    if response.content_length().unwrap_or(0) as usize > SELECTORS_MAX_BYTES {
        return Err("Файл селекторов слишком большой".into());
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|_| "Не удалось прочитать ответ GitHub")?;
    if bytes.len() > SELECTORS_MAX_BYTES {
        return Err("Файл селекторов слишком большой".into());
    }
    let json = String::from_utf8(bytes.to_vec()).map_err(|_| "Селекторы: не UTF-8")?;
    let (_, version) = validate_selectors(&json)?;
    check_selectors_version(version, builtin_selectors_version()?)?;
    write_selectors_file(&app, &json)?;
    if let Ok(mut value) = selectors_override().lock() {
        *value = Some(json);
    }
    selectors_info(&app)
}

/// Вернуть встроенные селекторы и удалить сохранённый файл.
#[tauri::command]
pub fn parser_selectors_reset(app: AppHandle) -> Result<SelectorsInfo, String> {
    if let Ok(path) = selectors_path(&app) {
        let _ = std::fs::remove_file(path);
    }
    if let Ok(mut value) = selectors_override().lock() {
        *value = None;
    }
    selectors_info(&app)
}

/// Область «без журнала»: сообщения в неё не пишутся ни в консоль, ни в журнал задач (например, чтение «Статуса серверов»).
pub const QUIET_SCOPE: &str = "quiet";

/// Шаг для журнала задач в интерфейсе (событие `tf-task-log`, scope = `char:<id>` | `scan` | `detail` | `news`).
pub fn tf_log(app: &AppHandle, scope: &str, level: &str, message: impl Into<String>) {
    if scope == QUIET_SCOPE {
        return;
    }
    let message: String = message.into();
    debug_println!("[{}] {}: {}", scope, level, message);
    let _ = app.emit(
        "tf-task-log",
        serde_json::json!({ "scope": scope, "level": level, "message": message }),
    );
}

/// Метка готовности страницы в hash (пишется через `replaceState`, как и остальные ответы парсеров)
const READY_PREFIX: &str = "#TF_READY_";

/// Дом готов к разбору: в hash после метки лежит `document.readyState`.
///
/// Ждём не `complete`, а `interactive` (DOM разобран). Парсерам нужны текст и элементы,
/// а не картинки и шрифты: страница с двумя десятками ресурсов до `complete` не доходит
/// никогда (особенно страница входа с баннерами), и ждать её бессмысленно.
/// Недорисованные страницы парсер и так узнаёт по `pending`/`challenge` и повторяет скрипт.
fn is_ready(url_str: &str) -> bool {
    match url_str.find(READY_PREFIX) {
        Some(pos) => !url_str[pos + READY_PREFIX.len()..].starts_with("loading"),
        None => false,
    }
}

/// Убирает hash прошлого ответа и переходит на страницу. Возвращает, сколько мс ждали готовности.
///
/// Раньше здесь была слепая пауза `sleep(1500ms)`: она одинаково и для быстрой страницы,
/// и для медленной, поэтому в замерах «переход» всегда был ровно 1.5 с и ничего не говорил.
/// Теперь ждём разбора DOM (`readyState` не `loading`), но не дольше тех же 1.5 с —
/// медленная страница не должна висеть вечно.
pub async fn navigate_clean(window: &WebviewWindow, url: &str) -> Result<u64, String> {
    navigate_with_scope(window, url, None).await
}
async fn navigate_with_scope(
    window: &WebviewWindow,
    url: &str,
    scope: Option<&str>,
) -> Result<u64, String> {
    let started = Instant::now();
    let target = Url::parse(url).map_err(|e| format!("Invalid URL: {}", e))?;
    {
        let list = cancelled_scopes().lock().unwrap_or_else(|p| p.into_inner());
        if scope.is_some_and(|s| list.iter().any(|v| v == s)) {
            return Err("cancelled".into());
        }
        let _ = window.eval("history.replaceState(null, '', location.pathname + location.search);");
        window.navigate(target).map_err(|e| e.to_string())?;
    }
    let deadline = started + Duration::from_millis(1500);
    let probe = format!(
        "try{{history.replaceState(null,'',location.pathname+location.search+'{READY_PREFIX}'+document.readyState)}}catch(e){{}}"
    );
    loop {
        if scope.is_some_and(is_scope_cancelled) {
            return Err("cancelled".into());
        }
        let _ = window.eval(&probe);
        // DOM разобран — читаем; «loading» ждём дальше, но не дольше потолка
        if window.url().map(|u| is_ready(u.as_str())).unwrap_or(false) {
            return Ok(started.elapsed().as_millis() as u64);
        }
        if Instant::now() >= deadline {
            return Ok(started.elapsed().as_millis() as u64);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Читает результат парсера из hash вида `#PREFIX<encodeURIComponent(JSON)>`,
/// где JSON = { "data": ..., "error": string|null }.
pub fn read_hash_payload(
    url_str: &str,
    prefix: &str,
) -> Option<(Option<String>, serde_json::Value)> {
    let pos = url_str.find(prefix)?;
    let encoded = &url_str[pos + prefix.len()..];
    let decoded = urlencoding::decode(encoded).ok()?;
    let value: serde_json::Value = serde_json::from_str(&decoded).ok()?;
    let error = value
        .get("error")
        .and_then(|e| e.as_str())
        .map(|s| s.to_string());
    let data = value
        .get("data")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    Some((error, data))
}

/// Что вернуть, если время вышло, а последним ответом скрипта был «мягкий» (`challenge` / `pending`).
/// Страница при этом отвечала, поэтому это не «сайт не ответил» (`None`):
/// - `challenge` со значением `"page"` — сайт так и не пропустил дальше «Проверки безопасности»;
/// - `pending` со значением `"complete"` — страница полностью загрузилась, но признаков входа
///   или нужного блока в ней нет (возможно, сайт изменил вёрстку).
///
/// Недогруженная страница (значение `"loading"` или его нет) остаётся таймаутом.
pub fn soft_timeout_result(
    error: &str,
    data: &serde_json::Value,
) -> Option<(Option<String>, serde_json::Value)> {
    match error {
        "challenge" if data.as_str() == Some("page") => {
            Some((Some("challenge".to_string()), serde_json::Value::Null))
        }
        "pending" if data.as_str() == Some("complete") => {
            Some((Some("pending".to_string()), serde_json::Value::Null))
        }
        _ => None,
    }
}

/// Выполняет скрипт парсера и ждёт ответ в hash (`#PREFIX<json>`).
/// Пока сайт показывает «Проверку безопасности» (error = "challenge"), страница
/// ещё не дорисована (error = "pending") или перезагружается — повторяет скрипт.
/// Возвращает None по таймауту; если страница всё это время отвечала «мягким» ответом —
/// `Some` с его кодом (см. `soft_timeout_result`).
pub async fn eval_and_wait(
    window: &WebviewWindow,
    script: &str,
    prefix: &str,
    timeout_secs: u64,
    scope: &str,
) -> Option<(Option<String>, serde_json::Value)> {
    let _guard = register_scope_window(window, scope);
    let app = window.app_handle().clone();
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    let mut last_eval: Option<Instant> = None;
    let mut challenge_logged = false;
    let mut last_soft: Option<(String, serde_json::Value)> = None;
    let full_script = with_common(script);
    tf_log(
        &app,
        scope,
        "info",
        format!(
            "Жду загрузки страницы и ответа парсера (до {} с)…",
            timeout_secs
        ),
    );

    while Instant::now() < deadline {
        // «Стоп» нажимают посреди работы: выходим сразу, а не дожидаемся таймаута.
        if is_scope_cancelled(scope) {
            tf_log(&app, scope, "warn", "Остановлено с кнопки «стоп»");
            return None;
        }
        let need_eval = last_eval
            .map(|t| t.elapsed() >= Duration::from_millis(1500))
            .unwrap_or(true);
        if need_eval {
            if eval_scoped(window, &full_script, scope).is_err() {
                return None;
            }
            last_eval = Some(Instant::now());
        }
        // Пауза между опросами url: чем она меньше, тем точнее виден реальный разбор.
        // Раньше здесь было 400 мс, и быстрый ответ парсера читался только на втором-третьем
        // круге — в замерах это выглядело как «разбор 0.4 с» при фактическом 0.05 с.
        tokio::time::sleep(Duration::from_millis(100)).await;

        if is_scope_cancelled(scope) {
            return None;
        }
        let Ok(url) = window.url() else { continue };
        let Some((error, data)) = read_hash_payload(url.as_str(), prefix) else {
            continue;
        };
        match error.as_deref() {
            Some("challenge") => {
                last_soft = Some(("challenge".to_string(), data));
                if !challenge_logged {
                    tf_log(
                        &app,
                        scope,
                        "warn",
                        "Сайт показывает «Проверку безопасности» — жду, пока она пройдёт…",
                    );
                    challenge_logged = true;
                }
            }
            Some("pending") => last_soft = Some(("pending".to_string(), data)),
            _ => return Some((error, data)),
        }
        // Убираем hash, чтобы не прочитать его повторно, и ждём
        let _ = window.eval("history.replaceState(null, '', location.pathname + location.search);");
    }
    if let Some(result) = last_soft
        .as_ref()
        .and_then(|(error, data)| soft_timeout_result(error, data))
    {
        tf_log(
            &app,
            scope,
            "error",
            format!(
                "За {} с получен только промежуточный ответ парсера ({})",
                timeout_secs,
                result.0.as_deref().unwrap_or("?")
            ),
        );
        return Some(result);
    }
    tf_log(
        &app,
        scope,
        "error",
        format!("Страница не ответила за {} с", timeout_secs),
    );
    None
}

#[cfg(test)]
mod tests {
    use super::{
        builtin_selectors_version, check_selectors_version, is_ready, read_hash_payload,
        selectors_source_url, soft_timeout_result, validate_selectors, with_common, SELECTORS_JSON,
        SELECTORS_MARKER,
    };

    const MINIMAL_SELECTORS: &str = r##"{
        "version": 1,
        "selectors": {"a": ["#a"]},
        "texts": {"b": "текст"},
        "regex": {"c": "^x$"}
    }"##;

    #[test]
    fn selectors_validation_rejects_broken_files() {
        assert!(validate_selectors(MINIMAL_SELECTORS).is_ok());
        assert!(validate_selectors("не json").is_err());
        assert!(validate_selectors("[]").is_err());
        assert!(validate_selectors(r#"{"selectors":{},"texts":{},"regex":{}}"#).is_err());
        assert!(
            validate_selectors(r#"{"version":1,"selectors":{},"texts":{},"regex":{}}"#).is_err()
        );
        assert!(validate_selectors(
            r#"{"version":1,"selectors":{"a":1},"texts":{"b":"x"},"regex":{"c":"x"}}"#
        )
        .is_err());
        assert!(validate_selectors(
            r#"{"version":1,"selectors":{"a":["x",2]},"texts":{"b":"x"},"regex":{"c":"x"}}"#
        )
        .is_err());
        assert!(validate_selectors(
            r#"{"version":1,"selectors":{"__x":["a"]},"texts":{"b":"x"},"regex":{"c":"x"}}"#
        )
        .is_err());
        assert!(validate_selectors(&format!("{MINIMAL_SELECTORS} ")).is_ok());
        assert!(validate_selectors(&" ".repeat(super::SELECTORS_MAX_BYTES + 1)).is_err());
    }

    #[test]
    fn selectors_update_accepts_only_github_https() {
        assert!(selectors_source_url(
            "https://raw.githubusercontent.com/drednight/Tvinoferma/main/parser-selectors.json"
        )
        .is_ok());
        assert!(selectors_source_url("https://github.com/drednight/Tvinoferma").is_ok());
        assert!(selectors_source_url("http://raw.githubusercontent.com/a/b").is_err());
        assert!(selectors_source_url("https://raw.githubusercontent.com.evil.tld/a/b").is_err());
        assert!(selectors_source_url("https://github.com@evil.tld/a/b").is_err());
        assert!(selectors_source_url("https://example.com/a/b").is_err());
        assert!(selectors_source_url("не адрес").is_err());
    }

    #[test]
    fn builtin_version_is_positive_and_matches_file() {
        let (_, version) = validate_selectors(SELECTORS_JSON).expect("встроенные селекторы верны");
        assert_eq!(builtin_selectors_version().unwrap(), version);
        assert!(version >= 1);
    }

    #[test]
    fn selectors_update_cannot_roll_back_below_builtin() {
        assert!(check_selectors_version(2, 1).is_ok());
        assert!(check_selectors_version(1, 1).is_ok());
        assert!(check_selectors_version(0, 1).is_err());
    }

    #[test]
    fn ready_state_read_from_hash() {
        // DOM разобран — можно читать. Ждём не картинки: парсерам они не нужны
        assert!(is_ready("https://pwonline.ru/usercp.php#TF_READY_complete"));
        assert!(is_ready(
            "https://pwonline.ru/usercp.php#TF_READY_interactive"
        ));
        // Страница ещё грузится — ждём дальше
        assert!(!is_ready("https://pwonline.ru/usercp.php#TF_READY_loading"));
        // Метки нет вовсе: скрипт не успел записать (или это старый hash другого парсера)
        assert!(!is_ready("https://pwonline.ru/usercp.php"));
        assert!(!is_ready(
            "https://pwonline.ru/usercp.php#TF_AUTH_V2_online"
        ));
    }

    #[test]
    fn reads_payload_from_hash() {
        let url = "https://pwonline.ru/x.php#TF_X_%7B%22data%22%3A5%2C%22error%22%3Anull%7D";
        let (err, data) = read_hash_payload(url, "#TF_X_").unwrap();
        assert!(err.is_none());
        assert_eq!(data, serde_json::json!(5));
    }

    #[test]
    fn reads_error_and_ignores_other_prefix() {
        let url = "https://pwonline.ru/x.php#TF_X_%7B%22data%22%3Anull%2C%22error%22%3A%22challenge%22%7D";
        assert_eq!(
            read_hash_payload(url, "#TF_X_").unwrap().0.as_deref(),
            Some("challenge")
        );
        assert!(read_hash_payload(url, "#TF_Y_").is_none());
    }

    #[test]
    fn soft_timeout_distinguishes_silence_from_wrong_page() {
        use serde_json::json;
        // «Проверка безопасности» не пройдена — это ответ сайта, а не тишина
        assert_eq!(
            soft_timeout_result("challenge", &json!("page")),
            Some((Some("challenge".to_string()), json!(null)))
        );
        assert_eq!(soft_timeout_result("challenge", &json!("loading")), None);
        assert_eq!(soft_timeout_result("challenge", &json!(null)), None);
        // страница загрузилась целиком, но нужных признаков нет
        assert_eq!(
            soft_timeout_result("pending", &json!("complete")),
            Some((Some("pending".to_string()), json!(null)))
        );
        // страница ещё грузилась или скрипт не сообщил состояние — остаётся таймаутом
        assert_eq!(soft_timeout_result("pending", &json!("loading")), None);
        assert_eq!(soft_timeout_result("pending", &json!(null)), None);
        assert_eq!(soft_timeout_result("timeout", &json!("complete")), None);
    }

    #[test]
    fn selectors_json_is_valid() {
        let cfg: serde_json::Value =
            serde_json::from_str(SELECTORS_JSON).expect("selectors.json — не JSON");
        assert!(
            cfg["version"].as_u64().unwrap_or(0) >= 1,
            "нужна версия конфига"
        );
        for section in ["selectors", "texts", "regex"] {
            let map = cfg[section]
                .as_object()
                .unwrap_or_else(|| panic!("нет раздела {section}"));
            for (name, list) in map {
                let list = list
                    .as_array()
                    .unwrap_or_else(|| panic!("{name}: ожидался список"));
                assert!(!list.is_empty(), "{name}: пустой список");
                assert!(
                    list.iter()
                        .all(|v| v.as_str().is_some_and(|s| !s.trim().is_empty())),
                    "{name}: пустое значение"
                );
            }
        }
    }

    #[test]
    fn with_common_embeds_selectors_before_script() {
        let full = with_common("(function(){ /* парсер */ })();");
        assert!(
            full.contains("\"balance.container\""),
            "селекторы не подставлены"
        );
        assert!(!full.contains(SELECTORS_MARKER), "маркер остался в тексте");
        assert!(full.contains("window.__TF = "), "нет общего слоя");
        assert!(
            full.ends_with("(function(){ /* парсер */ })();"),
            "скрипт должен идти после общего слоя"
        );
    }
}
