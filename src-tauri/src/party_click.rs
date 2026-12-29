//! Фоновый перехват физических кликов левой кнопкой в окне игры.
//!
//! Нужен для переключения на окно персонажа по клику на его ник в игровом окне группы.
//! Хук только сообщает интерфейсу PID, клиентские координаты и размер области клика;
//! сам клик не подавляется и не изменяется. Инъектированные события (SendInput/PostMessage
//! самой Твинофермы) игнорируются.

#[cfg(windows)]
mod imp {
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::mpsc::{sync_channel, SyncSender};
    use std::sync::{Arc, Mutex};
    use std::thread::JoinHandle;
    use std::time::Duration;
    use tauri::{AppHandle, Emitter};
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::ScreenToClient;
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Threading::GetCurrentThreadId;
    use windows::Win32::UI::WindowsAndMessaging::*;

    const CLIENT_CLASS: &str = "ElementClient Window";

    #[derive(Clone, Copy)]
    pub struct ClickEvent {
        pub pid: u32,
        pub x: i32,
        pub y: i32,
        pub width: i32,
        pub height: i32,
    }

    /// Позиция курсора внутри активного игрового окна — для переключения по горячей клавише
    /// на панель/ник участника без клика мышью.
    pub fn cursor_event() -> Option<ClickEvent> {
        unsafe {
            let hwnd: HWND = GetForegroundWindow();
            if hwnd.0.is_null() {
                return None;
            }
            let mut class = [0u16; 64];
            let len = GetClassNameW(hwnd, &mut class);
            if len <= 0 || !String::from_utf16_lossy(&class[..len as usize]).eq(CLIENT_CLASS) {
                return None;
            }
            let mut point = POINT::default();
            GetCursorPos(&mut point).ok()?;
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            let mut rect = RECT::default();
            if pid == 0
                || GetClientRect(hwnd, &mut rect).is_err()
                || rect.right <= 0
                || rect.bottom <= 0
                || !ScreenToClient(hwnd, &mut point).as_bool()
                || point.x < 0
                || point.y < 0
                || point.x >= rect.right
                || point.y >= rect.bottom
            {
                return None;
            }
            Some(ClickEvent {
                pid,
                x: point.x,
                y: point.y,
                width: rect.right,
                height: rect.bottom,
            })
        }
    }

    thread_local! {
        static CLICK_TX: RefCell<Option<SyncSender<ClickEvent>>> = const { RefCell::new(None) };
    }

    struct Session {
        stop: Arc<AtomicBool>,
        thread_id: u32,
        hook_thread: JoinHandle<()>,
    }

    static SESSION: Mutex<Option<Session>> = Mutex::new(None);

    unsafe extern "system" fn mouse_hook(code: i32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        if code >= 0 && wp.0 as u32 == WM_LBUTTONUP {
            let event = &*(lp.0 as *const MSLLHOOKSTRUCT);
            if event.flags & LLMHF_INJECTED == 0 {
                let hwnd: HWND = GetForegroundWindow();
                if !hwnd.0.is_null() {
                    let mut class = [0u16; 64];
                    let len = GetClassNameW(hwnd, &mut class);
                    if len > 0 && String::from_utf16_lossy(&class[..len as usize]).eq(CLIENT_CLASS)
                    {
                        let mut pid = 0u32;
                        GetWindowThreadProcessId(hwnd, Some(&mut pid));
                        let mut rect = RECT::default();
                        let mut point = event.pt;
                        if pid != 0
                            && GetClientRect(hwnd, &mut rect).is_ok()
                            && rect.right > 0
                            && rect.bottom > 0
                            && ScreenToClient(hwnd, &mut point).as_bool()
                            && point.x >= 0
                            && point.y >= 0
                            && point.x < rect.right
                            && point.y < rect.bottom
                        {
                            CLICK_TX.with(|cell| {
                                if let Some(tx) = cell.borrow().as_ref() {
                                    let _ = tx.try_send(ClickEvent {
                                        pid,
                                        x: point.x,
                                        y: point.y,
                                        width: rect.right,
                                        height: rect.bottom,
                                    });
                                }
                            });
                        }
                    }
                }
            }
        }
        CallNextHookEx(None, code, wp, lp)
    }

    fn stop_locked(session: Session) {
        session.stop.store(true, Ordering::SeqCst);
        if session.thread_id != 0 {
            let _ = unsafe { PostThreadMessageW(session.thread_id, WM_QUIT, WPARAM(0), LPARAM(0)) };
        }
        let _ = session.hook_thread.join();
    }

    pub fn set_enabled(app: AppHandle, enabled: bool) -> Result<bool, String> {
        let mut guard = SESSION
            .lock()
            .map_err(|_| "Не удалось заблокировать наблюдение за кликами".to_string())?;
        if !enabled {
            if let Some(session) = guard.take() {
                stop_locked(session);
            }
            return Ok(false);
        }
        if guard.is_some() {
            return Ok(true);
        }

        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = stop.clone();
        let thread_id = Arc::new(AtomicU32::new(0));
        let hook_thread_id = thread_id.clone();
        let (ready_tx, ready_rx) = sync_channel::<bool>(1);
        let (event_tx, event_rx) = sync_channel::<ClickEvent>(64);
        let worker_app = app.clone();
        let worker_stop = stop.clone();

        let hook_thread = std::thread::spawn(move || unsafe {
            let tid = GetCurrentThreadId();
            hook_thread_id.store(tid, Ordering::SeqCst);
            let mut probe = MSG::default();
            let _ = PeekMessageW(&mut probe, None, 0, 0, PM_NOREMOVE);
            CLICK_TX.with(|cell| *cell.borrow_mut() = Some(event_tx));
            let module = GetModuleHandleW(None).ok().map(|h| HINSTANCE(h.0));
            let hook = match SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), module, 0) {
                Ok(hook) => hook,
                Err(_) => {
                    CLICK_TX.with(|cell| *cell.borrow_mut() = None);
                    let _ = ready_tx.send(false);
                    return;
                }
            };
            let worker = std::thread::spawn(move || {
                while let Ok(event) = event_rx.recv() {
                    if worker_stop.load(Ordering::SeqCst) {
                        break;
                    }
                    let _ = worker_app.emit_to(
                        "main",
                        "party-nick-click",
                        serde_json::json!({
                            "pid": event.pid,
                            "x": event.x,
                            "y": event.y,
                            "width": event.width,
                            "height": event.height
                        }),
                    );
                }
            });
            let _ = ready_tx.send(true);
            loop {
                if thread_stop.load(Ordering::SeqCst) {
                    break;
                }
                let mut message = MSG::default();
                let result = GetMessageW(&mut message, None, 0, 0);
                if result.0 <= 0 {
                    break;
                }
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            let _ = UnhookWindowsHookEx(hook);
            CLICK_TX.with(|cell| *cell.borrow_mut() = None);
            let _ = worker.join();
        });

        let ready = ready_rx
            .recv_timeout(Duration::from_secs(3))
            .unwrap_or(false);
        if !ready {
            stop.store(true, Ordering::SeqCst);
            let tid = thread_id.load(Ordering::SeqCst);
            if tid != 0 {
                let _ = unsafe { PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0)) };
            }
            let _ = hook_thread.join();
            return Err("Не удалось включить наблюдение за кликами мыши".into());
        }
        *guard = Some(Session {
            stop,
            thread_id: thread_id.load(Ordering::SeqCst),
            hook_thread,
        });
        Ok(true)
    }

    pub fn shutdown() {
        if let Ok(mut guard) = SESSION.lock() {
            if let Some(session) = guard.take() {
                stop_locked(session);
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    #[derive(Clone, Copy)]
    pub struct ClickEvent {
        pub pid: u32,
        pub x: i32,
        pub y: i32,
        pub width: i32,
        pub height: i32,
    }
    pub fn set_enabled(_app: tauri::AppHandle, _enabled: bool) -> Result<bool, String> {
        Ok(false)
    }
    pub fn cursor_event() -> Option<ClickEvent> {
        None
    }
    pub fn shutdown() {}
}

pub fn set_enabled(app: tauri::AppHandle, enabled: bool) -> Result<bool, String> {
    imp::set_enabled(app, enabled)
}

pub fn shutdown() {
    imp::shutdown();
}

#[tauri::command]
pub async fn party_click_watch(app: tauri::AppHandle, enabled: bool) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || set_enabled(app, enabled))
        .await
        .map_err(|e| e.to_string())?
}

/// Позиция курсора в активном окне игры для переключения по горячей клавише.
#[tauri::command]
pub fn party_click_cursor() -> Result<Option<serde_json::Value>, String> {
    Ok(imp::cursor_event().map(|event| {
        serde_json::json!({
            "pid": event.pid,
            "x": event.x,
            "y": event.y,
            "width": event.width,
            "height": event.height
        })
    }))
}
