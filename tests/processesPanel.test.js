// «Процессы Твинофермы»: в настройках только кнопка, подробный список и опрос —
// в модальном окне. Опрос идёт только пока окно открыто и видимо.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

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
  processGroups,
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

function mountRenderRoot() {
  const root = document.createElement('div');
  root.innerHTML = `<div id="processes-summary"></div>
    <span id="processes-status"></span>
    <div id="processes-table-wrap"></div>
    <p id="processes-warning" hidden></p>`;
  document.body.appendChild(root);
  return root;
}

function mountSettingsPage() {
  document.body.innerHTML = `<details id="settings-processes">
    <summary>Процессы Твинофермы</summary>
    <p>Описание</p>
    <button id="processes-open-modal"></button>
  </details>
  <div id="modal-root"></div>`;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  window.__TAURI_INTERNALS__ = {};
  document.body.innerHTML = '';
});

describe('Процессы Твинофермы в настройках и отдельном окне', () => {
  it('в разметке настроек нет списка процессов — только кнопка открытия окна', () => {
    const html = readFileSync('index.html', 'utf8');
    const start = html.indexOf('id="settings-processes"');
    const end = html.indexOf('</details>', start);
    expect(start).toBeGreaterThan(-1);
    const panel = html.slice(start, end);
    expect(panel).toContain('id="processes-open-modal"');
    expect(panel).not.toContain('processes-table-wrap');
    expect(panel).not.toContain('processes-summary');
    expect(panel).not.toContain('processes-refresh');
    expect(panel).not.toContain('processes-copy');
    expect(panel).not.toContain('data-processes-row');
  });

  it('рисует сводку, роли, профиль и недоступные поля без падения', () => {
    const root = mountRenderRoot();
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
    expect(detailed).toContain('=== Твиноферма · основное окно');
    expect(detailed).toContain('=== WebView2 · пул 2');
    expect(processesCopyText(null)).toContain('Нет данных');
  });

  it('группирует WebView2-процессы по корневому browser-процессу', () => {
    const processes = [
      { pid: 1, parentPid: 0, role: 'main', profile: null, cpuPercent: 1, workingSetBytes: 10, privateBytes: 5 },
      {
        pid: 2,
        parentPid: 1,
        role: 'webview_browser',
        profile: 'пул 0',
        cpuPercent: 1,
        workingSetBytes: 100,
        privateBytes: 50
      },
      {
        pid: 3,
        parentPid: 2,
        role: 'webview_gpu',
        profile: 'пул 0',
        cpuPercent: 2,
        workingSetBytes: 200,
        privateBytes: 80
      },
      {
        pid: 4,
        parentPid: 1,
        role: 'webview_browser',
        profile: 'профиль abc',
        cpuPercent: 0.5,
        workingSetBytes: 120,
        privateBytes: 60
      },
      {
        pid: 5,
        parentPid: 4,
        role: 'webview_renderer',
        profile: 'профиль abc',
        cpuPercent: 1.5,
        workingSetBytes: 180,
        privateBytes: 90
      }
    ];
    const { groups, processes: withGroups } = processGroups({ processes });
    expect(groups.map(group => [group.rootPid, group.rootRole, group.processCount])).toEqual([
      [1, 'main', 1],
      [4, 'webview', 2],
      [2, 'webview', 2]
    ]);
    expect(groups[1].privateBytes).toBe(150);
    expect(withGroups.find(process => process.pid === 3).groupPid).toBe(2);
    expect(withGroups.find(process => process.pid === 5).groupPid).toBe(4);
  });

  it('рисует подробную таблицу с группами, родителем, запуском и пиком памяти', () => {
    const root = mountRenderRoot();
    renderProcessesSnapshot(root, snapshot, { detailed: true });
    const rows = [...root.querySelectorAll('[data-processes-detail-row]')];
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('70.0 МБ');
    expect(rows[0].textContent).toContain('45.0 МБ');
    expect(root.querySelector('[data-processes-detail-row][data-pid="11"]').textContent).toContain('нет доступа');
    expect(root.querySelector('thead').textContent).toContain('Родитель');
    expect(root.querySelector('thead').textContent).toContain('Запущен');
    expect(root.querySelector('thead').textContent).toContain('Пик');
    expect(root.querySelectorAll('[data-processes-group]')).toHaveLength(3);
    expect(root.textContent).toContain('Твиноферма · основное окно');
    expect(root.textContent).toContain('WebView2 · пул 2');
  });

  it('не запускает опрос в настройках, пока подробное окно не открыто', async () => {
    vi.useFakeTimers();
    mountSettingsPage();
    bindProcessesPanel();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.invoke).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('открывает подробное модальное окно и останавливает опрос после закрытия', async () => {
    vi.useFakeTimers();
    mountSettingsPage();
    mocks.invoke.mockResolvedValue(snapshot);
    bindProcessesPanel();
    document.getElementById('processes-open-modal').click();
    await vi.advanceTimersByTimeAsync(0);
    const overlay = document.querySelector('.modal-overlay');
    expect(overlay).not.toBeNull();
    expect(overlay.querySelectorAll('[data-processes-detail-row]')).toHaveLength(3);
    expect(overlay.querySelectorAll('[data-processes-group]')).toHaveLength(3);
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

  it('в браузерном режиме показывает недоступность без запуска IPC', async () => {
    vi.useFakeTimers();
    mountSettingsPage();
    delete window.__TAURI_INTERNALS__;
    bindProcessesPanel();
    document.getElementById('processes-open-modal').click();
    await vi.advanceTimersByTimeAsync(0);
    const overlay = document.querySelector('.modal-overlay');
    expect(overlay.textContent).toContain('доступна только в настольной версии');
    expect(mocks.invoke).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.invoke).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
