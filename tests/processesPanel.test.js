// Панель «Процессы Твинофермы» в настройках: отрисовка снимка и опрос только
// пока блок открыт и виден.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  copyToClipboard: vi.fn(async () => true),
  toast: vi.fn()
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('../js/core/utils.js', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, copyToClipboard: mocks.copyToClipboard };
});
vi.mock('../js/core/ui.js', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, toast: mocks.toast };
});

import {
  bindProcessesPanel,
  formatProcessBytes,
  processesCopyText,
  renderProcessesSnapshot
} from '../js/settings/processesPanel.js';

const snapshot = {
  supported: true,
  sampledAtMs: 1700000000000,
  processCount: 3,
  totalCpuPercent: 12.5,
  totalWorkingSetBytes: 150 * 1024 * 1024,
  totalPrivateBytes: 100 * 1024 * 1024,
  warning: 'Часть данных недоступна.',
  processes: [
    {
      pid: 10,
      parentPid: 1,
      name: 'tvinoferma.exe',
      role: 'main',
      profile: null,
      startTimeMs: 1699999999000,
      cpuPercent: 5.5,
      workingSetBytes: 50 * 1024 * 1024,
      peakWorkingSetBytes: 70 * 1024 * 1024,
      privateBytes: 40 * 1024 * 1024,
      pagefileBytes: 45 * 1024 * 1024,
      threads: 20,
      handles: 300,
      ioReadBytes: 1024,
      ioWriteBytes: 2048,
      accessible: true
    },
    {
      pid: 11,
      parentPid: 10,
      name: 'tvinoferma.exe',
      role: 'helper',
      profile: null,
      cpuPercent: 0,
      workingSetBytes: 0,
      privateBytes: 0,
      threads: 4,
      handles: 0,
      ioReadBytes: 0,
      ioWriteBytes: 0,
      accessible: false
    },
    {
      pid: 12,
      parentPid: 10,
      name: 'msedgewebview2.exe',
      role: 'webview_renderer',
      profile: 'пул 2',
      startTimeMs: 1699999999100,
      cpuPercent: 7,
      workingSetBytes: 100 * 1024 * 1024,
      peakWorkingSetBytes: 120 * 1024 * 1024,
      privateBytes: 60 * 1024 * 1024,
      pagefileBytes: 65 * 1024 * 1024,
      threads: 12,
      handles: 180,
      ioReadBytes: 4096,
      ioWriteBytes: 8192,
      accessible: true
    }
  ]
};

function mountPanel(open = true) {
  document.body.innerHTML = `<details id="settings-processes" ${open ? 'open' : ''}>
    <summary>Процессы</summary>
    <div id="processes-panel">
      <div id="processes-summary"></div>
      <button id="processes-open-modal"></button>
      <button id="processes-refresh"></button>
      <button id="processes-copy"></button>
      <span id="processes-status"></span>
      <div id="processes-table-wrap"></div>
      <p id="processes-warning" hidden></p>
    </div>
  </details>
  <div id="modal-root"></div>`;
  const panel = document.getElementById('settings-processes');
  panel.getClientRects = () => (panel.open ? [{}] : []);
  return panel;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  window.__TAURI_INTERNALS__ = {};
  document.body.innerHTML = '';
});

describe('Процессы Твинофермы в настройках', () => {
  it('рисует сводку, роли, профиль и недоступные поля без падения', () => {
    mountPanel();
    const root = document.getElementById('processes-panel');
    renderProcessesSnapshot(root, snapshot);
    expect(root.querySelector('#processes-summary').textContent).toContain('12.5%');
    expect(root.querySelector('#processes-summary').textContent).toContain('Процессов3');
    const rows = [...root.querySelectorAll('[data-processes-row]')];
    expect(rows).toHaveLength(3);
    expect(rows[0].dataset.role).toBe('main');
    expect(rows[2].textContent).toContain('WebView2 · окно / рендер');
    expect(rows[2].textContent).toContain('пул 2');
    expect(rows[1].textContent).toContain('нет доступа');
    expect(rows[1].querySelectorAll('td')[4].textContent).toBe('—');
    expect(root.querySelector('#processes-warning').hidden).toBe(false);
    expect(root.querySelector('#processes-warning').textContent).toContain('недоступна');
    expect(root.querySelector('#processes-status').textContent).toContain('автообновление');
  });

  it('форматирует байты и собирает текстовый отчёт', () => {
    expect(formatProcessBytes(1024)).toBe('1.0 КБ');
    expect(formatProcessBytes(5 * 1024 * 1024)).toBe('5.0 МБ');
    const text = processesCopyText(snapshot);
    expect(text).toContain('PID 10');
    expect(text).toContain('WebView2 · окно / рендер');
    expect(text).toContain('профиль: пул 2');
    const detailed = processesCopyText(snapshot, { detailed: true });
    expect(detailed).toContain('родитель 10');
    expect(detailed).toContain('пик');
    expect(processesCopyText(null)).toContain('Нет данных');
  });

  it('рисует подробную таблицу с родителем, запуском, пиком и файлом подкачки', () => {
    mountPanel();
    const root = document.getElementById('processes-panel');
    renderProcessesSnapshot(root, snapshot, { detailed: true });
    const rows = [...root.querySelectorAll('[data-processes-detail-row]')];
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('70.0 МБ');
    expect(rows[0].textContent).toContain('45.0 МБ');
    expect(rows[1].textContent).toContain('нет доступа');
    expect(root.querySelector('thead').textContent).toContain('Родитель');
    expect(root.querySelector('thead').textContent).toContain('Запущен');
    expect(root.querySelector('thead').textContent).toContain('Пик');
  });

  it('опрашивает процессы только пока блок открыт и виден', async () => {
    vi.useFakeTimers();
    const panel = mountPanel(false);
    mocks.invoke.mockResolvedValue(snapshot);
    bindProcessesPanel();
    expect(mocks.invoke).not.toHaveBeenCalled();
    panel.open = true;
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(panel.querySelectorAll('[data-processes-row]')).toHaveLength(3);
    panel.open = false;
    panel.dispatchEvent(new Event('toggle'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('открывает подробное модальное окно и останавливает опрос после закрытия', async () => {
    vi.useFakeTimers();
    mountPanel(false);
    mocks.invoke.mockResolvedValue(snapshot);
    bindProcessesPanel();
    document.getElementById('processes-open-modal').click();
    await vi.advanceTimersByTimeAsync(0);
    const overlay = document.querySelector('.modal-overlay');
    expect(overlay).not.toBeNull();
    expect(overlay.querySelectorAll('[data-processes-detail-row]')).toHaveLength(3);
    expect(overlay.textContent).toContain('Процессы Твинофермы — подробно');
    expect(overlay.textContent).toContain('Родитель');
    expect(overlay.textContent).toContain('Пик');
    const calls = mocks.invoke.mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(1);
    overlay.querySelector('.modal-footer .primary').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.modal-overlay')).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.invoke).toHaveBeenCalledTimes(calls);
    vi.useRealTimers();
  });

  it('не запускает опрос у закрытого блока и умеет показать недоступность', async () => {
    vi.useFakeTimers();
    const panel = mountPanel(false);
    bindProcessesPanel();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.invoke).not.toHaveBeenCalled();
    delete window.__TAURI_INTERNALS__;
    const root = document.getElementById('processes-panel');
    renderProcessesSnapshot(root, { supported: false, warning: 'Только Windows' });
    expect(root.querySelector('#processes-summary').textContent).toContain('Только Windows');
    expect(root.querySelector('#processes-table-wrap').innerHTML).toBe('');
    panel.open = true;
    panel.getClientRects = () => [{}];
    panel.dataset.processesBound = '';
    bindProcessesPanel();
    panel.dispatchEvent(new Event('toggle'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.invoke).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
