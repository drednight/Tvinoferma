// js/settings/selectorsPanel.js
// «Селекторы парсеров»: встроенная версия и обновление из GitHub без релиза приложения.
//
// Обновлённый файл — данные, а не код: Rust проверяет размер, JSON и структуру,
// а в страницу подставляются только строки-селекторы. Кнопка ручная: приложение
// не скачивает файл само.

import { invoke } from '@tauri-apps/api/core';
import { toast, confirmModal } from '../core/ui.js';
import { isTauri } from '../core/storage.js';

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

export async function refreshSelectorsPanel() {
  const buttons = document.querySelectorAll('[data-selectors-update], [data-selectors-reset]');
  if (!isTauri()) {
    setStatus('Доступно в настольной версии.');
    buttons.forEach(button => (button.disabled = true));
    return;
  }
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
      busy = true;
      update.disabled = true;
      setStatus('Скачиваем селекторы с GitHub…');
      try {
        const info = await invoke('parser_selectors_fetch', { url: null });
        setStatus(formatInfo(info));
        toast(`Селекторы обновлены: версия ${info?.version ?? '?'}`, 'success');
      } catch (error) {
        setStatus(`Не удалось обновить: ${String(error?.message || error)}`);
        toast('Селекторы не обновлены: осталась прежняя версия', 'error');
      } finally {
        busy = false;
        update.disabled = false;
        const reset = document.querySelector('[data-selectors-reset]');
        if (reset) reset.disabled = false;
      }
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
  refreshSelectorsPanel();
}
