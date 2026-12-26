// js/modules/sync/autoLogin.js
// Автоматический вход на сайт для персонажей без действующей авторизации.
//
// Почта и пароль передаются только в нативную команду `site_auto_login` и не попадают
// в журналы, ошибки IPC и результаты. Если сохранённых контактов нет, персонаж
// пропускается с понятной причиной.

import { invoke } from '@tauri-apps/api/core';
import { state } from '../../core/state.js';
import { persist } from '../../core/storage.js';
import { toast } from '../../core/ui.js';
import { startTask, errorText, taskSignal } from '../../core/taskLog.js';
import { attachedGcs, accountKey, resolveGameCenter, launcherKind } from '../launcher/gameCenters.js';
import { runQueue, createLimiter } from './queue.js';
import { setAuthChecking } from './authStatus.js';
import { applyLoginResult, rerenderLists, scriptSettings } from './syncManager.js';

const EMAIL_MAX = 254;
const PASSWORD_MAX = 1024;

/**
 * Контакты, пригодные для автоматического входа.
 * Пустая строка или явно неверный формат возвращают короткий код причины.
 * @param {any} char
 * @returns {{ email: string, password: string } | { reason: string }}
 */
export function loginCredentials(char) {
  const email = String(char?.contacts?.email || '').trim();
  const password = String(char?.contacts?.password ?? '');
  if (!email || !password) return { reason: 'no_credentials' };
  if (
    email.length > EMAIL_MAX ||
    password.length > PASSWORD_MAX ||
    /\s/.test(email) ||
    !email.includes('@') ||
    password.includes('\0')
  ) {
    return { reason: 'login_bad_data' };
  }
  return { email, password };
}

/** Персонажи без подтверждённого входа — только их имеет смысл автоматически вводить. */
export function autoLoginCandidates(chars = state.characters) {
  return (chars || []).filter(c => c && c.isLoggedIn !== true);
}

/**
 * Запомненные входы GameCenter, пригодные для персонажа. Сначала обычный GameCenter,
 * затем AstrumPlay: для Astrum автоматическая выдача ссылки зависит от его сервера.
 * @param {any} char
 * @param {any} [launcher]
 * @returns {Array<{ key: string, name: string, kind: string }>}
 */
export function savedGameCenterTargets(char, launcher = state.settings?.launcher || {}) {
  const list = Array.isArray(launcher.gameCenters) ? launcher.gameCenters : [];
  const attached = attachedGcs(char, list);
  const resolved = resolveGameCenter(char, {
    gameCenters: list,
    preferredId: launcher.preferredGcId
  });
  const raw = attached.length
    ? attached.map(gc => ({
        key: accountKey(char, gc.id),
        saved: !!char.launch?.gcAccounts?.[gc.id],
        kind: launcherKind(gc),
        name: gc.name
      }))
    : resolved
      ? [
          {
            key: resolved.key,
            saved: resolved.saved,
            kind: resolved.kind,
            name: resolved.gc?.name || (resolved.kind === 'astrum' ? 'AstrumPlay' : 'GameCenter')
          }
        ]
      : [];
  const seen = new Set();
  const targets = [];
  for (const target of raw) {
    if (!target.saved || !target.key || seen.has(target.key)) continue;
    seen.add(target.key);
    targets.push(target);
  }
  return targets.sort((a, b) => (a.kind === 'astrum' ? 1 : 0) - (b.kind === 'astrum' ? 1 : 0));
}

/**
 * Скрытый вход через сохранённый вход GameCenter (как в профиле персонажа, но без окон).
 * После подтверждения нативного окна проверяет сессию обычной командой, не занимая
 * очередь задач (автовход уже выполняется в своей задаче).
 * @param {any} char
 * @param {{ key: string }} target
 * @param {{ cancelled?: boolean }} signal
 */
async function loginViaGameCenter(char, target, signal) {
  const requestId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let resolveDone;
  const done = new Promise(resolve => {
    resolveDone = resolve;
  });
  let finished = false;
  let unlisten = null;
  let timer = null;
  let cancelPoll = null;
  const cleanup = () => {
    if (timer) clearTimeout(timer);
    if (cancelPoll) clearInterval(cancelPoll);
    timer = null;
    cancelPoll = null;
    try {
      unlisten?.();
    } catch {
      /* ignore */
    }
    unlisten = null;
  };
  const settle = value => {
    if (finished) return;
    finished = true;
    cleanup();
    resolveDone(value);
  };
  timer = setTimeout(() => settle('timeout'), 50000);
  cancelPoll = setInterval(() => {
    if (!signal?.cancelled) return;
    settle('cancelled');
    void invoke('gc_site_login_cancel', { requestId }).catch(() => {});
  }, 250);
  try {
    const { listen } = await import('@tauri-apps/api/event');
    unlisten = await listen('gc-site-login-page-done', event => {
      if (event.payload === requestId) settle('done');
    });
    if (signal?.cancelled) {
      settle('cancelled');
      return { charId: char.id, status: 'offline', reason: 'cancelled' };
    }
    const opened = await invoke('gc_site_login_open', {
      requestId,
      charId: char.id,
      charNick: char.nick,
      accountKey: target.key,
      hidden: true
    });
    if (opened !== 'opened') {
      settle('failed');
      return { charId: char.id, status: 'offline', reason: 'gamecenter_failed' };
    }
    if (signal?.cancelled) {
      settle('cancelled');
      void invoke('gc_site_login_cancel', { requestId }).catch(() => {});
      return { charId: char.id, status: 'offline', reason: 'cancelled' };
    }
  } catch (error) {
    settle('failed');
    const code = typeof error === 'string' && /^[a-z0-9_]{1,64}$/.test(error) ? error : 'gamecenter_failed';
    return { charId: char.id, status: 'offline', reason: code };
  }
  const outcome = await done;
  if (outcome === 'cancelled' || signal?.cancelled) {
    return { charId: char.id, status: 'offline', reason: 'cancelled' };
  }
  if (outcome !== 'done') {
    return { charId: char.id, status: 'offline', reason: 'gamecenter_timeout' };
  }
  try {
    const auth = await invoke('check_login_status_http', {
      charId: char.id,
      timeoutSeconds: 12,
      closeAfter: true
    });
    if (auth?.status === 'online') {
      return { ...auth, charId: char.id, status: 'online', reason: null, method: 'gamecenter' };
    }
    return {
      charId: char.id,
      status: 'offline',
      reason: auth?.reason || 'gamecenter_not_confirmed'
    };
  } catch {
    return { charId: char.id, status: 'offline', reason: 'gamecenter_not_confirmed' };
  }
}

/**
 * Строки итоговой таблицы автовхода.
 * @param {any[]} targets
 * @param {Map<string, any>} resultById
 */
export function autoLoginSummaryRows(targets = [], resultById = new Map()) {
  return (targets || [])
    .filter(c => c && c.nick)
    .map(c => {
      const entry = resultById.get(c.id);
      if (c.isLoggedIn === true) return { name: c.nick, status: 'Вход выполнен', tone: 'ok', note: '' };
      if (entry?.result?.status === 'skipped') {
        return {
          name: c.nick,
          status: 'Пропущен',
          tone: 'info',
          note: errorText(entry.result.reason || 'skipped')
        };
      }
      if (!entry || entry.cancelled) return { name: c.nick, status: 'Не проверялся', tone: 'info', note: '' };
      return {
        name: c.nick,
        status: 'Не удалось',
        tone: 'warn',
        note: errorText(c.lastLoginReason || entry.result?.reason || entry.error || 'login_failed')
      };
    });
}

/**
 * Массовый автовход: проверяет сохранённые контакты, входит в скрытом окне профиля
 * каждого персонажа без авторизации и подтверждает итоговую сессию на сайте.
 * @param {any[]} [chars]
 */
export async function runAutoLogin(chars = state.characters) {
  const targets = autoLoginCandidates(chars);
  if (!targets.length) {
    toast('Все персонажи уже авторизованы на сайте.', 'info');
    return { online: 0, failed: 0, skipped: 0, results: [], cancelled: false };
  }
  const task = startTask('🤖 Автовход на сайт', {
    total: targets.length,
    cancelable: targets.length > 1
  });
  scriptSettings();
  await task.waitTurn();
  if (task.cancelled) {
    task.finish('Отменено в очереди', 'warn');
    return { online: 0, failed: 0, skipped: targets.length, results: [], cancelled: true };
  }
  const signal = taskSignal(task);
  const cancelledScopes = new Set();
  task.onStop?.(() => targets.forEach(c => cancelledScopes.add(c.id)));
  task.watch(...targets.map(c => `char:${c.id}`));
  await task.ready?.();
  task.setStep(`${targets.length} без входа, входим по одному`);
  targets.forEach(c => setAuthChecking(c.id, true));
  rerenderLists();

  // Вход идёт по одному: меньше нагрузки на WebView и не мешает ручному окну.
  const limiter = createLimiter(1);
  const results = await runQueue(
    targets,
    async (char, attempt) => {
      if (signal.cancelled) return { skipped: true };
      if (attempt > 0) task.log(`${char.nick}: повтор ${attempt}`, 'info');
      const credentials = loginCredentials(char);
      let result;
      if ('reason' in credentials) {
        result = { charId: char.id, status: 'skipped', reason: credentials.reason, skipped: true };
      } else {
        try {
          result = await invoke('site_auto_login', {
            charId: char.id,
            email: credentials.email,
            password: credentials.password
          });
        } catch (error) {
          // Не показываем текст IPC-исключения: он может содержать лишние подробности.
          const code = typeof error === 'string' && /^[a-z0-9_]{1,64}$/.test(error) ? error : 'login_failed';
          result = { charId: char.id, status: 'offline', reason: code };
        }
      }
      if (result?.status === 'online') return result;
      if (signal.cancelled || result?.reason === 'cancelled') {
        return { charId: char.id, status: 'offline', reason: 'cancelled' };
      }
      if (result?.reason === 'window_open') return result;

      const gcTargets = savedGameCenterTargets(char);
      if (!gcTargets.length) return result;
      const scope = `char:${char.id}`;
      const reason = result?.reason || 'login_failed';
      if (result?.status === 'skipped') {
        task.log(
          `${char.nick}: сохранённые контакты не подошли (${errorText(reason)}) — пробую вход через GameCenter…`,
          'info',
          scope
        );
      } else {
        task.log(
          `${char.nick}: по паролю не удалось (${errorText(reason)}) — пробую вход через GameCenter…`,
          'info',
          scope
        );
      }
      let lastGcFailure = null;
      for (const target of gcTargets) {
        if (signal.cancelled) return { charId: char.id, status: 'offline', reason: 'cancelled' };
        const gc = await loginViaGameCenter(char, target, signal);
        if (gc?.status === 'online') return gc;
        lastGcFailure = gc;
        if (gc?.reason === 'cancelled') return gc;
      }
      if (lastGcFailure) {
        if (result?.status === 'skipped') return { ...lastGcFailure, charId: char.id };
        return { charId: char.id, status: 'offline', reason: 'password_and_gamecenter_failed' };
      }
      return result;
    },
    {
      limiter,
      retries: 0,
      retryDelayMs: 0,
      signal,
      shouldRetry: () => false,
      onDone: ({ item, result, error }, done, total) => {
        const scope = `char:${item.id}`;
        if (cancelledScopes.has(item.id)) {
          setAuthChecking(item.id, false);
          task.progress(done, total, item.nick);
          return;
        }
        if (error) {
          setAuthChecking(item.id, false);
          if (item.isLoggedIn !== true) item.lastLoginReason = 'login_failed';
          task.log(`${item.nick}: ошибка автовхода — ${errorText('login_failed')}`, 'error', scope);
          task.progress(done, total, item.nick);
          persist().then(rerenderLists);
          return;
        }
        if (result?.status === 'skipped') {
          setAuthChecking(item.id, false);
          const reason = result.reason || 'skipped';
          if (reason !== 'window_open' && item.isLoggedIn !== true) item.lastLoginReason = reason;
          task.log(`${item.nick}: пропущен — ${errorText(reason)}`, 'warn', scope);
          task.progress(done, total, item.nick);
          persist().then(rerenderLists);
          return;
        }
        if (result?.status === 'online') {
          const applied = applyLoginResult(result);
          task.resolveProblems(scope, 'вход выполнен');
          if (applied?.changed !== false) rerenderLists();
          task.progress(done, total, item.nick);
          persist().then(rerenderLists);
          return;
        }
        setAuthChecking(item.id, false);
        const reason = result?.reason || 'login_failed';
        if (item.isLoggedIn !== true) item.lastLoginReason = reason;
        task.log(`${item.nick}: войти не удалось — ${errorText(reason)}`, 'warn', scope);
        task.progress(done, total, item.nick);
        persist().then(rerenderLists);
      }
    }
  );

  targets.forEach(c => setAuthChecking(c.id, false));
  rerenderLists();
  const resultById = new Map(results.map(entry => [entry.item.id, entry]));
  const online = targets.filter(c => c.isLoggedIn === true).length;
  const skipped = results.filter(
    entry => !entry.cancelled && entry.result?.status === 'skipped' && !cancelledScopes.has(entry.item.id)
  ).length;
  const failed = results.filter(
    entry =>
      !entry.cancelled && !cancelledScopes.has(entry.item.id) && (entry.error || entry.result?.status === 'offline')
  ).length;
  const rows = autoLoginSummaryRows(targets, resultById);
  task.summaryTable(rows, {
    title: 'Итоги автовхода',
    totals: [
      { label: 'вошли', value: online, tone: 'ok' },
      { label: 'не удалось', value: failed, tone: 'warn' },
      { label: 'пропущено', value: skipped }
    ]
  });
  const note = [skipped ? `пропущено ${skipped}` : '', failed ? `не удалось ${failed}` : ''].filter(Boolean).join(', ');
  if (signal.cancelled) {
    task.finish(`Отменено: вошли ${online} из ${targets.length}${note ? `, ${note}` : ''}`, 'warn');
    toast(`Автовход отменён: вошли ${online} из ${targets.length}.`, 'info');
    return { online, failed, skipped, results, cancelled: true };
  }
  task.finish(`Вошли ${online} из ${targets.length}${note ? `, ${note}` : ''}`, failed || skipped ? 'warn' : 'done');
  toast(
    `Автовход: вошли ${online} из ${targets.length}${note ? `, ${note}` : ''}.`,
    failed ? 'warning' : skipped ? 'info' : 'success'
  );
  return { online, failed, skipped, results, cancelled: false };
}
