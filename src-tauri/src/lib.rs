//! Твиноферма — Tauri-бэкенд.
//!
//! Модули:
//! - `windows`   — окна браузера персонажей (видимые и скрытые профили);
//! - `parsers`   — общий цикл «скрипт → ответ в hash», «Проверка безопасности»;
//! - `auth`      — проверка входа на pwonline.ru;
//! - `balance`   — баланс древних монет;
//! - `marathons` — прогресс, поиск и разбор марафонов;
//! - `commands`  — state.json, резервные копии, учётные данные в keychain ОС;
//! - `cookie_bank` — зашифрованный банк кук: сессии персонажей на pwonline.ru;
//! - `pool`      — пул воркеров: общие скрытые окна, куки персонажа берутся из банка;
//! - `stats_ocr` — распознавание экрана боя (GUILD и т.п.);
//! - `vault`     — запись секретов в хранилище ОС; на Windows есть запасной способ, если keyring не может писать (ошибка 1312);
//! - `tray`      — иконка в трее;
//! - `automation` — промокоды (`activate_promo`) и передача предметов (`read_transfer_page`, `read_server_status`, `transfer_items`);
//! - `injection` — (заготовка) панель и CSS поверх страниц игры;
//! - `autostart` — запуск вместе с Windows (Планировщик с правами администратора, режим «в трее»);
//! - `elevate` — помощник с правами администратора: подписать окна игры от администратора без перезапуска;
//! - `external_api` — локальный HTTP-сервер для сторонних программ: чтение, изменение статов и проходок, запуск окон (по умолчанию выключен);
//! - `layout_sync` — копирование образца layout поверх остальных `.ini` папки Layout (команды — `commands/layout.rs`);
//! - `launcher`  — запуск GameCenter (VK Play) для аккаунта, подтверждение «Запустить новую копию клиента», закрытие клиентов игры.
//!
//! Скрипты, которые внедряются в страницы сайта, лежат в `src/scripts/*.js`.

/// Диагностика в консоль только для отладочных сборок. В релизе не выводим
/// идентификаторы персонажей, балансы, ники, пути и подробности хранилища.
macro_rules! debug_println {
    ($($arg:tt)*) => {{
        #[cfg(debug_assertions)]
        println!($($arg)*);
    }};
}

/// То же для потока ошибок: подробности остаются только в отладочной сборке.
macro_rules! debug_eprintln {
    ($($arg:tt)*) => {{
        #[cfg(debug_assertions)]
        eprintln!($($arg)*);
    }};
}

mod app_processes;
mod auth;
mod automation;
mod autostart;
mod balance;
#[cfg(windows)]
mod cloud_credential_binding;
#[cfg(windows)]
mod cloud_credential_lock;
#[cfg(windows)]
mod cloud_credential_records;
#[cfg(windows)]
mod cloud_credential_service;
#[cfg(windows)]
mod cloud_credential_store;
#[cfg(windows)]
mod cloud_dataset_binding;
mod cloud_disk_transport;
#[cfg(windows)]
mod cloud_google_client;
#[cfg(windows)]
mod cloud_initial_outbox;
#[cfg(windows)]
mod cloud_key_state;
mod cloud_oauth_callback;
mod cloud_oauth_transport;
#[cfg(windows)]
mod cloud_outbox_store;
mod commands;
mod cookie_bank;
mod elevate;
mod external_api;
mod game_macros;
mod guild;
mod injection;
#[cfg(windows)]
mod input_arbiter;
mod input_receiver;
mod instance;
mod launcher;
mod layout_editor;
mod layout_sync;
mod marathons;
mod notify;
mod parsers;
mod party_click;
mod pool;
mod profile;
#[cfg(not(feature = "acceptance"))]
mod shortcut;
mod site_auto_login;
mod stats_ocr;
mod system_settings;
mod tray;
mod vault;
mod warden;
mod warden_archive;
#[cfg(feature = "warden-private")]
mod warden_parse;
#[cfg(feature = "warden-private")]
mod warden_private;
mod windows;

/// Окна персонажей, которые уже закрываются: не даём повторному CloseRequested
/// запустить вторую задачу сохранения cookie.
fn closing_sync_windows() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static SET: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    SET.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
}

use std::sync::atomic::Ordering;
use tauri::{Emitter, Manager, WindowEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    profile::validate_config_identifier(
        &context.config().identifier,
        context.config().product_name.as_deref(),
    )
    .expect("Incompatible Tauri build profile and identifier");
    #[cfg(feature = "acceptance")]
    if context.config().app.app_directories_override.is_some()
        || context
            .config()
            .app
            .windows
            .iter()
            .any(|window| window.data_directory.is_some())
        || context.config().bundle.active
    {
        panic!("Acceptance build refuses custom data paths or installer configuration");
    }
    // WebView2 can ignore data_directory when this inherited override is present.
    // Never accept it in a test build: it could point to a production profile.
    #[cfg(all(windows, feature = "acceptance"))]
    if std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_some()
        || std::env::var_os("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").is_some()
    {
        panic!("Acceptance build refuses WebView2 profile or browser argument overrides");
    }
    // Запуск-помощник: подписать окна или закрыть клиенты от администратора и выйти.
    // Проверяем до сборки Tauri — помощнику ни окно, ни трей, ни журнал не нужны.
    if elevate::run_as_helper_if_requested() {
        return;
    }
    // Тестовая сборка всегда работает от администратора: без прав она не может ни
    // подписать, ни закрыть окна игры, запущенные с правами администратора. Права берутся
    // один раз при старте (Windows спросит разрешение), дальше копия работает с ними всегда.
    //
    // Проверяем до сборки Tauri: процесс без прав держит мьютекс «один экземпляр», и копия
    // с правами молча ушла бы в него вместо нормального запуска. Стабильная сборка
    // функцию пропускает (см. `ensure_admin_start`).
    if let Some(code) = elevate::ensure_admin_start() {
        std::process::exit(code);
    }
    // Старый автозапуск через HKCU\Run переводим на Планировщик с правами администратора,
    // если приложение уже запущено от администратора. Проверка фоновая: не задерживает запуск.
    #[cfg(windows)]
    std::thread::spawn(autostart::migrate_legacy_run_if_elevated);
    tauri::Builder::default()
        // Плагин одиночного экземпляра обязан идти первым: он проверяет именованный мьютекс
        // в `setup` плагинов, то есть до создания окон из `tauri.conf.json`. Регистрируй
        // его раньше остальных плагинов — иначе второй запуск успеет создать своё окно
        // и значок в трее, и в трее будет висеть два процесса (жалобы пользователей).
        //
        // Текущий экземпляр лежит в трее (окно скрыто), поэтому появление второго запуска
        // должно не просто показать окно, а вернуть его из трея: развернуть, поднять
        // поверх остальных и забрать фокус.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            tray::show_main(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .manage(tray::TraySettings::default())
        .manage(windows::BrowserSettings::default())
        .manage(external_api::ExternalApiState::default())
        .setup(|app| {
            // Обновлённые отдельно селекторы: если файл есть и валиден, парсеры используют его
            parsers::load_selectors_override(app.handle());
            // Регистрируем приложение как источник уведомлений сразу: тогда оно находится
            // в поиске Windows и появляется в «Параметры → Уведомления» ещё до первого уведомления
            notify::register_at_startup();
            // Ярлык установщик называет по productName («Tvinoferma»), поэтому переименовываем
            // в русское имя: иначе поиск Windows не находит приложение по слову «Твиноферма»
            #[cfg(not(feature = "acceptance"))]
            shortcut::ensure_russian_shortcut();
            #[cfg(desktop)]
            {
                #[cfg(not(feature = "acceptance"))]
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                tray::setup(app)?;
                // Явно ставим иконку главному окну: Tauri v2 не принимает `icon` в конфиге окна,
                // а без неё Windows иногда показывает пустой значок на панели задач.
                if let (Some(main), Some(icon)) =
                    (app.get_webview_window("main"), app.default_window_icon())
                {
                    let _ = main.set_icon(icon.clone());
                }
                // Большой слот окна (`ICON_BIG`) Tauri не ставит вовсе, а без него панель задач
                // рисует пустой лист. Ставим его из ресурса exe (см. `apply_app_taskbar_icon`).
                #[cfg(windows)]
                if let Some(main) = app.get_webview_window("main") {
                    if let Ok(hwnd) = main.hwnd() {
                        launcher::apply_app_taskbar_icon(hwnd.0 as usize);
                    }
                }
                // Автозапуск «в трее»: окно не показываем, приложение сразу работает в фоне
                if autostart::started_minimized() {
                    if let Some(main) = app.get_webview_window("main") {
                        let _ = main.hide();
                    }
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            let label = window.label();
            match event {
                WindowEvent::CloseRequested { api, .. } if label == "main" => {
                    let settings = window.state::<tray::TraySettings>();
                    if settings.close_to_tray.load(Ordering::Relaxed) {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
                // Скрытые окна персонажей не должны держать приложение после закрытия главного окна
                WindowEvent::Destroyed if label == "main" => {
                    // Метка запущенного экземпляра больше не нужна: процесс уходит.
                    // У стабильной сборки метки нет — удаление просто ничего не найдёт.
                    instance::clear_marker();
                    window.app_handle().exit(0);
                }
                // Окно персонажа закрыли — закрываем и его окна авторизации (OAuth-попапы).
                // Иначе попап остаётся жить отдельно, а в нём уже не работает `window.opener`.
                WindowEvent::Destroyed if label.starts_with("sync-win-") => {
                    windows::forget_watch_window(label);
                    windows::close_popups_of(window.app_handle(), label);
                }
                WindowEvent::CloseRequested { api, .. } if label.starts_with("sync-win-") => {
                    // Перед закрытием видимого окна успеваем снять cookies профиля в банк:
                    // WebView может ещё не успеть записать их на диск, и следующая проверка
                    // входа по тому же профилю ложно увидела бы «Вы не авторизованы».
                    let fresh = {
                        let mut closing = closing_sync_windows()
                            .lock()
                            .unwrap_or_else(|p| p.into_inner());
                        closing.insert(label.to_string())
                    };
                    api.prevent_close();
                    if !fresh {
                        return;
                    }
                    let app = window.app_handle().clone();
                    let label = label.to_string();
                    tauri::async_runtime::spawn(async move {
                        if let Some(char_id) = label.strip_prefix("sync-win-") {
                            if let Some(win) = app.get_webview_window(&label) {
                                let _ = tokio::time::timeout(
                                    std::time::Duration::from_secs(3),
                                    cookie_bank::capture_for_close(&app, char_id, &win),
                                )
                                .await;
                            }
                        }
                        if let Some(win) = app.get_webview_window(&label) {
                            let _ = win.destroy();
                        }
                        closing_sync_windows()
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .remove(&label);
                        let _ = app.emit_to(
                            "main",
                            "browser-window-closed",
                            serde_json::json!({ "label": label }),
                        );
                    });
                }
                WindowEvent::CloseRequested { .. } if label.starts_with("popup-sync-win-") => {
                    debug_println!("[RUST EVENT] Browser window closed: {}", label);
                    let _ = window.app_handle().emit_to(
                        "main",
                        "browser-window-closed",
                        serde_json::json!({ "label": label }),
                    );
                }
                WindowEvent::Destroyed => windows::forget_watch_window(label),
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            // окна
            windows::open_sync_window,
            windows::open_link_browser,
            windows::close_sync_window,
            windows::check_window_exists,
            windows::execute_script_in_window,
            windows::rename_char_profiles,
            // закрыть только окна авторизации (окно входа уже подтверждено)
            windows::close_auth_popups,
            // клановый сайт Guild: отдельное окно, сводка профиля, отметки на ивенты
            guild::open_guild_window,
            guild::close_guild_window,
            guild::guild_window_exists,
            guild::guild_sync,
            guild::guild_set_response,
            guild::guild_set_responses,
            guild::guild_vote_poll,
            // скрипты сайта
            automation::promo::activate_promo,
            automation::caravan::open_caravan_chests,
            automation::shop::read_shop,
            automation::shop::read_shop_history,
            automation::shop::buy_shop_item,
            automation::transfer::read_transfer_page,
            automation::transfer::read_server_status,
            automation::transfer::transfer_items,
            auth::check_login_status_http,
            site_auto_login::site_auto_login,
            balance::fetch_and_parse_balance_v4,
            marathons::fetch_marathon_progress_v1,
            marathons::get_available_marathon_titles,
            marathons::parse_specific_marathon_page,
            marathons::fetch_marathon_news,
            automation::promo_news::fetch_promo_news_page,
            automation::promo_news::open_promo_news_article,
            automation::promo_news::close_promo_news_article,
            // хранилище
            commands::state::load_state,
            commands::state::load_state_raw,
            commands::state::save_state,
            commands::state::save_state_if_unchanged,
            commands::state::get_data_dir,
            commands::backup::create_backup,
            commands::backup::create_migration_backup,
            commands::backup::list_backups,
            commands::backup::inspect_backup,
            commands::backup::restore_backup,
            commands::backup::delete_backup,
            commands::cloud_simple_key::cloud_simple_key_read,
            commands::cloud_simple_key::cloud_simple_key_remember,
            commands::cloud_simple_key::cloud_simple_key_forget,
            commands::secrets::secrets_available,
            commands::secrets::secrets_diagnostics,
            commands::secrets::secrets_write_probe,
            commands::secrets::secrets_get_many,
            commands::secrets::secrets_set_many,
            commands::secrets::secrets_delete_many,
            // Внешний API: статус, запуск/остановка, ответ моста, журнал вызовов
            external_api::external_api_start,
            external_api::external_api_stop,
            external_api::external_api_status,
            external_api::external_api_client_ready,
            external_api::external_api_reply,
            external_api::external_api_audit,
            external_api::external_api_clear_audit,
            // Экспериментальная локальная авторизация; обмен файлами ещё не подключён.
            commands::cloud_credentials::cloud_credential_read,
            commands::cloud_credentials::cloud_credential_binding_read,
            commands::cloud_credentials::cloud_credential_install,
            commands::cloud_credentials::cloud_credential_compare_exchange,
            commands::cloud_credentials::cloud_credential_forget,
            commands::cloud_credentials::cloud_credential_logout,
            commands::cloud_credentials::cloud_credential_resume,
            commands::cloud_credentials::cloud_credential_forget_if_unbound,
            // Экспериментальный ключ данных; настройка в UI ещё не реализована.
            commands::cloud_dataset_binding::cloud_dataset_binding_read,
            commands::cloud_dataset_binding::cloud_dataset_binding_install,
            commands::cloud_dataset_binding::cloud_dataset_binding_forget,
            commands::cloud_key_state::cloud_key_state_read,
            commands::cloud_key_state::cloud_key_state_install,
            commands::cloud_key_state::cloud_key_state_compare_exchange,
            commands::cloud_key_state::cloud_key_state_forget,
            // Экспериментальная очередь первого снимка; автосинхронизация ещё не готова.
            commands::cloud_outbox::cloud_outbox_read,
            commands::cloud_outbox::cloud_outbox_install_initial,
            commands::cloud_outbox::cloud_outbox_compare_exchange,
            // Диагностика и первый вход OAuth; синхронизация пока не включена.
            commands::cloud_oauth::cloud_oauth_callback_begin,
            commands::cloud_oauth::cloud_oauth_callback_poll,
            commands::cloud_oauth::cloud_oauth_callback_cancel,
            commands::cloud_oauth_transport::cloud_oauth_network,
            commands::cloud_google_client::cloud_google_client_read,
            commands::cloud_google_client::cloud_google_client_import,
            // Экспериментальные операции с версиями; UI и очередь не подключены.
            commands::cloud_disk_transport::cloud_disk_network,
            // полный сброс: «Вернуть к заводским настройкам»
            commands::factory_reset::factory_reset,
            // трей
            tray::set_close_to_tray,
            tray::set_tray_parties,
            // видимые окна браузера
            windows::set_unlimited_items,
            windows::set_collection_panel,
            windows::set_automation_watch,
            windows::take_collection_reports,
            // куки-банк
            cookie_bank::bank_status,
            cookie_bank::bank_verify,
            cookie_bank::bank_forget,
            pool::pool_status,
            // автозапуск вместе с Windows
            autostart::autostart_status,
            autostart::autostart_set,
            // мгновенная остановка выполняющегося скрипта
            parsers::cancel_scope_command,
            parsers::resume_scope_command,
            parsers::parser_selectors_info,
            parsers::parser_selectors_fetch,
            parsers::parser_selectors_reset,
            // запуск GameCenter
            launcher::launcher_check_path,
            launcher::launcher_gc_info,
            launcher::launcher_saved_game_accounts,
            launcher::launcher_pick_gamecenter,
            // Layout: образец раскладки поверх остальных файлов папки
            commands::layout::layout_pick_folder,
            commands::layout::layout_pick_file,
            commands::layout::layout_pick_systemsettings,
            commands::layout::layout_probe_dir,
            commands::layout::layout_detect_paths,
            commands::layout::layout_scan,
            commands::layout::layout_apply,
            commands::layout::layout_create_missing,
            commands::layout::layout_unlock,
            // редактор раскладки: чтение/запись .ini и размеры окон из interfaces.pck
            commands::layout::layout_read,
            commands::layout::layout_write,
            commands::layout::layout_ui_sizes,
            // отдельное окно настроек systemsettings.ini
            commands::layout::systemsettings_read,
            commands::layout::systemsettings_write,
            commands::layout::systemsettings_snapshot,
            commands::layout::systemsettings_presets_list,
            commands::layout::systemsettings_preset_save,
            commands::layout::systemsettings_preset_delete,
            launcher::launcher_start,
            launcher::launcher_running_clients,
            launcher::launcher_close_clients,
            launcher::launcher_close_clients_elevated,
            launcher::launcher_find_dialogs,
            launcher::launcher_inspect_windows,
            launcher::launcher_self_elevated,
            elevate::launcher_run_elevated,
            elevate::launcher_relaunch_elevated,
            launcher::site_login::gc_site_login_open,
            launcher::site_login::gc_site_login_cancel,
            launcher::launcher_capture_account,
            launcher::launcher_forget_account,
            launcher::launcher_has_account,
            // список запущенных окон игры и закрытие выбранных
            launcher::launcher_running_details,
            launcher::launcher_focus_client,
            launcher::launcher_capture_client,
            launcher::launcher_ocr_client_nick,
            party_click::party_click_watch,
            party_click::party_click_cursor,
            game_macros::game_macro_overlay,
            game_macros::game_macro_navigate,
            game_macros::game_macro_overlay_fold,
            game_macros::game_macro_overlay_resize,
            game_macros::game_macro_overlay_preferences,
            game_macros::game_macro_guide,
            game_macros::game_macro_guide_result,
            game_macros::game_macro_preview_show,
            game_macros::game_macro_preview_state,
            game_macros::game_macro_action,
            game_macros::game_macro_input_stop,
            game_macros::game_macro_compare_once,
            game_macros::game_macro_modifier_trial,
            game_macros::game_macro_compare_many,
            game_macros::game_macro_close_targets,
            game_macros::game_macro_input_idle,
            game_macros::game_macro_background_probe,
            input_receiver::game_macro_receiver,
            game_macros::game_macro_bindings,
            game_macros::game_macro_mirror,
            game_macros::game_macro_pointer,
            game_macros::game_macro_pointer_batch,
            game_macros::game_macro_cursor,
            launcher::launcher_close_clients_pids,
            // повторная подпись окон (название и значок) после запуска
            launcher::launcher_decorate_clients,
            // ручная смена названия и значка у запущенного окна
            launcher::launcher_apply_window_style,
            // разбор скриншота с характеристиками персонажа
            stats_ocr::stats_ocr_available,
            stats_ocr::stats_ocr_read,
            // системные уведомления Windows: регистрация приложения как источника и показ
            notify::tf_notify,
            notify::tf_notify_check,
            profile::app_build_profile,
            app_processes::app_processes_snapshot,
            // Встроенный Warden: локальные захват и сводка (ники/проходки/характеристики/небо).
            warden::warden_status,
            warden::warden_capture_start,
            warden::warden_network_info,
            warden::warden_auto_capture_begin,
            warden::warden_auto_capture_end,
            warden::warden_capture_stop,
            warden::warden_capture_rotate,
            warden::warden_capture_status,
            warden::warden_open_recordings,
            warden::warden_summary,
            warden::warden_live_team,
            warden::warden_summary_reset,
        ])
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                game_macros::shutdown_mirror();
                party_click::shutdown();
                // Порт внешнего API освобождается сразу, а не по завершении процесса.
                external_api::shutdown(app);
            }
        });
}
