// js/modules/launcher/teamNickClick.js
// Переключение на окно персонажа по клику на его ник в игровом окне группы.
//
// Rust-хук мыши сообщает PID окна игры и клиентские координаты физического клика
// (сам клик не подавляется). Здесь по области вокруг клика распознаётся ник (Windows OCR),
// ник сверяется с запущенными окнами, и фокус переносится на нужное окно. Порядок строк
// в игровом окне группы не хранится, поэтому перестановка участников ничего не ломает.

import { state } from '../../core/state.js';
import { isTauri } from '../../core/storage.js';
import { toast } from '../../core/ui.js';
import { focusClient } from './launch.js';
import { refreshRunningWindows, runningWindows } from './runningWindows.js';
import { wardenGameNicknames } from '../warden/liveSync.js';
import { buildNickCandidates, resolveTeamNickClick } from './teamNickMatch.js';

// Функция временно спрятана и отключена: код и команды оставлены для развития,
// но хук мыши, OCR и переключение окон не запускаются. См. docs/FEATURES-STATUS.md.
const FEATURE_ENABLED = false;

const SWITCH_DEBOUNCE_MS = 400;
const ERROR_TOAST_INTERVAL_MS = 5000;

let listening = false;
let listeningPromise = null;
let busy = false;
let lastSwitchAt = 0;
let lastErrorAt = 0;

const enabled = () => FEATURE_ENABLED && state.settings?.launcher?.switchOnTeamNickClick === true;

/** Включить или выключить фоновое наблюдение за кликами в окне игры. */
export async function syncTeamNickClick() {
  if (!FEATURE_ENABLED || !isTauri()) return false;
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke('party_click_watch', { enabled: enabled() });
}

function notifyFocusFailure() {
  const now = Date.now();
  if (now - lastErrorAt < ERROR_TOAST_INTERVAL_MS) return;
  lastErrorAt = now;
  toast('Не удалось переключиться на окно персонажа: запустите Твиноферму от администратора', 'error');
}

async function handlePartyClick(payload, { requireEnabled = true } = {}) {
  if ((requireEnabled && !enabled()) || busy) return false;
  const pid = Number(payload?.pid);
  const x = Number(payload?.x);
  const y = Number(payload?.y);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (Date.now() - lastSwitchAt < SWITCH_DEBOUNCE_MS) return false;

  busy = true;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const rows = runningWindows();
    const needRefresh = !rows.some(row => Number(row?.pid) === pid);
    const ocrPromise = invoke('launcher_ocr_client_nick', { pid, x, y });
    const refreshPromise = needRefresh ? refreshRunningWindows().catch(() => false) : Promise.resolve(false);
    const result = await ocrPromise;
    await refreshPromise;
    const freshRows = runningWindows();
    const candidates = buildNickCandidates(freshRows, state.characters || [], wardenGameNicknames());
    const match = resolveTeamNickClick(result, candidates);
    // Клик по нику в собственном окне (своей строке группы) ничего переключать не должен.
    if (!match || match.pid === pid) return false;
    const ok = await focusClient(match.pid);
    if (ok) lastSwitchAt = Date.now();
    else notifyFocusFailure();
    return !!ok;
  } catch (error) {
    // OCR может быть недоступен (нет языкового пакета) или окно закрылось между кликом и снимком.
    console.debug('[TEAM NICK] click ignored:', String(error?.message || error));
    return false;
  } finally {
    busy = false;
  }
}

/** Переключиться на персонажа, чей ник/панель находится под курсором в активном окне группы. */
export async function switchPartyNickUnderCursor() {
  if (!isTauri()) return false;
  const { invoke } = await import('@tauri-apps/api/core');
  const payload = await invoke('party_click_cursor');
  if (!payload) {
    toast('Наведите курсор на ник или панель участника в окне группы', 'warning');
    return false;
  }
  return handlePartyClick(payload, { requireEnabled: false });
}

/** Однократная инициализация слушателя и хука по текущей настройке. */
export function initTeamNickClick() {
  if (!FEATURE_ENABLED || !isTauri()) return Promise.resolve(false);
  if (!listeningPromise) {
    listeningPromise = (async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        await listen('party-nick-click', event => {
          void handlePartyClick(event.payload);
        });
        listening = true;
      } catch (error) {
        console.warn('[TEAM NICK] Не удалось подписаться на клики:', error);
      }
      try {
        return await syncTeamNickClick();
      } catch (error) {
        console.warn('[TEAM NICK] Не удалось включить наблюдение за кликами:', error);
        return false;
      }
    })();
  }
  return listeningPromise;
}

/** Признак активного слушателя (для диагностики и тестов). */
export function teamNickClickListening() {
  return listening;
}
