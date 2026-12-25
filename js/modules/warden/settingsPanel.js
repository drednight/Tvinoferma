// Блок Warden в «Настройки → Данные и безопасность».
// Включает Warden, добавление на основную панель меню и параметры синхронизации.

import { state } from '../../core/state.js';
import { toast } from '../../core/ui.js';
import { WARDEN_ENABLED } from './features.js';

let bound = false;

function wardenSettings() {
  return state.settings?.warden || {};
}

export async function refreshWardenSettingsPanel() {
  const settings = wardenSettings();
  const enabled = WARDEN_ENABLED && settings.enabled === true;
  document.querySelectorAll('[data-warden-option]').forEach(input => {
    input.disabled = !enabled;
  });
  // Пока Warden не включён, настройки и кнопки открытия страницы/папки скрыты,
  // чтобы функция оставалась закрытой до осознанного включения пользователем.
  const options = document.querySelector('[data-warden-options]');
  if (options) options.hidden = !enabled;
  for (const id of ['warden-open-page', 'warden-open-folder']) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.hidden = !enabled;
    btn.disabled = !enabled;
  }
  const statusEl = document.getElementById('warden-settings-status');
  if (!statusEl) return;
  if (!WARDEN_ENABLED) {
    statusEl.textContent = 'Warden отключён в этой сборке.';
    return;
  }
  if (!enabled) {
    statusEl.textContent =
      'Warden выключен. Включите переключатель выше, чтобы записывать трафик и обновлять карточки.';
    return;
  }
  let native = null;
  if (window.__TAURI_INTERNALS__) {
    try {
      const { wardenStatus } = await import('./client.js');
      native = await wardenStatus();
    } catch {
      native = null;
    }
  }
  const parts = ['Warden включён.'];
  if (native && native.enabled === false) {
    parts.push('Warden недоступен в этой сборке.');
  } else if (native) {
    parts.push(native.admin ? 'Права администратора есть.' : 'Для записи нужны права администратора.');
  }
  if (native?.root) parts.push(`Папка записей: ${native.root}`);
  statusEl.textContent = parts.join(' ');
}

async function openRecordingsFolder() {
  if (!WARDEN_ENABLED) {
    toast('Warden отключён в этой сборке.', 'warning');
    return;
  }
  if (wardenSettings().enabled !== true) {
    toast('Сначала включите Warden.', 'warning');
    return;
  }
  if (!window.__TAURI_INTERNALS__) {
    toast('Папка записей доступна только в настольном приложении.', 'warning');
    return;
  }
  try {
    const { wardenOpenRecordings } = await import('./client.js');
    const path = await wardenOpenRecordings();
    toast(path ? `Открыта папка записей: ${path}` : 'Папка записей открыта.', 'success');
  } catch (error) {
    const message = String(error?.message || error || 'Не удалось открыть папку записей.');
    toast(message, 'error');
  }
}

async function openWarden() {
  if (!WARDEN_ENABLED) {
    toast('Warden отключён в этой сборке.', 'warning');
    return;
  }
  if (wardenSettings().enabled !== true) {
    toast('Сначала включите Warden.', 'warning');
    return;
  }
  const { openWardenPage } = await import('./page.js');
  if (!openWardenPage()) {
    toast('Не удалось открыть страницу Warden.', 'error');
  }
}

export function bindWardenSettingsPanel() {
  if (bound) return;
  bound = true;
  document.getElementById('warden-open-page')?.addEventListener('click', () => void openWarden());
  document.getElementById('warden-open-folder')?.addEventListener('click', () => void openRecordingsFolder());
  void refreshWardenSettingsPanel();
}
