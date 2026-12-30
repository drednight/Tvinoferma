// js/settings/processesPanel.js
// Панель «Процессы Твинофермы» в настройках: показывает потребление основного
// процесса, помощника администратора и процессов WebView2. Опрос идёт только
// пока панель открыта и видна; в фоне таймеров нет.

import { escapeHtml, copyToClipboard } from '../core/utils.js';
import { toast } from '../core/ui.js';
import { isTauri } from '../core/storage.js';

const POLL_MS = 2500;

export const PROCESS_ROLE_LABELS = {
  main: 'Твиноферма · основной',
  helper: 'Помощник администратора',
  webview_browser: 'WebView2 · браузер',
  webview_gpu: 'WebView2 · GPU',
  webview_renderer: 'WebView2 · окно / рендер',
  webview_utility: 'WebView2 · служба',
  webview_crashpad: 'WebView2 · crashpad',
  webview_other: 'WebView2 · процесс'
};

let timer = null;
let busy = false;
let lastSnapshot = null;
let lastFetchAt = 0;

export function formatProcessBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${Math.round(n)} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} МБ`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} ГБ`;
}

const formatCpu = value => `${(Number(value) || 0).toFixed(1)}%`;

function formatTime(ms) {
  const date = new Date(Number(ms) || Date.now());
  return date.toLocaleTimeString('ru-RU');
}

const roleLabel = role => PROCESS_ROLE_LABELS[role] || role || 'Процесс';

function rowHtml(process) {
  const accessible = process.accessible !== false;
  const memory = accessible ? formatProcessBytes(process.workingSetBytes) : '—';
  const privateMemory = accessible ? formatProcessBytes(process.privateBytes) : '—';
  const cpu = accessible ? formatCpu(process.cpuPercent) : '—';
  const io = accessible ? formatProcessBytes((process.ioReadBytes || 0) + (process.ioWriteBytes || 0)) : '—';
  const profile = process.profile ? escapeHtml(process.profile) : '—';
  return `<tr data-processes-row data-pid="${Number(process.pid)}" data-role="${escapeHtml(process.role || '')}">
    <td><span class="app-proc-role app-proc-role-${escapeHtml(process.role || 'other')}">${escapeHtml(roleLabel(process.role))}</span></td>
    <td><b>${escapeHtml(process.name || '—')}</b>${accessible ? '' : ' <span class="muted">· нет доступа</span>'}</td>
    <td>${Number(process.pid) || 0}</td>
    <td>${profile}</td>
    <td class="app-proc-num">${escapeHtml(cpu)}</td>
    <td class="app-proc-num">${escapeHtml(memory)}</td>
    <td class="app-proc-num">${escapeHtml(privateMemory)}</td>
    <td class="app-proc-num">${Number(process.threads) || 0}</td>
    <td class="app-proc-num">${accessible ? Number(process.handles) || 0 : '—'}</td>
    <td class="app-proc-num">${escapeHtml(io)}</td>
  </tr>`;
}

export function renderProcessesSnapshot(root, snapshot) {
  if (!root) return;
  const summary = root.querySelector('#processes-summary');
  const table = root.querySelector('#processes-table-wrap');
  const warning = root.querySelector('#processes-warning');
  const status = root.querySelector('#processes-status');
  if (!snapshot || snapshot.supported === false) {
    if (summary) summary.textContent = snapshot?.warning || 'Диагностика процессов недоступна.';
    if (table) table.innerHTML = '';
    if (warning) warning.hidden = true;
    if (status) status.textContent = '';
    return;
  }
  if (summary) {
    summary.innerHTML = `<div class="app-proc-cards">
      <div class="app-proc-card"><span>Процессов</span><b>${Number(snapshot.processCount) || 0}</b></div>
      <div class="app-proc-card"><span>CPU</span><b>${escapeHtml(formatCpu(snapshot.totalCpuPercent))}</b></div>
      <div class="app-proc-card"><span>Память</span><b>${escapeHtml(formatProcessBytes(snapshot.totalWorkingSetBytes))}</b></div>
      <div class="app-proc-card"><span>Частная память</span><b>${escapeHtml(formatProcessBytes(snapshot.totalPrivateBytes))}</b></div>
    </div>`;
  }
  const processes = Array.isArray(snapshot.processes) ? snapshot.processes : [];
  if (table) {
    table.innerHTML = processes.length
      ? `<table class="app-proc-table">
          <thead><tr><th>Роль</th><th>Процесс</th><th>PID</th><th>Профиль</th><th>CPU</th><th>Память</th><th>Частная</th><th>Потоки</th><th>Дескр.</th><th>I/O</th></tr></thead>
          <tbody>${processes.map(rowHtml).join('')}</tbody>
        </table>`
      : '<p class="muted">Процессы не найдены.</p>';
  }
  if (warning) {
    warning.hidden = !snapshot.warning;
    warning.textContent = snapshot.warning || '';
  }
  if (status) {
    status.textContent = `Обновлено: ${formatTime(snapshot.sampledAtMs)} · автообновление ${POLL_MS / 1000} с, пока блок открыт`;
  }
}

export function processesCopyText(snapshot = lastSnapshot) {
  if (!snapshot?.supported || !Array.isArray(snapshot.processes)) return 'Нет данных о процессах.';
  const lines = [
    'Твиноферма — процессы приложения',
    `Время: ${new Date(Number(snapshot.sampledAtMs) || Date.now()).toLocaleString('ru-RU')}`,
    `Процессов: ${snapshot.processCount}; CPU: ${formatCpu(snapshot.totalCpuPercent)}; память: ${formatProcessBytes(snapshot.totalWorkingSetBytes)}; частная: ${formatProcessBytes(snapshot.totalPrivateBytes)}`,
    ''
  ];
  for (const p of snapshot.processes) {
    const cpu = p.accessible === false ? '—' : formatCpu(p.cpuPercent);
    const mem = p.accessible === false ? '—' : formatProcessBytes(p.workingSetBytes);
    const priv = p.accessible === false ? '—' : formatProcessBytes(p.privateBytes);
    lines.push(
      `${roleLabel(p.role)} | ${p.name} | PID ${p.pid} | профиль: ${p.profile || '—'} | CPU ${cpu} | память ${mem} | частная ${priv} | потоки ${p.threads || 0}`
    );
  }
  if (snapshot.warning) lines.push('', snapshot.warning);
  return lines.join('\n');
}

function panelElement() {
  return document.getElementById('settings-processes');
}

function isPanelActive() {
  const panel = panelElement();
  if (!panel?.open) return false;
  if (document.hidden === true || document.visibilityState === 'hidden') return false;
  // Скрытый раздел настроек имеет пустой список прямоугольников.
  return panel.getClientRects().length > 0;
}

function stopPolling() {
  if (timer) clearTimeout(timer);
  timer = null;
}

function schedulePoll(delay = POLL_MS) {
  stopPolling();
  if (!isPanelActive()) return;
  timer = setTimeout(() => {
    timer = null;
    if (isPanelActive()) void refreshProcesses({ auto: true });
  }, delay);
}

function setStatus(text) {
  const status = document.querySelector('#processes-status');
  if (status) status.textContent = text;
}

async function refreshProcesses({ auto = false } = {}) {
  const root = document.getElementById('processes-panel');
  if (!root || busy) return;
  if (auto && Date.now() - lastFetchAt < 1000) return;
  if (!isTauri()) {
    stopPolling();
    renderProcessesSnapshot(root, {
      supported: false,
      warning: 'Диагностика процессов доступна только в настольной версии.'
    });
    return;
  }
  busy = true;
  lastFetchAt = Date.now();
  if (!auto) setStatus('Обновляем…');
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const snapshot = await invoke('app_processes_snapshot');
    if (!isPanelActive()) return;
    lastSnapshot = snapshot;
    renderProcessesSnapshot(root, snapshot);
  } catch (error) {
    if (isPanelActive()) {
      setStatus(`Не удалось получить процессы: ${String(error?.message || error || 'ошибка')}`);
    }
  } finally {
    busy = false;
    if (isPanelActive()) schedulePoll();
  }
}

export function bindProcessesPanel() {
  const panel = panelElement();
  if (!panel || panel.dataset.processesBound === '1') return;
  panel.dataset.processesBound = '1';
  panel.addEventListener('toggle', () => {
    if (panel.open) void refreshProcesses();
    else stopPolling();
  });
  document.getElementById('processes-refresh')?.addEventListener('click', () => {
    void refreshProcesses();
  });
  document.getElementById('processes-copy')?.addEventListener('click', async () => {
    const snap =
      lastSnapshot ||
      (await (async () => {
        if (!isTauri()) return null;
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          return await invoke('app_processes_snapshot');
        } catch {
          return null;
        }
      })());
    if (!snap) {
      toast('Нет данных о процессах. Откройте блок и дождитесь обновления.', 'warning');
      return;
    }
    lastSnapshot = snap;
    renderProcessesSnapshot(document.getElementById('processes-panel'), snap);
    const ok = await copyToClipboard(processesCopyText(snap));
    toast(ok ? 'Отчёт о процессах скопирован' : 'Не удалось скопировать отчёт', ok ? 'success' : 'error');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopPolling();
    else if (isPanelActive()) void refreshProcesses({ auto: true });
  });
  if (typeof IntersectionObserver !== 'undefined') {
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        if (isPanelActive() && !timer && !busy) void refreshProcesses({ auto: true });
      } else stopPolling();
    });
    observer.observe(panel);
  }
}
