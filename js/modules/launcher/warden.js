// Связь с PW Warden: запуск записи трафика при запуске персонажей.
// Warden слушает локальный пульт на 127.0.0.1:47832.

/**
 * Попросить PW Warden начать запись.
 * Если Warden не запущен или запись уже идёт — возвращает объект без исключения.
 * @returns {Promise<{ok:boolean, already?:boolean, running?:boolean, error?:string}>}
 */
export async function startWardenRecording() {
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke('warden_link_capture_start');
  } catch (e) {
    return { ok: false, error: String(e?.message || e || 'PW Warden недоступен') };
  }
}
