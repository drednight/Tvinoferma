// js/modules/sync/syncManager.js

import { state } from '../../core/state.js';
import { withPreservedScroll } from '../../core/scrollPreservation.js';
import { DEFAULT_SETTINGS } from '../../core/constants.js';
import { persist } from '../../core/storage.js';
import { toast } from '../../core/ui.js';
import { listen } from '@tauri-apps/api/event';
import { renderCharacters } from '../characters/list.js';
import { renderParties } from '../parties/index.js'; // <-- Импорт из новой структуры
import { invoke } from '@tauri-apps/api/core';
import { escapeHtml } from '../../core/utils.js';
import { applyCoinBalance, formatCoins } from '../../core/coins.js';
import { showModal, closeModal } from '../../core/ui.js';

// Импортируем скрипты запуска задач
import { buildPanelScript, panelDataFor } from '../../desktop/loginPanel.js';
import { checkCharacterAuth, closeAuthPopups } from './checkAuth.js';
import { getCharacterBalance } from './getBalance.js';
import { runQueue, browserSlots, isRetryableCode } from './queue.js';
import { setAuthChecking, authDetails } from './authStatus.js';
import { onCharMarathonData, syncAllActiveMarathons } from '../marathons/siteSync.js';
import { logScope, errorText, startTask, taskSignal } from '../../core/taskLog.js';
import { recordParserResult } from '../../core/parserHealth.js';

let activeListeners = [];

/** Текущая вкладка: если за время сверки её сменили, старую прокрутку не возвращаем. */
const activeSection = () => document.querySelector('.page.active')?.dataset.section || '';

/**
 * Метка окна браузера → id персонажа.
 *
 * Метки двух видов: основное окно `sync-win-<id>` и окно авторизации `popup-sync-win-<id>-<N>`,
 * где `N` — порядковый номер окна. Раньше закрытие окна авторизации не давало эффекта:
 * `replace('sync-win-','')` давал `popup-<id>-<N>`, персонажа с таким id нет — и проверка
 * входа после входа не запускалась.
 *
 * Номер отбрасывается только у попапа и только если он числовой: сам id персонажа дефисы
 * в себе содержать может (например `a-b`), а «`a-b`» у основного окна — это id, а не хвост.
 * @param {string} label
 * @returns {string | null} id персонажа или `null`, если метка не наша
 */
export function charIdFromWindowLabel(label) {
  const raw = String(label || '');
  const popup = raw.startsWith('popup-sync-win-');
  const rest = popup
    ? raw.slice('popup-sync-win-'.length)
    : raw.startsWith('sync-win-')
      ? raw.slice('sync-win-'.length)
      : null;
  if (rest === null) return null;
  const cut = rest.lastIndexOf('-');
  const id = popup && cut > 0 && /^\d+$/.test(rest.slice(cut + 1)) ? rest.slice(0, cut) : rest;
  return id || null;
}

/**
 * Дождаться, пока закрытое окно действительно исчезнет из Tauri: событие закрытия
 * приходит ещё до уничтожения окна, а новая проверка входа не должна успеть
 * открыть профиль раньше, чем старый WebView его отпустит.
 * @param {string} label
 * @param {number} [timeoutMs]
 */
async function waitForWindowClosed(label, timeoutMs = 4000) {
  if (!window.__TAURI_INTERNALS__) return;
  const { invoke } = await import('@tauri-apps/api/core');
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (!(await invoke('check_window_exists', { label }))) return;
    } catch {
      return;
    }
    await new Promise(r => setTimeout(r, 100));
  }
}

/**
 * Закрытие окна браузера.
 *
 * Закрытие окна ≠ выход с сайта: сессия лежит в профиле персонажа. Поэтому и при закрытии
 * основного окна, и при закрытии окна авторизации запускается фоновая перепроверка входа —
 * удобно: вошёл в окне → закрыл → статус подтвердился сам.
 *
 * Экспортируется для тестов: сама подписка на событие живёт в `initSyncListeners`.
 * @param {string} label метка закрытого окна
 */
export async function handleBrowserWindowClosed(label) {
  const charId = charIdFromWindowLabel(label);
  const char = charId ? state.characters.find(c => c.id === charId) : null;
  if (!char) return;

  setAuthChecking(char.id, true);
  withPreservedScroll(
    () => {
      renderCharacters();
      renderParties();
    },
    { scope: document.body, key: activeSection, focus: false }
  );
  await waitForWindowClosed(label);
  // Небольшая пауза после фактического закрытия: WebView дописывает cookies профиля.
  await new Promise(r => setTimeout(r, 400));
  await runAuthChecks([char], { baseTimeout: 8, closeAfter: true, silent: true });
}

/**
 * Закрыть окна авторизации после подтверждения входа.
 *
 * Страница возврата OAuth (`oauth2.htm`) читает код из адреса, отдаёт его родительскому
 * окну через `window.opener` и закрывается сама. Закрывается она не всегда — остаётся
 * белое окно, в котором не работает ничего.
 *
 * Раньше закрытие висело на событии закрытия окна, то есть на самом том действии,
 * которого не происходит: окно не закрылось, поэтому события не было, поэтому закрывать
 * было некому. Замкнутый круг. Теперь триггер — сам вход: как только персонаж online,
 * окно возврата свою работу сделало и не нужно.
 *
 * @param {string} charId
 * @param {{ nick?: string }} [char] для текста журнала
 * @returns {Promise<number>} сколько окон закрыто
 */
async function closeAuthWindowsAfterLogin(charId, char) {
  const closed = await closeAuthPopups(charId);
  if (closed > 0) {
    logScope(`char:${charId}`, `${char?.nick || charId}: вход подтверждён, окно авторизации закрыто`, 'ok');
    toast(`Вход выполнен, окно авторизации закрыто: ${char?.nick || charId}`, 'success');
  }
  return closed;
}

export async function initSyncListeners() {
  // Очищаем старые слушатели, если есть
  activeListeners.forEach(unlisten => unlisten());
  activeListeners = [];
  if (!window.__TAURI_INTERNALS__) return; // браузерный dev-режим: событий Tauri нет

  console.log('[SYNC MANAGER] Initializing listeners...');

  // Результаты проверки входа и баланса приходят как ответ invoke (см. applyLoginResult /
  // applyBalanceResult) — так очередь скриптов видит ошибку и может повторить попытку.

  // 3. Слушаем результат МАРАФОНА (НОВЫЙ БЛОК)
  const unlistenMarathon = await listen('marathon-progress-result-global', event => {
    const { charId, quests, error } = event.payload;
    console.log(`[EVENT MARATHON] ${charId}: Quests=${quests?.length}, Error=${error}`);

    // Передаём результат модулю марафонов (сверка, ожидающие запросы)
    onCharMarathonData(charId, quests, error);

    const char = state.characters.find(c => c.id === charId);
    if (!char) return;

    if (error) {
      // Ошибки показываются в панели «Результат сверки» марафона, без всплывающих уведомлений
      if (error === 'not_logged_in') char.isLoggedIn = false;
      return;
    }

    if (Array.isArray(quests)) {
      const totalCompleted = quests.reduce((sum, q) => sum + q.completed, 0);
      const totalPossible = quests.reduce((sum, q) => sum + q.total, 0);
      char.marathonData = {
        lastSyncDate: new Date().toISOString(),
        quests,
        summary: {
          completed: totalCompleted,
          total: totalPossible,
          percentage: totalPossible > 0 ? Math.round((totalCompleted / totalPossible) * 100) : 0
        }
      };
    }
  });
  activeListeners.push(unlistenMarathon);

  // 4. Закрытие окна браузера (основного или окна авторизации)
  const unlistenCloseBrowser = await listen('browser-window-closed', async event => {
    await handleBrowserWindowClosed(event.payload?.label);
  });
  activeListeners.push(unlistenCloseBrowser);
}

/* ------------------------------------------------------------------ */
/*  Применение результатов скриптов                                    */
/* ------------------------------------------------------------------ */

const AUTH_ERRORS = ['not_logged_in', 'zero_no_user_session_expired', 'session_lost_during_parse'];

/** Настройки «Скрипты»: сколько окон одновременно (browserSlots.max) и сколько повторов при ошибке. */
export function scriptSettings() {
  const s = state.settings?.scripts || {};
  browserSlots.max = s.concurrency || 3;
  return { retries: Number(s.retries ?? 2), retryDelayMs: Number(s.retryDelayMs ?? 2000) };
}

/**
 * Результат check_login_status_http → состояние персонажа.
 *
 * Сбросить вход можно только по явному ответу сайта «Вы не авторизованы»
 * (и родственным кодам истёкшей сессии). Таймаут, «Проверка безопасности»,
 * сетевая ошибка или изменившаяся вёрстка — это невыход из аккаунта: прежний
 * статус и время последней подтверждённой проверки не меняются, иначе одна
 * сетевая ошибка рисует всем персонажам «Оффлайн» и сбрасывает isLoggedIn.
 */
export function applyLoginResult(payload) {
  const { charId, status, reason } = payload || {};
  const char = state.characters.find(c => c.id === charId);
  if (!char) return null;
  // Персонажа пропустили (например, открыто его окно): это не ответ сайта, поэтому
  // прежний статус, время проверки и здоровье парсеров не трогаем — иначе открытое окно
  // выглядело бы как «нет входа».
  if (status === 'skipped') {
    setAuthChecking(charId, false);
    logScope(`char:${charId}`, `${char.nick}: окно занято, проверка пропущена`, 'warn');
    return { char, changed: false };
  }
  const isOnline = status === 'online';
  const loggedOut = !isOnline && AUTH_ERRORS.includes(reason);
  const changed = isOnline ? char.isLoggedIn !== true : loggedOut ? char.isLoggedIn !== false : false;
  if (isOnline) {
    char.isLoggedIn = true;
    char.lastLoginReason = null;
    char.lastLoginCheck = new Date().toISOString();
    if (payload.accountMatch === 'mismatch') {
      logScope(
        `char:${charId}`,
        `${char.nick}: ник на сайте не совпадает с ником персонажа — проверьте выбранный аккаунт`,
        'warn'
      );
    }
  } else if (loggedOut) {
    char.isLoggedIn = false;
    char.lastLoginReason = reason || null;
    char.lastLoginCheck = new Date().toISOString();
  }
  setAuthChecking(charId, false);
  recordParserResult('auth', isOnline ? null : reason || 'unknown');
  logScope(
    `char:${charId}`,
    `${char.nick}: ${
      isOnline
        ? 'вход подтверждён 🟢'
        : loggedOut
          ? `нет входа 🔴 (${errorText(reason)})`
          : `проверка не удалась — ${errorText(reason)}; статус входа не изменён`
    }`,
    isOnline ? 'ok' : 'warn'
  );
  return { char, changed };
}

/** Результат fetch_and_parse_balance_v4 → баланс и история монет. */
export function applyBalanceResult(payload, { final = true } = {}) {
  const { charId, balance, error } = payload || {};
  const char = state.characters.find(c => c.id === charId);
  if (!char) return null;

  // Открыто окно персонажа — это не ошибка чтения: баланс не трогаем, здоровье парсеров не портим
  if (error === 'window_open') {
    logScope(`char:${charId}`, `${char.nick}: окно занято, персонаж пропущен`, 'warn');
    return { char, changed: false, skipped: true };
  }
  if (error) {
    recordParserResult('balance', error); // ошибка: прежний баланс и история монет не меняются
    logScope(`char:${charId}`, `${char.nick}: баланс не получен — ${errorText(error)}`, 'warn');
    if (AUTH_ERRORS.includes(error)) {
      char.isLoggedIn = false;
      if (final) toast(`⚠️ Сессия истекла для ${char.nick}. Требуется повторный вход.`, 'warning');
    } else if (final) {
      toast(`Ошибка синхронизации (${char.nick}): ${errorText(error)}`, 'error');
    }
    return { char, changed: AUTH_ERRORS.includes(error) };
  }
  if (balance === null || balance < 0) return { char, changed: false };

  recordParserResult('balance', null);
  char.isLoggedIn = true; // баланс прочитан — значит вход есть
  // Баланс не изменился — обновляется только дата проверки (запись «+0» в историю не пишется)
  const { delta, changed: balanceChanged } = applyCoinBalance(char, balance);
  logScope(
    `char:${charId}`,
    `${char.nick}: баланс ДМ ${formatCoins(balance)}${balanceChanged ? '' : ' (без изменений)'}`,
    'ok'
  );
  return { char, changed: true, delta };
}

/** Фоновая перерисовка не должна уводить окно наверх ни в «Персонажах», ни в «Пати». */
function rerender() {
  withPreservedScroll(
    () => {
      renderCharacters();
      renderParties();
    },
    { scope: document.body, key: activeSection, focus: false }
  );
}

/** Перерисовать списки персонажей и пати (после правок баланса вне этого модуля). */
export { rerender as rerenderLists };

/* ------------------------------------------------------------------ */
/*  Проверка авторизации                                               */
/* ------------------------------------------------------------------ */

/**
 * Проверка входа через общую очередь: лимит окон, повтор с увеличенным таймаутом,
 * если сайт не ответил или показал «Проверку безопасности» («Вы не авторизованы» не повторяется).
 */
/**
 * Строки итоговой таблицы по каждому персонажу.
 *
 * Три состояния, а не два: «в сети», «нет входа» (проверили и входа нет) и «не получилось»
 * (проверка не состоялась — таймаут, страница не открылась, вход не подтвердился и отказ не
 * распознан). Смешивать второе и третье нельзя: «нет входа» — это ответ сайта, а «не
 * получилось» — наша неудача, и человеку с ними надо по-разному.
 *
 * @param {Array<any>} checked проверенные персонажи
 * @param {string[]} busy ники с открытым окном — их не проверяли, и молчать о них нельзя
 * @returns {Array<{ name: string, status: string, tone: string, note: string }>}
 */
export function authSummaryRows(checked = [], busy = []) {
  // Строка без ника бессмысленна: в таблице она была бы пустой строкой с результатом
  const rows = checked
    .filter(c => c && c.nick)
    .map(c => {
      if (c.isLoggedIn === true) return { name: c.nick, status: 'Авторизован', tone: 'ok', note: '' };
      if (c.isLoggedIn === false)
        return { name: c.nick, status: 'Не авторизован', tone: 'warn', note: authDetails(c) || '' };
      return { name: c.nick, status: 'Не получилось', tone: 'error', note: authDetails(c) || 'проверка не состоялась' };
    });
  return rows.concat(
    (busy || []).filter(Boolean).map(nick => ({ name: nick, status: 'Пропущен', tone: 'info', note: 'открыто окно' }))
  );
}

/**
 * Перепроверка тех, кто закончил с ошибкой или без входа.
 *
 * Зачем: «таймаут», «страница не успела», «окно занято» — по большей части разовые сбои.
 * Повтор их снимает, и тогда итог показывает настоящее состояние вместо «ошибок: 3».
 * Успех снимает ошибки персонажа из журнала (`resolveProblems`), поэтому задача не остаётся
 * жёлтой из-за сбоя, который давно прошёл.
 *
 * Повтор один и с запасом времени: повторять трижды — это молча удваивать время проверки.
 *
 * @param {any} task задача в журнале
 * @param {Array<any>} checked проверенные персонажи
 * @param {{ baseTimeout: number, closeAfter: boolean }} opts
 * @returns {Promise<number>} сколько перепроверили
 */
async function recheckProblems(task, checked, { baseTimeout, closeAfter }) {
  if (!task) return 0;
  const bad = checked.filter(c => c.isLoggedIn !== true);
  if (!bad.length) return 0;
  task.log(`Перепроверяем тех, кто без входа или с ошибкой: ${bad.length}. Может занять минуту.`, 'step');
  const fixed = [];
  // Перепроверка — новая фаза: прогресс начинается с нуля по подмножеству.
  // Прямо назначаем total размеру перепроверяемых: иначе progress() (Math.max с
  // total основной проверки) сохранит старый итог и не покажет 0/N подсета.
  task.total = bad.length;
  task.progress(0, bad.length, 'Перепроверка входа');
  let rechecked = 0;
  for (const char of bad) {
    const scope = `char:${char.id}`;
    try {
      setAuthChecking(char.id, true);
      // Запас времени больше обычного: персонаж уже попался, спешить незачем
      const res = await checkCharacterAuth(char.id, {
        timeoutSeconds: baseTimeout * 2 + 4,
        closeAfter,
        charNick: char.nick
      });
      if (res?.status === 'online' && applyLoginResult(res) !== null) {
        fixed.push(char.nick);
        task.resolveProblems(scope, 'перепроверка: вход подтверждён');
        closeAuthWindowsAfterLogin(char.id, char);
      }
    } catch (e) {
      task.log(`${char.nick}: перепроверка не удалась — ${errorText(e)}`, 'warn', scope);
    } finally {
      setAuthChecking(char.id, false);
      task.progress(++rechecked, bad.length, `Перепроверка: ${char.nick}`);
    }
  }
  task.log(
    fixed.length
      ? `Перепроверка помогла: вход подтверждён у ${fixed.length} (${fixed.join(', ')})`
      : `Перепроверка ничего не изменила: без входа остались те же ${bad.length}`,
    fixed.length ? 'ok' : 'warn'
  );
  if (fixed.length) {
    persist().then(() => rerender());
  }
  return bad.length;
}

export async function runAuthChecks(
  chars,
  { title = '🔐 Проверка авторизации', baseTimeout = 4, closeAfter = false, silent = false } = {}
) {
  const { retries, retryDelayMs } = scriptSettings();
  const task =
    silent && chars.length === 1
      ? null
      : startTask(title, { total: chars.length, cancelable: chars.length > 1, category: 'background' });
  // Ждём своей очереди: пока идёт другой скрипт, работу не начинаем
  await task?.waitTurn();
  if (task?.cancelled) {
    task.finish('Отменено в очереди', 'warn');
    return { online: 0, offline: [], results: [], cancelled: true, skipped: chars.length, busy: [] };
  }
  // Пауза останавливает очередь, стоп обрывает и уже выполняющийся скрипт (taskSignal)
  const signal = task ? taskSignal(task) : { cancelled: false, paused: false };
  // Персонажи, работу по которым прервали: их результат не применяется
  const cancelledScopes = new Set();
  task?.onStop?.(() => chars.forEach(c => cancelledScopes.add(c.id)));
  task?.watch(...chars.map(c => `char:${c.id}`));
  await task?.ready?.();
  task?.setStep(`${chars.length} персонажей, по ${browserSlots.max} одновременно, повторов до ${retries}`);
  chars.forEach(c => setAuthChecking(c.id, true));
  rerender();

  const results = await runQueue(
    chars,
    async (char, attempt) => {
      if (signal.cancelled) return { skipped: true }; // ждал свободное окно, а пользователь уже отменил
      if (attempt > 0) task?.log(`${char.nick}: повтор ${attempt}/${retries}`, 'info');
      return await checkCharacterAuth(char.id, {
        timeoutSeconds: baseTimeout * (attempt + 1),
        closeAfter,
        charNick: char.nick
      });
    },
    {
      retries,
      retryDelayMs,
      signal,
      shouldRetry: (res, err) => !!err || (res?.status !== 'online' && isRetryableCode(res?.reason)),
      onDone: ({ item, result, error }, done, total) => {
        const scope = `char:${item.id}`;
        // Остановленный с кнопки результат не применяем: персонаж не «оффлайн», его не проверили
        if (cancelledScopes.has(item.id)) {
          cancelledScopes.delete(item.id);
          task?.progress(done, total, item.nick);
          return;
        }
        if (error) task?.log(`${item.nick}: ошибка проверки — ${error}`, 'error', scope);
        const applied = result ? applyLoginResult(result) : (setAuthChecking(item.id, false), null);
        // Вход подтвердился (часто с повтора): ошибки прошлых попыток этого персонажа
        // в журнале больше не нужны, иначе задача остаётся жёлтой с «ошибок: 1».
        if (!error && result?.status === 'online') task?.resolveProblems(scope, 'вход подтверждён');
        if (!error && result?.status === 'online' && result.accountMatch === 'mismatch') {
          task?.log(
            `${item.nick}: ник на сайте не совпадает с ником персонажа — проверьте выбранный аккаунт`,
            'warn',
            scope
          );
        }
        // Вход подтверждён — окно возврата OAuth свою работу сделало (см. closeAuthWindowsAfterLogin).
        // Проверяем не по факту смены статуса: сессия могла быть жива всё время, и `changed`
        // был бы false, хотя белое окно осталось бы всё равно.
        if (!error && result?.status === 'online') closeAuthWindowsAfterLogin(item.id, item);
        task?.progress(done, total, item.nick);
        persist().then(() => {
          if (applied?.changed !== false) rerender();
        });
      }
    }
  );

  chars.forEach(c => setAuthChecking(c.id, false));
  rerender();
  // Пропущенные (отмена или открытое окно) не считаем ни «онлайн», ни «оффлайн»: их статус остался прежним
  const checked = results.filter(r => !r.cancelled && !r.result?.skipped).map(r => r.item);
  // Открытые окна отдельно: это не «нет входа» и не отмена, а сознательный пропуск
  const busy = results.filter(r => r.result?.reason === 'window_open').map(r => r.item.nick);
  const skipped = chars.length - checked.length;
  const busyNote = busy.length ? `, пропущено ${busy.length} (открыто окно)` : '';
  if (signal.cancelled) {
    const online = checked.filter(c => c.isLoggedIn === true).length;
    task?.finish(`Отменено: проверено ${checked.length} из ${chars.length}, в сети ${online}${busyNote}`, 'warn');
    return {
      online,
      offline: checked.filter(c => c.isLoggedIn !== true).map(c => c.nick),
      results,
      cancelled: true,
      skipped,
      busy
    };
  }

  // Перед итоговой таблицей — перепроверка тех, кто ушёл с ошибкой или без результата.
  // Многие из этих сбоев разовые («страница не успела», «окно занято»), и повтор их
  // снимает: тогда итог показывает правду, а не «ошибок: 3» по памяти.
  await recheckProblems(task, checked, { baseTimeout, closeAfter });

  // Считаем итог заново: перепроверка могла изменить статус
  const online = checked.filter(c => c.isLoggedIn === true).length;
  const offline = checked.filter(c => c.isLoggedIn !== true).map(c => c.nick);
  if (offline.length) task?.log(`Без входа: ${offline.join(', ')}`, 'warn');
  task?.summaryTable(authSummaryRows(checked, busy), {
    title: 'Итоги проверки входа',
    totals: [
      { label: 'в сети', value: checked.filter(c => c.isLoggedIn === true).length, tone: 'ok' },
      { label: 'без входа', value: checked.filter(c => c.isLoggedIn === false).length, tone: 'warn' },
      {
        label: 'не получилось',
        value: checked.filter(c => c.isLoggedIn !== true && c.isLoggedIn !== false).length,
        tone: 'error'
      },
      { label: 'пропущено', value: skipped + busy.length }
    ]
  });
  task?.finish(`В сети ${online} из ${checked.length}${busyNote}`, offline.length || busy.length ? 'warn' : 'done');
  return { online, offline, results, cancelled: false, skipped, busy };
}

/**
 * МАССОВАЯ ПРОВЕРКА АВТОРИЗАЦИИ (все персонажи или выбранные)
 */
export async function refreshAllLoginStatuses(chars = state.characters) {
  const list = [...chars];
  if (list.length === 0) {
    toast('Нет персонажей для проверки.', 'info');
    return;
  }
  // closeAfter: окна профилей после проверки закрываются (иначе каждое держит ~100 МБ памяти)
  const { online, offline, cancelled, skipped, busy = [] } = await runAuthChecks(list, { closeAfter: true });
  const busyNote = busy.length ? ` Пропущено ${busy.length}: открыто окно.` : '';
  if (cancelled) {
    toast(
      `Проверка отменена: проверено ${list.length - skipped} из ${list.length}, в сети ${online}.${busyNote}`,
      'info'
    );
    return;
  }
  toast(
    `Проверка авторизации: в сети ${online} из ${list.length - busy.length}.${busyNote}`,
    offline.length || busy.length ? 'warning' : 'success'
  );
}

/**
 * Ручная проверка входа одного персонажа (кнопка в карточке и в профиле).
 * Показывает результат и время проверки; причина «оффлайн» — понятным текстом.
 * → строка authDetails(char)
 */
export async function refreshAuthFor(char) {
  await runAuthChecks([char], { title: `🔐 Вход: ${char.nick}`, baseTimeout: 8, closeAfter: true });
  await persist();
  const text = authDetails(char);
  toast(`${char.nick}: ${text}`, char.isLoggedIn === true ? 'success' : 'warning');
  return text;
}

/* ------------------------------------------------------------------ */
/*  Балансы                                                            */
/* ------------------------------------------------------------------ */

/**
 * МАССОВОЕ ОБНОВЛЕНИЕ БАЛАНСА (все авторизованные или выбранные)
 * Персонажи без входа пропускаются; при таймауте / «Проверке безопасности» — повтор.
 */
export async function refreshAllBalances(
  chars = state.characters,
  { title, onlyLoggedIn = true, noQueue = false } = {}
) {
  const list = onlyLoggedIn ? chars.filter(c => c.isLoggedIn === true) : [...chars];
  if (list.length === 0) {
    toast('Нет активных аккаунтов (по данным приложения). Сначала нажмите "Проверить авторизацию".', 'warning');
    return { updated: 0, failed: 0 };
  }
  const { retries, retryDelayMs } = scriptSettings();
  // Заголовок задачи попадает в док и журнал через escapeHtml — разметка в нём показывается кодом, поэтому эмодзи
  const task = startTask(title || `🪙 Обновление балансов (${list.length} акк.)`, {
    total: list.length,
    cancelable: list.length > 1,
    category: 'background'
  });
  const signal = { cancelled: false };
  task.onCancel(() => {
    signal.cancelled = true;
  });
  // Ждём своей очереди: пока идёт другой скрипт, балансы не запрашиваем
  // `noQueue` — вложенный вызов изнутри уже идущего скрипта (проверка баланса
  // после покупки в shop.js): ждать там нельзя, иначе скрипт ждал бы сам себя.
  if (!noQueue) {
    await task.waitTurn();
    if (task.cancelled) {
      task.finish('Отменено в очереди', 'warn');
      return { updated: 0, failed: 0, skipped: list.length };
    }
  }
  task.watch(...list.map(c => `char:${c.id}`));
  await task?.ready?.();
  let updated = 0,
    failed = 0,
    skipped = 0;

  await runQueue(
    list,
    async (char, attempt) => {
      if (signal.cancelled) return { skipped: true }; // ждал свободное окно, а пользователь уже отменил
      task.setStep(`Запрашиваю баланс: ${char.nick}${attempt ? ` (повтор ${attempt})` : ''}`);
      return await getCharacterBalance(char.id, { timeoutSeconds: 15 + attempt * 10 });
    },
    {
      retries,
      retryDelayMs,
      signal,
      shouldRetry: (res, err) => !!err || isRetryableCode(res?.error),
      onDone: ({ item, result, error }, done, total) => {
        // Два разных пропуска: ждал свободное окно, а пользователь отменил (в этом случае
        // результата нет вовсе) и открыто окно персонажа (результат есть, но читать нечего).
        const busyWindow = result?.error === 'window_open';
        if (result?.skipped && !busyWindow) return;
        const scope = `char:${item.id}`;
        if (error) task.log(`${item.nick}: ${error?.message || error}`, 'error', scope);
        const applied = result ? applyBalanceResult(result) : null;
        // Баланс получен (часто с повтора) — снимаем ошибки прошлых попыток персонажа
        if (!error && result && !result.error) task.resolveProblems(scope, 'баланс получен');
        // Открытое окно — пропуск, а не ошибка: в итоге его видно отдельно
        if (applied?.skipped) skipped++;
        else if (result && !result.error) updated++;
        else failed++;
        task.progress(done, total, item.nick);
        if (applied?.changed) persist().then(rerender);
      }
    }
  );

  const skipNote = skipped ? `, пропущено ${skipped} (открыто окно)` : '';
  if (signal.cancelled) {
    task.finish(
      `Отменено: обновлено ${updated} из ${list.length}${failed ? `, ошибок ${failed}` : ''}${skipNote}`,
      'warn'
    );
    toast(`Обновление балансов отменено: обновлено ${updated} из ${list.length}.`, 'info');
    return { updated, failed, skipped, cancelled: true };
  }
  task.finish(
    `Обновлено ${updated} из ${list.length}${failed ? `, ошибок ${failed}` : ''}${skipNote}`,
    failed || skipped ? 'warn' : 'done'
  );
  toast(
    `Обновление балансов: ${updated} из ${list.length}${skipped ? `, пропущено ${skipped}: открыто окно` : ''}.`,
    failed || skipped ? 'warning' : 'success'
  );
  return { updated, failed, skipped };
}

/** Баланс одного персонажа (кнопка в профиле). */
export async function refreshBalanceFor(char) {
  return refreshAllBalances([char], {
    title: `🪙 Баланс: ${char.nick}`,
    onlyLoggedIn: false
  });
}

/**
 * МАССОВОЕ ОБНОВЛЕНИЕ СТАТИСТИКИ МАРАФОНА (НОВАЯ ФУНКЦИЯ)
 */
export async function refreshAllMarathonStats() {
  const active = state.marathons.filter(
    m => m.kind !== 'series' && m.status !== 'completed' && m.participantIds?.length
  );
  if (!active.length) {
    toast('Нет идущих марафонов с участниками.', 'info');
    return;
  }

  const { report, noUrl, cancelled } = await syncAllActiveMarathons();

  const changes = Object.values(report).reduce((a, r) => a + r.changes.length, 0);
  const errors = Object.values(report).reduce((a, r) => a + r.errors.length, 0);
  if (noUrl.length) toast(`Без страницы на сайте: ${noUrl.map(m => m.title).join(', ')}`, 'warning');
  toast(
    `Марафоны${cancelled ? ' (отменено)' : ''}: изменений ${changes}${errors ? `, ошибок ${errors}` : ''}`,
    cancelled ? 'info' : errors ? 'warning' : 'success'
  );

  const { renderMarathons } = await import('../marathons/page.js');
  withPreservedScroll(
    () => {
      renderCharacters();
      renderParties();
      renderMarathons();
    },
    { scope: document.body, key: activeSection, focus: false }
  );
}

/** Идёт ли сейчас проверка входа этого персонажа (пока идёт — вручную открывать сайт нельзя). */
export function isCheckInProgress(charId) {
  return state.ui?.authCheck?.[charId] === 'checking';
}

/**
 * ОТКРЫТЬ ПОМОЩНИКА ВХОДА (Браузер + панель контактов внутри окна)
 */
export async function openSyncHelper(characterId) {
  const char = [...state.characters, ...state.archivedCharacters].find(c => c.id === characterId);
  if (!char) {
    toast('Персонаж не найден', 'error');
    return;
  }
  const archived = state.archivedCharacters.some(c => c.id === char.id);
  if (!archived && isCheckInProgress(char.id)) {
    toast(`Идёт проверка входа для ${char.nick} — дождитесь окончания, потом откройте сайт`, 'info');
    return;
  }

  // Открываем браузерное окно; контакты показывает сворачиваемая панель слева поверх страницы
  try {
    await invoke('open_sync_window', {
      charId: char.id,
      url: 'https://pwonline.ru/',
      charNick: char.nick,
      panelScript: buildPanelScript(panelDataFor(char))
    });
  } catch (err) {
    console.error(err);
    toast('Не удалось открыть окно браузера', 'error');
    showCredentialsModal(char, { archived }); // запасной вариант: контакты в модалке
  }
}

// --- ВСПОМОГАТЕЛЬНАЯ ФУНКЦИЯ МОДАЛКИ КОНТАКТОВ ---
function showCredentialsModal(char, { archived = false } = {}) {
  const contacts = char.contacts || {};
  const email = contacts.email || '';
  const password = contacts.password || '';
  const recovery = contacts.recoveryEmail || '';
  const phone = contacts.phone || '';

  const copyField = (label, value, idSuffix) => {
    if (!value) return `<p class="muted">${label}: Не указано</p>`;
    return `
            <div style="margin-bottom:8px;">
                <span class="muted" style="font-size:0.8rem; display:block;">${label}</span>
                <div 
                    data-value="${escapeHtml(value)}"
                    style="cursor:pointer; background:var(--panel-2); padding:6px 10px; border-radius:4px; border:1px solid transparent; transition:border-color 0.2s; word-break:break-all; font-family:monospace;"
                    onclick="window.handleCopyClick(this)"
                >
                    ${escapeHtml(value)}
                </div>
            </div>
        `;
  };

  const content = `
        <div class="sync-helper-container" style="display:flex; flex-direction:column; gap:15px;">
            <h3 style="margin:0; color:var(--accent);">Данные: ${escapeHtml(char.nick)}</h3>
            
            <!-- БЛОК С КОНТАКТАМИ -->
            <div style="background:var(--bg-secondary, #1a1a24); padding:15px; border-radius:8px; border:1px solid var(--border);">
                <p><strong>Нажмите на поле, чтобы скопировать:</strong></p>
                ${copyField('Email / Логин', email, 'email')}
                ${copyField('Пароль', password, 'pass')}
                ${copyField('Recovery Email', recovery, 'rec')}
                ${copyField('Телефон', phone, 'phone')}
            </div>

            ${
              archived
                ? ''
                : `<!-- ПОДСКАЗКА ПРО БЕЛЫЙ ЭКРАН -->
              <div style="background:rgba(255, 193, 7, 0.1); border:1px solid rgba(255, 193, 7, 0.3); padding:10px; border-radius:6px; font-size:0.85rem; color:#ffc107; display:flex; align-items:flex-start; gap:8px;">
                  <span style="font-size:1.2rem;">ℹ️</span>
                  <div>
                      <strong>Важно при авторизации:</strong><br/>
                      Если после входа через VK Play осталась белая страница <code>oauth2.htm</code>:<br/>
                      1. Подождите несколько секунд.<br/>
                      2. Нажмите кнопку «Проверить авторизацию».<br/>
                      3. Закройте окно только после статуса 🟢 Онлайн.
                  </div>
              </div>`
            }
            
            <!-- УПРАВЛЕНИЕ ОКНОМ БРАУЗЕРА -->
            <div style="display:flex; gap:10px;">
                 <button id="btn-reopen-window-modal" class="btn secondary small full-width">🌐 Открыть/Фокус Браузер</button>
                 <button id="btn-close-browser-modal" class="btn danger small full-width">❌ Закрыть Браузер</button>
            </div>
            
            <button id="btn-close-modal-btn" class="btn ghost" style="width:100%; margin-top:5px;">Закрыть подсказку</button>
        </div>
    `;

  showModal({
    title: 'Помощник входа',
    content,
    submitText: null,
    cancelText: null,
    onSubmit: () => true,
    onClose: () => {}
  });

  setTimeout(() => {
    window.handleCopyClick = async el => {
      const val = el.dataset.value;
      if (val) {
        try {
          await navigator.clipboard.writeText(val);
          toast(`${el.previousElementSibling.textContent} скопирован!`, 'success');
          const origBg = el.style.background;
          el.style.background = 'rgba(76, 175, 80, 0.2)';
          setTimeout(() => (el.style.background = origBg), 300);
        } catch (err) {
          console.error(err);
          toast('Ошибка копирования', 'error');
        }
      }
    };

    document.getElementById('btn-reopen-window-modal')?.addEventListener('click', async () => {
      if (!archived && isCheckInProgress(char.id)) {
        toast('Идёт проверка входа — дождитесь окончания', 'info');
        return;
      }
      await invoke('open_sync_window', {
        charId: char.id,
        url: 'https://pwonline.ru/',
        charNick: char.nick
      });
      toast('Окно браузера открыто/сфокусировано.', 'info');
    });

    document.getElementById('btn-close-browser-modal')?.addEventListener('click', async () => {
      await invoke('close_sync_window', { charId: char.id });
      toast('Окно браузера закрыто.', 'info');
    });

    document.getElementById('btn-close-modal-btn')?.addEventListener('click', () => {
      closeModal();
    });
  }, 100);
}

/**
 * Кого имеет смысл проверять сейчас: персонажей, у которых с последней проверки входа
 * прошло больше интервала («Скрипты → Автопроверка входа»), или которые ещё не проверялись.
 *
 * Отдельная настройка, а не порог устаревания данных: устаревание — это подсветка в профиле,
 * интервал — про то, когда реально открывать окна. Смешивать их нельзя, иначе при пороге
 * «24 ч» приложение молча перестаёт проверять вход там, где подсветка ещё и не горит.
 * Интервал применяется ко всем, включая тех, у кого входа нет: сессия могла истёкнуть,
 * а после ручного входа через браузер персонаж проверяется сам (см. handleBrowserWindowClosed).
 *
 * @param {any[]} chars
 * @returns {Array<{ char: any, never: boolean, ageMs: number }>}
 */
export function authCheckCandidates(chars = state.characters, now = Date.now()) {
  const hours = Number(state.settings?.scripts?.authIntervalHours ?? DEFAULT_SETTINGS.scripts.authIntervalHours);
  const limitMs = (Number.isFinite(hours) && hours > 0 ? hours : 0) * 3600_000;
  return (
    (chars || [])
      .map(c => {
        const at = c.lastLoginCheck ? new Date(c.lastLoginCheck).getTime() : NaN;
        const never = Number.isNaN(at);
        return { char: c, never, ageMs: never ? Infinity : Math.max(0, now - at) };
      })
      // 0 — автопроверка выключена: проверяем только тех, кого ещё ни разу не проверяли
      .filter(r => r.never || (limitMs > 0 && r.ageMs >= limitMs))
  );
}

/**
 * АВТОПРОВЕРКА ПРИ ЗАПУСКЕ
 * Проверяет тех, кому подошёл интервал (или кто ещё не проверялся).
 * Пока идёт проверка, персонаж показывается жёлтым 🟡 «Проверка…».
 * Скрытые окна, созданные для проверки, закрываются сразу после неё (экономия RAM).
 */
export async function verifySavedLoginsOnStartup({ title = '🔐 Проверка входа при запуске', quiet = false } = {}) {
  const candidates = authCheckCandidates().map(r => r.char);
  if (candidates.length === 0) return { online: 0, offline: [], skippedFresh: state.characters.length };
  const res = await runAuthChecks(candidates, { title, baseTimeout: 5, closeAfter: true });
  if (res.cancelled) {
    toast(`Проверка входа отменена: проверено ${candidates.length - res.skipped} из ${candidates.length}.`, 'info');
    return res;
  }
  if (res.offline.length > 0)
    toast(`Авторизация: ${res.online} онлайн, ${res.offline.length} требуют повторного входа.`, 'warning');
  else if (!quiet) toast(`Авторизация подтверждена у ${candidates.length} персонажей.`, 'success');
  return res;
}
