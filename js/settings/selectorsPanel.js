// js/settings/selectorsPanel.js
// «Селекторы парсеров»: встроенная версия и обновление из GitHub без релиза приложения.
//
// Обновлённый файл — данные, а не код: Rust проверяет размер, JSON, структуру и версию,
// а в страницу подставляются только строки-селекторы. Кнопка ручная; автопроверка
// при запуске выключена по умолчанию и включается галочкой, не чаще раза в сутки.

import { invoke } from '@tauri-apps/api/core';
import { toast, confirmModal } from '../core/ui.js';
import { isTauri } from '../core/storage.js';

const AUTO_KEY = 'tf-selectors-auto-v1';
/** Как часто разрешена автоматическая проверка: раз в сутки. */
export const AUTO_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

let bound = false;
let busy = false;

function statusEl() {
  return document.getElementById('selectors-status');
}

function setStatus(text) {
  const el = statusEl();
  if (el) el.textContent = text;
}

function formatInfo(info) {
  const updated = info?.updatedAt ? new Date(info.updatedAt).toLocaleString('ru-RU') : '';
  const source = info?.source === 'override' ? 'Обновлённые' : 'Встроенные';
  return `${source}: версия ${info?.version ?? '?'}, ${info?.bytes ?? 0} байт${updated ? ` · ${updated}` : ''}.`;
}

/** Пора ли проверять обновление: нет отметки, отметка в будущем или прошли сутки. */
export function autoCheckDue(lastCheckAt, now = Date.now(), interval = AUTO_CHECK_INTERVAL_MS) {
  const at = Number(lastCheckAt);
  return !Number.isFinite(at) || at <= 0 || at > now || now - at >= interval;
}

function readAuto() {
  try {
    const raw = JSON.parse(localStorage.getItem(AUTO_KEY) || 'null');
    return { enabled: raw?.enabled === true, lastCheckAt: Number(raw?.lastCheckAt) || 0 };
  } catch {
    return { enabled: false, lastCheckAt: 0 };
  }
}

function writeAuto(next) {
  try {
    localStorage.setItem(AUTO_KEY, JSON.stringify(next));
  } catch {
    /* настройка не критична: автопроверка просто останется выключенной */
  }
}

async function updateSelectors({ auto = false } = {}) {
  if (busy) return false;
  busy = true;
  const update = document.querySelector('[data-selectors-update]');
  if (update) update.disabled = true;
  if (!auto) setStatus('Скачиваем селекторы с GitHub…');
  try {
    const before = auto ? await invoke('parser_selectors_info').catch(() => null) : null;
    const info = await invoke('parser_selectors_fetch', { url: null });
    setStatus(formatInfo(info));
    if (!auto) toast(`Селекторы обновлены: версия ${info?.version ?? '?'}`, 'success');
    else if (before && info?.version !== before.version)
      toast(`Селекторы обновлены до версии ${info?.version ?? '?'}`, 'success');
    writeAuto({ ...readAuto(), lastCheckAt: Date.now() });
    return true;
  } catch (error) {
    if (auto) setStatus(`Автопроверка селекторов не удалась: ${String(error?.message || error)}`);
    else {
      setStatus(`Не удалось обновить: ${String(error?.message || error)}`);
      toast('Селекторы не обновлены: осталась прежняя версия', 'error');
    }
    writeAuto({ ...readAuto(), lastCheckAt: Date.now() });
    return false;
  } finally {
    busy = false;
    if (update) update.disabled = false;
    const reset = document.querySelector('[data-selectors-reset]');
    if (reset) reset.disabled = false;
  }
}

export async function refreshSelectorsPanel() {
  const buttons = document.querySelectorAll('[data-selectors-update], [data-selectors-reset]');
  const auto = document.querySelector('[data-selectors-auto]');
  if (auto) auto.checked = readAuto().enabled;
  if (!isTauri()) {
    setStatus('Доступно в настольной версии.');
    buttons.forEach(button => (button.disabled = true));
    if (auto) auto.disabled = true;
    return;
  }
  if (auto) auto.disabled = false;
  try {
    const info = await invoke('parser_selectors_info');
    setStatus(formatInfo(info));
    const reset = document.querySelector('[data-selectors-reset]');
    if (reset) reset.disabled = info?.source !== 'override';
  } catch {
    setStatus('Не удалось прочитать состояние селекторов.');
  }
}

export function initSelectorsPanel() {
  if (bound) return;
  bound = true;
  document.addEventListener('click', async event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const update = target.closest('[data-selectors-update]');
    if (update && !busy) {
      await updateSelectors();
      return;
    }

    const reset = target.closest('[data-selectors-reset]');
    if (reset && !busy) {
      const ok = await confirmModal({
        title: 'Вернуть встроенные селекторы?',
        text: 'Обновлённый файл будет удалён. Парсеры вернутся к версии, которая входит в приложение.',
        okText: 'Вернуть встроенные',
        danger: true
      });
      if (!ok) return;
      busy = true;
      try {
        const info = await invoke('parser_selectors_reset');
        setStatus(formatInfo(info));
        toast('Вернулись к встроенным селекторам', 'success');
      } catch (error) {
        setStatus(`Не удалось вернуть встроенные: ${String(error?.message || error)}`);
      } finally {
        busy = false;
      }
    }
  });
  document.addEventListener('change', event => {
    const target = event.target instanceof Element ? event.target : null;
    const auto = target?.closest('[data-selectors-auto]');
    if (!auto) return;
    writeAuto({ ...readAuto(), enabled: auto.checked });
    setStatus(
      auto.checked
        ? 'Автопроверка включена: при запуске раз в сутки, без замены при ошибке.'
        : 'Автопроверка выключена.'
    );
  });
  void refreshSelectorsPanel();
  const auto = readAuto();
  if (auto.enabled && autoCheckDue(auto.lastCheckAt) && isTauri()) {
    // Не задерживаем первый экран: проверка идёт после отрисовки настроек.
    setTimeout(() => void updateSelectors({ auto: true }), 1500);
  }
}
