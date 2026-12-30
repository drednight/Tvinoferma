// js/settings/processesPanel.js
// Панель «Процессы Твинофермы» в настройках и подробное модальное окно.
// Показывает потребление основного процесса, помощника администратора и
// процессов WebView2. Опрос идёт только пока панель/окно открыты и видимы;
// в фоне таймеров нет.

import { escapeHtml, copyToClipboard } from '../core/utils.js';
import { toast, showModal } from '../core/ui.js';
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

let modalOverlay = null;
let modalTimer = null;
let modalBusy = false;
let modalLastSnapshot = null;
let modalLastFetchAt = 0;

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

function formatDateTime(ms) {
  if (!ms) return '—';
  return new Date(Number(ms)).toLocaleString('ru-RU');
}

const roleLabel = role => PROCESS_ROLE_LABELS[role] || role || 'Процесс';

function selectorsIn(root) {
  return {
    summary: root.querySelector('[data-processes-summary], #processes-summary'),
    table: root.querySelector('[data-processes-table-wrap], #processes-table-wrap'),
    warning: root.querySelector('[data-processes-warning], #processes-warning'),
    status: root.querySelector('[data-processes-status], #processes-status')
  };
}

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

function detailRowHtml(process) {
  const accessible = process.accessible !== false;
  const value = (text, unavailable = '—') => (accessible ? text : unavailable);
  const profile = process.profile ? escapeHtml(process.profile) : '—';
  return `<tr data-processes-detail-row data-pid="${Number(process.pid)}" data-role="${escapeHtml(process.role || '')}">
    <td><span class="app-proc-role app-proc-role-${escapeHtml(process.role || 'other')}">${escapeHtml(roleLabel(process.role))}</span></td>
    <td><b>${escapeHtml(process.name || '—')}</b>${accessible ? '' : ' <span class="muted">· нет доступа</span>'}</td>
    <td>${Number(process.pid) || 0}</td>
    <td>${Number(process.parentPid) || 0}</td>
    <td>${profile}</td>
    <td>${escapeHtml(formatDateTime(process.startTimeMs))}</td>
    <td class="app-proc-num">${escapeHtml(value(formatCpu(process.cpuPercent)))}</td>
    <td class="app-proc-num">${escapeHtml(value(formatProcessBytes(process.workingSetBytes)))}</td>
    <td class="app-proc-num">${escapeHtml(value(formatProcessBytes(process.peakWorkingSetBytes)))}</td>
    <td class="app-proc-num">${escapeHtml(value(formatProcessBytes(process.privateBytes)))}</td>
    <td class="app-proc-num">${escapeHtml(value(formatProcessBytes(process.pagefileBytes)))}</td>
    <td class="app-proc-num">${Number(process.threads) || 0}</td>
    <td class="app-proc-num">${escapeHtml(value(String(Number(process.handles) || 0), '—'))}</td>
    <td class="app-proc-num">${escapeHtml(value(formatProcessBytes(process.ioReadBytes)))}</td>
    <td class="app-proc-num">${escapeHtml(value(formatProcessBytes(process.ioWriteBytes)))}</td>
  </tr>`;
}

export function renderProcessesSnapshot(root, snapshot, { detailed = false } = {}) {
  if (!root) return;
  const { summary, table, warning, status } = selectorsIn(root);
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
    if (!processes.length) {
      table.innerHTML = '<p class="muted">Процессы не найдены.</p>';
    } else if (detailed) {
      table.innerHTML = `<table class="app-proc-table app-proc-table-detailed">
        <thead><tr><th>Роль</th><th>Процесс</th><th>PID</th><th>Родитель</th><th>Профиль</th><th>Запущен</th><th>CPU</th><th>Память</th><th>Пик</th><th>Частная</th><th>Файл</th><th>Потоки</th><th>Дескр.</th><th>Чтение</th><th>Запись</th></tr></thead>
        <tbody>${processes.map(detailRowHtml).join('')}</tbody>
      </table>`;
    } else {
      table.innerHTML = `<table class="app-proc-table">
        <thead><tr><th>Роль</th><th>Процесс</th><th>PID</th><th>Профиль</th><th>CPU</th><th>Память</th><th>Частная</th><th>Потоки</th><th>Дескр.</th><th>I/O</th></tr></thead>
        <tbody>${processes.map(rowHtml).join('')}</tbody>
      </table>`;
    }
  }
  if (warning) {
    warning.hidden = !snapshot.warning;
    warning.textContent = snapshot.warning || '';
  }
  if (status) {
    status.textContent = `Обновлено: ${formatTime(snapshot.sampledAtMs)} · автообновление ${POLL_MS / 1000} с, пока блок открыт`;
  }
}

export function processesCopyText(snapshot = lastSnapshot, { detailed = false } = {}) {
  if (!snapshot?.supported || !Array.isArray(snapshot.processes)) return 'Нет данных о процессах.';
  const lines = [
    'Твиноферма — процессы приложения',
    `Время: ${new Date(Number(snapshot.sampledAtMs) || Date.now()).toLocaleString('ru-RU')}`,
    `Процессов: ${snapshot.processCount}; CPU: ${formatCpu(snapshot.totalCpuPercent)}; память: ${formatProcessBytes(snapshot.totalWorkingSetBytes)}; частная: ${formatProcessBytes(snapshot.totalPrivateBytes)}`,
    ''
  ];
  for (const p of snapshot.processes) {
    const accessible = p.accessible !== false;
    const cpu = accessible ? formatCpu(p.cpuPercent) : '—';
    const mem = accessible ? formatProcessBytes(p.workingSetBytes) : '—';
    const priv = accessible ? formatProcessBytes(p.privateBytes) : '—';
    const base = `${roleLabel(p.role)} | ${p.name} | PID ${p.pid}${detailed ? ` | родитель ${p.parentPid} | запущен ${formatDateTime(p.startTimeMs)}` : ''} | профиль: ${p.profile || '—'} | CPU ${cpu} | память ${mem} | частная ${priv}`;
    if (!detailed) {
      lines.push(`${base} | потоки ${p.threads || 0}`);
      continue;
    }
    lines.push(
      `${base} | пик ${accessible ? formatProcessBytes(p.peakWorkingSetBytes) : '—'} | файл ${accessible ? formatProcessBytes(p.pagefileBytes) : '—'} | потоки ${p.threads || 0} | дескр. ${accessible ? p.handles || 0 : '—'} | чтение ${accessible ? formatProcessBytes(p.ioReadBytes) : '—'} | запись ${accessible ? formatProcessBytes(p.ioWriteBytes) : '—'}`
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

function isModalActive() {
  return !!modalOverlay?.isConnected && document.hidden !== true && document.visibilityState !== 'hidden';
}

function stopPolling() {
  if (timer) clearTimeout(timer);
  timer = null;
}

function stopModalPolling() {
  if (modalTimer) clearTimeout(modalTimer);
  modalTimer = null;
}

function schedulePoll(delay = POLL_MS) {
  stopPolling();
  if (!isPanelActive() || isModalActive()) return;
  timer = setTimeout(() => {
    timer = null;
    if (isPanelActive() && !isModalActive()) void refreshProcesses({ auto: true });
  }, delay);
}

function scheduleModalPoll(delay = POLL_MS) {
  stopModalPolling();
  if (!isModalActive()) return;
  modalTimer = setTimeout(() => {
    modalTimer = null;
    if (isModalActive()) void refreshModal({ auto: true });
  }, delay);
}

function setStatus(text, root = document.getElementById('processes-panel')) {
  const status = root?.querySelector('[data-processes-status], #processes-status');
  if (status) status.textContent = text;
}

async function invokeSnapshot() {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke('app_processes_snapshot');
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
    const snapshot = await invokeSnapshot();
    if (!isPanelActive() || isModalActive()) return;
    lastSnapshot = snapshot;
    renderProcessesSnapshot(root, snapshot);
  } catch (error) {
    if (isPanelActive()) {
      setStatus(`Не удалось получить процессы: ${String(error?.message || error || 'ошибка')}`);
    }
  } finally {
    busy = false;
    if (isPanelActive() && !isModalActive()) schedulePoll();
  }
}

async function refreshModal({ auto = false } = {}) {
  const root = modalOverlay?.querySelector('#processes-modal-root');
  if (!root || modalBusy) return;
  if (auto && Date.now() - modalLastFetchAt < 1000) return;
  if (!isTauri()) {
    stopModalPolling();
    renderProcessesSnapshot(root, {
      supported: false,
      warning: 'Диагностика процессов доступна только в настольной версии.'
    });
    return;
  }
  modalBusy = true;
  modalLastFetchAt = Date.now();
  if (!auto) setStatus('Обновляем…', root);
  try {
    const snapshot = await invokeSnapshot();
    if (!isModalActive()) return;
    modalLastSnapshot = snapshot;
    lastSnapshot = snapshot;
    renderProcessesSnapshot(root, snapshot, { detailed: true });
  } catch (error) {
    if (isModalActive()) {
      setStatus(`Не удалось получить процессы: ${String(error?.message || error || 'ошибка')}`, root);
    }
  } finally {
    modalBusy = false;
    if (isModalActive()) scheduleModalPoll();
  }
}

async function copyReport(snapshot, { detailed = false } = {}) {
  if (!snapshot) {
    toast('Нет данных о процессах. Откройте блок и дождитесь обновления.', 'warning');
    return;
  }
  const ok = await copyToClipboard(processesCopyText(snapshot, { detailed }));
  toast(ok ? 'Отчёт о процессах скопирован' : 'Не удалось скопировать отчёт', ok ? 'success' : 'error');
}

async function currentOrFetchSnapshot() {
  if (lastSnapshot) return lastSnapshot;
  if (!isTauri()) return null;
  try {
    return await invokeSnapshot();
  } catch {
    return null;
  }
}

export function openProcessesModal() {
  if (modalOverlay?.isConnected) return modalOverlay;
  stopPolling();
  let overlay;
  overlay = showModal({
    title: 'Процессы Твинофермы — подробно',
    wide: true,
    content: `<div id="processes-modal-root" class="app-proc-modal">
      <p class="muted" style="margin-top: 0;">Подробный снимок обновляется автоматически, пока окно открыто. Показаны только процессы Твинофермы, помощник администратора и процессы WebView2 — игровые окна и другие программы не учитываются.</p>
      <div class="app-proc-summary" data-processes-summary aria-live="polite">Загружаем сведения о процессах…</div>
      <div class="row gap" style="margin: 10px 0; flex-wrap: wrap; align-items: center;">
        <button type="button" class="btn secondary small" id="processes-modal-refresh">↻ Обновить</button>
        <button type="button" class="btn ghost small" id="processes-modal-copy">📋 Скопировать подробный отчёт</button>
        <span class="muted" data-processes-status role="status"></span>
      </div>
      <div class="app-proc-table-wrap" data-processes-table-wrap></div>
      <p class="tf-warn" data-processes-warning style="margin: 8px 0 0;" hidden></p>
      <p class="muted" style="margin: 10px 0 0;">«Память» — рабочий набор процесса, «Пик» — максимальный рабочий набор, «Частная» — выделенная процессу память, «Файл» — память в файле подкачки. CPU показан в процентах от всех логических ядер.</p>
    </div>`,
    submitText: 'Закрыть',
    cancelText: null,
    onSubmit: () => {},
    onClose: () => {
      stopModalPolling();
      if (modalOverlay === overlay) modalOverlay = null;
      if (isPanelActive()) {
        lastFetchAt = 0;
        void refreshProcesses({ auto: true });
      }
    }
  });
  modalOverlay = overlay;
  if (!overlay) return null;
  overlay.querySelector('#processes-modal-refresh')?.addEventListener('click', () => {
    void refreshModal();
  });
  overlay.querySelector('#processes-modal-copy')?.addEventListener('click', async () => {
    const snap = modalLastSnapshot || (await currentOrFetchSnapshot());
    await copyReport(snap, { detailed: true });
  });
  const root = overlay.querySelector('#processes-modal-root');
  if (lastSnapshot && root) {
    modalLastSnapshot = lastSnapshot;
    renderProcessesSnapshot(root, lastSnapshot, { detailed: true });
  }
  void refreshModal();
  return overlay;
}

export function bindProcessesPanel() {
  const panel = panelElement();
  if (!panel || panel.dataset.processesBound === '1') return;
  panel.dataset.processesBound = '1';
  panel.addEventListener('toggle', () => {
    if (panel.open) void refreshProcesses();
    else stopPolling();
  });
  document.getElementById('processes-open-modal')?.addEventListener('click', () => {
    openProcessesModal();
  });
  document.getElementById('processes-refresh')?.addEventListener('click', () => {
    void refreshProcesses();
  });
  document.getElementById('processes-copy')?.addEventListener('click', async () => {
    const snap = await currentOrFetchSnapshot();
    if (!snap) {
      await copyReport(null);
      return;
    }
    lastSnapshot = snap;
    renderProcessesSnapshot(document.getElementById('processes-panel'), snap);
    await copyReport(snap);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopPolling();
      stopModalPolling();
    } else if (isModalActive()) void refreshModal({ auto: true });
    else if (isPanelActive()) void refreshProcesses({ auto: true });
  });
  if (typeof IntersectionObserver !== 'undefined') {
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        if (isPanelActive() && !timer && !busy && !isModalActive()) void refreshProcesses({ auto: true });
      } else stopPolling();
    });
    observer.observe(panel);
  }
}
