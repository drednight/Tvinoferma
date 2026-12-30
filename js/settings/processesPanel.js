// js/settings/processesPanel.js
// Кнопка «Процессы Твинофермы» в настройках и подробное модальное окно.
// Показывает потребление основного процесса, помощника администратора и
// процессов WebView2, сгруппированных по окружениям. Опрос идёт только пока
// модальное окно открыто и видимо; в настройках списка и фоновых таймеров нет.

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

export const PROCESS_GROUP_LABELS = {
  main: 'Твиноферма · основное окно',
  helper: 'Помощник администратора',
  webview: 'WebView2'
};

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
const isWebviewRole = role => typeof role === 'string' && role.startsWith('webview_');

/** Собрать группы WebView2/основного процесса; старые снимки без groups тоже поддерживаются. */
export function processesWithGroups(snapshot) {
  const processes = (Array.isArray(snapshot?.processes) ? snapshot.processes : []).map(process => ({ ...process }));
  const byPid = new Map(processes.map(process => [Number(process.pid), process]));
  for (const process of processes) {
    if (process.groupPid) continue;
    if (!isWebviewRole(process.role)) {
      process.groupPid = Number(process.pid);
      continue;
    }
    let current = Number(process.pid);
    for (let depth = 0; depth < 16; depth++) {
      const parent = byPid.get(current);
      if (!parent) break;
      const parentPid = Number(parent.parentPid);
      const parentProcess = byPid.get(parentPid);
      if (!parentProcess || !isWebviewRole(parentProcess.role)) break;
      current = parentPid;
    }
    process.groupPid = current;
  }
  return processes;
}

export function processGroups(snapshot) {
  const processes = processesWithGroups(snapshot);
  if (Array.isArray(snapshot?.groups) && snapshot.groups.length) {
    return { processes, groups: snapshot.groups.map(group => ({ ...group })) };
  }
  const byGroup = new Map();
  for (const process of processes) {
    const pid = Number(process.groupPid);
    let group = byGroup.get(pid);
    if (!group) {
      const root = processes.find(item => Number(item.pid) === pid);
      const rootRole = !root
        ? 'webview'
        : root.role === 'main'
          ? 'main'
          : root.role === 'helper'
            ? 'helper'
            : 'webview';
      group = {
        rootPid: pid,
        rootRole,
        profile: root?.profile || null,
        processCount: 0,
        cpuPercent: 0,
        workingSetBytes: 0,
        privateBytes: 0
      };
      byGroup.set(pid, group);
    }
    group.processCount += 1;
    group.cpuPercent += Number(process.cpuPercent) || 0;
    group.workingSetBytes += Number(process.workingSetBytes) || 0;
    group.privateBytes += Number(process.privateBytes) || 0;
    if (!group.profile && process.profile) group.profile = process.profile;
  }
  const order = role => (role === 'main' ? 0 : role === 'webview' ? 1 : 2);
  const groups = [...byGroup.values()]
    .map(group => ({
      ...group,
      cpuPercent: Math.round(group.cpuPercent * 100) / 100
    }))
    .sort((a, b) => order(a.rootRole) - order(b.rootRole) || b.privateBytes - a.privateBytes || a.rootPid - b.rootPid);
  return { processes, groups };
}

export function processGroupTitle(group) {
  if (group.rootRole === 'main') return PROCESS_GROUP_LABELS.main;
  if (group.rootRole === 'helper') return PROCESS_GROUP_LABELS.helper;
  return `${PROCESS_GROUP_LABELS.webview} · ${group.profile || 'профиль'}`;
}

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
  const { processes, groups } = processGroups(snapshot);
  if (table) {
    if (!processes.length) {
      table.innerHTML = '<p class="muted">Процессы не найдены.</p>';
    } else if (detailed) {
      const body = [];
      for (const group of groups) {
        const rows = processes.filter(process => Number(process.groupPid) === Number(group.rootPid));
        if (!rows.length) continue;
        body.push(`<tr class="app-proc-group-row" data-processes-group="${Number(group.rootPid)}" data-group-role="${escapeHtml(group.rootRole || '')}">
          <td colspan="15">
            <div class="app-proc-group-head">
              <b>${escapeHtml(processGroupTitle(group))}</b>
              <span class="muted">PID ${Number(group.rootPid)} · процессов ${Number(group.processCount) || rows.length} · CPU ${escapeHtml(formatCpu(group.cpuPercent))} · память ${escapeHtml(formatProcessBytes(group.workingSetBytes))} · частная ${escapeHtml(formatProcessBytes(group.privateBytes))}</span>
            </div>
          </td>
        </tr>`);
        body.push(rows.map(detailRowHtml).join(''));
      }
      table.innerHTML = `<table class="app-proc-table app-proc-table-detailed">
        <thead><tr><th>Роль</th><th>Процесс</th><th>PID</th><th>Родитель</th><th>Профиль</th><th>Запущен</th><th>CPU</th><th>Память</th><th>Пик</th><th>Частная</th><th>Файл</th><th>Потоки</th><th>Дескр.</th><th>Чтение</th><th>Запись</th></tr></thead>
        <tbody>${body.join('')}</tbody>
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
    status.textContent = `Обновлено: ${formatTime(snapshot.sampledAtMs)} · автообновление ${POLL_MS / 1000} с, пока окно открыто`;
  }
}

export function processesCopyText(snapshot, { detailed = false } = {}) {
  if (!snapshot?.supported || !Array.isArray(snapshot.processes)) return 'Нет данных о процессах.';
  const lines = [
    'Твиноферма — процессы приложения',
    `Время: ${new Date(Number(snapshot.sampledAtMs) || Date.now()).toLocaleString('ru-RU')}`,
    `Процессов: ${snapshot.processCount}; CPU: ${formatCpu(snapshot.totalCpuPercent)}; память: ${formatProcessBytes(snapshot.totalWorkingSetBytes)}; частная: ${formatProcessBytes(snapshot.totalPrivateBytes)}`,
    ''
  ];
  const { processes, groups } = processGroups(snapshot);
  const orderedProcesses = [];
  for (const group of groups) {
    if (detailed) {
      lines.push(
        `=== ${processGroupTitle(group)} | PID ${group.rootPid} | процессов ${group.processCount} | CPU ${formatCpu(group.cpuPercent)} | память ${formatProcessBytes(group.workingSetBytes)} | частная ${formatProcessBytes(group.privateBytes)} ===`
      );
    }
    orderedProcesses.push(...processes.filter(process => Number(process.groupPid) === Number(group.rootPid)));
  }
  for (const p of orderedProcesses.length ? orderedProcesses : processes) {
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

function isModalActive() {
  return !!modalOverlay?.isConnected && document.hidden !== true && document.visibilityState !== 'hidden';
}

function stopModalPolling() {
  if (modalTimer) clearTimeout(modalTimer);
  modalTimer = null;
}

function scheduleModalPoll(delay = POLL_MS) {
  stopModalPolling();
  if (!isModalActive()) return;
  modalTimer = setTimeout(() => {
    modalTimer = null;
    if (isModalActive()) void refreshModal({ auto: true });
  }, delay);
}

function setStatus(text, root) {
  const status = root?.querySelector('[data-processes-status], #processes-status');
  if (status) status.textContent = text;
}

async function invokeSnapshot() {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke('app_processes_snapshot');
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

async function copyReport(snapshot) {
  if (!snapshot) {
    toast('Нет данных о процессах. Дождитесь обновления окна.', 'warning');
    return;
  }
  const ok = await copyToClipboard(processesCopyText(snapshot, { detailed: true }));
  toast(ok ? 'Отчёт о процессах скопирован' : 'Не удалось скопировать отчёт', ok ? 'success' : 'error');
}

export function openProcessesModal() {
  if (modalOverlay?.isConnected) return modalOverlay;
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
      <p class="muted" style="margin: 10px 0 0;">«Память» — рабочий набор процесса, «Пик» — максимальный рабочий набор, «Частная» — выделенная процессу память, «Файл» — память в файле подкачки. CPU показан в процентах от всех логических ядер. Сумма рабочих наборов может учитывать общие страницы несколько раз — для оценки реального потребления ориентируйтесь на частную память.</p>
    </div>`,
    submitText: 'Закрыть',
    cancelText: null,
    onSubmit: () => {},
    onClose: () => {
      stopModalPolling();
      if (modalOverlay === overlay) modalOverlay = null;
    }
  });
  modalOverlay = overlay;
  if (!overlay) return null;
  overlay.querySelector('#processes-modal-refresh')?.addEventListener('click', () => {
    void refreshModal();
  });
  overlay.querySelector('#processes-modal-copy')?.addEventListener('click', () => {
    void copyReport(modalLastSnapshot);
  });
  const root = overlay.querySelector('#processes-modal-root');
  if (modalLastSnapshot && root) {
    renderProcessesSnapshot(root, modalLastSnapshot, { detailed: true });
  }
  void refreshModal();
  return overlay;
}

export function bindProcessesPanel() {
  const button = document.getElementById('processes-open-modal');
  if (!button || button.dataset.processesBound === '1') return;
  button.dataset.processesBound = '1';
  button.addEventListener('click', () => {
    openProcessesModal();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopModalPolling();
    else if (isModalActive()) void refreshModal({ auto: true });
  });
}
