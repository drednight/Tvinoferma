//! Окна браузера персонажей: видимые (ручной вход) и скрытые (фоновые скрипты).
//! У каждого персонажа свой профиль WebView (`pw-sync-profiles/<id>`), поэтому куки не смешиваются.
//! id персонажа строится из ника (`js/core/ids.js`): только `A-Za-z0-9_-`.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::webview::NewWindowResponse;
use tauri::webview::PageLoadEvent;
use tauri::{
    command, AppHandle, Emitter, Manager, State, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

const POPUP_PATCH: &str = include_str!("scripts/popup_patch.js");
const GC_SITE_LOGIN_ASSIST: &str = include_str!("scripts/gc_site_login_assist.js");
static NEXT_POPUP_ID: AtomicU64 = AtomicU64::new(1);
/// Снимает клиентский лимит сайта «не более 6 предметов» на странице передачи предметов (только видимые окна).
const PROMO_ITEMS_UNLIMITED: &str = include_str!("scripts/promo_items_unlimited.js");
/// Панель «Коллекция» на странице мини-игры (Issue #72, только видимые окна): запуск только по кнопке пользователя.
const COLLECTION_PANEL: &str = include_str!("scripts/collection.js");

/// Настройки видимых окон браузера (из «Настроек» приложения).
pub struct BrowserSettings {
    pub unlimited_items: AtomicBool,
    pub collection_panel: AtomicBool,
    /// Режим наблюдения: служебные окна скриптов показываются на экране (для отладки).
    pub automation_watch: AtomicBool,
}

impl Default for BrowserSettings {
    fn default() -> Self {
        Self {
            unlimited_items: AtomicBool::new(true),
            collection_panel: AtomicBool::new(true),
            automation_watch: AtomicBool::new(false),
        }
    }
}

fn unlimited_items_enabled(app: &AppHandle) -> bool {
    app.try_state::<BrowserSettings>()
        .map(|s| s.unlimited_items.load(Ordering::Relaxed))
        .unwrap_or(true)
}

/// «Снять лимит 6 предметов» в видимых окнах: действует на окна, открытые после изменения.
#[command]
pub fn set_unlimited_items(settings: State<'_, BrowserSettings>, enabled: bool) {
    settings.unlimited_items.store(enabled, Ordering::Relaxed);
}

fn collection_panel_enabled(app: &AppHandle) -> bool {
    app.try_state::<BrowserSettings>()
        .map(|s| s.collection_panel.load(Ordering::Relaxed))
        .unwrap_or(true)
}

/// «Панель Коллекции» в видимых окнах: действует на окна, открытые после изменения.
#[command]
pub fn set_collection_panel(settings: State<'_, BrowserSettings>, enabled: bool) {
    settings.collection_panel.store(enabled, Ordering::Relaxed);
}

/// Окна, которые сейчас показаны только из-за режима наблюдения. Их нельзя
/// считать открытыми пользователем (фоновые задачи должны их переиспользовать).
fn watch_windows() -> &'static Mutex<HashSet<String>> {
    static WINDOWS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    WINDOWS.get_or_init(|| Mutex::new(HashSet::new()))
}

pub fn automation_watch_enabled(app: &AppHandle) -> bool {
    app.try_state::<BrowserSettings>()
        .map(|s| s.automation_watch.load(Ordering::Relaxed))
        .unwrap_or(false)
}

fn is_watch_window(label: &str) -> bool {
    watch_windows()
        .lock()
        .map(|set| set.contains(label))
        .unwrap_or(false)
}

pub fn forget_watch_window(label: &str) {
    if let Ok(mut set) = watch_windows().lock() {
        set.remove(label);
    }
}

/// Показать/скрыть служебное окно по режиму наблюдения. Обычные окна пользователя
/// сюда не попадают: вызывается только для окон автоматизации.
pub fn apply_automation_watch(window: &WebviewWindow) {
    let label = window.label().to_string();
    if automation_watch_enabled(window.app_handle()) {
        if let Ok(mut set) = watch_windows().lock() {
            set.insert(label);
        }
        let _ = window.show();
    } else if let Ok(mut set) = watch_windows().lock() {
        if set.remove(&label) {
            let _ = window.hide();
        }
    }
}

/// Режим наблюдения: служебные окна скриптов показываются на экране, чтобы можно
/// было посмотреть, что именно делает клиент. При выключении ранее показанные
/// окна наблюдения прячутся; обычные видимые окна не трогаем.
#[command]
pub fn set_automation_watch(
    app: AppHandle,
    settings: State<'_, BrowserSettings>,
    enabled: bool,
) {
    settings.automation_watch.store(enabled, Ordering::Relaxed);
    let labels: Vec<String> = watch_windows()
        .lock()
        .map(|set| set.iter().cloned().collect())
        .unwrap_or_default();
    for label in labels {
        if let Some(window) = app.get_webview_window(&label) {
            if enabled {
                let _ = window.show();
            } else {
                let _ = window.hide();
                forget_watch_window(&label);
            }
        } else {
            forget_watch_window(&label);
        }
    }
}

/// Начало hash с отчётами панели «Коллекция». Не «TF_»: иначе `is_stale_page` сочтёт окно служебной страницей.
const COLLECTION_HASH: &str = "#TFCOL1_";

/// Отчёты панели из адреса окна `#TFCOL1_<encodeURIComponent({"data":{"reports":[..]},"error":null})>`.
/// К каждому отчёту добавляется `char` — id персонажа из метки окна. Больше 5 отчётов за раз не берём.
fn collection_reports_from_url(url: &str, char_id: &str) -> Vec<serde_json::Value> {
    let Some((None, data)) = crate::parsers::read_hash_payload(url, COLLECTION_HASH) else {
        return Vec::new();
    };
    let Some(list) = data.get("reports").and_then(|r| r.as_array()) else {
        return Vec::new();
    };
    list.iter()
        .take(5)
        .filter_map(|r| {
            let mut obj = r.as_object()?.clone();
            obj.insert(
                "char".into(),
                serde_json::Value::String(char_id.to_string()),
            );
            Some(serde_json::Value::Object(obj))
        })
        .collect()
}

/// Забирает отчёты панели «Коллекция» из видимых окон персонажей и убирает hash — для окна это «принято».
/// Только читает адрес окон приложения; ничего не открывает и не нажимает на сайте.
#[command]
pub fn take_collection_reports(app: AppHandle) -> Vec<serde_json::Value> {
    let mut out = Vec::new();
    for (label, win) in app.webview_windows() {
        let Some(char_id) = label.strip_prefix("sync-win-") else {
            continue;
        };
        let Ok(url) = win.url() else { continue };
        if !url.fragment().is_some_and(|f| f.starts_with("TFCOL1_")) {
            continue;
        }
        out.extend(collection_reports_from_url(url.as_str(), char_id));
        let _ = win.eval(
            "if (location.hash.indexOf('#TFCOL1_') === 0) history.replaceState(null, '', location.pathname + location.search);",
        );
    }
    out
}

pub fn window_label(key: &str) -> String {
    format!("sync-win-{}", key)
}

/// Открыто ли окно персонажа пользователем.
///
/// Фоновая задача не должна трогать окно, в котором человек работает: она переключает
/// страницу и каждые полторы секунды вбивает скрипт, а это мешает и обрывает «Сохранить
/// страницу». Лучше пропустить персонажа и сказать об этом в журнал (передача предметов,
/// магазин и сундуки караванщика так поступают уже давно).
pub fn window_is_open(app: &AppHandle, char_id: &str) -> bool {
    let label = window_label(char_id);
    app.get_webview_window(&label)
        .map(|w| w.is_visible().unwrap_or(false) && !is_watch_window(&label))
        .unwrap_or(false)
}

fn profiles_root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("pw-sync-profiles"))
}

fn profile_dir(app: &AppHandle, key: &str) -> Result<PathBuf, String> {
    let dir = profiles_root(app)?.join(key);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Failed to create profile dir: {}", e))?;
    Ok(dir)
}

/// Обычные всплывающие ссылки открываются в том же окне, OAuth-попапы сохраняются:
/// VK ID использует `window.opener` для возврата с `oauth2.htm`.
fn guard_popups<'a, M: Manager<tauri::Wry>>(
    builder: WebviewWindowBuilder<'a, tauri::Wry, M>,
    app: &AppHandle,
    label: &str,
    profile_key: &str,
) -> WebviewWindowBuilder<'a, tauri::Wry, M> {
    let unlimited = !label.contains("link-view-") && unlimited_items_enabled(app);
    let collection = !label.contains("link-view-") && collection_panel_enabled(app);
    let app = app.clone();
    let label = label.to_string();
    let profile_key = profile_key.to_string();
    let mut builder = builder.initialization_script(POPUP_PATCH);
    if unlimited {
        builder = builder.initialization_script(PROMO_ITEMS_UNLIMITED);
    }
    if collection {
        builder = builder.initialization_script(COLLECTION_PANEL);
    }
    builder.on_new_window(move |url, features| {
        // В лог попадает только адрес без параметров: в них бывают коды входа
        debug_println!(
            "[WINDOW] {}: запрос нового окна -> {}{}",
            label,
            url.host_str().unwrap_or("?"),
            url.path()
        );
        if is_oauth_popup_url(&url) {
            let popup_label = format!(
                "popup-{}-{}",
                label,
                NEXT_POPUP_ID.fetch_add(1, Ordering::Relaxed)
            );
            let parent_visible = app
                .get_webview_window(&label)
                .map(|w| w.is_visible().unwrap_or(true))
                .unwrap_or(true);
            let data_dir = match profile_dir(&app, &profile_key) {
                Ok(dir) => dir,
                Err(error) => {
                    debug_eprintln!(
                        "[WINDOW] {}: не удалось подготовить OAuth-профиль: {}",
                        label,
                        error
                    );
                    return NewWindowResponse::Deny;
                }
            };
            let mut popup_builder =
                WebviewWindowBuilder::new(&app, &popup_label, WebviewUrl::External(url.clone()))
                    .title("Авторизация")
                    .inner_size(1000.0, 750.0)
                    .window_features(features)
                    .data_directory(data_dir);
            if !parent_visible {
                // Фоновая автоавторизация работает в скрытом окне профиля:
                // окно OAuth тоже не показываем, чтобы не мешать пользователю.
                // focused(false) обязателен: wry иначе вызывает MoveFocus у WebView2
                // и скрытое окно на мгновение забирает фокус у игры.
                popup_builder = popup_builder.visible(false).focused(false);
            }
            popup_builder = guard_popups(popup_builder, &app, &label, &profile_key);

            // Страница возврата OAuth (`oauth2.htm`) отдаёт код родителю через `window.opener`
            // и закрывается сама — но не закрывается, остаётся белое окно. Ждать проверки входа
            // бессмысленно: в живом сценарии её никто не запускает, пользователь просто проходит
            // вход и смотрит на белое окно. Поэтому закрываем окно сами, как только код пришёл
            // в адрес и страница дорисовалась: к моменту `Finished` её скрипты уже отправили код
            // в opener, и сообщение доедет независимо от того, закроем мы окно или нет.
            let callback_seen = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            {
                let flag = callback_seen.clone();
                let nav_app = app.clone();
                let nav_label = popup_label.clone();
                popup_builder = popup_builder.on_navigation(move |url| {
                    if is_oauth_callback(url) {
                        flag.store(true, Ordering::Relaxed);
                        // Страховка: если загрузка не начнётся или не закончится, окно всё равно
                        // закроется — белым висеть бесконечно нельзя.
                        close_window_after(
                            &nav_app,
                            &nav_label,
                            std::time::Duration::from_secs(POPUP_CALLBACK_MAX),
                        );
                    }
                    true // навигацию разрешаем всегда
                });
            }
            {
                let flag = callback_seen.clone();
                popup_builder = popup_builder.on_page_load(move |win, payload| {
                    if payload.event() == PageLoadEvent::Finished && flag.load(Ordering::Relaxed) {
                        // Небольшая пауза: закрывать прямо в обработчике загрузки нельзя.
                        let app = win.app_handle().clone();
                        let label = win.label().to_string();
                        close_window_after(&app, &label, std::time::Duration::from_millis(300));
                    }
                });
            }
            // Попап принадлежит окну персонажа: Windows держит принадлежащее окно НАД владельцем
            // в z-порядке всегда. Раньше поверх держали «всегда сверху» и снимали через
            // POPUP_TOP_FOR — но триггером ухода попапа был не ход времени, а клик в окне
            // персонажа (там помощник входа, оттуда и копируют почту с паролем). Клик поднимал
            // родителя над попапом, и «Авторизация» уходила на второй план ровно тогда, когда
            // она была нужна. Теперь z-порядок держит Windows, а не наш таймер.
            // owner_raw, а не owner: owner() съедает builder и возвращает Result — при ошибке
            // пришлось бы собирать окно заново. owner_raw возвращает builder как есть.
            match app.get_webview_window(&label).map(|p| p.hwnd()).transpose() {
                Ok(Some(owner)) => popup_builder = popup_builder.owner_raw(owner),
                Ok(None) => debug_eprintln!(
                    "[WINDOW] {}: у окна нет HWND, попап создан без владельца",
                    label
                ),
                Err(error) => {
                    // Окно-владелец недоступно — создаём обычное окно, подъём останется на
                    // raise_above_parent. Лучше окно ненадолго снизу, чем никакого.
                    debug_eprintln!(
                        "[WINDOW] {}: не удалось сделать попап принадлежащим родителю: {}",
                        label,
                        error
                    );
                }
            }
            return match popup_builder.build() {
                Ok(window) => {
                    // Окно авторизации создаётся из обработчика нового окна, поэтому Windows
                    // оставляет на переднем плане родительское окно, а попап уходит за него —
                    // пользователь его не видит и не понимает, что нужно ввести пароль.
                    // Поэтому показываем попап по центру родителя и отдаём ему фокус.
                    if parent_visible {
                        raise_above_parent(&app, &window, &label);
                    }
                    NewWindowResponse::Create { window }
                }
                Err(error) => {
                    debug_eprintln!(
                        "[WINDOW] {}: не удалось открыть OAuth-окно: {}",
                        label,
                        error
                    );
                    NewWindowResponse::Deny
                }
            };
        }
        if matches!(url.scheme(), "http" | "https") {
            if let Some(win) = app.get_webview_window(&label) {
                tauri::async_runtime::spawn(async move {
                    let _ = win.navigate(url);
                });
            }
        }
        NewWindowResponse::Deny
    })
}

fn is_oauth_popup_url(url: &Url) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let host = url.host_str().unwrap_or_default();
    [
        "vk.com",
        "vk.ru",
        "vkplay.ru",
        "astrum-play.ru",
        "pwonline.ru",
    ]
    .iter()
    .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
}

/// Страница возврата OAuth: адрес содержит код или токен И лежит на странице `oauth2`.
///
/// Это момент, когда вход фактически состоялся. Страница отдаёт код родительскому окну
/// через `window.opener`, но сама закрывается не всегда — остаётся белое окно. Раньше мы
/// ждали проверки входа, а её в этом сценарии никто не запускал: пользователь просто прошёл
/// вход и увидел белое окно. Закрывать надо по факту прихода кода, а не по чужой проверке.
///
/// Условие намеренно строгое — три проверки, а не одна:
/// - параметр должен называться ровно `code` или `access_token` (подстрока `code=` поймала бы
///   и `zipcode=`, и любой другой параметр с этим куском в имени);
/// - хост должен быть из списка OAuth (иначе `code=` на стороннем сайте закрыл бы окно);
/// - путь должен быть страницей `oauth2` — на сайте `pwonline.ru` хост доверенный, и один
///   только `code=` закрывал бы окно посреди входа.
///
/// Если провайдер поменяет путь, окно останется белым (старая проверка входа подстрахует) —
/// это лучше, чем закрыть окно в середине входа и сломать его вовсе.
fn is_oauth_callback(url: &Url) -> bool {
    let key_is_token = |key: &str| key == "code" || key == "access_token";
    let has_token = url.query_pairs().any(|(k, _)| key_is_token(&k))
        || url
            .fragment()
            .map(|f| {
                f.split('&')
                    .any(|p| key_is_token(p.split('=').next().unwrap_or("")))
            })
            .unwrap_or(false);
    has_token && is_oauth_popup_url(url) && url.path().contains("oauth2")
}

/// Закрыть окно через `delay`. Отдельный поток: вызывается из обработчиков вебвью, где
/// закрывать окно сразу рискованно. Если окно уже закрыли — просто ничего не делаем.
fn close_window_after(app: &AppHandle, label: &str, delay: std::time::Duration) {
    let app = app.clone();
    let label = label.to_string();
    std::thread::spawn(move || {
        std::thread::sleep(delay);
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.close();
        }
    });
}

/// Окно осталось на служебной странице прошлой задачи (`#TF_...`) или не на сайте.
fn is_stale_page(win: &WebviewWindow) -> bool {
    match win.url() {
        Ok(u) => {
            !matches!(u.scheme(), "http" | "https")
                || u.fragment().is_some_and(|f| f.starts_with("TF_"))
        }
        Err(_) => false,
    }
}

fn center_window(app: &AppHandle, win: &WebviewWindow) -> Result<(), String> {
    let (anchor_position, anchor_size) = if let Some(main) = app.get_webview_window("main") {
        (
            main.inner_position().map_err(|e| e.to_string())?,
            main.inner_size().map_err(|e| e.to_string())?,
        )
    } else if let Some(monitor) = app.primary_monitor().map_err(|e| e.to_string())? {
        (*monitor.position(), *monitor.size())
    } else {
        return Err("No application window or monitor available for centering".into());
    };
    let window_size = win.outer_size().map_err(|e| e.to_string())?;
    let position = centered_position(anchor_position, anchor_size, window_size);
    win.set_position(position).map_err(|e| e.to_string())
}

fn centered_position(
    anchor_position: tauri::PhysicalPosition<i32>,
    anchor_size: tauri::PhysicalSize<u32>,
    window_size: tauri::PhysicalSize<u32>,
) -> tauri::PhysicalPosition<i32> {
    tauri::PhysicalPosition::new(
        anchor_position.x + (anchor_size.width as i32 - window_size.width as i32) / 2,
        anchor_position.y + (anchor_size.height as i32 - window_size.height as i32) / 2,
    )
}

/// Сколько окно авторизации остаётся «поверх всего», мс.
const POPUP_TOP_FOR: std::time::Duration = std::time::Duration::from_secs(3);
/// Страховка для окна возврата OAuth: если страница с кодом не дорисовалась, закрываем окно
/// через столько секунд. Белое окно, которое не закрывается никогда, хуже закрытого с задержкой.
const POPUP_CALLBACK_MAX: u64 = 15;

/// Поднимает окно поверх родительского и отдаёт ему фокус.
///
/// Зачем: окно авторизации (OAuth) создаётся из обработчика «страница открыла новое окно».
/// Windows при этом оставляет на переднем плане родительское окно, и попап оказывается под ним —
/// пользователь не видит окно входа (жалобы пользователей). Здесь окно показывается,
/// ставится по центру родителя и забирает фокус.
///
/// Постоянный «всегда сверху» не ставим: из-за него нельзя было бы уйти в окно игры поверх
/// этого окна. Флаг держится `POPUP_TOP_FOR` только для показа, затем снимается — дальше
/// порядок держит связь «владелец → окно» (см. `owner` в `guard_popups`): Windows всегда
/// держит принадлежащее окно над владельцем, поэтому клик в окне персонажа больше не
/// прячет «Авторизацию».
fn raise_above_parent(app: &AppHandle, popup: &WebviewWindow, parent_label: &str) {
    let _ = popup.show();
    // Сайт может прислать в `window.open` свои координаты — показываем окно по центру родителя
    if let Some(parent) = app.get_webview_window(parent_label) {
        if let (Ok(pos), Ok(size)) = (parent.inner_position(), parent.inner_size()) {
            if let Ok(own) = popup.outer_size() {
                let _ = popup.set_position(centered_position(pos, size, own));
            }
        }
    }
    let _ = popup.set_always_on_top(true);
    let _ = popup.set_focus();

    let handle = app.clone();
    let label = popup.label().to_string();
    std::thread::spawn(move || {
        std::thread::sleep(POPUP_TOP_FOR);
        // Окно могли закрыть раньше — тогда снимать флаг уже не у чего
        if let Some(win) = handle.get_webview_window(&label) {
            let _ = win.set_always_on_top(false);
        }
    });
}

fn parse_link_url(url: &str) -> Result<Url, String> {
    let parsed = Url::parse(url).map_err(|_| "Некорректная ссылка".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || matches!(
            parsed.host_str(),
            Some("tauri.localhost" | "asset.localhost")
        )
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("Разрешены только веб-ссылки без встроенных учётных данных".into());
    }
    Ok(parsed)
}

fn link_browser_profile(char_id: Option<String>) -> Result<(String, String), String> {
    match char_id.filter(|id| !id.is_empty()) {
        Some(id) => {
            if id.len() > 128
                || id == "__link_guest__"
                || !id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                return Err("Некорректный профиль персонажа".into());
            }
            let label = format!("link-view-character-{}", id);
            Ok((id, label))
        }
        None => Ok((
            "__link_guest__".to_string(),
            "link-view-anonymous".to_string(),
        )),
    }
}

/// Ordinary web links use a separate window, never the automation mailbox/window.
/// No selection uses an independent persistent profile; explicit selection shares
/// the character's site cookies, not passwords or injected login helpers.
#[command]
pub async fn open_link_browser(
    app: AppHandle,
    url: String,
    char_id: Option<String>,
    char_nick: Option<String>,
) -> Result<String, String> {
    open_link_browser_inner(app, url, char_id, char_nick).await
}

async fn open_link_browser_inner(
    app: AppHandle,
    url: String,
    char_id: Option<String>,
    char_nick: Option<String>,
) -> Result<String, String> {
    let parsed = parse_link_url(&url)?;
    let (key, label) = link_browser_profile(char_id)?;
    let title = format!(
        "Браузер — {}",
        char_nick.as_deref().unwrap_or("без персонажа")
    );
    if let Some(win) = app.get_webview_window(&label) {
        win.set_title(&title).map_err(|e| e.to_string())?;
        win.navigate(parsed).map_err(|e| e.to_string())?;
        win.show().map_err(|e| e.to_string())?;
        win.set_focus().map_err(|e| e.to_string())?;
        return Ok(label);
    }
    let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(parsed))
        .title(title)
        .inner_size(1200.0, 800.0)
        .resizable(true)
        .data_directory(profile_dir(&app, &key)?)
        .initialization_script(include_str!("scripts/link_browser.js"))
        .on_navigation(|url| parse_link_url(url.as_str()).is_ok());
    let win = guard_popups(builder, &app, &label, &key)
        .build()
        .map_err(|e| e.to_string())?;
    center_window(&app, &win)?;
    Ok(label)
}

/// GameCenter → сайт: открыть свежую одноразовую ссылку в профиле персонажа и
/// провести подтверждение сохранённого аккаунта до возврата на pwonline.ru.
/// `hidden = true` используется автовходом: окно не показывается, а после подтверждения
/// cookies снимаются в банк и окно закрывается.
pub(crate) async fn open_gamecenter_site_login(
    app: AppHandle,
    url: String,
    char_id: Option<String>,
    char_nick: Option<String>,
    request_id: String,
    hidden: bool,
) -> Result<String, String> {
    let scope = char_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| format!("char:{id}"));
    if hidden {
        let (key, _) = link_browser_profile(char_id)?;
        let label = format!("gc-site-login-{}", key);
        if let Some(old) = app.get_webview_window(&label) {
            let _ = old.destroy();
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
        let parsed = parse_link_url(&url)?;
        let title = format!(
            "Авторизация GameCenter — {}",
            char_nick.as_deref().unwrap_or(&key)
        );
        let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(parsed))
            .title(title)
            .inner_size(1000.0, 750.0)
            .resizable(false)
            .visible(false)
            // Скрытое окно не должно активироваться при создании (wry делает MoveFocus).
            .focused(false)
            .data_directory(profile_dir(&app, &key)?)
            .on_navigation(|url| parse_link_url(url.as_str()).is_ok());
        let _ = guard_popups(builder, &app, &label, &key)
            .build()
            .map_err(|e| e.to_string())?;
        start_gc_site_login_assist(app, label.clone(), request_id, Some(key), scope);
        return Ok(label);
    }
    let label = open_link_browser_inner(app.clone(), url, char_id, char_nick).await?;
    start_gc_site_login_assist(app, label.clone(), request_id, None, scope);
    Ok(label)
}

fn is_gc_login_page_host(host: &str) -> bool {
    matches!(
        host,
        "auth-ac.vkplay.ru"
            | "auth.vkplay.ru"
            | "account.vkplay.ru"
            | "pw.vkplay.ru"
            | "account.astrum-play.ru"
            | "auth-ac.astrum-play.ru"
            | "auth.astrum-play.ru"
    )
}

fn start_gc_site_login_assist(
    app: AppHandle,
    label: String,
    request_id: String,
    hidden_key: Option<String>,
    scope: Option<String>,
) {
    tauri::async_runtime::spawn(async move {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(45);
        let mut saw_login_page = false;
        let mut settled_at: Option<std::time::Instant> = None;
        let mut logged_login = false;
        let mut logged_portal = false;
        let mut completed = false;
        while std::time::Instant::now() < deadline {
            let Some(window) = app.get_webview_window(&label) else {
                break;
            };
            let url = window.url().ok();
            let host = url
                .as_ref()
                .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
                .unwrap_or_default();
            if is_gc_login_page_host(&host) {
                if !logged_login {
                    logged_login = true;
                    if let Some(scope) = &scope {
                        crate::parsers::tf_log(
                            &app,
                            scope,
                            "info",
                            "GameCenter: подтверждаю вход VK Play/Astrum…",
                        );
                    }
                }
                saw_login_page = true;
                settled_at = None;
            } else if saw_login_page && (host == "pwonline.ru" || host.ends_with(".pwonline.ru")) {
                if !logged_portal {
                    logged_portal = true;
                    if let Some(scope) = &scope {
                        crate::parsers::tf_log(
                            &app,
                            scope,
                            "info",
                            "GameCenter: сайт вернулся после входа, жду применения сессии…",
                        );
                    }
                }
                // Сначала pwonline.ru может прийти с `?code=...` и обменять его на сессию;
                // дождёмся URL без кода и короткой паузы, чтобы cookies уже применились.
                let has_code = url
                    .as_ref()
                    .is_some_and(|url| url.query_pairs().any(|(key, _)| key.as_ref() == "code"));
                if !has_code {
                    let since = *settled_at.get_or_insert_with(std::time::Instant::now);
                    if since.elapsed() >= std::time::Duration::from_millis(1500) {
                        completed = true;
                        break;
                    }
                }
            } else if saw_login_page {
                settled_at = None;
            }
            let _ = window.eval(GC_SITE_LOGIN_ASSIST);
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        }
        if hidden_key.is_some() && !completed {
            if let Some(scope) = &scope {
                crate::parsers::tf_log(
                    &app,
                    scope,
                    "warn",
                    "Вход через GameCenter не завершился за отведённое время",
                );
            }
        }
        if let Some(key) = hidden_key {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_secs(3),
                    crate::cookie_bank::capture_for_close(&app, &key, &window),
                )
                .await;
                let _ = window.destroy();
            }
            // Дать WebView освободить профиль перед проверкой входа в том же профиле.
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        }
        let _ = app.emit_to("main", "gc-site-login-page-done", &request_id);
    });
}

/// Открывает ВИДИМОЕ окно браузера (для ручного входа/действия)
#[command]
pub async fn open_sync_window(
    app: AppHandle,
    char_id: String,
    url: String,
    char_nick: Option<String>,
    panel_script: Option<String>,
) -> Result<String, String> {
    let label = window_label(&char_id);
    let title = format!("PW Sync: {}", char_nick.as_deref().unwrap_or(&char_id));

    let parsed_url = Url::parse(&url).map_err(|e| format!("Invalid URL: {}", e))?;

    if let Some(win) = app.get_webview_window(&label) {
        // Окно открыто пользователем: с этого момента это его ручное окно,
        // режим наблюдения больше не должен считать его служебным/скрывать.
        forget_watch_window(&label);
        win.show().map_err(|e| e.to_string())?;
        win.set_focus().map_err(|e| e.to_string())?;
        let _ = win.set_title(&title);
        // Окно могло остаться от фоновой задачи: на служебной странице и без панели.
        // Открываем сайт заново, иначе пользователь видит пустую страницу вместо входа.
        let stale = is_stale_page(&win);
        if stale {
            win.navigate(parsed_url).map_err(|e| e.to_string())?;
            tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
        }
        // Панель «Помощник входа»: в уже открытом окне она живёт до следующего перехода
        let _ = win.eval(POPUP_PATCH);
        if unlimited_items_enabled(&app) {
            let _ = win.eval(PROMO_ITEMS_UNLIMITED);
        }
        if collection_panel_enabled(&app) {
            let _ = win.eval(COLLECTION_PANEL);
        }
        if let Some(script) = panel_script.as_deref() {
            let _ = win.eval(script);
        }
        return Ok(label);
    }

    let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(parsed_url))
        .title(title)
        .inner_size(1200.0, 800.0)
        .resizable(true)
        .data_directory(profile_dir(&app, &char_id)?);
    let mut builder = guard_popups(builder, &app, &label, &char_id);
    // Панель «Помощник входа» рисуется скриптом поверх страницы и переживает переходы
    if let Some(script) = panel_script.as_deref() {
        builder = builder.initialization_script(script);
    }
    let win = builder.build().map_err(|e| e.to_string())?;
    if let Err(error) = center_window(&app, &win) {
        let _ = win.destroy();
        return Err(error);
    }
    Ok(label)
}

/// Закрывает все окна-всплывашки окна `base_label` (OAuth-попапы авторизации).
///
/// Вызывается и явной командой, и при закрытии самого окна персонажа: иначе попап остаётся
/// жить отдельно, а в нём `window.opener` уже не работает — страница возврата виснет белой.
pub fn close_popups_of(app: &AppHandle, base_label: &str) {
    let popup_prefix = format!("popup-{}", base_label);
    for (_, window) in app.webview_windows() {
        if window.label().starts_with(&popup_prefix) {
            let _ = window.close();
        }
    }
}

/// Закрывает окно браузера по ID персонажа (вместе с его попапами)
#[command]
pub async fn close_sync_window(app: AppHandle, char_id: String) -> Result<(), String> {
    let base_label = window_label(&char_id);
    close_popups_of(&app, &base_label);
    if let Some(win) = app.get_webview_window(&base_label) {
        win.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Закрывает только окна авторизации персонажа, не трогая основное окно.
///
/// Нужно, когда вход уже подтверждён, а окно OAuth осталось висеть: после успешной авторизации
/// страница возврата отдаёт результат в `window.opener`, но само окно закрывается не всегда
/// (например, если родительское окно перезагрузилось) — и пользователь видит белую страницу.
/// Закрываем такое окно сразу, как только вход подтвердился. Возвращает, сколько окон закрыто.
#[command]
pub fn close_auth_popups(app: AppHandle, char_id: String) -> usize {
    let base_label = window_label(&char_id);
    let prefix = format!("popup-{}", base_label);
    let mut closed = 0;
    for (_, window) in app.webview_windows() {
        if window.label().starts_with(&prefix) && window.close().is_ok() {
            closed += 1;
        }
    }
    closed
}

/// Переименовывает профили браузера после смены id персонажа (`{ старый: новый }`),
/// чтобы не терялся вход на сайт. Возвращает старые id, которые перенести не удалось
/// (окно персонажа открыто или папка с новым именем уже есть).
#[command]
pub fn rename_char_profiles(
    app: AppHandle,
    remap: HashMap<String, String>,
) -> Result<Vec<String>, String> {
    let root = profiles_root(&app)?;
    let mut failed = Vec::new();
    for (old_id, new_id) in remap {
        if old_id == new_id || !is_safe_key(&old_id) || !is_safe_key(&new_id) {
            continue;
        }
        // Сессия в банке кук привязана к id: переносим вместе с профилем
        crate::cookie_bank::rename(&app, &old_id, &new_id);
        if app.get_webview_window(&window_label(&old_id)).is_some() {
            failed.push(old_id);
            continue;
        }
        let from = root.join(&old_id);
        if !from.exists() {
            continue;
        }
        let to = root.join(&new_id);
        // Смена только регистра (bob → Bob): на Windows `to.exists()` уже true, переименовываем напрямую
        let case_only = old_id.eq_ignore_ascii_case(&new_id);
        if (to.exists() && !case_only) || std::fs::rename(&from, &to).is_err() {
            failed.push(old_id);
        }
    }
    Ok(failed)
}

/// id без разделителей пути (защита от `..` и `/` в имени папки).
fn is_safe_key(key: &str) -> bool {
    !key.is_empty() && key != "." && key != ".." && !key.contains(['/', '\\', ':'])
}

/// Проверяет существование окна по лейблу
#[command]
pub fn check_window_exists(app: AppHandle, label: String) -> bool {
    app.get_webview_window(&label).is_some()
}

/// Выполняет произвольный JS в окне персонажа (только `sync-win-*`, не в главном окне)
#[command]
pub async fn execute_script_in_window(
    app: AppHandle,
    label: String,
    script: String,
) -> Result<(), String> {
    if !label.starts_with("sync-win-") {
        return Err(format!("Window {} is not a sync window", label));
    }
    let window = app
        .get_webview_window(&label)
        .ok_or_else(|| format!("Window {} not found", label))?;
    window.eval(&script).map_err(|e| e.to_string())
}

/// Ошибка «окно персонажа открыто пользователем» — задача обязана её пропустить, а не повторять.
/// Проверяется в [`window_is_open`] и в [`get_or_create_hidden_window`].
pub const ERR_WINDOW_OPEN: &str = "window_open";

/// Возвращает окно `sync-win-{key}` (профиль персонажа), создавая СКРЫТОЕ при необходимости.
/// Второе значение = true, если окно создано сейчас (его можно уничтожить после работы).
///
/// Видимое окно не отдаём: это окно, в котором работает пользователь, и фоновая задача
/// переключила бы у него страницу (и сломала «Сохранить страницу»). Вместо этого —
/// [`ERR_WINDOW_OPEN`], а вызывающий пишет в журнал «окно занято, персонаж пропущен».
pub async fn get_or_create_hidden_window(
    app: &AppHandle,
    key: &str,
    url: &str,
) -> Result<(WebviewWindow, bool), String> {
    let label = window_label(key);
    if let Some(w) = app.get_webview_window(&label) {
        if w.is_visible().unwrap_or(false) && !is_watch_window(&label) {
            return Err(ERR_WINDOW_OPEN.to_string());
        }
        apply_automation_watch(&w);
        return Ok((w, false));
    }
    let parsed_url = Url::parse(url).map_err(|e| format!("Invalid URL: {}", e))?;
    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(parsed_url))
        .title(format!("Hidden Sync: {}", key))
        .inner_size(1000.0, 700.0)
        .resizable(false)
        .visible(false)
        // Скрытое окно не должно активироваться при создании (wry делает MoveFocus).
        .focused(false)
        .data_directory(profile_dir(app, key)?);
    guard_popups(builder, app, &label, key)
        .build()
        .map_err(|e| e.to_string())?;

    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let w = app
        .get_webview_window(&label)
        .ok_or("Window creation failed")?;
    apply_automation_watch(&w);
    Ok((w, true))
}

/// То же для автовхода: скрытое окно со скриптом, который работает и внутри iframe
/// (пароль Mail.ru вводится в отдельном sandboxed-iframe на странице VK ID).
/// Старое скрытое окно того же профиля закрывается, чтобы скрипт применился с самого начала.
pub(crate) async fn get_or_create_hidden_window_with_script(
    app: &AppHandle,
    key: &str,
    url: &str,
    script: &str,
) -> Result<(WebviewWindow, bool), String> {
    let label = window_label(key);
    if let Some(w) = app.get_webview_window(&label) {
        if w.is_visible().unwrap_or(false) && !is_watch_window(&label) {
            return Err(ERR_WINDOW_OPEN.to_string());
        }
        forget_watch_window(&label);
        let _ = w.destroy();
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    let parsed_url = Url::parse(url).map_err(|e| format!("Invalid URL: {}", e))?;
    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(parsed_url))
        .title(format!("Hidden Sync: {}", key))
        .inner_size(1000.0, 700.0)
        .resizable(false)
        .visible(false)
        // Скрытое окно не должно активироваться при создании (wry делает MoveFocus).
        .focused(false)
        .data_directory(profile_dir(app, key)?)
        .initialization_script(script);
    guard_popups(builder, app, &label, key)
        .build()
        .map_err(|e| e.to_string())?;

    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let w = app
        .get_webview_window(&label)
        .ok_or("Window creation failed")?;
    apply_automation_watch(&w);
    Ok((w, true))
}

/// Окно для сканирования марафонов: профиль указанного (авторизованного) персонажа,
/// иначе скрытое окно любого персонажа, иначе отдельный профиль сканера (без входа).
/// Видимые окна не берём — см. [`get_or_create_hidden_window`].
pub async fn pick_scan_window(
    app: &AppHandle,
    char_id: Option<String>,
    url: &str,
    fallback_key: &str,
) -> Result<(WebviewWindow, bool), String> {
    if let Some(id) = char_id.filter(|s| !s.is_empty()) {
        return get_or_create_hidden_window(app, &id, url).await;
    }
    for (_, window) in app.webview_windows() {
        let label = window.label();
        if label.starts_with("sync-win-")
            && (!window.is_visible().unwrap_or(false) || is_watch_window(label))
        {
            apply_automation_watch(&window);
            return Ok((window, false));
        }
    }
    get_or_create_hidden_window(app, fallback_key, url).await
}

/// Закрывает служебное окно, если оно было создано для задачи.
/// destroy() вместо close(): не генерирует CloseRequested, чтобы фронтенд
/// не принял закрытие служебного окна за выход пользователя.
pub fn dispose(window: &WebviewWindow, created_here: bool, close_after: bool) {
    if created_here && close_after {
        forget_watch_window(window.label());
        let _ = window.destroy();
    }
}

#[cfg(test)]
mod tests {
    use super::{
        centered_position, collection_reports_from_url, is_gc_login_page_host, is_oauth_callback,
        is_oauth_popup_url, link_browser_profile, parse_link_url,
    };
    use tauri::Url;

    #[test]
    fn gamecenter_login_assist_hosts_are_exact_only() {
        for host in [
            "account.vkplay.ru",
            "account.astrum-play.ru",
            "pw.vkplay.ru",
        ] {
            assert!(is_gc_login_page_host(host));
        }
        for host in ["evil.test", "account.vkplay.ru.evil.test", "pwonline.ru"] {
            assert!(!is_gc_login_page_host(host));
        }
    }

    #[test]
    fn ordinary_links_reject_schemes_credentials_and_unsafe_profile_paths() {
        for url in [
            "file:///C:/secret",
            "javascript:alert(1)",
            "data:text/html,hi",
            "http://tauri.localhost",
            "https://user:pass@example.com",
        ] {
            assert!(parse_link_url(url).is_err(), "{url}");
        }
        assert!(parse_link_url("https://pwonline.ru/news.php?article=1").is_ok());
        for id in ["../main", "C:/data", "a/b", "a\\b", "__link_guest__"] {
            assert!(link_browser_profile(Some(id.to_string())).is_err(), "{id}");
        }
        let guest = link_browser_profile(None).unwrap();
        assert_eq!(guest, link_browser_profile(Some(String::new())).unwrap());
        assert_ne!(
            guest,
            link_browser_profile(Some("guest".to_string())).unwrap()
        );
        assert_eq!(
            link_browser_profile(Some("Alice_2".to_string())).unwrap().0,
            "Alice_2"
        );
    }

    #[test]
    fn allows_vk_id_and_oauth_callback_popup_hosts() {
        for url in [
            "https://id.vk.ru/auth",
            "https://id.vk.com/auth",
            "https://oauth.vk.ru/oauth2.htm",
            "https://account.vkplay.ru/login",
            "https://account.astrum-play.ru/oauth2/",
            "https://pwonline.ru/oauth2.htm",
            "about:blank",
        ] {
            assert!(is_oauth_popup_url(&Url::parse(url).unwrap()), "{url}");
        }
    }

    #[test]
    fn rejects_unrelated_popup_hosts_and_schemes() {
        for url in [
            "https://vk.ru.example.com/",
            "https://example.com/oauth2.htm",
            "file:///tmp/oauth2.htm",
        ] {
            assert!(!is_oauth_popup_url(&Url::parse(url).unwrap()), "{url}");
        }
    }

    /// Страница возврата OAuth — единственный надёжный признак, что вход состоялся: код
    /// пришёл в адрес. Проверки входа в этом сценарии не происходит, ждать её нельзя.
    #[test]
    fn detects_oauth_callback_with_code_in_query_or_fragment() {
        for url in [
            "https://oauth.vk.ru/oauth2.htm?code=abc123",
            "https://oauth.vk.ru/oauth2.htm#code=abc123",
            "https://oauth.vk.com/oauth2.htm?code=abc",
            "https://pwonline.ru/oauth2.htm?code=abc123",
            "https://oauth.vk.ru/oauth2.htm#access_token=tok",
            "https://oauth.vk.ru/oauth2.htm?error=denied&code=abc",
        ] {
            assert!(is_oauth_callback(&Url::parse(url).unwrap()), "{url}");
        }
    }

    /// Формы входа без кода быть не должно: закрывать окно раньше, чем код пришёл, нельзя.
    /// Отдельно проверяем, что параметр опознаётся строго: `zipcode` — не `code`, а доверенный
    /// хост с `code=` на обычной странице — не страница возврата.
    #[test]
    fn plain_auth_pages_are_not_callbacks() {
        for url in [
            "https://id.vk.ru/auth",
            "https://oauth.vk.ru/oauth2.htm",
            "https://id.vk.ru/auth?error=access_denied",
            // код есть, но страница чужая
            "https://example.com/oauth2.htm?code=abc",
            // хост доверенный, но это не страница возврата
            "https://pwonline.ru/main?code=abc",
            // похожий параметр — не код
            "https://oauth.vk.ru/oauth2.htm?zipcode=abc",
        ] {
            assert!(!is_oauth_callback(&Url::parse(url).unwrap()), "{url}");
        }
    }

    #[test]
    fn centers_browser_window_on_application_content_without_offset() {
        let position = centered_position(
            tauri::PhysicalPosition::new(200, 100),
            tauri::PhysicalSize::new(1400, 900),
            tauri::PhysicalSize::new(1200, 800),
        );

        assert_eq!(position, tauri::PhysicalPosition::new(300, 150));
    }

    #[test]
    fn reads_collection_reports_and_adds_character_id() {
        let json =
            r#"{"data":{"reports":[{"id":"a1","opened":9},{"id":"b2","opened":3}]},"error":null}"#;
        let url = format!(
            "https://pwonline.ru/minigames.php?game=collection&doo=display#TFCOL1_{}",
            urlencoding::encode(json)
        );
        let reports = collection_reports_from_url(&url, "Temnyy_Mag");
        assert_eq!(reports.len(), 2);
        assert_eq!(reports[0]["id"], "a1");
        assert_eq!(reports[1]["opened"], 3);
        assert_eq!(reports[0]["char"], "Temnyy_Mag");
    }

    #[test]
    fn ignores_foreign_broken_and_oversized_collection_hashes() {
        let page = "https://pwonline.ru/minigames.php?game=collection&doo=display";
        assert!(collection_reports_from_url(page, "x").is_empty());
        assert!(collection_reports_from_url(&format!("{page}#TF_BAL_V5_%7B%7D"), "x").is_empty());
        assert!(collection_reports_from_url(&format!("{page}#TFCOL1_%7Bbroken"), "x").is_empty());
        let many: Vec<String> = (0..8).map(|i| format!("{{\"id\":\"r{i}\"}}")).collect();
        let json = format!(
            "{{\"data\":{{\"reports\":[{}]}},\"error\":null}}",
            many.join(",")
        );
        let url = format!("{page}#TFCOL1_{}", urlencoding::encode(&json));
        assert_eq!(collection_reports_from_url(&url, "x").len(), 5);
        // отчёт с ошибкой не принимается
        let err = format!(
            "{page}#TFCOL1_{}",
            urlencoding::encode(r#"{"data":null,"error":"x"}"#)
        );
        assert!(collection_reports_from_url(&err, "x").is_empty());
    }
}
