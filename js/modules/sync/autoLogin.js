// js/modules/sync/autoLogin.js
// Автоматический вход на сайт для персонажей без действующей авторизации.
//
// Почта и пароль передаются только в нативную команду `site_auto_login` и не попадают
// в журналы, ошибки IPC и результаты. Если сохранённые контакты не подходят, автовход
// пробует сохранённый вход привязанного GameCenter; при капче/2FA окно ненадолго
// показывается пользователю, а если он не успел — автовход идёт к следующему персонажу.

import { invoke } from '@tauri-apps/api/core';
import { state } from '../../core/state.js';
import { persist } from '../../core/storage.js';
import { toast } from '../../core/ui.js';
import { startTask, errorText, taskSignal } from '../../core/taskLog.js';
import { attachedGcs, accountKey, resolveGameCenter, launcherKind } from '../launcher/gameCenters.js';
import { runQueue, createLimiter, sleep } from './queue.js';
import { setAuthChecking } from './authStatus.js';
import { applyLoginResult, rerenderLists, scriptSettings } from './syncManager.js';

const EMAIL_MAX = 254;
const PASSWORD_MAX = 1024;

const TRANSIENT_LOGIN_CODES = new Set([
  'login_timeout',
  'login_page_failed',
  'login_not_confirmed',
  'network_unavailable',
  'token_failed',
  'portal_failed',
  'invalid_response',
  'gamecenter_timeout',
  'gamecenter_failed'
]);

const clampInt = (value, min, max, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
};

/**
 * Настройки автовхода из «Настройки → Скрипты». Значения читаются терпимо:
 * старый state.json без новых ключей получает разумные умолчания.
 * @param {any} [scripts]
 */
export function autoLoginSettings(scripts = state.settings?.scripts || {}) {
  const raw = scripts || {};
  return {
    tryGameCenter: raw.autoLoginTryGameCenter !== false,
    manualWaitSec: clampInt(raw.autoLoginManualWaitSec, 0, 600, 60),
    retries: clampInt(raw.autoLoginRetries, 0, 3, 1),
    pauseSec: clampInt(raw.autoLoginPauseSec, 0, 30, 1),
    retryDelayMs: clampInt(raw.retryDelayMs, 0, 60000, 2000)
  };
}

/** Временная ошибка, которую имеет смысл повторить. Пароль/капча сюда не входят. */
export function isTransientLoginCode(code) {
  return TRANSIENT_LOGIN_CODES.has(String(code || ''));
}

function formatEta(seconds) {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total} с`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return rest ? `${minutes} мин ${rest} с` : `${minutes} мин`;
}

async function pauseWithSignal(ms, signal) {
  const until = Date.now() + Math.max(0, ms);
  while (Date.now() < until) {
    if (signal?.cancelled) return false;
    await sleep(Math.min(250, until - Date.now()));
  }
  return !signal?.cancelled;
}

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

function launcherGameCenters(launcher = state.settings?.launcher || {}) {
  return Array.isArray(launcher?.gameCenters) ? launcher.gameCenters : [];
}

/** Есть ли у персонажа хоть какая-то привязка/путь GameCenter (для действий в итогах). */
function hasGameCenterConfig(char, launcher = state.settings?.launcher || {}) {
  return attachedGcs(char, launcherGameCenters(launcher)).length > 0 || !!String(char?.launch?.gcPath || '').trim();
}

/**
 * Запомненные входы GameCenter, пригодные для персонажа. Сначала обычный GameCenter,
 * затем AstrumPlay: для Astrum автоматическая выдача ссылки зависит от его сервера.
 * @param {any} char
 * @param {any} [launcher]
 * @returns {Array<{ key: string, name: string, kind: string }>}
 */
export function savedGameCenterTargets(char, launcher = state.settings?.launcher || {}) {
  const list = launcherGameCenters(launcher);
  const attached = attachedGcs(char, list);
  const resolved = resolveGameCenter(char, {
    gameCenters: list,
    preferredId: launcher?.preferredGcId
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

async function loginViaPassword(char, credentials, options, task, scope) {
  task.log(`${char.nick}: вхожу по сохранённым почте и паролю…`, 'info', scope);
  try {
    return await invoke('site_auto_login', {
      charId: char.id,
      email: credentials.email,
      password: credentials.password,
      charNick: char.nick,
      manualWaitSec: options.manualWaitSec
    });
  } catch (error) {
    // Не показываем текст IPC-исключения: он может содержать лишние подробности.
    const code = typeof error === 'string' && /^[a-z0-9_]{1,64}$/.test(error) ? error : 'login_failed';
    return { charId: char.id, status: 'offline', reason: code };
  }
}

/**
 * Скрытый вход через сохранённый вход GameCenter (как в профиле персонажа, но без окон).
 * После подтверждения нативного окна проверяет сессию обычной командой, не занимая
 * очередь задач (автовход уже выполняется в своей задаче).
 * @param {any} char
 * @param {{ key: string, name?: string, kind?: string }} target
 * @param {{ cancelled?: boolean }} signal
 * @param {{ task?: any, scope?: string }} [ctx]
 */
async function loginViaGameCenter(char, target, signal, ctx = {}) {
  const { task, scope } = ctx;
  const name = target.name || (target.kind === 'astrum' ? 'AstrumPlay' : 'GameCenter');
  const log = (message, level = 'info') => task?.log(`${char.nick}: ${message}`, level, scope);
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
    log(`GameCenter «${name}»: получаю свежую ссылку входа…`);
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
    log(`GameCenter «${name}»: окно входа открыто, подтверждаю VK Play/Astrum и жду возврат на сайт…`);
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
  log(`GameCenter «${name}»: возврат на сайт, проверяю сессию…`);
  try {
    const auth = await invoke('check_login_status_http', {
      charId: char.id,
      timeoutSeconds: 12,
      closeAfter: true,
      charNick: char.nick
    });
    if (auth?.status === 'online') {
      log(`GameCenter «${name}»: вход подтверждён`);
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

function summaryActions(char, reason, cancelled) {
  if (cancelled) return [];
  const actions = [{ id: 'open-window', label: 'Открыть окно' }];
  if (hasGameCenterConfig(char)) {
    actions.push({ id: 'remember-gc', label: 'Запомнить вход' });
    actions.push({ id: 'gc-site', label: 'Войти через GameCenter' });
  }
  if (reason !== 'window_open') actions.push({ id: 'retry', label: 'Повторить' });
  return actions;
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
      const result = entry?.result;
      if (c.isLoggedIn === true) {
        if (result?.accountMatch === 'mismatch') {
          return {
            charId: c.id,
            name: c.nick,
            status: 'Вход выполнен',
            tone: 'warn',
            note: 'ник на сайте не совпадает с ником персонажа — проверьте аккаунт',
            actions: [{ id: 'open-window', label: 'Открыть окно' }]
          };
        }
        return { charId: c.id, name: c.nick, status: 'Вход выполнен', tone: 'ok', note: '', actions: [] };
      }
      if (result?.status === 'skipped') {
        const reason = result.reason || 'skipped';
        return {
          charId: c.id,
          name: c.nick,
          status: 'Пропущен',
          tone: 'info',
          note: errorText(reason),
          actions: summaryActions(c, reason, !!entry?.cancelled)
        };
      }
      if (!entry || entry.cancelled) {
        return { charId: c.id, name: c.nick, status: 'Не проверялся', tone: 'info', note: '', actions: [] };
      }
      const reason = c.lastLoginReason || result?.reason || entry.error || 'login_failed';
      return {
        charId: c.id,
        name: c.nick,
        status: 'Не удалось',
        tone: 'warn',
        note: errorText(reason),
        actions: summaryActions(c, reason, false)
      };
    });
}

/**
 * Массовый автовход: проверяет сохранённые контакты, входит в скрытом окне профиля
 * каждого персонажа без авторизации, при неудаче пробует GameCenter и подтверждает
 * итоговую сессию на сайте.
 * @param {any[]} [chars]
 * @param {{ mode?: 'auto' | 'gamecenter_only' }} [options]
 */
export async function runAutoLogin(chars = state.characters, options = {}) {
  const mode = options?.mode === 'gamecenter_only' ? 'gamecenter_only' : 'auto';
  const settings = autoLoginSettings();
  const actionName = mode === 'gamecenter_only' ? 'Вход через GameCenter' : 'Автовход';
  const targets = autoLoginCandidates(chars);
  if (!targets.length) {
    toast('Все персонажи уже авторизованы на сайте.', 'info');
    return { online: 0, failed: 0, skipped: 0, results: [], cancelled: false };
  }
  const task = startTask(mode === 'gamecenter_only' ? '🎮 Вход через GameCenter' : '🤖 Автовход на сайт', {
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

  const startedAt = Date.now();
  const pauseMs = settings.pauseSec * 1000;
  let processedAny = false;

  // Вход идёт по одному: меньше нагрузки на WebView и не мешает ручному окну.
  const limiter = createLimiter(1);
  const results = await runQueue(
    targets,
    async char => {
      if (signal.cancelled) return { skipped: true };
      const index = targets.indexOf(char) + 1;
      const scope = `char:${char.id}`;
      if (processedAny && pauseMs > 0) {
        task.setStep(`Пауза ${settings.pauseSec} с перед следующим персонажем…`);
        if (!(await pauseWithSignal(pauseMs, signal))) return { skipped: true };
      }
      processedAny = true;
      task.setStep(`${index}/${targets.length}: ${char.nick} — начинаю вход`);

      let result = null;
      if (mode !== 'gamecenter_only') {
        const credentials = loginCredentials(char);
        if ('reason' in credentials) {
          result = { charId: char.id, status: 'skipped', reason: credentials.reason, skipped: true };
        } else {
          for (let attempt = 0; ; attempt++) {
            result = await loginViaPassword(char, credentials, settings, task, scope);
            if (result?.status === 'online' || signal.cancelled || result?.reason === 'cancelled') break;
            if (result?.reason === 'window_open') break;
            if (attempt < settings.retries && isTransientLoginCode(result?.reason)) {
              const wait = settings.retryDelayMs * (attempt + 1);
              task.log(
                `${char.nick}: временная ошибка входа (${errorText(result.reason)}) — повтор ${attempt + 1}/${settings.retries}${wait ? ` через ${formatEta(Math.ceil(wait / 1000))}` : ''}…`,
                'info',
                scope
              );
              if (!(await pauseWithSignal(wait, signal))) break;
              if (signal.cancelled) break;
              continue;
            }
            break;
          }
        }
      }
      if (result?.status === 'online') return result;
      if (signal.cancelled || result?.reason === 'cancelled') {
        return { charId: char.id, status: 'offline', reason: 'cancelled' };
      }
      if (result?.reason === 'window_open') return result;

      const canUseGameCenter = mode === 'gamecenter_only' || settings.tryGameCenter;
      const gcTargets = canUseGameCenter ? savedGameCenterTargets(char) : [];
      if (!gcTargets.length) {
        if (mode === 'gamecenter_only') {
          return { charId: char.id, status: 'skipped', reason: 'no_gamecenter_login', skipped: true };
        }
        return result;
      }

      if (mode === 'gamecenter_only') {
        task.log(`${char.nick}: вхожу через сохранённый вход GameCenter…`, 'info', scope);
      } else {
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
      }

      let lastGcFailure = null;
      let lastGcTarget = null;
      for (let targetIndex = 0; targetIndex < gcTargets.length; targetIndex++) {
        const target = gcTargets[targetIndex];
        if (signal.cancelled) return { charId: char.id, status: 'offline', reason: 'cancelled' };
        if (gcTargets.length > 1) {
          task.log(
            `${char.nick}: GameCenter ${targetIndex + 1} из ${gcTargets.length} — «${target.name}»…`,
            'info',
            scope
          );
        }
        let gc;
        for (let attempt = 0; ; attempt++) {
          gc = await loginViaGameCenter(char, target, signal, { task, scope });
          if (signal.cancelled || gc?.status === 'online' || gc?.reason === 'cancelled') break;
          const astrumBlocked =
            target.kind === 'astrum' && (gc?.reason === 'portal_failed' || gc?.reason === 'invalid_response');
          if (!astrumBlocked && attempt < settings.retries && isTransientLoginCode(gc?.reason)) {
            const wait = settings.retryDelayMs * (attempt + 1);
            task.log(
              `${char.nick}: GameCenter «${target.name}» — временная ошибка (${errorText(gc.reason)}), повтор ${attempt + 1}/${settings.retries}${wait ? ` через ${formatEta(Math.ceil(wait / 1000))}` : ''}…`,
              'info',
              scope
            );
            if (!(await pauseWithSignal(wait, signal))) break;
            continue;
          }
          break;
        }
        if (signal.cancelled) return { charId: char.id, status: 'offline', reason: 'cancelled' };
        if (gc?.status === 'online') return gc;
        lastGcFailure = gc;
        lastGcTarget = target;
        if (gc?.reason === 'cancelled') return gc;
        if (target.kind === 'astrum' && (gc?.reason === 'portal_failed' || gc?.reason === 'invalid_response')) {
          task.log(
            `${char.nick}: AstrumPlay не выдал автоматическую ссылку входа. Войдите вручную: профиль → «Войти через GameCenter» или GameCenter → «Пополнить счёт».`,
            'warn',
            scope
          );
        } else if (gc?.reason) {
          task.log(`${char.nick}: GameCenter «${target.name}» не сработал — ${errorText(gc.reason)}`, 'info', scope);
        }
      }
      if (lastGcFailure) {
        const astrumManual =
          lastGcTarget?.kind === 'astrum' &&
          (lastGcFailure.reason === 'portal_failed' || lastGcFailure.reason === 'invalid_response');
        if (mode === 'gamecenter_only') {
          return {
            ...lastGcFailure,
            charId: char.id,
            ...(astrumManual ? { reason: 'astrum_manual_required' } : {})
          };
        }
        if (result?.status === 'skipped') {
          return {
            ...lastGcFailure,
            charId: char.id,
            ...(astrumManual ? { reason: 'astrum_manual_required' } : {})
          };
        }
        return {
          charId: char.id,
          status: 'offline',
          reason: astrumManual ? 'astrum_manual_required' : 'password_and_gamecenter_failed'
        };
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
        const elapsedSec = (Date.now() - startedAt) / 1000;
        const average = done > 0 ? elapsedSec / done : 0;
        const remaining = done < total ? Math.round(average * (total - done)) : 0;
        const progressStep = `${item.nick} (${done}/${total})${remaining > 0 ? ` · осталось ~${formatEta(remaining)}` : ''}`;
        const progress = () => task.progress(done, total, progressStep);
        if (cancelledScopes.has(item.id)) {
          setAuthChecking(item.id, false);
          progress();
          return;
        }
        if (error) {
          setAuthChecking(item.id, false);
          if (item.isLoggedIn !== true) item.lastLoginReason = 'login_failed';
          task.log(`${item.nick}: ошибка автовхода — ${errorText('login_failed')}`, 'error', scope);
          progress();
          persist().then(rerenderLists);
          return;
        }
        if (result?.status === 'skipped') {
          setAuthChecking(item.id, false);
          const reason = result.reason || 'skipped';
          if (reason !== 'window_open' && item.isLoggedIn !== true) item.lastLoginReason = reason;
          task.log(`${item.nick}: пропущен — ${errorText(reason)}`, 'warn', scope);
          progress();
          persist().then(rerenderLists);
          return;
        }
        if (result?.status === 'online') {
          const applied = applyLoginResult(result);
          task.resolveProblems(scope, 'вход выполнен');
          if (result.accountMatch === 'mismatch') {
            task.log(
              `${item.nick}: ник на сайте не совпадает с ником персонажа — проверьте выбранный аккаунт`,
              'warn',
              scope
            );
          }
          if (applied?.changed !== false) rerenderLists();
          progress();
          persist().then(rerenderLists);
          return;
        }
        setAuthChecking(item.id, false);
        const reason = result?.reason || 'login_failed';
        if (item.isLoggedIn !== true) item.lastLoginReason = reason;
        task.log(`${item.nick}: войти не удалось — ${errorText(reason)}`, 'warn', scope);
        progress();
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
  const elapsed = Math.round((Date.now() - startedAt) / 1000);
  task.log(`${actionName} занял ${formatEta(elapsed)}`, 'info');
  task.summaryTable(rows, {
    title: mode === 'gamecenter_only' ? 'Итоги входа через GameCenter' : 'Итоги автовхода',
    totals: [
      { label: 'вошли', value: online, tone: 'ok' },
      { label: 'не удалось', value: failed, tone: 'warn' },
      { label: 'пропущено', value: skipped }
    ]
  });
  const note = [skipped ? `пропущено ${skipped}` : '', failed ? `не удалось ${failed}` : ''].filter(Boolean).join(', ');
  if (signal.cancelled) {
    task.finish(`Отменено: вошли ${online} из ${targets.length}${note ? `, ${note}` : ''}`, 'warn');
    toast(`${actionName} отменён: вошли ${online} из ${targets.length}.`, 'info');
    return { online, failed, skipped, results, cancelled: true };
  }
  task.finish(`Вошли ${online} из ${targets.length}${note ? `, ${note}` : ''}`, failed || skipped ? 'warn' : 'done');
  toast(
    `${actionName}: вошли ${online} из ${targets.length}${note ? `, ${note}` : ''}.`,
    failed ? 'warning' : skipped ? 'info' : 'success'
  );
  return { online, failed, skipped, results, cancelled: false };
}
