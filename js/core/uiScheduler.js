// js/core/uiScheduler.js
// Один общий таймер для визуальных обновлений (подписи свежести, статус серверов,
// часы). В отличие от независимых setInterval, при скрытом окне задачи не тикают,
// а после возврата окна досрочно догоняют пропущенный момент.
//
// Фоновые задачи (Warden, автовход, уведомления) сюда не переводятся — они должны
// работать и в трее.

import { onUiVisibilityChange, uiVisible } from './uiVisibility.js';

const tasks = new Set();
let timer = null;
let visibilityBound = false;
let lastTickMs = 0;

function schedule() {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!tasks.size) return;
  const visible = uiVisible();
  let next = Infinity;
  for (const task of tasks) {
    if (task.pauseWhenHidden && !visible) continue;
    if (task.next < next) next = task.next;
  }
  if (!Number.isFinite(next)) return; // ждём события возврата окна
  timer = setTimeout(tick, Math.max(20, Math.min(60_000, next - Date.now())));
}

function tick() {
  timer = null;
  const started = performance.now();
  const now = Date.now();
  const visible = uiVisible();
  for (const task of [...tasks]) {
    if (task.pauseWhenHidden && !visible) continue;
    if (now < task.next) continue;
    // Догоняем один раз, без пачки пропущенных тиков после долгого сна.
    task.next = now + task.intervalMs;
    try {
      task.fn(now);
    } catch (error) {
      console.error('[UI TIMER]', error);
    }
  }
  lastTickMs = performance.now() - started;
  schedule();
}

/** Диагностика планировщика: число задач и время последнего тика. */
export function uiSchedulerStats() {
  return { tasks: tasks.size, lastTickMs };
}

function ensureVisibilityBridge() {
  if (visibilityBound) return;
  visibilityBound = true;
  onUiVisibilityChange(visible => {
    if (!visible) {
      schedule();
      return;
    }
    const now = Date.now();
    for (const task of tasks) {
      if (task.pauseWhenHidden) task.next = Math.min(task.next, now);
    }
    schedule();
  });
}

/**
 * Добавить периодическую визуальную задачу в общий планировщик.
 * @param {() => void} fn
 * @param {number} intervalMs
 * @param {{runImmediately?: boolean, pauseWhenHidden?: boolean}} [options]
 * @returns {() => void} остановка
 */
export function addUiTask(fn, intervalMs, { runImmediately = false, pauseWhenHidden = true } = {}) {
  ensureVisibilityBridge();
  const task = {
    fn,
    intervalMs: Math.max(20, Number(intervalMs) || 1000),
    pauseWhenHidden,
    next: Date.now() + (runImmediately ? 0 : Math.max(20, Number(intervalMs) || 1000))
  };
  tasks.add(task);
  schedule();
  return () => {
    tasks.delete(task);
    schedule();
  };
}
