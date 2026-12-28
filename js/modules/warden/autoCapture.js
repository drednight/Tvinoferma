// js/modules/warden/autoCapture.js
// Автозапись Warden по кнопке «Запустить персонажа» / «Запустить пати».
// Запуск и остановка происходят в Rust: там же фоновый наблюдатель проверяет
// клиентов игры и останавливает только автоматически начатую запись, если
// клиентов нет 30 секунд и новых запусков не было.

import { isTauri } from '../../core/storage.js';
import { WARDEN_ENABLED } from './features.js';
import { wardenAutoCapture, wardenEnabled } from './state.js';
import * as warden from './client.js';

const WARNINGS = {
  warden_disabled: 'Warden: автозапись недоступна в этой сборке.',
  warden_admin_required: 'Warden: автозапись не началась — запустите Твиноферму от администратора.',
  warden_no_ipv4: 'Warden: автозапись не началась — не найден IPv4-адрес для захвата.',
  warden_root_missing: 'Warden: автозапись не началась — не найдена папка записей.'
};

const warned = new Set();
let lastError = '';

export function autoCaptureLastError() {
  return lastError;
}

function warnOnce(error) {
  const code = String(error?.message || error || '');
  if (!code || warned.has(code)) return;
  warned.add(code);
  const text = WARNINGS[code] || `Warden: автозапись не началась — ${code}`;
  import('../../core/ui.js').then(({ toast }) => toast(text, 'warning')).catch(() => {});
}

export function autoCaptureAllowed() {
  return WARDEN_ENABLED && wardenEnabled() && wardenAutoCapture();
}

/** Вызывается перед запуском персонажа/пати. Возвращает true, если запуск отмечен в Rust. */
export async function beginAutoCapture() {
  if (!autoCaptureAllowed() || !isTauri()) {
    lastError = !isTauri() ? 'not_desktop' : 'auto_capture_disabled';
    return false;
  }
  try {
    await warden.wardenAutoCaptureBegin();
    lastError = '';
    try {
      const { ensureWardenLiveSync } = await import('./liveSync.js');
      ensureWardenLiveSync();
    } catch {
      /* слежение за сводкой не должно мешать запуску игры */
    }
    return true;
  } catch (error) {
    lastError = String(error?.message || error || 'warden_auto_capture_failed');
    warnOnce(error);
    return false;
  }
}

/** Вызывается в finally запуска: сбрасывает 30-секундный таймер остановки. */
export async function endAutoCapture() {
  try {
    await warden.wardenAutoCaptureEnd();
  } catch {
    /* запуск уже завершился; ошибка остановки не должна мешать интерфейсу */
  }
}
