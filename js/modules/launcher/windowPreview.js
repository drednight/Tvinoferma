// js/modules/launcher/windowPreview.js
// «Окна игры» с превью: снимок клиентской области по кнопке. Не поток и не постоянный
// захват — только по запросу, чтобы не нагружать слабый ПК.

import { invoke } from '@tauri-apps/api/core';
import { openOverlay } from '../marathons/overlay.js';
import { refreshRunningWindows, runningWindows } from './runningWindows.js';
import { rowLabel, formatUptime } from './windowList.js';
import { escapeHtml } from '../../core/utils.js';
import { toast } from '../../core/ui.js';

export function openWindowPreview() {
  const urls = new Set();
  let liveTimer = null;
  const ov = openOverlay({
    title: '🖼 Превью окон игры',
    wide: true,
    onClose: () => {
      if (liveTimer) clearInterval(liveTimer);
      liveTimer = null;
      urls.forEach(url => URL.revokeObjectURL(url));
      urls.clear();
    }
  });
  ov.body.innerHTML = `<p class="muted" data-wp-status>Готовим снимки…</p><div class="wp-grid" data-wp-grid></div>`;
  ov.foot.innerHTML = `<button type="button" class="btn ghost" data-wp-live>⏱ Автообновление: выкл</button><button type="button" class="btn ghost" data-wp-refresh>🔄 Обновить снимки</button><button type="button" class="btn" data-wp-close>Закрыть</button>`;
  const status = ov.body.querySelector('[data-wp-status]');
  const grid = ov.body.querySelector('[data-wp-grid]');
  let busy = false;

  const load = async () => {
    if (busy) return;
    busy = true;
    urls.forEach(url => URL.revokeObjectURL(url));
    urls.clear();
    grid.innerHTML = '';
    await refreshRunningWindows();
    const rows = runningWindows();
    if (!rows.length) {
      status.textContent = 'Запущенных окон игры нет.';
      busy = false;
      return;
    }
    for (const [index, row] of rows.entries()) {
      status.textContent = `Снимок ${index + 1} из ${rows.length}: ${rowLabel(row)}…`;
      const tile = document.createElement('figure');
      tile.className = 'wp-tile';
      tile.innerHTML = `<div class="wp-shot"><span class="muted">Снимок…</span></div><figcaption><b>${escapeHtml(
        rowLabel(row)
      )}</b><small class="muted">${escapeHtml(row.uptimeMs == null ? 'время работы неизвестно' : `работает ${formatUptime(row.uptimeMs)}`)}</small></figcaption>`;
      grid.appendChild(tile);
      try {
        const capture = await invoke('launcher_capture_client', { pid: row.pid });
        const bytes = new Uint8Array(capture.png || []);
        const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
        urls.add(url);
        const shot = tile.querySelector('.wp-shot');
        shot.innerHTML = `<img src="${url}" alt="Снимок окна ${escapeHtml(rowLabel(row))}" width="${capture.width}" height="${capture.height}" />`;
      } catch (error) {
        tile.querySelector('.wp-shot').innerHTML = `<span class="wp-error">${escapeHtml(
          String(error?.message || error)
        )}</span>`;
      }
    }
    status.textContent = `Снимков: ${rows.length}. Это разовый кадр, не видеопоток.`;
    busy = false;
  };

  ov.foot.querySelector('[data-wp-close]').onclick = () => ov.close();
  ov.foot.querySelector('[data-wp-refresh]').onclick = () => {
    void load().catch(error => toast(String(error?.message || error), 'error'));
  };
  const liveButton = ov.foot.querySelector('[data-wp-live]');
  liveButton.onclick = () => {
    if (liveTimer) {
      clearInterval(liveTimer);
      liveTimer = null;
      liveButton.textContent = '⏱ Автообновление: выкл';
      return;
    }
    liveButton.textContent = '⏱ Автообновление: каждые 5 с';
    void load().catch(error => toast(String(error?.message || error), 'error'));
    liveTimer = setInterval(() => {
      void load().catch(error => toast(String(error?.message || error), 'error'));
    }, 5000);
  };
  void load().catch(error => {
    status.textContent = String(error?.message || error);
    busy = false;
  });
  return ov;
}
