import { selectableRecipients, leaderChoices } from './recipients.js';
import { appendBackgroundJournal, openBackgroundJournal } from './backgroundJournal.js';
import { nativeResultStatus } from './nativeStatus.js';
import { buildTrial } from './trialEvidence.js';
import {
  startExecutionTrace,
  executionStage,
  finishExecutionTrace,
  executionHistory,
  clearExecutionHistory,
  explainBackgroundResult,
  hasActiveExecution,
  currentExecutionId
} from './trace.js';
import { reviewCommand } from './review.js';
import { backgroundReport } from './diagnostics.js';
import { BACKGROUND_METHODS, backgroundMethod, validateActivityCommand, isActivityMethod } from './background.js';
import { inputLabel, formatMirrorInput } from './inputTrace.js';
import { compileComposition, executeComposition, compositionActions } from './composition.js';
import { listen, emitTo } from '@tauri-apps/api/event';
import { state, normalizeGameCharacterId } from '../../core/state.js';
import { recordPartyAssemblyRun } from './partyAssemblyLog.js';
import { PARTY_ASSEMBLY_ENABLED } from './features.js';
import {
  buildAssemblyInvites,
  enabledNickGroupNicks,
  nickKey,
  partyAssemblyPlan,
  savedPartyPointIds
} from './partyPlan.js';
import { layoutFileFor, layoutPartyPoint } from './partyLayout.js';
import { teamHasMember } from '../../core/gameTeam.js';
import { wardenGameNicknames } from '../warden/liveSync.js';
import { charactersInPartyOrdered } from '../parties/membership.js';
import { selectMembersById } from '../launcher/launchSelection.js';
import {
  normalizeGameMacros,
  commandVisible,
  resolveTargets,
  steps,
  chord,
  commandPoint,
  validPoint,
  backgroundCompatible,
  orderManagedTargets,
  partyMembers,
  resolveFocusCharacterRow
} from './model.js';
let stopRevision = 0;
let backgroundRun = false;
let invokePromise;
let nativeStopPending = Promise.resolve(true);
let rootTiming = { switchMs: 30, holdMs: 30, backgroundMethod: 'post' },
  inputTiming = rootTiming;
let mirrorKeys = false,
  mirrorMouse = false;
let initialized = false,
  busy = false,
  cancelled = false,
  registered = false;
let hotkeyFailures = [];
let cycleId = '';
let mirroring = false,
  mirrorPending = false,
  mirrorEpoch = 0,
  mirrorSession = '',
  mirrorTimer,
  mirrorInit;
let paused = false,
  composing = false;
let launchProgress = null;
let overlayRecipientSession = null,
  overlayRecipientNotice = 'Обновите список запущенных персонажей.',
  overlayWindows = [],
  overlayWindowNotice = 'Нажмите «Обновить окна», чтобы проверить запущенные клиенты.';
const logs = [];
const logEntries = [];
let activeCommandName = '',
  notice = '';
let executionState = 'idle';
let overlayOpenRequest = '',
  overlayOpenTimer;
export const config = () => normalizeGameMacros(state.settings.gameMacros);
const native = async (command, args) => {
  if (!window.__TAURI_INTERNALS__) throw new Error('Нужна настольная версия Windows.');
  const invoke = await (invokePromise ||= import('@tauri-apps/api/core').then(module => module.invoke));
  if (
    [
      'game_macro_action',
      'game_macro_pointer',
      'game_macro_background_probe',
      'game_macro_compare_once',
      'game_macro_compare_many',
      'game_macro_modifier_trial'
    ].includes(command) ||
    (command === 'game_macro_mirror' && args?.operation === 'start')
  ) {
    if (!(await nativeStopPending)) throw new Error('Native input stop unconfirmed; restart application before input');
    if (
      ['game_macro_compare_once', 'game_macro_compare_many', 'game_macro_modifier_trial'].includes(command) &&
      cancelled
    )
      throw new Error('Остановлено пользователем.');
  }
  const traceId = currentExecutionId();
  const traced =
    hasActiveExecution() &&
    command !== 'game_macro_input_idle' &&
    /^(game_macro_|launcher_running_details)/.test(command);
  const details = {
    action: args?.action || args?.operation,
    key: args?.key,
    method: args?.timing?.backgroundMethod || args?.method,
    pid: args?.target?.pid,
    startedAt: args?.target?.startedAt,
    hwnd: args?.target?.hwnd
  };
  if (traced && currentExecutionId() === traceId) traceLog(`native:${command}`, 'start', details);
  const started = performance.now();
  if (
    (command === 'game_macro_action' && args?.action === 'key-background') ||
    command === 'game_macro_background_probe'
  )
    appendBackgroundJournal('native-background-start', { ...details, runId: traceId });
  try {
    const result = await invoke(command, args);
    if (
      (command === 'game_macro_action' && args?.action === 'key-background') ||
      command === 'game_macro_background_probe'
    )
      appendBackgroundJournal('native-background-result', { ...details, runId: traceId, details: result });
    if (traced && currentExecutionId() === traceId)
      traceLog(`native:${command}`, nativeResultStatus(command, result), {
        ...details,
        elapsedMs: Math.round((performance.now() - started) * 1000) / 1000,
        count: Array.isArray(result) ? result.length : undefined,
        ok: result?.ok,
        inputSent: result?.inputSent,
        foregroundChanged: result?.foregroundChanged,
        errorCode:
          typeof result?.error === 'number'
            ? result.error
            : command === 'game_macro_modifier_trial'
              ? result?.steps?.find(step => step.phase === 'key-down' && step.ok === false)?.error
              : undefined,
        timedOut: result?.timedOut,
        timeoutMs: result?.timeoutMs,
        releaseUnconfirmed: result?.releaseUnconfirmed,
        deliveryUncertain: result?.deliveryUncertain,
        blockedBy: result?.blockedBy
      });
    if (traced && currentExecutionId() === traceId && command === 'game_macro_action')
      log(
        `Проверка Windows ${args?.action}: ${Math.round(performance.now() - started)} мс; это не время действия игры.`,
        activeCommandName,
        false
      );
    return result;
  } catch (error) {
    if (
      (command === 'game_macro_action' && args?.action === 'key-background') ||
      command === 'game_macro_background_probe'
    )
      appendBackgroundJournal('native-background-error', {
        ...details,
        runId: traceId,
        blockedBy: macroErrorText(error)
      });
    if (traced && currentExecutionId() === traceId)
      traceLog(`native:${command}`, 'error', { ...details, blockedBy: macroErrorText(error) });
    throw error;
  }
};
export function snapshot() {
  const c = config();
  return {
    overlayOpenRequest,
    busy,
    parties: (state.parties || []).map(({ id, name }) => ({
      id,
      name,
      members: charactersInPartyOrdered(state.characters, id).map(char => ({
        id: String(char.id),
        nick: String(char.nick || char.id),
        cls: String(char.class || '')
      }))
    })),
    partyId: c.partyId,
    windows: overlayWindows,
    recipients: overlayRecipientSession?.public || null,
    recipientNotice: overlayRecipientNotice,
    windowNotice: overlayWindowNotice,
    launchProgress,
    executionState,
    runningName: activeCommandName,
    mirroring,
    mirrorKeys,
    mirrorMouse,
    mirrorPending,
    paused,
    registered,
    hotkeysEnabled: c.enabled,
    hotkeyFailures,
    executions: executionHistory()
      .slice(-5)
      .map(({ events, ...run }) => ({ ...run, events: events.slice(-12) })),
    opacity: c.opacity,
    appearance: c.appearance,
    topmost: c.topmost,
    commands: c.commands.filter(commandVisible).map(({ id, name, hotkey, action }) => ({
      id,
      name,
      hotkey,
      allowWhileBusy: action === 'pause'
    })),
    notice,
    logEntries: logEntries.slice(-300),
    logs: logs.slice(-300)
  };
}
// Clear only this in-memory journal; do not cancel input or change execution state.
export async function clearLogs() {
  logs.length = 0;
  logEntries.length = 0;
  clearExecutionHistory();
  await broadcast();
}
export async function broadcast() {
  window.dispatchEvent(new Event('tf-game-macros-changed'));
  if (!window.__TAURI_INTERNALS__) return;
  try {
    await emitTo('game-overlay', 'game-macro-snapshot', snapshot());
  } catch {
    /* overlay closed */
  }
}
function log(text, commandName = activeCommandName, notify = true, terminal = false) {
  logs.push(`${new Date().toLocaleTimeString('ru-RU')} · ${text}`);
  logEntries.push({ text: logs.at(-1), commandName, terminal });
  if (logs.length > 300) {
    logs.shift();
    logEntries.shift();
  }
  if (notify) void broadcast();
}
export const getExecutionHistory = () => executionHistory();
function traceLog(stage, status = 'ok', details = {}) {
  const event = executionStage(stage, status, details);
  if (event && backgroundRun) appendBackgroundJournal(stage, event);
  if (event)
    log(
      `[${event.runId.slice(0, 8)} · ${event.n}] ${stage}: ${status}${Object.keys(event.details).length ? ' · ' + JSON.stringify(event.details) : ''}`,
      activeCommandName,
      false
    );
}
export function stop(stopMirror = true) {
  stopRevision++;
  traceLog('stop-request');
  if (window.__TAURI_INTERNALS__)
    nativeStopPending = native('game_macro_input_stop').then(
      () => true,
      () => false
    );
  if (stopMirror && (mirroring || mirrorPending || mirrorKeys || mirrorMouse)) void disableKeyboardMirror();
  cancelled = true;
  executionState = busy ? 'stopping' : 'stopped';
  notice = busy ? 'Остановка запрошена…' : 'Остановлено пользователем.';
  void broadcast();
  if (busy && window.__TAURI_INTERNALS__)
    void native('game_macro_guide', { mode: 'close', width: 0, height: 0, target: null, requestId: null }).catch(
      () => {}
    );
  if (busy) log('Запрошена остановка. Уже отправленный ввод отменить нельзя.');
}
const wait = async (ms, aborted = () => false) => {
  for (let left = ms; left > 0; left -= 50) {
    await checkpoint(aborted);
    await new Promise(r => setTimeout(r, Math.min(50, left)));
  }
};
let configureQueue = Promise.resolve();
export function configure({ idleOnly = false } = {}) {
  configureQueue = configureQueue
    .catch(() => {})
    .then(() => {
      if (idleOnly && (busy || mirrorPending)) throw new Error('Дождитесь окончания команды или обновления повтора.');
      return applyConfig();
    });
  return configureQueue;
}
async function applyConfig() {
  if (mirrorPending) mirrorConfigDirty = true;
  else if ((mirroring || mirrorKeys || mirrorMouse) && mirrorConfigKey !== mirrorFingerprint())
    await toggleKeyboardMirror('keyboard', '', { keys: mirrorKeys, mouse: mirrorMouse });
  const c = config();
  registered = false;
  hotkeyFailures = [];
  if (!window.__TAURI_INTERNALS__) {
    void broadcast();
    return;
  }
  const partyBindings = PARTY_ASSEMBLY_ENABLED
    ? Object.entries(c.partyHotkeys || {})
        .filter(([partyId, chord]) => chord && (state.parties || []).some(party => party.id === partyId))
        .map(([partyId, chord]) => ({ id: `party-assembly:${partyId}`, chord }))
    : [];
  const focusBinding =
    c.focusCharacterHotkey && (state.characters || []).some(char => String(char.id) === String(c.focusCharacterId))
      ? [{ id: 'focus-character', chord: c.focusCharacterHotkey }]
      : [];
  const bindings = c.enabled
    ? [
        { id: 'stop', chord: 'CTRL+ALT+PAUSE' },
        ...focusBinding,
        ...partyBindings,
        ...c.commands.filter(row => row.hotkey && commandReady(c, row)).map(row => ({ id: row.id, chord: row.hotkey }))
      ]
    : [];
  try {
    await native('game_macro_bindings', { bindings: [] });
    if (new Set(bindings.map(b => b.chord)).size !== bindings.length)
      throw new Error('Горячие клавиши повторяются; Ctrl+Alt+Pause зарезервирована для остановки.');
    const failures = await native('game_macro_bindings', { bindings });
    const failed = new Set(Array.isArray(failures) ? failures : []);
    hotkeyFailures = bindings.filter(b => failed.has(b.id)).map(b => b.chord);
    registered = c.enabled && bindings.some(b => !failed.has(b.id));
    if (hotkeyFailures.length)
      log(
        `Не зарегистрированы: ${hotkeyFailures.join(', ')}. Остальные сочетания работают. Устраните конфликт и нажмите «Переподключить ввод». Кнопки команд доступны.`
      );
  } catch (error) {
    hotkeyFailures = bindings.map(b => b.chord);
    log(
      `Горячие клавиши не включены: ${macroErrorText(error)} Кнопки остаются доступны. Нажмите «Переподключить ввод».`
    );
  }
  void broadcast();
}
export async function reconnectInput() {
  if (busy || mirrorPending) throw new Error('Дождитесь окончания команды или обновления повтора.');
  if (!(await native('game_macro_input_idle', { chord: null })))
    throw new Error('Отпустите клавиши и кнопки мыши, затем повторите подключение.');
  await configure({ idleOnly: true });
  if (!busy && !mirrorPending && (mirrorKeys || mirrorMouse)) {
    await toggleKeyboardMirror('keyboard', '', { keys: mirrorKeys, mouse: mirrorMouse });
  }
  log(
    `Повторная настройка ввода завершена. ${config().enabled ? (hotkeyFailures.length ? 'Есть конфликты сочетаний — см. журнал.' : 'Сочетания зарегистрированы Windows.') : 'Сочетания выключены пользователем.'} Обработка ввода игрой не подтверждена.`
  );
}
// Queue clicks so each native toggle observes the result of the previous one.
let overlayToggleChain = Promise.resolve();
export function openOverlay() {
  const toggle = overlayToggleChain.then(toggleOverlay);
  overlayToggleChain = toggle.catch(() => {});
  return toggle;
}
async function toggleOverlay() {
  clearTimeout(overlayOpenTimer);
  overlayOpenRequest = '';
  const request = crypto.randomUUID();
  log(`Оверлей [${request.slice(0, 8)}]: запрос переключения.`);
  try {
    await initGameMacros();
    const result = await native('game_macro_overlay', {
      topmost: config().topmost,
      position: config().overlayPosition,
      existingOnly: false
    });
    if (result === 'closed') {
      log(`Оверлей [${request.slice(0, 8)}]: окно скрыто.`);
      return;
    }
    if (result !== 'opened') throw new Error('Не удалось подтвердить состояние окна оверлея');
    state.settings.gameMacros = { ...config(), appearance: { ...config().appearance, hideHeader: false } };
    overlayOpenRequest = request;
    log(
      `Оверлей [${request.slice(0, 8)}]: Windows выполнила показ/разворачивание и вывод окна вперёд. Ожидаем подтверждение интерфейса.`
    );
    overlayOpenTimer = setTimeout(() => {
      if (overlayOpenRequest === request)
        log(
          `Оверлей [${request.slice(0, 8)}]: нет подтверждения интерфейса за 5 секунд. Это не доказывает отсутствие окна. Сохраните журнал открытия.`
        );
    }, 5000);
    await broadcast();
  } catch (error) {
    clearTimeout(overlayOpenTimer);
    overlayOpenRequest = '';
    log(`Оверлей [${request.slice(0, 8)}]: открытие не завершено. ${macroErrorText(error)}`);
    throw error;
  }
}
export async function listMacroWindows() {
  const { windowRows } = await import('../launcher/windowList.js');
  const { windowOwnershipOptions } = await import('../launcher/launchedWindows.js');
  const clients = await native('launcher_running_details');
  if (!Array.isArray(clients))
    throw new Error('Не удалось получить список игровых окон. Нажмите «Проверить окна» и повторите проверку.');
  const selfElevated = clients.some(c => c.elevated === true) && (await native('launcher_self_elevated')) === true;
  const rows = windowRows(clients, state.characters, windowOwnershipOptions(clients)).map(r => ({
    ...r,
    ...clients.find(c => c.pid === r.pid),
    selfElevated
  }));
  for (const row of rows) {
    if (
      row.ownershipSource !== 'manual' &&
      state.characters.filter(c => String(c.nick).toLowerCase() === String(row.nick).toLowerCase()).length > 1
    )
      row.known = false;
  }
  return rows;
}
export async function windowTargets(
  command = { target: 'all', action: 'next' },
  selected = config(),
  snapshotRows = null,
  excluded = new Set()
) {
  selected = scopedConfig(selected, command);
  const rows = snapshotRows || (await listMacroWindows());
  if (command.action === 'focus' && command.charId) return [resolveFocusCharacterRow(state, command.charId, rows)];
  if (command.scope === 'managed') {
    const subset = command.allowManagedSubset && command.target === 'subset';
    const split = command.allowManagedLeaderSplit && ['others', 'leader'].includes(command.target);
    if ((!split && !subset && command.target !== 'all') || command.action === 'leader')
      throw new Error('Глобальная область требует явного выбора всех распознанных окон.');
    if (
      !rows.length ||
      rows.some(
        row =>
          !row.known ||
          !row.startedAt ||
          !row.hwnd ||
          !(row.elevated === false || (row.elevated === true && row.selfElevated === true))
      ) ||
      new Set(rows.map(row => row.charId)).size !== rows.length
    )
      throw new Error('Все окна должны быть однозначно распознаны.');
    if (subset) {
      if (
        !command.charIds?.length ||
        command.charIds.some(
          id => !state.characters.some(char => char.id === id) || !rows.some(row => row.charId === id)
        )
      )
        throw new Error('Выберите существующих персонажей с распознанными окнами.');
      return orderManagedTargets(state, selected, rows).filter(row => command.charIds.includes(row.charId));
    }
    if (split) {
      const leader = selected.leaders[selected.partyId];
      if (!partyMembers(state, selected.partyId).some(c => c.id === leader) || !rows.some(r => r.charId === leader))
        throw new Error('PL required');
      return orderManagedTargets(state, selected, rows).filter(r =>
        command.target === 'leader' ? r.charId === leader : r.charId !== leader
      );
    }
    return orderManagedTargets(state, selected, rows);
  }
  if (command.allowEmptyOthers && command.target === 'others') {
    const members = partyMembers(state, selected.partyId);
    if (members.length === 1 && members[0].id === selected.leaders[selected.partyId]) {
      resolveTargets(state, selected, { ...command, target: 'leader' }, rows);
      return [];
    }
  }
  return resolveTargets(state, selected, command, rows, excluded);
}
// Ordinary command execution uses a fresh list and a single, explicit exclusion list.
// Diagnostics and calibration keep their own exact targets; explicit command subsets are never broadened.
export async function commandTargets(command, selected = config(), snapshotRows = null) {
  const excluded = new Set(selected.excludedCommandCharacters || []);
  const rows = snapshotRows || (await listMacroWindows());
  if (command.action === 'focus' && command.charId) return [resolveFocusCharacterRow(state, command.charId, rows)];
  if (command.delivery === 'background' && command.backgroundMethod === 'hybrid-party' && command.scope !== 'managed') {
    const members = partyMembers(state, selected.partyId);
    const leader = selected.leaders[selected.partyId];
    if (!members.some(char => char.id === leader)) throw new Error('В настройках выбранной пати назначьте ПЛ.');
    if (!['all', 'others', 'leader', 'subset'].includes(command.target)) throw new Error('Укажите получателей явно.');
    if (
      command.target === 'subset' &&
      (!command.charIds?.length || command.charIds.some(id => !members.some(char => char.id === id)))
    )
      throw new Error('Выберите действующих участников пати.');
    const ids = members
      .filter(char => !excluded.has(char.id))
      .filter(
        char =>
          command.target === 'all' ||
          (command.target === 'others' && char.id !== leader) ||
          (command.target === 'leader' && char.id === leader) ||
          (command.target === 'subset' && command.charIds.includes(char.id))
      )
      .filter(char => rows.some(row => row.known && row.charId === char.id))
      .map(char => char.id);
    if (!ids.length) throw new Error('Нет выбранных распознанных получателей выбранной пати.');
    return resolveTargets(state, selected, { ...command, target: 'subset', charIds: ids }, rows, excluded);
  }
  if (command.scope === 'managed') {
    const recognized = rows.filter(row => row.known && row.charId && !excluded.has(row.charId));
    if (!recognized.length) throw new Error('Нет выбранных распознанных игровых окон.');
    return windowTargets(command, selected, recognized);
  }
  const targets = await windowTargets(command, selected, rows, excluded);
  if (!targets.length && !command.allowEmptyOthers) throw new Error('Нет выбранных получателей команды.');
  return targets;
}
let inputStarted = 0,
  firstInputLogged = false;
const act = async (row, action, extra = {}) => {
  if (busy && cancelled) throw new Error('cancel');
  const input = ['key', 'key-background', 'click', 'right-click', 'text'].includes(action);
  if (input && busy && !firstInputLogged && inputStarted) {
    firstInputLogged = true;
    log(
      `Первый запрос ввода: через ${Math.round(performance.now() - inputStarted)} мс после запуска (до обработки Windows/игрой).`
    );
  }
  const result = await native('game_macro_action', {
    target: { pid: row.pid, startedAt: row.startedAt, ...(row.hwnd ? { hwnd: row.hwnd } : {}) },
    // hybrid-party is routed by the command executor, not a native BackgroundMethod.
    // Even foreground-only actions deserialize timing before inspecting the action.
    timing:
      inputTiming.backgroundMethod === 'hybrid-party' ? { ...inputTiming, backgroundMethod: 'post' } : inputTiming,
    action,
    key: null,
    text: null,
    rect: null,
    point: null,
    repeat: null,
    ...extra
  });
  if (action === 'key-background' && result?.schema === 1) {
    traceLog('background-result', result.ok === true ? 'accepted-unconfirmed' : 'blocked', {
      method: inputTiming.backgroundMethod,
      pid: row.pid,
      blockedBy: explainBackgroundResult(result),
      errorCode: result.error,
      inputSent: result.inputSent,
      foregroundChanged: result.foregroundChanged
    });
    traceLog('background-preflight', result.refused ? 'blocked' : 'observed', {
      pid: row.pid,
      visible: result.visible,
      minimized: result.minimized,
      hung: result.hung,
      identityChecked: result.identityChecked,
      integrityAllowed: result.integrityAllowed,
      appElevated: result.appElevated,
      targetElevated: result.targetElevated,
      selectedKeyHeld: result.selectedKeyHeld,
      modifierHeld: result.modifierHeld
    });
    for (const phase of (Array.isArray(result.steps) ? result.steps : []).slice(0, 24)) {
      if (
        ![
          'activate-app',
          'activate-window',
          'modifier-down',
          'modifier-up',
          'key-down',
          'key-up',
          'restore-window',
          'restore-app'
        ].includes(phase.phase)
      )
        continue;
      traceLog('background-phase', phase.skipped ? 'skipped' : phase.ok ? 'accepted-unconfirmed' : 'blocked', {
        phase: phase.phase,
        ok: phase.ok,
        errorCode: phase.error,
        asynchronous: phase.asynchronous,
        skipped: phase.skipped,
        foregroundChanged:
          typeof phase.before === 'string' && typeof phase.after === 'string' ? phase.before !== phase.after : undefined
      });
    }
    for (const message of (Array.isArray(result.messages) ? result.messages : []).slice(0, 8)) {
      traceLog('background-phase', message.ok === true ? 'accepted-unconfirmed' : 'blocked', {
        phase: message.phase === 'up' ? 'key-up' : 'key-down',
        ok: message.ok,
        errorCode: message.error,
        elapsedMs: Number.isFinite(message.elapsedUs) ? message.elapsedUs / 1000 : undefined
      });
    }
    log(explainBackgroundResult(result), '', false);
    log(`Диагностика ввода → ${row.nick || row.pid}:`, '', false);
    for (const line of backgroundReport(result)) log(line, '', false);
    if (isActivityMethod(inputTiming.backgroundMethod) && typeof result.originalForeground === 'string')
      inputTiming.activityForeground ??= result.originalForeground;
    if (result.ok === false) {
      if (result.foregroundChanged) throw new Error('Focus changed during background test');
      if (result.refused)
        throw new Error('Тест активности отклонён: проверьте состояние окна и отпустите клавиши/мышь.');
      if (result.error != null) throw new Error(`Background delivery failed: ${result.error}`);
      throw new Error('Focus changed during background test');
    }
  }
  if (input)
    log(
      `Отправлено: ${extra.text ? `текст «${extra.text}»` : extra.key || (action === 'right-click' ? 'ПКМ' : 'ЛКМ')} → ${row.nick || row.pid}${extra.point ? ` · точка (${extra.point.x}, ${extra.point.y})` : ''}. Нажатие и отпускание; обработка игрой не подтверждена.`
    );
  return result;
};
export async function focusCharacter(charId = config().focusCharacterId) {
  if (busy) throw new Error('Дождитесь окончания команды.');
  const id = String(charId || '');
  if (!id) throw new Error('В настройках повтора не выбран персонаж для переключения.');
  if (!(state.characters || []).some(char => String(char.id) === id))
    throw new Error('Персонаж для переключения окна не найден.');
  const rows = await listMacroWindows();
  const row = resolveFocusCharacterRow(state, id, rows);
  busy = true;
  cancelled = false;
  void broadcast();
  try {
    await act(row, 'focus');
    log(`Окно переключено: ${row.nick || row.charId}.`);
    return true;
  } finally {
    busy = false;
    void broadcast();
  }
}
export async function saveProfile(name) {
  if (busy) throw new Error('Дождитесь окончания команды.');
  busy = true;
  cancelled = false;
  void broadcast();
  try {
    const c = config();
    const rows = await windowTargets({ target: 'all', action: 'layout' }, c);
    const windows = [];
    for (const row of rows) {
      await wait(50);
      windows.push({ charId: row.charId, ...(await act(row, 'geometry')) });
    }
    const profile = { id: crypto.randomUUID(), name: String(name).slice(0, 80), windows };
    state.settings.gameMacros = {
      ...config(),
      profiles: [...config().profiles, profile].slice(-10),
      profileId: profile.id
    };
  } finally {
    busy = false;
    void broadcast();
  }
}
export function macroErrorText(error) {
  const raw = String(error?.message || error || 'Не удалось выполнить команду.');
  const deliveryFailure = /^Background delivery failed: (\d{1,10})$/.exec(raw);
  if (deliveryFailure) {
    const code = Number(deliveryFailure[1]);
    const reason =
      code === 5
        ? 'Отказ в доступе Windows (код 5): возможное ограничение прав/UIPI.'
        : code === 1460
          ? 'Таймаут Windows (код 1460).'
          : code === 0
            ? 'Windows не подтвердила доставку и не сообщила код ошибки.'
            : `Windows не подтвердила доставку (код ${code}).`;
    return `${reason} Сделаны попытки отпускания тем же способом; автоповтора и переключения фокуса нет.`;
  }
  const messages = {
    'Native input busy; retry explicitly after cleanup':
      'Нативный ввод занят другой операцией или очисткой. Дождитесь её завершения и запустите действие явно.',
    'Input operation cancelled': 'Нативная операция отменена. Ввод автоматически не повторяется.',
    'Native input stop unconfirmed; restart application before input':
      'Остановка нативного ввода не подтверждена. Перед новым вводом перезапустите приложение.',
    'Point is outside client area':
      'Абсолютная точка не попадает в клиентскую область получателя. Передача остановлена без клика по другому приложению.',
    'no party': 'Выберите пати в верхней части раздела.',
    'PL required': 'В настройках выбранной пати назначьте ПЛ.',
    'preview required':
      'Для этой координатной команды нажмите «Предпросмотр без клика» в «Моих командах». Это нужно один раз в текущем сеансе и после изменения точки.',
    'Ambiguous/missing calibration for client size and DPI':
      'Для одного из окон нет единственной подходящей точки. Задайте точку при текущем размере и масштабе Windows. Для окон разных размеров используйте отдельные группы с соответствующими точками.',
    'no complete profile': 'Не выбран полный профиль размещения окон. Сначала сохраните профиль для текущей пати.',
    'missing profile member':
      'В профиле размещения отсутствует участник пати. Сохраните профиль заново для текущего состава.',
    'Release modifier keys and retry':
      'После запуска отпустите Ctrl, Shift и Alt. Команда не отправлялась с зажатыми клавишами. Нажмите сочетание ещё раз коротко.',
    'Not the active game window': 'Сначала активируйте игровое окно выбранной пати, затем нажмите сочетание.',
    'Focus changed; command stopped': 'Активное окно сменилось. Не переключайте окна во время выполнения команды.',
    'Windows refused game activation':
      'Windows не разрешила переключиться на игру. Откройте клиент вручную и повторите.',
    'Client size or DPI differs from calibration':
      'Размер игровой области или масштаб Windows изменился после задания точки. Задайте координаты заново и выполните предпросмотр.',
    'Another window covers the calibrated point':
      'Место клика перекрыто другим окном. Уберите оверлей или другое окно с этой точки.',
    'Focus changed or physical input is held':
      'Фокус сменился или зажата кнопка мыши/клавиша. Отпустите ввод и повторите из игрового окна.',
    'Game window disappeared':
      'Игровое окно закрылось или перезапустилось. Заново откройте клиент и проверьте список окон.',
    'Focus changed during background test':
      'Во время фонового теста изменился фокус. Дальнейший ввод остановлен, переключение обратно не выполнялось.',
    'Cannot deliver background key':
      'Windows не подтвердила фоновую доставку: таймаут или отказ. Сделаны попытки отпускания тем же способом; автоповтора и переключения фокуса нет.',
    'Cannot queue background key':
      'Windows отказала в постановке фоновой клавиши. Автоповтора и переключения окон нет.',
    'Focus changed while clicking': 'Во время клика сменился фокус. Кнопка отпущена, дальнейший ввод остановлен.',
    'Windows did not accept the click':
      'Windows не приняла нажатие или отпускание мыши целиком. Дальнейшие клики остановлены.',
    'Key input incomplete or focus changed':
      'Windows не приняла ввод целиком или сменилось активное окно. Повтора автоматически не будет.'
  };
  return (
    messages[raw] ||
    (/[А-Яа-яЁё]/.test(raw) && !/(https?:|token|password|cookie|\/home\/|[A-Z]:\\)/i.test(raw)
      ? raw.slice(0, 600)
      : 'Не удалось проверить или выполнить действие Windows. Откройте «Проверить окна»; ввод не повторяется автоматически.')
  );
}
export function togglePause() {
  traceLog('pause-request');
  paused = !paused;
  if (!composing) stop(false);
  log(paused ? 'Макросы на паузе.' : 'Макросы возобновлены.');
  void broadcast();
}
export async function run(id, hotkey = false) {
  return executeCommand(id, hotkey);
}

/** Показать главное окно перед диалогом, открытым по горячей клавише или из оверлея. */
async function revealMainWindow() {
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const window = getCurrentWindow();
    await window.show();
    await window.unminimize();
    await window.setFocus();
  } catch {
    /* в браузере и при закрытом окне это не критично */
  }
}

/**
 * Точка роли для конкретного окна: если сохранённый вариант не совпадает по размеру/DPI,
 * ищем вариант с тем же именем, откалиброванный под это окно. Так один сценарий работает
 * на окнах разного размера, если пользователь задал точки для каждого размера.
 */
async function partyPointFor(row, point) {
  const geometry = await act(row, 'client-info');
  if (!geometry) throw new Error(`Не удалось прочитать размер окна «${row.nick || row.pid}».`);
  if (point.width === geometry.width && point.height === geometry.height && point.dpi === geometry.dpi) {
    return point;
  }
  const variant = config().points.find(
    item =>
      item.name === point.name &&
      item.width === geometry.width &&
      item.height === geometry.height &&
      item.dpi === geometry.dpi
  );
  if (!variant) {
    throw new Error(
      `Нет точки «${point.name}» для окна ${geometry.width}×${geometry.height} (DPI ${geometry.dpi}). Задайте её для этого размера.`
    );
  }
  return variant;
}

async function readCharacterLayout(character, cache = null) {
  const path = layoutFileFor(character, state.settings);
  if (!path) return null;
  if (cache?.has(path)) return cache.get(path);
  let layout;
  try {
    layout = await native('layout_read', {
      path,
      systemSettings: String(state.settings?.launcher?.layoutSystemSettings || '').trim() || null
    });
  } catch {
    layout = null;
  }
  cache?.set(path, layout);
  return layout;
}

/**
 * Точка роли: сначала сохранённая калибровка (с вариантом под геометрию окна),
 * затем раскладка игры Layout/<id>.ini, из которой координаты считаются автоматически.
 */
async function partyRolePoint(role, row, character, fallbackPoint, layoutCache) {
  if (validPoint(fallbackPoint)) {
    try {
      return await partyPointFor(row, fallbackPoint);
    } catch (error) {
      if (!layoutFileFor(character, state.settings)) throw error;
      const geometry = await act(row, 'client-info').catch(() => null);
      const auto = layoutPartyPoint(role, await readCharacterLayout(character, layoutCache), geometry);
      if (auto) return auto;
      throw error;
    }
  }
  if (!layoutFileFor(character, state.settings)) {
    throw new Error(
      `Не выбрана точка: ${PARTY_ROLE_LABELS[role] || role}. Задайте её в окне сборки или настройте Layout.`
    );
  }
  const geometry = await act(row, 'client-info').catch(() => null);
  if (!geometry) throw new Error(`Не удалось прочитать размер окна «${row.nick || row.pid}».`);
  const auto = layoutPartyPoint(role, await readCharacterLayout(character, layoutCache), geometry);
  if (auto) return auto;
  throw new Error(
    `Не выбрана точка: ${PARTY_ROLE_LABELS[role] || role}. Задайте её в окне сборки или настройте Layout.`
  );
}

const PARTY_ROLE_LABELS = {
  social: 'кнопка «Социальные действия»',
  party: 'кнопка пати',
  nick: 'поле ника',
  invite: 'кнопка приглашения',
  notify: 'иконка приглашения',
  accept: 'кнопка «Да»'
};

function wardenSummaryRow(summary, pid) {
  if (pid == null) return null;
  const rows = Array.isArray(summary?.characters) ? summary.characters : [];
  return rows.find(row => row?.pid != null && String(row.pid) === String(pid)) || null;
}

function wardenTeamFromSummary(summary, leaderCharacter, leaderPid = null) {
  const row = wardenSummaryRow(summary, leaderPid);
  const team = row?.team;
  if (team && Array.isArray(team.members)) return team;
  return leaderCharacter?.gameTeam || null;
}

function validWardenNick(value) {
  const text = String(value ?? '').trim();
  return text && !/^#\d+$/.test(text) ? text : '';
}

/** Реальный ник окна из сводки Warden (не подпись карточки и не изменённый заголовок). */
function wardenRealNick(summary, pid, character) {
  const row = wardenSummaryRow(summary, pid);
  const rowNick = validWardenNick(row?.character);
  if (rowNick) return rowNick;
  const nicks = wardenGameNicknames(summary);
  return (
    (pid != null ? nicks.byPid.get(String(pid)) : '') ||
    (character?.id ? nicks.byChar.get(String(character.id)) : '') ||
    ''
  );
}

function wardenIdentityMatches(team, summary, { character = null, nick = '', pid = null } = {}) {
  if (!team || !Array.isArray(team.members)) return false;
  const row = wardenSummaryRow(summary, pid);
  const gameId = normalizeGameCharacterId(row?.character_id) ?? normalizeGameCharacterId(character?.gameCharacterId);
  const realNick = wardenRealNick(summary, pid, character);
  return teamHasMember(team, {
    ...(gameId ? { id: gameId } : {}),
    nick: realNick || nick || character?.nick || '',
    ...(character?.id ? { appCharacterId: character.id } : {})
  });
}

/** Свежий состав группы и реальные ники окон из активной записи Warden. */
async function readWardenState(leaderCharacter, leaderPid = null) {
  try {
    const { wardenEnabled } = await import('../warden/state.js');
    if (!wardenEnabled()) return null;
    const { wardenCaptureStatus } = await import('../warden/client.js');
    const status = await wardenCaptureStatus().catch(() => null);
    if (!status?.running) return null;
    const { syncWardenNow } = await import('../warden/liveSync.js');
    const summary = await syncWardenNow().catch(() => null);
    return {
      team: wardenTeamFromSummary(summary, leaderCharacter, leaderPid),
      summary,
      nicks: wardenGameNicknames(summary)
    };
  } catch {
    return null;
  }
}

/**
 * Дождаться подтверждения приглашения по составу группы Warden.
 * Свой персонаж ищется по игровому ID/реальному нику из Warden, внешний — по нику или новому ID.
 */
async function waitWardenConfirmation(
  leaderCharacter,
  { character = null, nick = '', pid = null, leaderPid = null, beforeIds = null } = {},
  timeoutMs
) {
  const deadline = performance.now() + Math.max(600, timeoutMs);
  const { syncWardenNow } = await import('../warden/liveSync.js');
  let latestTeam = leaderCharacter?.gameTeam || null;
  let latestNick = '';
  while (performance.now() <= deadline) {
    await checkpoint();
    const summary = await syncWardenNow().catch(() => null);
    const team = wardenTeamFromSummary(summary, leaderCharacter, leaderPid);
    if (team) latestTeam = team;
    latestNick = wardenRealNick(summary, pid, character) || latestNick;
    if (team && Array.isArray(team.members)) {
      if (wardenIdentityMatches(team, summary, { character, nick: latestNick || nick, pid }))
        return { confirmed: true, team, realNick: latestNick || nick, summary };
      if (beforeIds) {
        const ids = new Set(team.members.map(member => Number(member.id)));
        if ([...ids].some(id => !beforeIds.has(id)))
          return { confirmed: true, team, realNick: latestNick || nick, summary };
      }
    }
    await wait(200);
  }
  return { confirmed: false, team: latestTeam, realNick: latestNick || nick };
}

/**
 * Строка окна для выбранного ведущего персонажа (ПЛ или заменяющего окна).
 * Повторяет проверки resolveTargets: одно распознанное окно, без проблем с правами.
 */
function partyLeaderRow(rows, char) {
  const candidates = rows.filter(row => row.known && String(row.charId) === String(char.id));
  const matches = candidates.filter(
    row => row.startedAt && row.hwnd && (row.elevated === false || (row.elevated === true && row.selfElevated === true))
  );
  if (matches.length === 1 && candidates.length === 1) return { ...matches[0], nick: char.nick, charId: char.id };
  if (candidates.some(row => row.elevated === true))
    throw new Error(
      `Окно «${char.nick}» запущено от администратора, а Твиноферма — без этих прав. Запустите саму Твиноферму от администратора через стандартный запрос Windows.`
    );
  if (candidates.length > 1)
    throw new Error(
      `Найдено несколько окон «${char.nick}». Закройте лишнее окно или исправьте его название через «Названия и значки».`
    );
  if (candidates.length)
    throw new Error(
      `Не удалось проверить процесс окна «${char.nick}» (права, время запуска или дескриптор окна). Перезапустите клиент обычным способом.`
    );
  throw new Error(`Окно ПЛ «${char.nick}» не запущено.`);
}

/**
 * Сборка пати по откалиброванным точкам.
 *
 * Это не команда из редактора: у неё разный сценарий для ПЛ и для каждого участника,
 * а ник берётся из карточки персонажа. Поэтому функция живёт рядом с `act`, но не
 * проходит через обычный `executeLegacy`, где одна команда применяется к списку окон.
 *
 * @param {string} partyId
 * @param {{ points: Record<string,string>, delayMs?: number, batch?: boolean, acceptSwitchMs?: number }} setup
 */
/**
 * Проверка сборки пати без нажатий: окна, точки под текущую геометрию, кого пропустим.
 * Возвращает `blocking` — причины, при которых запуск точно не пройдёт.
 */
export async function inspectPartyAssembly(partyId, setup = {}) {
  if (busy || paused || mirroring || mirrorPending || mirrorKeys || mirrorMouse)
    throw new Error('Завершите текущую команду, снимите паузу и выключите повтор.');
  const c = config();
  const party = state.parties.find(item => item.id === partyId);
  if (!party) throw new Error('Пати не найдена.');
  const leaderId = String(setup.leaderCharId || c.leaders[partyId] || '');
  if (!leaderId) throw new Error('В настройках этой пати назначьте ПЛ.');

  const roleNames = PARTY_ROLE_LABELS;
  const chosen = {};
  const blocking = [];
  const chosenIds = setup.points || savedPartyPointIds(c);
  for (const role of Object.keys(roleNames)) {
    const point = c.points.find(item => item.id === String(chosenIds?.[role] || ''));
    if (validPoint(point)) chosen[role] = point;
  }

  const selected = { ...c, partyId, leaders: { ...c.leaders, [partyId]: leaderId } };
  const partyOpenKeyRaw = setup.partyOpenKey !== undefined ? setup.partyOpenKey : c.partyOpenKeys?.[partyId] || '';
  const partyOpenKey = partyOpenKeyRaw ? chord(partyOpenKeyRaw) : '';
  if (String(partyOpenKeyRaw || '').trim() && !partyOpenKey) blocking.push('Некорректная клавиша открытия окна пати.');
  const snapshotRows = await listMacroWindows();
  const leaderChar = (state.characters || []).find(char => String(char.id) === String(leaderId)) || null;
  let leader = null;
  try {
    if (!leaderChar) throw new Error('Персонаж ПЛ не найден.');
    leader = partyLeaderRow(snapshotRows, leaderChar);
  } catch (error) {
    blocking.push(`Окно ПЛ: ${macroErrorText(error)}`);
  }
  if (!leader) blocking.push('Окно ПЛ не найдено.');
  const wardenNicks = wardenGameNicknames();
  if (leader) {
    const real = wardenNicks.byPid.get(String(leader.pid)) || wardenNicks.byChar.get(String(leader.charId));
    if (real) leader.nick = real;
  }

  const excluded = new Set(c.excludedCommandCharacters || []);
  const others = [];
  const skipped = [];
  for (const char of partyMembers(state, partyId)) {
    if (char.id === leaderId) continue;
    if (excluded.has(char.id)) {
      skipped.push({ nick: char.nick, reason: 'исключён в настройках макросов' });
      continue;
    }
    try {
      const [row] = await windowTargets(
        { action: 'others', target: 'subset', charIds: [char.id] },
        selected,
        snapshotRows
      );
      if (row) {
        const real =
          (row.pid != null ? wardenNicks.byPid.get(String(row.pid)) : '') || wardenNicks.byChar.get(String(row.charId));
        others.push(real ? { ...row, nick: real } : row);
      } else skipped.push({ nick: char.nick, reason: 'окно не найдено' });
    } catch (error) {
      skipped.push({ nick: char.nick, reason: macroErrorText(error) });
    }
  }
  const externalNicks = buildAssemblyInvites(
    partyAssemblyPlan(state, partyId, selected),
    enabledNickGroupNicks(c)
  ).external;
  if (!others.length && !externalNicks.length) blocking.push('В пати нет участников с доступными окнами, кроме ПЛ.');

  const checks = [];
  const layoutCache = new Map();
  const checkRole = async (role, row, char, nickLabel) => {
    try {
      const point = await partyRolePoint(role, row, char, chosen[role], layoutCache);
      checks.push({ role, ok: true, point, nick: nickLabel });
    } catch (error) {
      const reason = macroErrorText(error);
      checks.push({ role, ok: false, error: reason, nick: nickLabel });
      blocking.push(`${nickLabel} · ${roleNames[role]}: ${reason}`);
    }
  };
  if (leader && leaderChar) {
    if (!partyOpenKey) {
      // Кнопка «Социальные действия» необязательна для старых ручных настроек: если её
      // нет ни в точках, ни в Layout, сборка работает как раньше — сразу открывает пати.
      try {
        const point = await partyRolePoint('social', leader, leaderChar, chosen.social || null, layoutCache);
        checks.push({ role: 'social', ok: true, point, nick: leader.nick });
      } catch (error) {
        if (chosen.social) {
          const reason = macroErrorText(error);
          checks.push({ role: 'social', ok: false, error: reason, nick: leader.nick });
          blocking.push(`${leader.nick} · ${roleNames.social}: ${reason}`);
        }
      }
    }
    const leaderRoles = partyOpenKey ? ['nick', 'invite'] : ['party', 'nick', 'invite'];
    for (const role of leaderRoles) await checkRole(role, leader, leaderChar, leader.nick);
  }
  for (const member of others) {
    const memberChar = (state.characters || []).find(char => String(char.id) === String(member.charId)) || null;
    if (chosen.notify) await checkRole('notify', member, memberChar, member.nick);
    await checkRole('accept', member, memberChar, member.nick);
  }

  return { party, leader, leaderId, others, skipped, chosen, checks, blocking, externalNicks };
}

/**
 * Запуск сборки пати по сохранённым настройкам — для горячей клавиши и оверлея.
 * Если не хватает точек или окна ПЛ не запущено, открывает окно сборки с предупреждением
 * и списком запущенных окон, чтобы можно было выбрать ведущее окно.
 */
export async function startPartyAssembly(partyId, options = {}) {
  const fail = async (reason, extra = {}) => {
    notice = reason;
    log(reason, 'Собрать пати', true);
    await broadcast();
    return { ok: false, reason, ...extra };
  };
  if (!PARTY_ASSEMBLY_ENABLED) return { ok: false, reason: 'Сборка пати отключена.' };
  if (busy || paused || mirroring || mirrorPending || mirrorKeys || mirrorMouse)
    return fail('Завершите текущую команду, снимите паузу и выключите повтор.');
  const c = config();
  const party = (state.parties || []).find(item => item.id === partyId);
  if (!party) return fail('Пати не найдена.');
  const leaderId = String(options.leaderCharId || c.leaders[partyId] || '');
  const openDialog = async (message, focus = 'windows') => {
    log(message, 'Собрать пати', false);
    notice = message;
    await broadcast();
    await revealMainWindow();
    const { openPartyAssemblyDialog } = await import('./partyAssembly.js');
    openPartyAssemblyDialog(partyId, { notice: message, focus });
    return { ok: false, reason: message, needsDialog: true };
  };
  if (!leaderId)
    return openDialog('В настройках этой пати назначьте ПЛ: без ведущего окна сборка невозможна.', 'leader');
  if (!(state.characters || []).some(char => String(char.id) === String(leaderId)))
    return openDialog('ПЛ не найден среди персонажей. Назначьте его заново в настройках пати.', 'leader');
  let snapshotRows;
  try {
    snapshotRows = await listMacroWindows();
  } catch (error) {
    return fail(`Не удалось проверить окна игры: ${macroErrorText(error)}`);
  }
  const leaderRow = snapshotRows.find(row => row.known && String(row.charId) === String(leaderId));
  if (
    !leaderRow ||
    !leaderRow.startedAt ||
    !leaderRow.hwnd ||
    !(leaderRow.elevated === false || (leaderRow.elevated === true && leaderRow.selfElevated === true))
  ) {
    const running = snapshotRows
      .filter(row => row.known && row.startedAt && row.hwnd)
      .map(row => ({ charId: String(row.charId), nick: row.nick || '', pid: row.pid }));
    const reason =
      leaderRow?.elevated === true
        ? 'Окно ПЛ запущено от администратора, а Твиноферма — без этих прав.'
        : `Окно ПЛ (${state.characters.find(char => char.id === leaderId)?.nick || 'не найден'}) не запущено.`;
    const opened = await openDialog(`${reason} Запустите окно или выберите ведущее окно из запущенных.`, 'windows');
    return { ...opened, reason, windows: running };
  }

  const chosenIds = options.points || savedPartyPointIds(c);
  try {
    const result = await runPartyAssembly(partyId, {
      points: chosenIds,
      ...(options.delayMs ? { delayMs: options.delayMs } : {}),
      ...(options.background ? { background: true } : {}),
      ...(options.reopenParty ? { reopenParty: true } : {}),
      ...(options.batch !== undefined ? { batch: options.batch } : {}),
      ...(options.acceptAll !== undefined ? { acceptAll: options.acceptAll } : {}),
      ...(options.acceptSwitchMs !== undefined ? { acceptSwitchMs: options.acceptSwitchMs } : {}),
      ...(options.partyOpenKey !== undefined ? { partyOpenKey: options.partyOpenKey } : {}),
      ...(options.closeParty !== undefined ? { closeParty: options.closeParty } : {}),
      ...(options.leaderCharId ? { leaderCharId: options.leaderCharId } : {})
    });
    return { ok: true, ...result };
  } catch (error) {
    const reason = macroErrorText(error);
    if (reason.includes('Не выбрана точка'))
      return openDialog(`${reason} Задайте точки в окне сборки или настройте Layout.`, 'points');
    notice = reason;
    log(reason, 'Собрать пати', false);
    await broadcast();
    return { ok: false, reason, error: reason };
  }
}

export async function runPartyAssembly(partyId, setup = {}) {
  if (busy || paused || mirroring || mirrorPending || mirrorKeys || mirrorMouse)
    throw new Error('Завершите текущую команду, снимите паузу и выключите повтор.');
  const c = config();
  const party = state.parties.find(p => p.id === partyId);
  if (!party) throw new Error('Пати не найдена.');
  const leaderId = String(setup.leaderCharId || c.leaders[partyId] || '');
  if (!leaderId) throw new Error('В настройках этой пати назначьте ПЛ.');
  const leaderChar = (state.characters || []).find(char => String(char.id) === String(leaderId));
  if (!leaderChar)
    throw new Error(
      'ПЛ не найден среди персонажей. Назначьте его заново в настройках пати или выберите запущенное окно.'
    );

  const selected = { ...c, partyId, leaders: { ...c.leaders, [partyId]: leaderId } };
  const plan = partyAssemblyPlan(state, partyId, selected);
  const invites = buildAssemblyInvites(plan, enabledNickGroupNicks(c));
  const excluded = new Set(c.excludedCommandCharacters || []);
  const only = Array.isArray(setup.onlyCharIds) ? new Set(setup.onlyCharIds.map(String)) : null;
  const snapshotRows = await listMacroWindows();
  const leader = partyLeaderRow(snapshotRows, leaderChar);

  // Свои персонажи с запущенным окном получают приглашение и автоматическое подтверждение.
  // Свои без окна и внешние ники из сохранённых групп — только приглашение.
  const ownInvites = invites.own.filter(item => !excluded.has(item.charId) && (!only || only.has(item.charId)));
  const externalInvites = only ? [] : invites.external;
  const ownWithWindow = [];
  const inviteOnly = [];
  const skipped = [];
  for (const item of ownInvites) {
    if (String(item.charId) === String(leaderId)) continue;
    const char = state.characters.find(row => String(row.id) === item.charId);
    if (!char) continue;
    try {
      const [row] = await windowTargets(
        { action: 'others', target: 'subset', charIds: [char.id] },
        selected,
        snapshotRows
      );
      if (row) ownWithWindow.push({ ...item, row });
      else {
        inviteOnly.push({ ...item, reason: 'окно не найдено' });
        skipped.push({ id: char.id, nick: item.nick, reason: 'окно не найдено — только приглашение' });
      }
    } catch (error) {
      const reason = macroErrorText(error);
      inviteOnly.push({ ...item, reason });
      skipped.push({ id: char.id, nick: item.nick, reason: `${reason} — только приглашение` });
    }
  }
  for (const item of externalInvites) {
    if (nickKey(item.nick) === nickKey(leader.nick || '')) continue;
    inviteOnly.push({ ...item, reason: 'сохранённая группа' });
  }
  if (!ownWithWindow.length && !inviteOnly.length) {
    const why = skipped.length ? ` Пропущены: ${skipped.map(item => item.nick).join(', ')}.` : '';
    throw new Error(
      only
        ? `У пропущенных участников всё ещё нет доступных окон.${why}`
        : `В пати нет участников для приглашения.${why}`
    );
  }

  const pointIds = setup.points || savedPartyPointIds(c);
  const chosenPoint = role => c.points.find(point => point.id === String(pointIds?.[role] || ''));
  // Живой состав группы из Warden: уже подтверждённых участников не приглашаем повторно,
  // а после каждого приглашения ждём подтверждения появления участника в группе.
  const wardenState = await readWardenState(leaderChar, leader.pid);
  let liveTeam = wardenState?.team || null;
  const wardenTeamActive = !!liveTeam;
  const wardenNicks = wardenState?.nicks || { byChar: new Map(), byPid: new Map() };
  const realNickFor = item => {
    const byPid = item?.row?.pid != null ? wardenNicks.byPid.get(String(item.row.pid)) : '';
    const byChar = item?.charId ? wardenNicks.byChar.get(String(item.charId)) : '';
    return byPid || byChar || '';
  };
  const leaderRealNick =
    (leader.pid != null ? wardenNicks.byPid.get(String(leader.pid)) : '') ||
    wardenNicks.byChar.get(String(leader.charId));
  if (leaderRealNick) leader.nick = leaderRealNick;
  for (const item of ownWithWindow) {
    const real = realNickFor(item);
    if (real) {
      item.cardNick = item.nick;
      item.nick = real;
    }
  }
  for (const item of inviteOnly) {
    if (!item.charId) continue;
    const real = realNickFor(item);
    if (real) {
      item.cardNick = item.nick;
      item.nick = real;
    }
  }
  for (const item of skipped) {
    if (!item.id) continue;
    const real = wardenNicks.byChar.get(String(item.id));
    if (real) item.nick = real;
  }
  const ownNickKeys = new Set(
    [
      leader.nick,
      ...ownWithWindow.map(item => item.nick),
      ...inviteOnly.filter(item => item.charId).map(item => item.nick)
    ]
      .map(nickKey)
      .filter(Boolean)
  );
  for (let i = inviteOnly.length - 1; i >= 0; i--) {
    if (!inviteOnly[i].charId && ownNickKeys.has(nickKey(inviteOnly[i].nick))) inviteOnly.splice(i, 1);
  }
  const alreadyInParty = [];
  if (liveTeam) {
    const keepOwn = [];
    for (const item of ownWithWindow) {
      const char = state.characters.find(row => String(row.id) === String(item.charId)) || null;
      if (
        wardenIdentityMatches(liveTeam, wardenState?.summary, {
          character: char,
          nick: item.nick,
          pid: item.row?.pid
        })
      )
        alreadyInParty.push({ id: char?.id || '', nick: item.nick });
      else keepOwn.push(item);
    }
    ownWithWindow.splice(0, ownWithWindow.length, ...keepOwn);
    const keepOnly = [];
    for (const item of inviteOnly) {
      const char = item.charId ? state.characters.find(row => String(row.id) === String(item.charId)) : null;
      if (wardenIdentityMatches(liveTeam, wardenState?.summary, { character: char, nick: item.nick }))
        alreadyInParty.push({ id: char?.id || '', nick: item.nick });
      else keepOnly.push(item);
    }
    inviteOnly.splice(0, inviteOnly.length, ...keepOnly);
    if (alreadyInParty.length) {
      const keys = new Set(alreadyInParty.map(item => nickKey(item.nick)));
      const ids = new Set(alreadyInParty.map(item => String(item.id || '')).filter(Boolean));
      for (let i = skipped.length - 1; i >= 0; i--) {
        if (keys.has(nickKey(skipped[i].nick)) || ids.has(String(skipped[i].id || ''))) skipped.splice(i, 1);
      }
    }
  }
  if (!ownWithWindow.length && !inviteOnly.length) {
    const names = alreadyInParty.map(item => item.nick);
    if (!names.length) {
      const why = skipped.length ? ` Пропущены: ${skipped.map(item => item.nick).join(', ')}.` : '';
      throw new Error(
        only
          ? `У пропущенных участников всё ещё нет доступных окон.${why}`
          : `В пати нет участников для приглашения.${why}`
      );
    }
    const reason = `Пати «${party.name}» уже собрана: Warden подтверждает состав (${names.join(', ')}).`;
    notice = reason;
    log(reason, 'Собрать пати', true);
    recordPartyAssemblyRun({
      ok: true,
      partyId,
      partyName: party.name,
      leader: leader.nick || String(leader.pid),
      invited: 0,
      autoAccepted: 0,
      confirmed: 0,
      skipped: skipped.map(item => item.nick),
      elapsedMs: 0
    });
    return { invited: 0, autoAccepted: 0, confirmed: 0, skipped, inviteOnly: [], alreadyInParty: names, elapsedMs: 0 };
  }
  const delayMs = Math.max(150, Math.min(5000, Math.round(Number(setup.delayMs) || 500)));
  const inputMs = Math.max(90, Math.round(delayMs * 0.45));
  const actionMs = Math.max(140, Math.round(delayMs * 0.6));
  const parsedAcceptSwitchMs = Number(setup.acceptSwitchMs);
  const acceptSwitchMs = Math.max(
    0,
    Math.min(1000, Math.round(Number.isFinite(parsedAcceptSwitchMs) ? parsedAcceptSwitchMs : 120))
  );
  const batch = setup.batch !== false;
  const acceptAll = batch && setup.acceptAll === true;
  const partyOpenKeyRaw = setup.partyOpenKey !== undefined ? setup.partyOpenKey : c.partyOpenKeys?.[partyId] || '';
  const partyOpenKey = chord(partyOpenKeyRaw);
  if (String(partyOpenKeyRaw || '').trim() && !partyOpenKey)
    throw new Error('Некорректная клавиша открытия окна пати.');
  const closePartyAtEnd = setup.closeParty !== false;
  const memberClick = setup.background ? 'click-background' : 'click';
  const progress = text => {
    notice = text;
    void broadcast();
  };

  const stopRevisionBefore = stopRevision;
  const startedAt = performance.now();
  let invited = 0;
  let autoAccepted = 0;
  let confirmed = 0;
  const unconfirmed = [];
  let currentStep = 'подготовка окон';
  busy = true;
  cancelled = false;
  notice = `Сборка пати «${party.name}»…`;
  activeCommandName = 'Собрать пати';
  executionState = 'running';
  startExecutionTrace({ id: 'party-assembly', name: 'Собрать пати', action: 'party-assembly' }, c);
  rootTiming = { switchMs: 30, holdMs: 30, backgroundMethod: 'post' };
  inputTiming = rootTiming;
  let suspended = false;
  try {
    await checkpoint();
    let idle = await native('game_macro_input_idle', { chord: null });
    for (let attempt = 0; idle === false && attempt < 150; attempt++) {
      await wait(10);
      idle = await native('game_macro_input_idle', { chord: null });
    }
    if (idle === false) throw new Error('Отпустите клавиши и кнопки мыши, затем повторите сборку.');
    const failedStop = await native('game_macro_bindings', { bindings: [{ id: 'stop', chord: 'CTRL+ALT+PAUSE' }] });
    if (Array.isArray(failedStop) && failedStop.includes('stop'))
      throw new Error('Ctrl+Alt+Pause занята: аварийная остановка не зарегистрирована. Ввод не отправлен.');
    registered = false;
    suspended = true;
    log(
      `Сборка пати «${party.name}»: ПЛ ${leader.nick || leader.pid}, с окном ${ownWithWindow.length}, только приглашение ${inviteOnly.length}.`
    );
    if (skipped.length)
      log(`Без автоподтверждения: ${skipped.map(item => `${item.nick} (${item.reason})`).join(', ')}.`);
    const layoutCache = new Map();
    if (alreadyInParty.length) log(`Уже в пати (по Warden): ${alreadyInParty.map(item => item.nick).join(', ')}.`);
    const socialPoint = partyOpenKey
      ? null
      : chosenPoint('social')
        ? await partyRolePoint('social', leader, leaderChar, chosenPoint('social'), layoutCache)
        : await partyRolePoint('social', leader, leaderChar, null, layoutCache).catch(() => null);
    const leaderPoints = {
      social: socialPoint,
      party: partyOpenKey ? null : await partyRolePoint('party', leader, leaderChar, chosenPoint('party'), layoutCache),
      nick: await partyRolePoint('nick', leader, leaderChar, chosenPoint('nick'), layoutCache),
      invite: await partyRolePoint('invite', leader, leaderChar, chosenPoint('invite'), layoutCache)
    };
    const memberPoints = new Map();
    for (const item of ownWithWindow) {
      const memberChar = (state.characters || []).find(char => String(char.id) === String(item.charId)) || null;
      const accept = await partyRolePoint('accept', item.row, memberChar, chosenPoint('accept'), layoutCache);
      let notify = null;
      if (validPoint(chosenPoint('notify'))) {
        try {
          notify = await partyRolePoint('notify', item.row, memberChar, chosenPoint('notify'), layoutCache);
        } catch {
          notify = null;
        }
      }
      memberPoints.set(item.row.pid, { notify, accept });
    }

    const openPartyWindow = async ({ fast = false } = {}) => {
      const pause = fast ? actionMs : delayMs;
      if (partyOpenKey) {
        await act(leader, 'key', { key: partyOpenKey });
        await wait(pause);
        return;
      }
      if (leaderPoints.social) {
        await act(leader, 'click', { point: leaderPoints.social });
        await wait(pause);
      }
      await act(leader, 'click', { point: leaderPoints.party });
      await wait(pause);
    };
    const closePartyWindow = async () => {
      if (!closePartyAtEnd) return;
      await act(leader, 'focus');
      if (partyOpenKey) {
        await act(leader, 'key', { key: partyOpenKey });
        await wait(actionMs);
        return;
      }
      if (leaderPoints.party) {
        await act(leader, 'click', { point: leaderPoints.party });
        await wait(actionMs);
      }
      if (leaderPoints.social) {
        await act(leader, 'click', { point: leaderPoints.social });
        await wait(actionMs);
      }
    };

    await act(leader, 'focus');
    await openPartyWindow();

    let previousNick = '';
    const clearNickField = async () => {
      if (!previousNick) return;
      await act(leader, 'focus');
      await act(leader, 'click', { point: leaderPoints.nick });
      await wait(inputMs);
      await act(leader, 'key', { key: 'END' });
      await act(leader, 'key', { key: 'BACKSPACE', repeat: previousNick.length + 2 });
      await wait(Math.min(80, inputMs));
      previousNick = '';
    };
    const inviteNick = async nick => {
      const textNick = String(nick || '');
      await act(leader, 'focus');
      // Некоторые клиенты закрывают окно пати при потере фокуса. Тогда перед каждым
      // приглашением его нужно открыть заново; если окно остаётся — этот режим не включают.
      if (setup.reopenParty) await openPartyWindow({ fast: true });
      await act(leader, 'click', { point: leaderPoints.nick });
      await wait(Math.max(inputMs, 160));
      // В поле игры Ctrl+A не выделяет текст, поэтому прошлый ник удаляется Backspace'ами
      // от конца строки. Для первого ника поле и так пустое — лишних нажатий нет.
      if (previousNick) {
        await act(leader, 'key', { key: 'END' });
        await act(leader, 'key', { key: 'BACKSPACE', repeat: previousNick.length + 2 });
        await wait(Math.min(80, inputMs));
      }
      await act(leader, 'text', { text: textNick });
      previousNick = textNick;
      await wait(Math.max(inputMs, 180));
      await act(leader, 'click', { point: leaderPoints.invite });
      await wait(actionMs);
    };

    const totalInvites = ownWithWindow.length + inviteOnly.length;
    let inviteIndex = 0;
    const inviteEntry = async (item, own) => {
      await checkpoint();
      const member = own ? item.row : null;
      const label = item.nick || member?.nick || (own ? member?.pid : '');
      currentStep = `приглашение ${label}`;
      progress(`Сборка пати: приглашение ${label} (${inviteIndex + 1}/${totalInvites})…`);
      if (own) log(`Приглашение: ${label}.`);
      else log(`Приглашение без автоподтверждения: ${item.nick} (${item.reason}).`);
      await inviteNick(item.nick);
      invited += 1;
      inviteIndex += 1;
      if (inviteIndex === totalInvites) await clearNickField();
    };
    const checkWarden = async (memberChar, nick, beforeIds, pid = null) => {
      if (!wardenTeamActive) return;
      currentStep = `подтверждение в пати ${nick}`;
      const check = await waitWardenConfirmation(
        leaderChar,
        { character: memberChar, nick, pid, leaderPid: leader.pid, beforeIds },
        Math.max(1200, delayMs * 2)
      );
      if (check.team) liveTeam = check.team;
      else if (leaderChar.gameTeam) liveTeam = leaderChar.gameTeam;
      const realNick = check.realNick || nick;
      if (check.confirmed) {
        confirmed += 1;
        log(`Warden подтвердил: ${realNick} в пати.`);
      } else {
        unconfirmed.push(realNick);
        log(`Warden не подтвердил вступление: ${realNick}.`);
      }
    };
    const batchPointerClick = async pairs => {
      const items = pairs
        .filter(({ point }) => validPoint(point))
        .map(({ row, point }) => ({
          target: {
            pid: row.pid,
            startedAt: row.startedAt,
            ...(row.hwnd ? { hwnd: row.hwnd } : {})
          },
          point: {
            x: point.x,
            y: point.y,
            width: point.width,
            height: point.height,
            dpi: point.dpi
          }
        }));
      if (!items.length) return 0;
      return native('game_macro_pointer_batch', { items });
    };
    const acceptAllAtOnce = async () => {
      if (!ownWithWindow.length) return;
      const members = ownWithWindow.map(item => {
        const member = item.row;
        const memberChar = (state.characters || []).find(char => String(char.id) === String(item.charId)) || null;
        const target = memberPoints.get(member.pid);
        const label = item.nick || member.nick || member.pid;
        const beforeIds = liveTeam ? new Set((liveTeam.members || []).map(row => Number(row.id))) : null;
        return { item, member, memberChar, target, label, beforeIds };
      });
      currentStep = `подтверждение всех окон: ${members.length}`;
      progress(`Сборка пати: подтверждение всех окон сразу (${members.length})…`);
      log(
        `Подтверждение сразу во всех окнах (${members.map(entry => entry.label).join(', ')}): ! → Да, окно ПЛ не затрагивается.`
      );
      await batchPointerClick(
        members.filter(entry => entry.target?.notify).map(entry => ({ row: entry.member, point: entry.target.notify }))
      );
      await wait(Math.max(actionMs, 200));
      await checkpoint();
      await batchPointerClick(members.map(entry => ({ row: entry.member, point: entry.target?.accept })));
      await wait(actionMs);
      autoAccepted += members.length;
      for (const entry of members) await checkWarden(entry.memberChar, entry.label, entry.beforeIds, entry.member.pid);
    };
    const acceptEntry = async (item, idx) => {
      await checkpoint();
      const member = item.row;
      const label = item.nick || member.nick || member.pid;
      currentStep = `подтверждение ${idx + 1}/${ownWithWindow.length}: ${label}`;
      progress(currentStep);
      log(`Подтверждение: ${label} (${idx + 1}/${ownWithWindow.length}).`);
      const target = memberPoints.get(member.pid);
      const memberChar = (state.characters || []).find(char => String(char.id) === String(item.charId)) || null;
      const beforeIds = liveTeam ? new Set((liveTeam.members || []).map(row => Number(row.id))) : null;
      if (!setup.background) {
        await act(member, 'focus');
      }
      if (acceptSwitchMs > 0) await wait(acceptSwitchMs);
      if (target.notify) {
        await act(member, memberClick, { point: target.notify });
        await wait(actionMs);
      }
      await checkpoint();
      await act(member, memberClick, { point: target.accept });
      await wait(actionMs);
      autoAccepted += 1;
      await checkWarden(memberChar, label, beforeIds, member.pid);
    };
    const confirmInviteOnly = async item => {
      if (!wardenTeamActive) return;
      const memberChar = item.charId
        ? (state.characters || []).find(char => String(char.id) === String(item.charId)) || null
        : null;
      const beforeIds = liveTeam ? new Set((liveTeam.members || []).map(row => Number(row.id))) : null;
      // Участнику без окна пати не отправляется автоматическое подтверждение: не ждём таймаут,
      // а один раз проверяем, не появился ли он в составе по свежей сводке Warden.
      const { syncWardenNow } = await import('../warden/liveSync.js');
      const summary = await syncWardenNow().catch(() => null);
      const team = wardenTeamFromSummary(summary, leaderChar, leader.pid);
      if (team) liveTeam = team;
      const realNick =
        wardenRealNick(summary, null, memberChar) ||
        (memberChar ? wardenGameNicknames(summary).byChar.get(String(memberChar.id)) : '') ||
        item.nick;
      const matched =
        (team && wardenIdentityMatches(team, summary, { character: memberChar, nick: realNick })) ||
        !!(
          beforeIds &&
          team &&
          Array.isArray(team.members) &&
          team.members.some(member => !beforeIds.has(Number(member.id)))
        );
      if (matched) {
        confirmed += 1;
        log(`Warden подтвердил: ${realNick} в пати.`);
      } else {
        unconfirmed.push(realNick);
        log(`Warden не подтвердил вступление: ${realNick}.`);
      }
    };

    if (batch) {
      for (const item of ownWithWindow) await inviteEntry(item, true);
      for (const item of inviteOnly) await inviteEntry(item, false);
      if (acceptAll) await acceptAllAtOnce();
      else {
        for (let i = 0; i < ownWithWindow.length; i++) {
          await acceptEntry(ownWithWindow[i], i);
        }
      }
      for (const item of inviteOnly) await confirmInviteOnly(item);
    } else {
      for (const item of ownWithWindow) {
        await inviteEntry(item, true);
        await acceptEntry(item, autoAccepted);
      }
      for (const item of inviteOnly) {
        await inviteEntry(item, false);
        await confirmInviteOnly(item);
      }
    }
    await checkpoint();
    await act(leader, 'focus').catch(() => {});
    try {
      await closePartyWindow();
    } catch (error) {
      if (cancelled) throw error;
      log(`Не удалось закрыть окно пати: ${macroErrorText(error)}`, 'Собрать пати', false);
    }
    const elapsedMs = Math.round(performance.now() - startedAt);
    executionState = 'finished';
    notice = `Пати «${party.name}»: приглашено ${invited} (автоприняли ${autoAccepted}) за ${(elapsedMs / 1000).toFixed(1)} с.${
      wardenTeamActive ? ` Warden подтвердил ${confirmed} из ${invited}.` : ''
    }${unconfirmed.length ? ` Не подтверждены Warden: ${unconfirmed.join(', ')}.` : ''}${
      alreadyInParty.length ? ` Уже были в пати: ${alreadyInParty.map(item => item.nick).join(', ')}.` : ''
    }${skipped.length ? ` Без автоподтверждения: ${skipped.map(item => item.nick).join(', ')}.` : ''} Проверьте состав в игре.`;
    recordPartyAssemblyRun({
      ok: true,
      partyId,
      partyName: party.name,
      leader: leader.nick || String(leader.pid),
      invited,
      autoAccepted,
      confirmed,
      alreadyInParty: alreadyInParty.map(item => item.nick),
      skipped: skipped.map(item => item.nick),
      elapsedMs
    });
    return {
      invited,
      autoAccepted,
      confirmed,
      unconfirmed,
      alreadyInParty: alreadyInParty.map(item => item.nick),
      skipped,
      inviteOnly: inviteOnly.map(item => item.nick),
      elapsedMs
    };
  } catch (error) {
    const stopped = cancelled || stopRevision !== stopRevisionBefore;
    executionState = stopped ? 'stopped' : 'failed';
    notice = stopped
      ? `Сборка остановлена на шаге «${currentStep}».`
      : `Сборка остановлена на шаге «${currentStep}»: ${macroErrorText(error)}`;
    recordPartyAssemblyRun({
      ok: false,
      partyId,
      partyName: party.name,
      leader: leader?.nick || '',
      invited,
      autoAccepted,
      skipped: skipped.map(item => item.nick),
      step: currentStep,
      error: stopped ? 'остановлено пользователем' : macroErrorText(error)
    });
    // eslint-disable-next-line preserve-caught-error
    throw new Error(notice);
  } finally {
    if (suspended) {
      try {
        await configure();
      } catch (error) {
        log(`Сочетания не восстановлены: ${macroErrorText(error)}`);
      }
    }
    finishExecutionTrace(executionState);
    log(notice, 'Собрать пати', false, true);
    activeCommandName = '';
    busy = false;
    void broadcast();
  }
}
export async function runInputComparison(selection, countdown = () => {}) {
  const revision = stopRevision;
  if (busy || paused || mirroring || mirrorPending || mirrorKeys || mirrorMouse)
    throw new Error('Завершите команду, снимите паузу и выключите повтор.');
  const { validateComparison } = await import('./inputComparison.js');
  selection = validateComparison(selection, state);
  if (revision !== stopRevision) throw new Error('Остановлено пользователем.');
  if (busy || paused || mirroring || mirrorPending || mirrorKeys || mirrorMouse)
    throw new Error('Состояние ввода изменилось.');
  busy = true;
  cancelled = false;
  const runId = crypto.randomUUID();
  appendBackgroundJournal('comparison-start', { runId, key: selection.key, method: selection.method });
  void broadcast();
  try {
    const rows = await listMacroWindows();
    const matches = rows.filter(row => row.known && row.charId === selection.charId);
    if (matches.length !== 1 || !matches[0].hwnd || !matches[0].startedAt)
      throw new Error('Окно персонажа не определено однозначно.');
    const { pid, startedAt, hwnd } = matches[0];
    for (let left = 5; left > 0; left--) {
      await checkpoint();
      countdown(left);
      await wait(1000);
    }
    await checkpoint();
    const result = await native('game_macro_compare_once', {
      target: { pid, startedAt, hwnd },
      key: selection.key,
      method: selection.method
    });
    appendBackgroundJournal('comparison-result', {
      runId,
      key: selection.key,
      method: selection.method,
      details: result
    });
    return { runId, ...result };
  } catch (error) {
    const message = macroErrorText(error);
    appendBackgroundJournal('comparison-failed', { runId, method: selection.method, blockedBy: message });
    // Native exceptions may contain private data; do not retain them as an error cause.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(message);
  } finally {
    busy = false;
    void broadcast();
  }
}
export async function runModifierBatch(selection, progress = () => {}) {
  const revision = stopRevision;
  const unavailable = () => busy || paused || mirroring || mirrorPending || mirrorKeys || mirrorMouse;
  if (unavailable()) throw new Error('Завершите команду, снимите паузу и выключите повтор.');
  const { validateModifierBatch } = await import('./modifierBatch.js');
  selection = validateModifierBatch(
    { ...selection, sequence: selection.sequence ?? selection.steps?.map(s => s.key || `wait ${s.wait}`).join('\n') },
    state
  );
  if (revision !== stopRevision || unavailable()) throw new Error('Состояние ввода изменилось.');
  busy = true;
  cancelled = false;
  const runId = crypto.randomUUID();
  const results = [];
  let failure = null;
  appendBackgroundJournal('modifier-batch-start', {
    runId,
    charIds: selection.charIds,
    steps: selection.steps,
    method: selection.method
  });
  void broadcast();
  try {
    const rows = await listMacroWindows();
    const targets = selection.charIds.map(charId => {
      const matches = rows.filter(row => row.known && row.charId === charId);
      if (matches.length !== 1 || !matches[0].hwnd || !matches[0].startedAt)
        throw new Error('Окно персонажа не определено однозначно.');
      return { charId, target: { pid: matches[0].pid, startedAt: matches[0].startedAt, hwnd: matches[0].hwnd } };
    });
    if (new Set(targets.map(t => t.target.hwnd)).size !== targets.length)
      throw new Error('Один HWND назначен нескольким персонажам.');
    for (let left = 5; left > 0; left--) {
      await checkpoint();
      progress(`До пакета: ${left} с. Отпустите клавиатуру и мышь; активируйте пустой Блокнот.`);
      await wait(1000);
    }
    for (const { charId, target } of targets) {
      for (const [index, step] of selection.steps.entries()) {
        await checkpoint();
        if (step.wait) {
          await wait(step.wait);
          continue;
        }
        progress(`${charId} · шаг ${index + 1}: ${step.key}. Не меняйте фокус.`);
        const details = await native('game_macro_modifier_trial', {
          target,
          key: step.key,
          method: selection.method,
          consent: true,
          riskConsent: true
        });
        const row = { charId, index, key: step.key, details };
        results.push(row);
        appendBackgroundJournal('modifier-batch-step', { runId, method: selection.method, ...row });
        if (
          !details.ok ||
          details.refused ||
          details.timedOut ||
          details.deliveryUncertain ||
          details.releaseUnconfirmed
        ) {
          failure = details.blockedBy || 'Доставка команды или отпускание не подтверждены.';
          break;
        }
        await wait(300);
      }
      if (failure) break;
    }
    await checkpoint();
  } catch (error) {
    failure = macroErrorText(error);
  } finally {
    busy = false;
    void broadcast();
  }
  const result = {
    runId,
    method: selection.method,
    ok: !failure,
    blockedBy: failure,
    releaseUnconfirmed: results.some(r => r.details.releaseUnconfirmed),
    results
  };
  appendBackgroundJournal('modifier-batch-result', {
    runId,
    method: selection.method,
    ok: result.ok,
    blockedBy: failure,
    releaseUnconfirmed: result.releaseUnconfirmed
  });
  return result;
}
export async function runModifierExperiment(selection, countdown = () => {}) {
  const revision = stopRevision;
  if (busy || paused || mirroring || mirrorPending || mirrorKeys || mirrorMouse)
    throw new Error('Завершите команду, снимите паузу и выключите повтор.');
  const { validateModifierExperiment } = await import('./modifierExperiments.js');
  selection = validateModifierExperiment(selection, state);
  if (revision !== stopRevision) throw new Error('Остановлено пользователем.');
  if (busy || paused || mirroring || mirrorPending || mirrorKeys || mirrorMouse)
    throw new Error('Состояние ввода изменилось.');
  busy = true;
  cancelled = false;
  const runId = crypto.randomUUID();
  appendBackgroundJournal('modifier-start', { runId, key: selection.key, method: selection.method });
  void broadcast();
  try {
    const rows = await listMacroWindows();
    const matches = rows.filter(row => row.known && row.charId === selection.charId);
    if (matches.length !== 1 || !matches[0].hwnd || !matches[0].startedAt)
      throw new Error('Окно персонажа не определено однозначно.');
    const { pid, startedAt, hwnd } = matches[0];
    for (let left = 5; left > 0; left--) {
      await checkpoint();
      countdown(left);
      await wait(1000);
    }
    await checkpoint();
    countdown(0);
    const result = await native('game_macro_modifier_trial', {
      target: { pid, startedAt, hwnd },
      key: selection.key,
      method: selection.method,
      consent: selection.consent,
      riskConsent: selection.riskConsent
    });
    appendBackgroundJournal('modifier-result', {
      runId,
      key: selection.key,
      method: selection.method,
      details: result
    });
    return { runId, ...result };
  } catch (error) {
    const message = macroErrorText(error);
    appendBackgroundJournal('modifier-failed', { runId, method: selection.method, blockedBy: message });
    // Native exceptions may contain private data; do not retain them as an error cause.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(message);
  } finally {
    busy = false;
    void broadcast();
  }
}
export async function runMultiInputTrial(selection, countdown = () => {}) {
  const revision = stopRevision;
  const unavailable = () => busy || paused || mirroring || mirrorPending || mirrorKeys || mirrorMouse;
  const rejected = message => {
    appendBackgroundJournal('multi-rejected', { blockedBy: message });
    throw new Error(message);
  };
  if (unavailable())
    rejected(
      paused
        ? 'Макросы на паузе: снимите паузу перед тестом E.'
        : busy
          ? 'Дождитесь завершения текущей команды или её остановки.'
          : 'Выключите повтор клавиатуры и мыши перед тестом E.'
    );
  const { validateMultiTrial } = await import('./multiInputTrial.js');
  // Revalidate the parsed plan as text; callers cannot bypass the bounded UI validator.
  selection = validateMultiTrial(
    {
      charIds: selection.charIds,
      sequence: selection.steps?.map(s => s.key || `wait ${s.wait}`).join('\n'),
      timing: selection.timing
    },
    state
  );
  if (revision !== stopRevision || unavailable()) rejected('Состояние ввода изменилось или запрошена остановка.');
  busy = true;
  cancelled = false;
  const runId = crypto.randomUUID();
  appendBackgroundJournal('multi-start', { runId, ...selection });
  void broadcast();
  try {
    const rows = await listMacroWindows();
    const targets = selection.charIds.map(charId => {
      const found = rows.filter(row => row.known && row.charId === charId);
      const label = state.characters.find(c => c.id === charId)?.nick || charId;
      if (!found.length)
        throw new Error(
          `Для «${label}» нет распознанного игрового окна. Откройте «Проверить окна», свяжите окно с персонажем и повторите запуск.`
        );
      if (found.length > 1)
        throw new Error(
          `Для «${label}» найдено несколько окон. Оставьте одного получателя или уточните привязку в «Проверить окна».`
        );
      if (!found[0].hwnd || !found[0].startedAt)
        throw new Error(`Для «${label}» нет полного идентификатора окна. Обновите список через «Проверить окна».`);
      const { pid, startedAt, hwnd } = found[0];
      return { pid, startedAt, hwnd };
    });
    if (new Set(targets.map(t => t.pid)).size !== targets.length)
      throw new Error('Получатели должны быть разными игровыми процессами.');
    appendBackgroundJournal('multi-targets', { runId, recipients: targets });
    for (let left = 5; left > 0; left--) {
      await checkpoint();
      countdown(left);
      await wait(1000);
    }
    await checkpoint();
    countdown(0);
    const result = await native('game_macro_compare_many', {
      targets,
      steps: selection.steps,
      timing: selection.timing
    });
    for (const [i, recipient] of (result.recipients || []).entries()) {
      const charId = selection.charIds[i];
      for (const row of recipient.steps || [])
        appendBackgroundJournal('multi-step', { runId, charId, pid: recipient.pid, ...row });
      appendBackgroundJournal('multi-recipient', {
        runId,
        charId,
        pid: recipient.pid,
        ok: recipient.ok,
        blockedBy: recipient.blockedBy,
        timedOut: recipient.timedOut,
        releaseUnconfirmed: recipient.releaseUnconfirmed,
        deliveryUncertain: recipient.deliveryUncertain
      });
    }
    appendBackgroundJournal('multi-result', {
      runId,
      ok: result.ok,
      method: selection.method,
      timing: selection.timing,
      timedOut: result.timedOut,
      releaseUnconfirmed: result.releaseUnconfirmed,
      deliveryUncertain: result.deliveryUncertain
    });
    return { runId, ...result };
  } catch (error) {
    const message = macroErrorText(error);
    appendBackgroundJournal('multi-failed', { runId, blockedBy: message });
    // Native errors are sanitized and must not be retained as a private raw cause.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(message);
  } finally {
    busy = false;
    void broadcast();
  }
}
export async function runBackgroundTrial(selection) {
  if (busy || paused || mirroring || mirrorPending)
    throw new Error('Завершите команду, снимите паузу и выключите повтор перед тестом.');
  const command = buildTrial(selection, config(), state);
  await executeCommand(command.id, false, command);
  return executionHistory().findLast(row => row.commandId === command.id) || null;
}
async function executeCommand(id, hotkey = false, trial = null) {
  if (id === 'stop') {
    stop();
    return;
  }
  if (hotkey && document.querySelector('.gm-keyboard-picker')) return;
  const requested = trial || config().commands.find(row => row.id === id);
  const rejected = reason => {
    const own = !hasActiveExecution();
    if (own) startExecutionTrace(requested || { id }, config());
    traceLog('command-rejected', 'blocked', { blockedBy: reason });
    if (own) finishExecutionTrace('blocked');
  };
  if (requested?.needsConfiguration) {
    rejected('IMPORTED_COMMAND_REQUIRES_CONFIGURATION');
    log('Импортированная команда заблокирована: откройте, проверьте и сохраните её в редакторе.', requested.name);
    return;
  }
  if (requested?.action === 'pause') {
    const own = !hasActiveExecution();
    if (own) startExecutionTrace(requested, config());
    togglePause();
    if (own) finishExecutionTrace('finished');
    return;
  }
  if (paused) {
    rejected('EXECUTOR_PAUSED');
    log('Макросы на паузе. Нажмите «Пауза / продолжить».');
    return;
  }
  if (busy) {
    rejected('EXECUTOR_BUSY');
    log('Предыдущая команда ещё выполняется.');
    return;
  }
  const c = config(),
    command = trial || c.commands.find(r => r.id === id);
  if (!command) {
    rejected('COMMAND_NOT_FOUND');
    return;
  }
  try {
    validateActivityCommand(command);
  } catch (error) {
    rejected(macroErrorText(error));
    notice = macroErrorText(error);
    executionState = 'failed';
    log(notice, command.name);
    void broadcast();
    return;
  }
  if (['mirror', 'mouse-mirror'].includes(command.action)) {
    await toggleKeyboardMirror(command.action === 'mouse-mirror' ? 'mouse' : 'keyboard', command.name);
    return;
  }
  busy = true;
  notice = '';
  activeCommandName = command.name;
  executionState = 'running';
  const started = performance.now();
  inputStarted = started;
  firstInputLogged = false;
  let suspended = false;
  cancelled = false;
  backgroundRun = command.delivery === 'background' || (command.blocks || []).some(b => b.delivery === 'background');
  startExecutionTrace(command, c);
  traceLog('command-start', 'ok', { action: command.action, method: command.backgroundMethod });
  const planReview = reviewCommand(command, c, state);
  traceLog('configuration-review', 'ok', { issueCount: planReview.issues.length });
  for (const issue of planReview.issues) log(`Проверка ${issue.field}: ${issue.message}`, command.name, false);
  log(`Запуск: ${command.name}. Проверка окон и отпускания клавиш…`);
  try {
    const idleArgs = { chord: hotkey ? command.hotkey : null };
    const idleStarted = performance.now();
    let idle = await native('game_macro_input_idle', idleArgs);
    let idleAttempts = 0;
    if (idle === false)
      traceLog('physical-input-wait', 'waiting', {
        blockedBy: 'Ожидаем отпускания клавиш/кнопок запуска; это не отказ Windows.'
      });
    const preparedRows = !['composite', 'launch'].includes(command.action) ? listMacroWindows() : null;
    if (preparedRows) void preparedRows.catch(() => {});
    for (let attempt = 0; idle === false; attempt++) {
      if (attempt >= 150)
        throw new Error(
          'Отпустите клавиши запуска, модификаторы и кнопки мыши, затем повторите команду. Ввод не отправлен.'
        );
      await wait(10);
      idleAttempts++;
      idle = await native('game_macro_input_idle', idleArgs);
    }
    await checkpoint();
    traceLog('physical-input-released', 'ok', {
      attempt: idleAttempts,
      elapsedMs: Math.round(performance.now() - idleStarted)
    });
    suspended = true;
    const failedStop = await native('game_macro_bindings', { bindings: [{ id: 'stop', chord: 'CTRL+ALT+PAUSE' }] });
    if (Array.isArray(failedStop) && failedStop.includes('stop'))
      throw new Error('Ctrl+Alt+Pause занята: аварийная остановка не зарегистрирована. Ввод не отправлен.');
    registered = false;
    rootTiming = {
      switchMs: command.switchMs ?? 30,
      holdMs: command.holdMs ?? 30,
      backgroundMethod: backgroundMethod(command.backgroundMethod)
    };
    inputTiming = rootTiming;
    if (command.action === 'composite') {
      if (hotkey) {
        const candidates = (await listMacroWindows()).filter(
          row =>
            row.known &&
            row.startedAt &&
            row.hwnd &&
            (row.elevated === false || (row.elevated === true && row.selfElevated === true))
        );
        let foreground = false;
        for (const row of candidates) {
          try {
            await act(row, 'foreground');
            foreground = true;
            break;
          } catch {
            /* not the active game */
          }
        }
        if (!foreground) throw new Error('Горячая команда пропущена: активное окно не относится к распознанной игре.');
      }
      composing = true;
      const plan = compileComposition(command, c);
      await preflightComposition(plan, c, false);
      await executeComposition(plan, {
        action: (cmd, target) => executeLegacy(cmd, c, false, false, null, target),
        targets: selector => commandTargets(selector, scopedConfig(c, selector)),
        wait,
        checkpoint,
        pause: async () => {
          paused = true;
          log('Последовательность на паузе. Нажмите «Пауза / продолжить».');
        }
      });
      if (command.returnTo === 'leader' && compositionActions(plan).some(cmd => cmd.delivery !== 'background')) {
        const [leader] = await windowTargets({ action: 'leader', target: 'leader' }, scopedConfig(c, command));
        await checkpoint();
        await act(leader, 'focus');
      }
    } else await executeLegacy(command, c, hotkey, true, preparedRows);
    traceLog('execution-complete', cancelled ? 'stopped' : 'ok');
    executionState = cancelled ? 'stopped' : 'finished';
    notice = cancelled ? 'Остановлено пользователем.' : `Завершена: ${command.name}.`;
    if (command.delivery === 'background')
      notice += ' Фоновая доставка: игра может игнорировать сообщения; результат не подтверждён.';
  } catch (error) {
    traceLog('command-failure', cancelled ? 'stopped' : 'error', { blockedBy: macroErrorText(error) });
    executionState = cancelled ? 'stopped' : 'failed';
    notice = cancelled ? 'Остановлено пользователем.' : `Остановлено: ${macroErrorText(error)}`;
  } finally {
    log(
      `Время выполнения: ${Math.round(performance.now() - started)} мс. Это время доставки/проверок, не подтверждение действия в игре.`,
      activeCommandName,
      true,
      true
    );
    backgroundRun = false;
    activeCommandName = '';
    inputStarted = 0;
    if (composing) paused = false;
    composing = false;
    if (suspended) {
      try {
        await configure();
      } catch (error) {
        log(`Сочетания не восстановлены: ${macroErrorText(error)}`);
      }
    }
    if (cancelled && executionState !== 'failed') {
      executionState = 'stopped';
      notice = 'Остановлено пользователем.';
    }
    finishExecutionTrace(executionState);
    log(notice, command.name, false, true);
    busy = false;
    void broadcast();
  }
}

async function executeLegacy(command, c, hotkey = false, restore = true, preparedRows = null, exactTarget = null) {
  await checkpoint();
  c = scopedConfig(c, command);
  inputTiming = {
    switchMs: command.switchMs ?? rootTiming.switchMs ?? 30,
    holdMs: command.holdMs ?? rootTiming.holdMs ?? 30,
    backgroundMethod: backgroundMethod(command.backgroundMethod ?? rootTiming.backgroundMethod)
  };
  if (command.action === 'repeat-mode') {
    const keyboard = command.device === 'keyboard';
    const current = keyboard ? mirrorKeys : mirrorMouse;
    const desired = command.mode === 'toggle' ? !current : command.mode === 'on';
    if (current !== desired)
      await toggleKeyboardMirror(keyboard ? 'keyboard' : 'mouse', command.name, {
        keys: keyboard ? desired : mirrorKeys,
        mouse: keyboard ? mirrorMouse : desired
      });
    if ((keyboard ? mirrorKeys : mirrorMouse) !== desired) throw new Error('Не удалось изменить режим повтора.');
    return;
  }
  if (command.action === 'launch') {
    const party = state.parties.find(p => p.id === (command.partyId || c.partyId));
    if (!party) throw new Error('no party');
    const { launchPartyByName } = await import('../launcher/partyLaunch.js');
    const result = await launchPartyByName(party.name, {
      interactive: false,
      cancelled: () => cancelled,
      onProgress: progress => {
        launchProgress = progress;
        void broadcast();
      }
    });
    if (!result || result.some(r => r.ok === false || r.cancelled))
      throw new Error('Запуск пати не завершён. Последующие действия не выполнялись.');
    for (let tries = 0; tries < 60; tries++) {
      try {
        await windowTargets({ action: 'sequence', target: 'all' }, { ...c, partyId: party.id });
        break;
      } catch (error) {
        if (tries === 59) throw error;
        await wait(250);
      }
    }
    log('Открыта штатная очередь запуска пати.');
    return;
  }
  if (
    command.delivery === 'background' &&
    !backgroundCompatible(command) &&
    !['click', 'screen', 'layout', 'resize'].includes(command.action)
  )
    throw new Error('Эта команда не поддерживает фоновую доставку. Нужна последовательность клавиш либо F6→F1.');
  validateActivityCommand(command, composing);
  const snapshotRows = await (preparedRows || listMacroWindows());
  let rows = await commandTargets(command, c, snapshotRows);
  if (exactTarget) {
    rows = rows.filter(
      row =>
        row.pid === exactTarget.pid &&
        row.startedAt === exactTarget.startedAt &&
        row.hwnd === exactTarget.hwnd &&
        row.charId === exactTarget.charId
    );
    if (rows.length !== 1) throw new Error('Получатель изменился во время обхода окон. Ввод остановлен.');
  }
  if (command.delivery === 'background' && command.backgroundMethod === 'hybrid-party') {
    if (mirrorKeys || mirrorMouse || mirroring || mirrorPending)
      throw new Error('Выключите повтор перед гибридной командой.');
    const leaderId = c.leaders[c.partyId];
    const leaders = snapshotRows.filter(r => r.known && r.charId === leaderId);
    if (
      !partyMembers(state, c.partyId).some(ch => ch.id === leaderId) ||
      leaders.length !== 1 ||
      !leaders[0].hwnd ||
      !leaders[0].startedAt
    )
      throw new Error('ПЛ выбранной пати не определён однозначно.');
    if (
      !rows.length ||
      rows.some(r => !r.known || !r.hwnd || !r.startedAt) ||
      new Set(rows.map(r => r.hwnd)).size !== rows.length
    )
      throw new Error('Гибрид: нужны однозначно распознанные получатели.');
    const leader = leaders[0];
    await act(leader, 'foreground');
    const source = { pid: leader.pid, startedAt: leader.startedAt, hwnd: leader.hwnd };
    log(
      'Гибрид из ПЛ: модификаторы глобальные, возможны побочные действия у ПЛ. Без смены фокуса и автоматических повторов.'
    );
    for (const row of rows) {
      for (const [index, step] of steps(command.sequence).entries()) {
        await checkpoint();
        await act(leader, 'foreground');
        if (step.wait) {
          await wait(step.wait);
          continue;
        }
        const result = await native('game_macro_modifier_trial', {
          target: { pid: row.pid, startedAt: row.startedAt, hwnd: row.hwnd },
          source,
          key: step.key,
          method: 'hybrid-party',
          consent: true,
          riskConsent: command.hybridConsent === true
        });
        appendBackgroundJournal('hybrid-party-step', {
          runId: currentExecutionId(),
          charId: row.charId,
          key: step.key,
          index,
          method: 'hybrid-party',
          details: result
        });
        if (
          !result.ok ||
          result.refused ||
          result.timedOut ||
          result.deliveryUncertain ||
          result.releaseUnconfirmed ||
          result.foregroundChanged
        )
          throw new Error(result.blockedBy || 'Гибридная доставка или отпускание не подтверждены.');
        await wait(300);
      }
    }
    return;
  }
  if (hotkey) {
    let foreground = false;
    const memberIds = new Set((await import('./model.js')).partyMembers(state, c.partyId).map(ch => ch.id));
    const sources =
      command.scope === 'managed'
        ? snapshotRows.filter(
            row =>
              row.known &&
              row.startedAt &&
              row.hwnd &&
              (row.elevated === false || (row.elevated === true && row.selfElevated === true))
          )
        : snapshotRows.filter(row => row.known && memberIds.has(row.charId));
    for (const row of sources) {
      try {
        await act(row, 'foreground');
        foreground = true;
        break;
      } catch {
        /* not this window */
      }
    }
    if (!foreground) {
      throw new Error('Горячая команда пропущена: активное окно не относится к распознанной игре или выбранной пати.');
    }
  }
  log(`Начало: ${command.name}. Получателей: ${rows.length}.`);
  log(
    `Порядок «${command.scope === 'managed' ? 'Все выбранные окна' : state.parties.find(p => p.id === c.partyId)?.name || 'Пати'}»: ${rows.map(row => state.characters.find(ch => ch.id === row.charId)?.nick || row.pid).join(' → ')}`
  );
  if (command.delivery === 'background' && ['sequence', 'f6f1'].includes(command.action)) {
    log(
      `Фоновый тест: ${BACKGROUND_METHODS[inputTiming.backgroundMethod]}. Выполняется один выбранный способ; обработки игрой это не подтверждает.`
    );
    const send = async (row, key) => {
      if (cancelled) throw new Error('cancel');
      await act(row, 'key-background', { key });
    };
    if (command.action === 'f6f1') {
      const scoped = scopedConfig(c, command),
        leaderId = scoped.leaders[scoped.partyId];
      if (!rows.some(row => row.charId === leaderId)) throw new Error('PL required');
      for (const row of rows.filter(row => row.charId !== leaderId)) await send(row, 'F6');
      for (const row of rows) await send(row, 'F1');
    } else {
      for (const row of rows) {
        let previousKey = false;
        for (const step of steps(command.sequence)) {
          if (step.wait) {
            await wait(step.wait);
            previousKey = false;
          } else {
            if (previousKey) await wait(30);
            await send(row, step.key);
            previousKey = true;
          }
        }
      }
    }
    log(
      'Доставка оконных сообщений завершена без обнаруженного переключения foreground. Обработка игрой НЕ подтверждена; автоматического повтора/переключения нет.'
    );
    return;
  }

  if (command.action === 'focus') {
    if (rows.length !== 1 || String(rows[0].charId) !== String(command.charId || ''))
      throw new Error('Персонаж для переключения окна не найден.');
    await act(rows[0], 'focus');
    log(`Окно переключено: ${rows[0].nick || rows[0].charId}.`);
    return;
  }

  if (['next', 'previous'].includes(command.action)) {
    let activeId = cycleId;
    for (const row of rows) {
      try {
        await act(row, 'foreground');
        activeId = row.charId;
        break;
      } catch {
        /* not active */
      }
    }
    const found = rows.findIndex(r => r.charId === activeId),
      idx = found < 0 && command.action === 'previous' ? 0 : found,
      next = (idx + (command.action === 'next' ? 1 : -1) + rows.length) % rows.length;
    await act(rows[next], 'focus');
    cycleId = rows[next].charId;
    log('Окно переключено.');
    return;
  }
  if (command.action === 'f6f1' || command.action === 'optimize') {
    const scoped = scopedConfig(c, command),
      leaderId = scoped.leaders[scoped.partyId];
    const leader = rows.find(row => row.charId === leaderId);
    if (!leader) throw new Error('PL required');
    if (command.action === 'f6f1') {
      for (const row of rows.filter(r => r.charId !== leaderId)) {
        if (cancelled) throw new Error('cancel');
        await act(row, 'focus');
        await act(row, 'key', { key: 'F6' });
      }
      for (const row of rows) {
        if (cancelled) throw new Error('cancel');
        await act(row, 'focus');
        await act(row, 'key', { key: 'F1' });
      }
    } else {
      const rectFor = row => ({
        x: 0,
        y: 0,
        width: row.charId === leaderId ? c.leaderWidth : c.otherWidth,
        height: row.charId === leaderId ? c.leaderHeight : c.otherHeight
      });
      for (const row of rows) {
        if (cancelled) throw new Error('cancel');
        await act(row, 'resize-check', { rect: rectFor(row) });
      }
      if (cancelled) throw new Error('cancel');
      await act(leader, 'client-layout', { rect: rectFor(leader) });
      for (const row of rows.filter(r => r.charId !== leaderId)) {
        if (cancelled) throw new Error('cancel');
        await act(row, 'focus');
        await act(row, 'key', { key: 'CTRL+F9' });
        await wait(150);
        await act(row, 'client-layout', { rect: rectFor(row) });
      }
    }
    if (cancelled) throw new Error('cancel');
    if (restore && command.returnTo !== 'last') await act(leader, 'focus');
    log(
      command.action === 'f6f1'
        ? 'Оба прохода F6 → F1 завершены.'
        : 'Размеры клиентских областей применены; Ctrl+F9 отправлен остальным.'
    );
  } else if (command.action === 'follow') {
    const point = commandPoint(c, command),
      menu = commandPoint(c, { ...command, pointId: command.menuPointId });
    for (const row of rows)
      for (const p of [point, menu]) {
        if (cancelled) throw new Error('cancel');
        await act(row, 'preview', { point: p });
      }
    const followSteps = command.followSequence.trim() ? steps(command.followSequence) : [];
    for (const row of rows) {
      if (cancelled) throw new Error('cancel');
      await act(row, 'focus');
      for (const step of followSteps) {
        if (step.wait) await wait(step.wait);
        else {
          await act(row, 'key', { key: step.key });
          await wait(30);
        }
      }
      await wait(80);
      await act(row, command.followButton === 'left' ? 'click' : 'right-click', { point });
      await wait(120);
      await act(row, command.followMenuButton === 'right' ? 'right-click' : 'click', { point: menu });
      log(`Следование: ввод отправлен для ${row.nick}; результат в игре не проверялся.`);
    }
  } else if (command.action === 'click') {
    const plan = await pointPlan(c, command, rows);
    for (const { row, point } of plan) {
      if (cancelled) throw new Error('cancel');
      await act(row, 'preview', { point });
    }
    for (const [index, { row, point }] of plan.entries()) {
      if (cancelled) throw new Error('cancel');
      if (command.delivery !== 'background') {
        await act(row, 'focus');
      }
      if (
        (command.button && command.button !== 'left') ||
        command.count === 2 ||
        command.modifiers?.length ||
        command.delivery === 'background'
      )
        await pointer(row, command, point, false);
      else await act(row, 'click', { point });
      log(`Клик отправлен: ${index + 1}/${rows.length}. Игровой результат не проверялся.`);
    }
  } else if (command.action === 'screen') {
    for (const row of rows) {
      await checkpoint();
      await pointer(row, command, null, true);
    }
    for (const row of rows) {
      await checkpoint();
      if (command.delivery !== 'background') await act(row, 'focus');
      await pointer(row, command, null, false);
    }
  } else if (command.action === 'resize') {
    for (const row of rows) {
      await checkpoint();
      await act(row, 'client-layout', { rect: { x: 0, y: 0, width: command.width, height: command.height } });
    }
  } else if (command.action === 'layout') {
    const profile = c.profiles.find(p => p.id === (command.profileId || c.profileId));
    if (!profile || rows.some(row => !profile.windows.some(w => w.charId === row.charId)))
      throw new Error('no complete profile');
    for (const row of rows) {
      if (cancelled) throw new Error('cancel');
      const geometry = profile.windows.find(w => w.charId === row.charId);
      if (!geometry) throw new Error('missing profile member');
      await act(row, 'layout', { rect: geometry });
    }
  } else {
    const sequence = command.action === 'sequence' ? steps(command.sequence) : [];
    for (const [index, row] of rows.entries()) {
      if (cancelled) throw new Error('cancel');
      await act(row, 'focus');
      if (cancelled) throw new Error('cancel');
      let previousKey = false;
      for (const step of sequence) {
        if (step.wait) {
          await wait(step.wait);
          previousKey = false;
        } else {
          if (previousKey) await wait(30);
          await act(row, 'key', { key: step.key });
          previousKey = true;
        }
      }
      log(`Обработано окон: ${index + 1}/${rows.length}. Ввод отправлен; результат в игре не проверялся.`);
    }
  }
  if (
    restore &&
    command.returnTo !== 'last' &&
    ['sequence', 'follow', 'click', 'resize', 'layout'].includes(command.action) &&
    !cancelled
  ) {
    const scoped = scopedConfig(c, command),
      leaderId = scoped.leaders[scoped.partyId];
    if (leaderId) {
      try {
        const leader =
          rows.find(row => row.charId === leaderId) ||
          (await windowTargets({ target: 'leader', action: 'leader' }, scoped, snapshotRows))[0];
        if (cancelled) throw new Error('cancel');
        await act(leader, 'focus');
      } catch (error) {
        if (cancelled) throw error;
        log(`Возврат к ПЛ не выполнен: ${macroErrorText(error)}. Подмена окна не производится.`);
      }
    }
  }
  log('Команда завершена.');
}

export async function capturePoint(charId, name, uiScale) {
  if (busy) throw new Error('Дождитесь окончания команды.');
  if (!name.trim() || !uiScale.trim()) throw new Error('Укажите имя точки и масштаб UI игры.');
  if (config().points.length >= 30) throw new Error('Не более 30 точек; удалите ненужную.');
  busy = true;
  cancelled = false;
  void broadcast();
  try {
    const rows = await windowTargets({ target: 'subset', charIds: [charId] });
    log('Калибровка: за 5 секунд активируйте выбранное окно игры и наведите мышь на точку. Клика не будет.');
    await wait(5000);
    const geometry = await act(rows[0], 'capture');
    if (cancelled) throw new Error('cancel');
    const point = {
      id: crypto.randomUUID(),
      name: name.trim().slice(0, 80),
      uiScale: uiScale.trim().slice(0, 40),
      ...geometry
    };
    state.settings.gameMacros = { ...config(), points: [...config().points, point] };
    log('Точка считана относительно клиентской области. Проверьте схему, масштаб UI и предпросмотр команды.');
    return point;
  } finally {
    busy = false;
    void broadcast();
  }
}
const previewTarget = row => ({
  pid: row.pid,
  startedAt: row.startedAt,
  ...(row.hwnd ? { hwnd: row.hwnd } : {})
});
const previewMarker = (row, point, label = point.name) => ({
  target: previewTarget(row),
  x: point.x,
  y: point.y,
  label: `${row.nick || row.charId} · ${label}`
});
async function showPreviewMarkers(markers) {
  if (!markers.length) return;
  try {
    await native('game_macro_preview_show', { markers });
  } catch (error) {
    log(`Не удалось показать точки в игре: ${macroErrorText(error)}`, '', false);
  }
}
export async function previewCommand(id, charId = '') {
  if (busy) throw new Error('Дождитесь окончания команды.');
  const c = config(),
    command = c.commands.find(row => row.id === id);
  if (!command || !['click', 'follow'].includes(command.action)) throw new Error('Выберите координатную команду.');
  const point = commandPoint(c, command, false);
  busy = true;
  cancelled = false;
  void broadcast();
  try {
    let rows = await commandTargets(command, c);
    if (charId) {
      rows = rows.filter(row => String(row.charId) === String(charId));
      if (!rows.length) throw new Error('Команда не затрагивает окно выбранного персонажа.');
    }
    const plan =
      command.action === 'click'
        ? await pointPlan(c, command, rows, false)
        : rows.flatMap(row =>
            [point, commandPoint(c, { ...command, pointId: command.menuPointId }, false)].map(point => ({ row, point }))
          );
    for (const { row, point } of plan) {
      await wait(50);
      await act(row, 'preview', { point });
    }
    await showPreviewMarkers(plan.map(({ row, point }) => previewMarker(row, point)));
    log(
      `Проверены профили: ${[...new Set(plan.map(({ point }) => `${point.name} (${point.width}×${point.height}, DPI ${point.dpi}, UI ${point.uiScale})`))].join('; ')}. Без кликов.`
    );
    log(
      `Предпросмотр без клика: ${rows.map(r => r.nick).join(', ')}; точка ${point.name}; клиент ${point.width}×${point.height}, DPI ${point.dpi}, UI ${point.uiScale}. Точки показаны поверх игровых окон; визуально проверьте соответствие UI.`
    );
    return point;
  } finally {
    busy = false;
    void broadcast();
  }
}
export function openSettings() {
  document.querySelector('.tab[data-tab="game-macros"]')?.click();
  setTimeout(
    () => document.getElementById('game-macros-block')?.scrollIntoView({ block: 'start', behavior: 'smooth' }),
    0
  );
}
let hotkeysQueue = Promise.resolve();
export function setHotkeysEnabled(enabled) {
  if (typeof enabled !== 'boolean') return Promise.resolve();
  hotkeysQueue = hotkeysQueue
    .catch(() => {})
    .then(async () => {
      if (busy || mirrorPending) throw new Error('Дождитесь окончания команды или обновления повтора.');
      const previous = config().enabled;
      if (previous === enabled) {
        await broadcast();
        return;
      }
      state.settings.gameMacros = normalizeGameMacros({ ...config(), enabled });
      try {
        await (await import('../../core/storage.js')).persist();
      } catch (error) {
        state.settings.gameMacros = normalizeGameMacros({ ...config(), enabled: previous });
        log('Не удалось сохранить переключение сочетаний клавиш.');
        await broadcast();
        throw error;
      }
      try {
        await configure();
      } finally {
        await broadcast();
      }
    });
  return hotkeysQueue;
}
export async function initGameMacros() {
  if (initialized || !window.__TAURI_INTERNALS__) return;
  initialized = true;
  await ensureMirror();
  await listen('game-macro-hotkey', event => {
    const id = String(event.payload);
    if (id === 'stop') stop();
    else if (id === 'focus-character') {
      void focusCharacter().catch(error => log(macroErrorText(error), 'Переключение окна', true));
    } else if (id.startsWith('party-assembly:') && PARTY_ASSEMBLY_ENABLED) {
      const partyId = id.slice('party-assembly:'.length);
      if (!partyId) {
        log('Горячая клавиша сборки пати: сначала выберите пати в настройках макросов.');
        return;
      }
      void startPartyAssembly(partyId, { source: 'hotkey' });
    } else if (config().enabled && registered) void run(id, true);
  });
  await listen('game-overlay-preferences', async event => {
    const p = event.payload;
    if (!p || !Number.isFinite(p.opacity) || p.opacity < 0.1 || p.opacity > 1 || typeof p.topmost !== 'boolean') return;
    const previous = config();
    state.settings.gameMacros = normalizeGameMacros({
      ...previous,
      opacity: p.opacity,
      topmost: p.topmost,
      appearance: p.appearance || previous.appearance
    });
    try {
      await (await import('../../core/storage.js')).persist();
    } catch {
      state.settings.gameMacros = previous;
      log('Не удалось сохранить настройки оверлея.');
    }
    await applyOverlayPreferences();
    await broadcast();
  });
  await listen('game-overlay-hotkeys-toggle', event => {
    void setHotkeysEnabled(event.payload?.enabled).catch(() => log('Не удалось изменить сочетания клавиш из оверлея.'));
  });
  await listen('game-overlay-pause', () => togglePause());
  await listen('game-overlay-stop', () => {
    stop();
    log('Остановка запрошена из оверлея.', 'Собрать пати', true);
  });
  await listen('game-overlay-reconnect', () => {
    void reconnectInput().catch(error => log(macroErrorText(error)));
  });
  await listen('game-overlay-rebind', async event => {
    const pid = Number(event.payload?.pid);
    if (!pid) return;
    try {
      const { applyWindowStyle, windowTitle, applyStyleText } = await import('../launcher/launch.js');
      // Переподключить окно: переименовать в «Ник — Класс» и поставить значок класса.
      // Данные окна (ник, класс) берём из свежего списка — оверлей передаёт только pid.
      const rows = await listMacroWindows();
      const row = rows.find(r => r.pid === pid);
      if (!row) {
        overlayWindowNotice = 'Окно не найдено: возможно, оно уже закрыто. Обновите список окон.';
        await broadcast();
        return;
      }
      const character = row.charId ? state.characters.find(c => String(c.id) === String(row.charId)) : null;
      const title = windowTitle(character || { nick: row.nick, class: row.cls });
      const result = await applyWindowStyle({ pid, title, class: row.cls || null });
      overlayWindowNotice = applyStyleText(result) || `Окно ${row.nick || pid} переподключено.`;
      overlayWindows = (await listMacroWindows()).map(toOverlayWindow);
      await broadcast();
    } catch (error) {
      overlayWindowNotice = macroErrorText(error);
      await broadcast();
    }
  });
  await listen('game-overlay-opened', event => {
    if (event.payload?.requestId !== overlayOpenRequest || !overlayOpenRequest) return;
    clearTimeout(overlayOpenTimer);
    log(`Оверлей [${overlayOpenRequest.slice(0, 8)}]: интерфейс получил состояние и подтвердил связь.`);
    overlayOpenRequest = '';
  });
  await listen('game-overlay-ready', () => {
    void broadcast();
  });
  await listen('game-overlay-recipients', event => {
    void overlayRecipientAction(event.payload);
  });
  await listen('game-overlay-party', event => {
    void overlayPartyAction(event.payload);
  });
  await listen('game-overlay-keyboard-toggle', event => {
    void setMirrorEnabled('keyboard', event.payload?.enabled).catch(() =>
      log('Не удалось изменить повтор клавиатуры из оверлея.')
    );
  });
  await listen('game-overlay-mouse-toggle', event => {
    void setMirrorEnabled('mouse', event.payload?.enabled).catch(() =>
      log('Не удалось изменить повтор мыши из оверлея.')
    );
  });
  await listen('game-overlay-run', event => {
    const id = event.payload;
    if (typeof id !== 'string' || !config().commands.some(command => command.id === id)) return;
    void run(id).catch(() => log('Не удалось запустить команду из оверлея.'));
  });
  await listen('game-overlay-action', event => {
    if (event.payload === 'stop') stop();
    else if (event.payload === 'clear-logs') void clearLogs();
  });
  await listen('game-macro-navigate', event => {
    if (event.payload === 'background-logs') {
      openBackgroundJournal();
      return;
    }
    openSettings();
    setTimeout(() => window.dispatchEvent(new CustomEvent('tf-game-macro-dialog', { detail: event.payload })), 60);
  });
  let positionTimer;
  await listen('game-overlay-position', event => {
    const p = event.payload;
    if (!p || !Number.isInteger(p.x) || !Number.isInteger(p.y)) return;
    state.settings.gameMacros = { ...config(), overlayPosition: { x: p.x, y: p.y } };
    clearTimeout(positionTimer);
    positionTimer = setTimeout(() => {
      import('../../core/storage.js').then(({ persist }) => persist()).catch(() => {});
    }, 250);
  });
  await configure();
}

export function scopedConfig(c, command) {
  return command.partyId ? { ...c, partyId: command.partyId } : c;
}
export function commandReady(c, command) {
  if (['click', 'follow'].includes(command.action)) {
    try {
      commandPoint(c, command);
      if (command.action === 'follow') {
        commandPoint(c, { ...command, pointId: command.menuPointId });
        if (command.followSequence.trim()) steps(command.followSequence);
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function pointPlan(c, command, rows, authorize = true) {
  const primary = commandPoint(c, command, authorize);
  const candidates = [
    primary,
    ...(command.pointIds || [])
      .filter(id => id !== primary.id)
      .map(pointId => commandPoint(c, { ...command, pointId }, authorize))
  ];
  const plan = [];
  for (const row of rows) {
    await checkpoint();
    let point = primary;
    if (candidates.length > 1) {
      const metric = await act(row, 'client-info');
      const matches = candidates.filter(
        p => p.width === metric.width && p.height === metric.height && p.dpi === metric.dpi
      );
      if (matches.length !== 1) throw new Error('Ambiguous/missing calibration for client size and DPI');
      point = matches[0];
    }
    plan.push({ row, point });
  }
  return plan;
}

export async function selectMacroParty(partyId) {
  if (!state.parties.some(p => p.id === partyId)) return;
  state.settings.gameMacros = { ...config(), partyId, buffPartyId: partyId };
  await (await import('../../core/storage.js')).persist();
  await configure();
  window.dispatchEvent(new Event('tf-game-macro-party-selected'));
}
let sizeUnlisten,
  sizeGeneration = 0;
export async function showSize(width, height, role = 'leader') {
  if (busy) throw new Error('Сначала остановите текущую команду.');
  if (!['leader', 'other'].includes(role)) throw new Error('Неизвестная группа размеров.');
  const generation = ++sizeGeneration;
  sizeUnlisten?.();
  const requestId = crypto.randomUUID();
  const off = await listen('game-macro-size-picked', async event => {
    const p = event.payload;
    if (p?.requestId !== requestId || generation !== sizeGeneration) return;
    off();
    if (generation === sizeGeneration) sizeUnlisten = null;
    if (p.cancelled) return;
    if (![p.width, p.height].every(n => Number.isInteger(n) && n >= 160 && n <= 8000)) return;
    const previous = config();
    state.settings.gameMacros = normalizeGameMacros({
      ...previous,
      [role + 'Width']: p.width,
      [role + 'Height']: p.height
    });
    try {
      await (await import('../../core/storage.js')).persist();
      window.dispatchEvent(new Event('tf-game-macro-size-selected'));
      log(`Размеры сохранены: ${p.width} × ${p.height}.`);
    } catch {
      state.settings.gameMacros = previous;
      log(`Не удалось сохранить ${p.width} × ${p.height}. Проверьте доступность сохранения.`);
    }
  });
  if (generation !== sizeGeneration) {
    off();
    return;
  }
  sizeUnlisten = off;
  try {
    await native('game_macro_guide', { mode: 'size', width, height, target: null, requestId });
  } catch (error) {
    off();
    if (generation === sizeGeneration) sizeUnlisten = null;
    throw error;
  }
}

export async function pickPoint(
  charId,
  name,
  replaceId = null,
  partyId = config().partyId,
  draftOnly = false,
  initialPoint = null
) {
  if (busy) throw new Error('Дождитесь окончания команды.');
  if (!name.trim()) throw new Error('Введите название точки.');
  if (replaceId && !config().points.some(p => p.id === replaceId))
    throw new Error('Точка уже удалена. Обновите список.');
  if (!replaceId && config().points.length >= 30) throw new Error('Удалите ненужную точку: максимум 30.');
  busy = true;
  cancelled = false;
  void broadcast();
  let unlisten, timer;
  try {
    const rows = await windowTargets({ target: 'subset', charIds: [charId], partyId });
    if (cancelled) throw new Error('Задание точки отменено.');
    const requestId = crypto.randomUUID();
    let resolveResult, rejectResult;
    const result = new Promise((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    void result.catch(() => {});
    unlisten = await listen('game-macro-picked', event => {
      if (event.payload?.requestId !== requestId) return;
      if (event.payload?.cancelled) rejectResult(new Error('Задание точки отменено.'));
      else resolveResult(event.payload.geometry);
    });
    timer = setTimeout(() => rejectResult(new Error('Время задания точки истекло.')), 300000);
    if (cancelled) throw new Error('Задание точки отменено.');
    await native('game_macro_guide', {
      mode: 'point',
      requestId,
      width: 280,
      height: 180,
      initialPoint,
      target: { pid: rows[0].pid, startedAt: rows[0].startedAt }
    });
    if (cancelled) throw new Error('Задание точки отменено.');
    const geometry = await result;
    if (cancelled) throw new Error('Задание точки отменено.');
    const point = {
      id: replaceId || crypto.randomUUID(),
      name: name.trim().slice(0, 80),
      uiScale: 'Ручная калибровка',
      x: geometry.x,
      y: geometry.y,
      width: geometry.width,
      height: geometry.height,
      dpi: geometry.dpi
    };
    if (!validPoint(point)) throw new Error('Некорректная точка. Повторите калибровку.');
    if (!draftOnly)
      state.settings.gameMacros = {
        ...config(),
        points: replaceId ? config().points.map(p => (p.id === replaceId ? point : p)) : [...config().points, point]
      };
    log(`Точка «${point.name}»: ${draftOnly ? 'черновик, сохраните в редакторе' : 'сохранена'}. Без клика в игру.`);
    return point;
  } finally {
    clearTimeout(timer);
    unlisten?.();
    await native('game_macro_guide', { mode: 'close', width: 0, height: 0, target: null, requestId: null }).catch(
      () => {}
    );
    busy = false;
    void broadcast();
  }
}

export async function applyOverlayPreferences() {
  if (!window.__TAURI_INTERNALS__) return;
  await native('game_macro_overlay', {
    topmost: config().topmost,
    position: config().overlayPosition,
    existingOnly: true
  });
  await broadcast();
}

const mirrorArgs = (operation, sessionId = mirrorSession, extra = {}) => ({
  operation,
  sessionId,
  targets: [],
  shortcuts: [],
  mouse: false,
  globalMouse: false,
  source: null,
  ...extra
});
function ensureMirror() {
  return (mirrorInit ||= (async () => {
    await listen('game-macro-mirror-input', event => {
      const data = event.payload;
      if (data?.sessionId !== mirrorSession) return;
      appendBackgroundJournal('background-mirror-summary', {
        sessionId: data.sessionId,
        omitted: data.omitted,
        count: Array.isArray(data.events) ? data.events.length : 0
      });
      for (const entry of (Array.isArray(data.events) ? data.events : []).slice(0, 64)) {
        const text = formatMirrorInput(entry);
        if (text) log(text, '', false);
      }
      if (data.omitted > 0)
        log(
          'Диагностические записи объединены/пропущены из-за частоты событий; ввод не задерживался ради журнала.',
          '',
          false
        );
      void broadcast();
    });
    await listen('game-macro-mirror-state', event => {
      if (event.payload?.sessionId !== mirrorSession || event.payload.active !== false) return;
      appendBackgroundJournal('background-mirror-stopped', event.payload);
      ++mirrorEpoch;
      mirrorSession = '';
      mirrorPending = false;
      mirroring = false;
      mirrorKeys = false;
      mirrorMouse = false;
      clearInterval(mirrorTimer);
      const reasons = {
        1: 'Очередь ввода не успевает: повтор остановлен.',
        2: 'Потеря связи с интерфейсом: повтор остановлен.',
        3: 'Игровое окно изменилось: повтор остановлен.',
        4: 'PostMessage не принят: повтор остановлен.',
        7: 'Не принято уведомление активности: повтор остановлен.',
        8: 'Отправка клавиши через SendMessageTimeout не завершилась за 25 мс или вернула ошибку: повтор остановлен. Состояние на части окон неизвестно; не повторяйте действие вслепую.',
        9: 'Не принято восстановление уведомлений активности: повтор остановлен.',
        10: 'Активное окно изменилось при отправке: повтор остановлен.',
        5: 'Клавиша удерживалась более 60 секунд без повтора: режим выключен защитой.',
        6: 'Точка мыши вне игровой области или недоступна: повтор остановлен.',
        11: 'Глобальная инъекция клавиши отклонена: повтор остановлен. Клавиша могла остаться нажатой в активном окне.',
        12: 'Внутренняя ошибка порядка доставки: повтор остановлен.',
        13: 'Глобальный ввод мыши отклонён или указатель переместился: повтор остановлен. Проверьте состояние кнопки мыши в активном окне.'
      };
      const failed = event.payload.failedInput;
      const label = inputLabel(failed?.vk);
      executionState = event.payload.reason ? 'failed' : 'stopped';
      notice =
        (reasons[event.payload.reason] || 'Повтор выключен.') +
        (label
          ? ` Событие: ${label}, ${failed.up ? 'отпускание' : 'нажатие'}, задержка ${Math.max(0, Math.min(60000, Number(failed.ageMs) || 0))} мс.`
          : '');
      log(notice, '', true, true);
    });
    await native('game_macro_mirror', mirrorArgs('stop', ''));
  })());
}
let mirrorConfigKey = '',
  mirrorConfigDirty = false;
function mirrorFingerprint() {
  const c = config();
  return JSON.stringify({
    enabled: c.enabled,
    source: c.mirrorSource,
    keyboardMethod: c.mirrorKeyboardMethod,
    keyboardGlobalInput: c.mirrorKeyboardGlobalInput,
    mouseGlobalInput: c.mirrorMouseGlobalInput,
    keyboardSource: c.mirrorKeyboardSource,
    keyboardTargets: c.mirrorKeyboardTargets,
    keyboardParty: c.mirrorKeyboardTargets !== 'all' ? partyMembers(state, c.partyId).map(char => char.id) : [],
    keyboardLeader: c.leaders[c.partyId],
    activeModifier: c.mirrorActiveModifier,
    twinsModifier: c.mirrorTwinsModifier,
    gateModifier: c.mirrorGateModifier,
    twinsLeader: c.mirrorTwinsModifier ? c.leaders[c.partyId] : null,
    twinsLeaderValid:
      !c.mirrorTwinsModifier || partyMembers(state, c.partyId).some(character => character.id === c.leaders[c.partyId]),
    leader: c.mirrorSource === 'leader' ? c.leaders[c.partyId] : null,
    shortcuts: c.commands
      .map(row => row.hotkey)
      .filter(Boolean)
      .sort()
  });
}
export async function disableKeyboardMirror(preserveModes = false) {
  const sessionId = mirrorSession;
  mirrorSession = '';
  ++mirrorEpoch;
  mirroring = false;
  if (!preserveModes) {
    mirrorKeys = false;
    mirrorMouse = false;
  }
  if (!busy && !preserveModes) {
    executionState = 'stopped';
    notice = 'Повтор выключен.';
  }
  clearInterval(mirrorTimer);
  void broadcast();
  try {
    await native('game_macro_mirror', mirrorArgs('stop', sessionId));
  } catch {
    log('Не удалось подтвердить выключение повтора; защита связи отключит его автоматически.');
  }
}
// Overlay buttons request a state, never an ambiguous toggle from a stale snapshot.
export async function setMirrorEnabled(kind, enabled) {
  if (typeof enabled !== 'boolean' || !['mouse', 'keyboard'].includes(kind)) return;
  if (enabled === (kind === 'mouse' ? mirrorMouse : mirrorKeys)) return;
  await toggleKeyboardMirror(kind);
}
export async function toggleKeyboardMirror(kind = 'keyboard', commandName = '', refreshModes = null) {
  const own = !hasActiveExecution();
  if (own) startExecutionTrace({ id: `repeat-${kind}` });
  traceLog('repeat-mode-request', 'ok', { action: kind });
  try {
    return await applyMirrorToggle(kind, commandName, refreshModes);
  } finally {
    if (own) finishExecutionTrace(executionState === 'failed' ? 'failed' : 'finished');
  }
}
async function applyMirrorToggle(kind = 'keyboard', commandName = '', refreshModes = null) {
  kind = kind === 'mouse' ? 'mouse' : 'keyboard';
  if (mirrorPending) return;
  const turningOff = kind === 'keyboard' ? mirrorKeys : mirrorMouse;
  let desiredKeys = refreshModes ? refreshModes.keys : kind === 'keyboard' ? !mirrorKeys : mirrorKeys;
  const desiredMouse = refreshModes ? refreshModes.mouse : kind === 'mouse' ? !mirrorMouse : mirrorMouse;
  const c = config();
  if (desiredKeys && !c.mirrorKeyboardGlobalInput) {
    if (mirrorKeys) {
      // A saved change can disable the experiment while keyboard repeat is running.
      desiredKeys = false;
    } else {
      notice = 'Экспериментальный глобальный ввод клавиатуры выключен. Включите его в настройках повтора.';
      log(notice, commandName, true);
      void broadcast();
      return;
    }
  }
  if ((busy || paused) && !refreshModes && !turningOff) {
    log('Сначала остановите команду и снимите паузу.');
    return;
  }
  if (!desiredKeys && !desiredMouse) {
    await disableKeyboardMirror();
    return;
  }
  if (mirroring) {
    const transitionEpoch = mirrorEpoch;
    await disableKeyboardMirror(true);
    if (mirrorEpoch !== transitionEpoch + 1) return; // Explicit stop wins over an in-flight refresh.
  }
  if (mirrorKeys || mirrorMouse) {
    mirrorKeys = desiredKeys;
    mirrorMouse = desiredMouse;
  }
  mirrorPending = true;
  notice = '';
  const epoch = ++mirrorEpoch;
  void broadcast();
  try {
    await ensureMirror();
    const rows = (await listMacroWindows()).filter(
      r =>
        r.known &&
        r.charId &&
        r.startedAt &&
        r.hwnd &&
        (r.elevated === false || (r.elevated === true && r.selfElevated === true))
    );
    if (rows.length < 2 || rows.length > 30 || new Set(rows.map(r => r.charId)).size !== rows.length)
      throw new Error('Для повтора нужны 2–30 однозначно распознанных игровых окон. Неизвестные клиенты исключены.');
    if (epoch !== mirrorEpoch) return;
    const sourceRow = c.mirrorSource === 'leader' ? rows.find(row => row.charId === c.leaders[c.partyId]) : null;
    if (c.mirrorSource === 'leader' && !sourceRow && (desiredMouse || c.mirrorKeyboardSource === 'shared'))
      throw new Error('Для повтора только из ПЛ выберите пати, назначьте ПЛ и запустите его распознанное окно.');
    const keyboardSourceMode = c.mirrorKeyboardSource === 'shared' ? c.mirrorSource : c.mirrorKeyboardSource;
    const keyboardSourceRow =
      keyboardSourceMode === 'leader' ? rows.find(row => row.charId === c.leaders[c.partyId]) : null;
    const keyboardLeaderRow = c.partyId ? rows.find(row => row.charId === c.leaders[c.partyId]) : null;
    const keyboardMembers = partyMembers(state, c.partyId);
    if (
      desiredKeys &&
      keyboardSourceMode === 'leader' &&
      (!keyboardSourceRow || !keyboardMembers.some(char => char.id === keyboardSourceRow.charId))
    )
      throw new Error('Для источника клавиатуры ПЛ назначьте ПЛ выбранной пати и запустите его окно.');
    if (desiredKeys && c.mirrorKeyboardTargets !== 'all' && !keyboardMembers.length)
      throw new Error('Для получателей клавиатуры выберите непустую пати.');
    if (
      desiredKeys &&
      ['leader', 'others'].includes(c.mirrorKeyboardTargets) &&
      !keyboardMembers.some(char => char.id === c.leaders[c.partyId])
    )
      throw new Error('Назначьте ПЛ выбранной пати для получателей клавиатуры.');
    const keyboardRows = rows.filter(
      row =>
        c.mirrorKeyboardTargets === 'all' ||
        (keyboardMembers.some(char => char.id === row.charId) &&
          (c.mirrorKeyboardTargets === 'party' ||
            (c.mirrorKeyboardTargets === 'leader'
              ? row.charId === c.leaders[c.partyId]
              : row.charId !== c.leaders[c.partyId])))
    );
    if (
      desiredKeys &&
      (!keyboardRows.length ||
        (keyboardSourceRow && keyboardRows.every(row => row.charId === keyboardSourceRow.charId)))
    )
      throw new Error('Нет получателей клавиатуры кроме источника. Измените источник или получателей.');
    const settingsKey = mirrorFingerprint();
    const id = crypto.randomUUID();
    const twinsLeader =
      desiredMouse && c.mirrorTwinsModifier ? rows.find(row => row.charId === c.leaders[c.partyId]) : null;
    if (
      desiredMouse &&
      c.mirrorTwinsModifier &&
      (!twinsLeader || !partyMembers(state, c.partyId).some(character => character.id === twinsLeader.charId))
    )
      throw new Error('Для ЛКМ только твинам назначьте ПЛ выбранной пати и проверьте его окно.');
    mirrorSession = id;
    const active = await native(
      'game_macro_mirror',
      mirrorArgs('start', id, {
        activeModifier: desiredMouse && c.mirrorActiveModifier ? c.mirrorActiveModifier : null,
        twinsModifier: twinsLeader ? c.mirrorTwinsModifier : null,
        gateModifier: desiredMouse && c.mirrorGateModifier ? c.mirrorGateModifier : null,
        twinsSource: twinsLeader
          ? { pid: twinsLeader.pid, startedAt: twinsLeader.startedAt, hwnd: twinsLeader.hwnd }
          : null,
        mouse: desiredMouse,
        globalMouse: desiredMouse && c.mirrorMouseGlobalInput,
        keyboard: desiredKeys,
        keyboardMethod: c.mirrorKeyboardMethod,
        keyboardLeader: keyboardLeaderRow
          ? { pid: keyboardLeaderRow.pid, startedAt: keyboardLeaderRow.startedAt, hwnd: keyboardLeaderRow.hwnd }
          : null,
        keyboardSource: keyboardSourceRow
          ? { pid: keyboardSourceRow.pid, startedAt: keyboardSourceRow.startedAt, hwnd: keyboardSourceRow.hwnd }
          : null,
        keyboardTargets: desiredKeys
          ? keyboardRows.map(row => ({ pid: row.pid, startedAt: row.startedAt, hwnd: row.hwnd }))
          : null,
        source: sourceRow ? { pid: sourceRow.pid, startedAt: sourceRow.startedAt, hwnd: sourceRow.hwnd } : null,
        targets: rows.map(r => ({ pid: r.pid, startedAt: r.startedAt })),
        shortcuts: [
          'CTRL+ALT+PAUSE',
          ...(c.enabled
            ? c.commands
                .filter(command => commandReady(c, command))
                .map(command => command.hotkey)
                .filter(k => k && !k.includes('WHEEL'))
            : [])
        ]
      })
    );
    if (epoch !== mirrorEpoch) {
      await native('game_macro_mirror', mirrorArgs('stop', id));
      return;
    }
    if (!active) throw new Error('Повтор клавиатуры не включён.');
    mirrorConfigKey = settingsKey;
    executionState = 'running';
    mirroring = true;
    mirrorKeys = desiredKeys;
    mirrorMouse = desiredMouse;
    mirrorTimer = setInterval(async () => {
      if (epoch !== mirrorEpoch) return;
      try {
        if (!(await native('game_macro_mirror', mirrorArgs('heartbeat', id)))) {
          if (epoch === mirrorEpoch) {
            mirroring = false;
            mirrorKeys = false;
            mirrorMouse = false;
            clearInterval(mirrorTimer);
            executionState = 'failed';
            notice = 'Повтор отключён нативной защитой.';
            log(notice);
          }
        }
      } catch {
        if (epoch === mirrorEpoch) await disableKeyboardMirror();
      }
    }, 1000);
    if (desiredMouse && c.mirrorActiveModifier)
      log(
        `Мышь только в активном окне: ${c.mirrorActiveModifier}. Кнопки не копируются при этом жесте; режим повтора остаётся включённым, локальный клик не блокируется.`
      );
    if (desiredMouse && c.mirrorGateModifier)
      log(
        `Повтор мыши только при зажатом модификаторе: ${c.mirrorGateModifier}. Без него кнопки не передаются твинам и остаются в активном окне.`
      );
    if (twinsLeader)
      log(
        `ЛКМ только твинам: ${c.mirrorTwinsModifier} + ЛКМ в окне ПЛ. Исходный ЛКМ блокируется; получателям отправляется без модификаторов. Работа в игре не подтверждена.`
      );
    if (desiredKeys)
      log(
        `Клавиатура: источник ${keyboardSourceRow ? 'ПЛ выбранной пати' : 'любое распознанное окно'}; получатели ${c.mirrorKeyboardTargets}: ${keyboardRows.map(row => state.characters.find(char => char.id === row.charId)?.nick || row.charId).join(', ')}. Исходное окно исключается.`
      );
    if (desiredKeys)
      log(
        `Клавиатурный повтор: эксперимент «глобальный ввод + WM_KEYDOWN». Источник ${keyboardSourceRow ? 'ПЛ выбранной пати' : 'любое распознанное окно'}; получатели ${c.mirrorKeyboardTargets}: ${keyboardRows.map(row => state.characters.find(char => char.id === row.charId)?.nick || row.charId).join(', ')}. При источнике-ПЛ дополнительный SendInput пропускается, чтобы не дублировать физическое нажатие в ПЛ; иначе глобальный ввод может сработать повторно в активном окне. Адресный WM_KEYDOWN идёт только выбранным получателям. При смене фокуса SendInput может попасть в другое приложение. Чат не распознаётся; проверка игры не выполнена.`
      );
    if (desiredMouse && c.mirrorMouseGlobalInput)
      log(
        'Мышь: включён экспериментальный SendInput + оконные сообщения. Глобальный клик действует в активном окне у курсора и может повторить действие/потратить ресурс; при источнике-ПЛ глобальный дубль подавляется. Курсор должен оставаться в точке события. Совместимость с игрой не подтверждена.'
      );
    log(
      `Повтор ВКЛЮЧЁН (клавиатура: ${mirrorKeys ? 'да' : 'нет'}, мышь: ${mirrorMouse ? 'да' : 'нет'}): ${rows.length} проверенных окон, общий источник/мышь: ${sourceRow ? 'ПЛ выбранной пати' : 'любая распознанная игра'}. ${mirrorMouse ? `Кнопки мыши: абсолютные экранные точки${c.mirrorMouseGlobalInput ? ' + экспериментальный глобальный ввод' : ''}.` : 'Мышь не передаётся.'} Ctrl+Alt+Pause — выключить. Обработка сообщений игрой не подтверждена.`,

      commandName
    );
  } catch (error) {
    const message = `Повтор не включён: ${macroErrorText(error)}`;
    executionState = 'failed';
    notice = message;
    log(message, commandName);
    const { toast } = await import('../../core/ui.js');
    toast(message, 'error');
  } finally {
    mirrorPending = false;
    void broadcast();
    if (mirrorConfigDirty) {
      mirrorConfigDirty = false;
      void configure();
    }
  }
}

async function checkpoint(aborted = () => false) {
  while (paused) {
    if (cancelled || aborted()) throw new Error('cancel');
    await new Promise(r => setTimeout(r, 50));
  }
  if (cancelled || aborted()) throw new Error('cancel');
}
async function pointer(row, command, point, checkOnly) {
  if (busy && cancelled) throw new Error('cancel');
  if (command.delivery === 'background' && command.modifiers?.includes('ALT'))
    throw new Error('Alt+клик: выберите обычный режим этого блока. Фоновый режим поддерживает только Ctrl/Shift.');
  const result = await native('game_macro_pointer', {
    target: { pid: row.pid, startedAt: row.startedAt, ...(row.hwnd ? { hwnd: row.hwnd } : {}) },
    timing: inputTiming,
    point: point || null,
    input: {
      x: command.x || 0,
      y: command.y || 0,
      button: command.button || 'left',
      count: command.count || 1,
      background: command.delivery === 'background',
      checkOnly,
      modifiers: command.modifiers || []
    }
  });
  if (!checkOnly)
    log(
      `Отправлена кнопка мыши ${command.button || 'left'} → ${row.nick || row.pid} · ${point ? `точка (${point.x}, ${point.y})` : `экран (${command.x}, ${command.y})`}. Обработка игрой не подтверждена.`
    );
  return result;
}
export async function recorderCursor() {
  return native('game_macro_cursor');
}
async function preflightComposition(plan, c, preview, onlyCharId = '') {
  const actions = compositionActions(plan),
    launched = new Set(),
    changed = new Set(),
    markers = [];
  for (const cmd of actions) validateActivityCommand(cmd, true);
  for (const cmd of actions) {
    await checkpoint();
    if (cmd.action === 'repeat-mode') continue;
    const scoped = scopedConfig(c, cmd),
      party = scoped.partyId;
    if (
      cmd.delivery === 'background' &&
      !backgroundCompatible(cmd) &&
      !['launch', 'click', 'screen', 'layout', 'resize'].includes(cmd.action)
    )
      throw new Error('Действие переключает окна: выберите обычный режим его блока.');
    if (cmd.action === 'launch') {
      if (!state.parties.some(p => p.id === party)) throw new Error('Пати для запуска удалена.');
      launched.add(party);
      changed.add(party);
      continue;
    }
    let points = [];
    if (['click', 'follow'].includes(cmd.action)) {
      points = [
        commandPoint(scoped, cmd, false),
        ...(cmd.pointIds || []).map(pointId => commandPoint(scoped, { ...cmd, pointId }, false))
      ];
      if (cmd.action === 'follow') points.push(commandPoint(scoped, { ...cmd, pointId: cmd.menuPointId }, false));
      if (!cmd.resourceAllowed) throw new Error('Разрешите координатные действия.');
    }
    if (cmd.action === 'screen') {
      if (!cmd.resourceAllowed) throw new Error('Разрешите действия мышью.');
      if (cmd.delivery === 'background' && cmd.modifiers?.includes('ALT'))
        throw new Error('Alt+клик: выберите обычный режим блока.');
    }
    let rows;
    try {
      rows = await commandTargets(cmd, scoped);
    } catch (error) {
      if (!launched.has(party)) throw error;
      log('Окна после запуска будут проверены непосредственно перед действием.');
      continue;
    }
    if (onlyCharId) {
      rows = rows.filter(row => String(row.charId) === String(onlyCharId));
      if (!rows.length) {
        if (['click', 'follow', 'screen'].includes(cmd.action))
          throw new Error('Команда не затрагивает окно выбранного персонажа.');
        continue;
      }
    }
    if (
      cmd.action === 'layout' &&
      !scoped.profiles.some(
        p => p.id === (cmd.profileId || scoped.profileId) && rows.every(r => p.windows.some(w => w.charId === r.charId))
      )
    )
      throw new Error('В профиле нет всех получателей.');
    if (cmd.action === 'resize')
      for (const row of rows)
        await act(row, 'resize-check', { rect: { x: 0, y: 0, width: cmd.width, height: cmd.height } });
    if (['resize', 'layout', 'optimize'].includes(cmd.action)) changed.add(party);
    if (changed.has(party) && ['screen', 'click', 'follow'].includes(cmd.action)) {
      log('Геометрия точки после изменения окон проверяется перед фактическим кликом; предпросмотр не меняет окна.');
      continue;
    }
    if (cmd.action === 'screen') {
      for (const row of rows) await pointer(row, cmd, null, true);
      for (const row of rows)
        markers.push({
          target: previewTarget(row),
          absolute: true,
          x: cmd.x || 0,
          y: cmd.y || 0,
          label: `${row.nick || row.charId} · Экран (${cmd.x || 0}, ${cmd.y || 0})`
        });
    }
    if (cmd.action === 'click') {
      const plan = await pointPlan(scoped, cmd, rows, false);
      for (const { row, point } of plan) {
        await act(row, 'preview', { point });
        markers.push(previewMarker(row, point));
      }
    } else {
      for (const row of rows)
        for (const point of points) {
          await act(row, 'preview', { point });
          markers.push(previewMarker(row, point));
        }
    }
  }
  if (!preview && actions.some(cmd => ['screen', 'click', 'follow'].includes(cmd.action)))
    log('Автоматическая проверка доступных точек выполнена без кликов. Значение игровых кнопок не распознаётся.');
  return markers;
}
export async function previewComposition(id, charId = '') {
  if (busy) throw new Error('Сначала остановите команду.');
  busy = true;
  cancelled = false;
  try {
    const c = config(),
      cmd = c.commands.find(a => a.id === id);
    if (!cmd || cmd.action !== 'composite') throw new Error('Выберите составную команду.');
    const markers = await preflightComposition(compileComposition(cmd, c), c, true, charId);
    if (markers.length) await showPreviewMarkers(markers);
    log('План и доступные получатели проверены без ввода; отложенные проверки геометрии указаны выше.');
    return markers;
  } finally {
    busy = false;
    void broadcast();
  }
}
export async function previewAllPoints(charId) {
  if (busy) throw new Error('Дождитесь окончания команды.');
  const id = String(charId || '');
  if (!id) throw new Error('Выберите персонажа для показа точек.');
  const c = config();
  if (!c.points.length) throw new Error('Нет сохранённых координатных точек.');
  busy = true;
  cancelled = false;
  void broadcast();
  try {
    const rows = await listMacroWindows();
    const row = resolveFocusCharacterRow(state, id, rows);
    const geometry = await act(row, 'client-info');
    if (!geometry) throw new Error(`Не удалось прочитать размер окна «${row.nick || row.charId}».`);
    const compatible = c.points.filter(
      point => point.width === geometry.width && point.height === geometry.height && point.dpi === geometry.dpi
    );
    if (!compatible.length)
      throw new Error(
        `Для окна «${row.nick || row.charId}» (${geometry.width}×${geometry.height}, DPI ${geometry.dpi}) нет сохранённых точек.`
      );
    for (const point of compatible) await act(row, 'preview', { point });
    await showPreviewMarkers(compatible.map(point => previewMarker(row, point)));
    const skipped = c.points.length - compatible.length;
    log(
      `Показаны все точки (${compatible.length}) на экране «${row.nick || row.charId}»: ${compatible.map(point => point.name).join(', ')}.${skipped ? ` Пропущено для другого размера/DPI: ${skipped}.` : ''} Без кликов.`
    );
    return compatible;
  } finally {
    busy = false;
    void broadcast();
  }
}

// The overlay submits a reviewed snapshot, never arbitrary HWNDs or arbitrary character IDs.
const recipientSettingsKey = c =>
  JSON.stringify({ excluded: c.excludedCommandCharacters, leaders: c.leaders, partyId: c.partyId });
const recipientIdentity = row => JSON.stringify([row.charId, row.pid, row.startedAt, row.hwnd]);
export async function overlayRecipientAction(request) {
  if (!['refresh', 'save'].includes(request?.action)) return;
  if (busy) {
    overlayRecipientNotice = 'Дождитесь завершения команды.';
    await broadcast();
    return;
  }
  busy = true;
  overlayRecipientNotice = request.action === 'refresh' ? 'Проверяем окна…' : 'Сохраняем выбор…';
  await broadcast();
  try {
    if (request.action === 'refresh') {
      const rows = selectableRecipients(await listMacroWindows());
      const c = config();
      const choices = leaderChoices(state, c, rows);
      overlayRecipientSession = {
        identities: rows.map(recipientIdentity).sort(),
        settingsKey: recipientSettingsKey(c),
        public: {
          revision: crypto.randomUUID(),
          rows: rows.map(row => ({
            charId: row.charId,
            nick: row.nick || state.characters.find(char => char.id === row.charId)?.nick || 'Персонаж',
            selected: !c.excludedCommandCharacters.includes(row.charId),
            valid: !!(
              row.startedAt &&
              row.hwnd &&
              (row.elevated === false || (row.elevated === true && row.selfElevated === true))
            )
          })),
          ...choices
        }
      };
      overlayRecipientNotice = rows.length
        ? 'Измените отметки и нажмите «Сохранить».'
        : 'Распознанных запущенных персонажей нет.';
    } else {
      const session = overlayRecipientSession;
      if (
        !session ||
        request.revision !== session.public.revision ||
        recipientSettingsKey(config()) !== session.settingsKey
      )
        throw new Error('Выбор изменился. Обновите список и повторите.');
      if (!Array.isArray(request.selected) || request.selected.some(id => typeof id !== 'string'))
        throw new Error('Некорректный выбор персонажей.');
      const chosen = new Set(request.selected);
      const currentRows = selectableRecipients(await listMacroWindows());
      const identities = currentRows.map(recipientIdentity).sort();
      if (JSON.stringify(identities) !== JSON.stringify(session.identities))
        throw new Error('Список окон изменился. Обновите его и повторите.');
      if ([...chosen].some(id => !currentRows.some(row => row.charId === id)))
        throw new Error('Выбранный персонаж отсутствует. Обновите список.');
      const c = config();
      if (recipientSettingsKey(c) !== session.settingsKey) throw new Error('Настройки изменились. Обновите список.');
      const excluded = new Set(c.excludedCommandCharacters);
      for (const row of currentRows) {
        if (chosen.has(row.charId)) excluded.delete(row.charId);
        else excluded.add(row.charId);
      }
      const previous = state.settings.gameMacros;
      const patch = { excludedCommandCharacters: [...excluded] };
      if (request.leader) {
        if (mirroring || mirrorKeys || mirrorMouse || mirrorPending)
          throw new Error('Выключите повтор ввода перед изменением ПЛ.');
        const { partyId, charId } = request.leader;
        if (
          !chosen.has(charId) ||
          !session.public.options.some(option => option.partyId === partyId && option.charId === charId) ||
          !partyMembers(state, partyId).some(char => char.id === charId)
        )
          throw new Error('ПЛ должен быть выбранным запущенным участником существующей пати.');
        const leaderWindow = currentRows.find(row => row.charId === charId);
        if (
          !leaderWindow?.startedAt ||
          !leaderWindow?.hwnd ||
          !(leaderWindow.elevated === false || (leaderWindow.elevated === true && leaderWindow.selfElevated === true))
        )
          throw new Error('Окно ПЛ не прошло проверку. Откройте «Проверить окна».');
        patch.partyId = partyId;
        patch.leaders = { ...c.leaders, [partyId]: charId };
      }
      state.settings.gameMacros = normalizeGameMacros({ ...c, ...patch });
      try {
        await (await import('../../core/storage.js')).persist();
      } catch (error) {
        state.settings.gameMacros = previous;
        throw error;
      }
      overlayRecipientSession = null;
      overlayRecipientNotice = 'Выбор сохранён. Откройте список заново для изменений.';
      window.dispatchEvent(new Event('tf-game-macro-party-selected'));
    }
  } catch (error) {
    overlayRecipientNotice = macroErrorText(error);
    if (request.action === 'refresh') overlayRecipientSession = null;
  } finally {
    busy = false;
    await broadcast();
  }
}

/**
 * Строка оверлейного списка окна из строки {@link listMacroWindows}.
 * `icon` — значок в оверлее: 🪟, если у окна есть класс (значок класса применён),
 * иначе 🖥 (обычный значок игры). `cls` нужен, чтобы при переподключении
 * построить название «Ник — Класс» и значок класса.
 */
function toOverlayWindow(row) {
  return {
    name: row.nick || 'Нераспознанное окно',
    pid: row.pid,
    startedAt: row.startedAt,
    hwnd: row.hwnd,
    known: !!row.known,
    ownershipSource: row.ownershipSource,
    cls: row.cls || '',
    icon: row.cls ? '🪟' : '🖥'
  };
}

// Native bridge accepts requests only from main/overlay. Resolve IDs against current user data.
export async function overlayPartyAction(request) {
  if (request?.action === 'party-assemble') {
    if (!PARTY_ASSEMBLY_ENABLED) return;
    const partyId = String(request.partyId || config().partyId || '');
    if (!partyId) {
      overlayWindowNotice = 'Выберите пати для сборки.';
      await broadcast();
      return;
    }
    if (busy) {
      overlayWindowNotice = 'Сначала завершите текущую команду.';
      await broadcast();
      return;
    }
    overlayWindowNotice = 'Сборка пати запущена…';
    await broadcast();
    const result = await startPartyAssembly(partyId, { source: 'overlay' });
    overlayWindowNotice = result.ok
      ? `Сборка завершена: приглашено ${result.invited ?? 0}.`
      : result.reason || 'Сборка не выполнена.';
    await broadcast();
    return;
  }
  if (!['party-refresh', 'party-launch', 'party-close-all', 'party-redecorate'].includes(request?.action)) return;
  if (busy) {
    overlayWindowNotice = 'Сначала завершите текущую команду.';
    await broadcast();
    return;
  }
  busy = true;
  cancelled = false;
  launchProgress = null;
  overlayWindowNotice = request.action === 'party-redecorate' ? 'Обновляем оформление окон…' : 'Проверка окон…';
  let completionNotice = '';
  void broadcast();
  try {
    if (request.action === 'party-close-all') {
      const { closeAllClients } = await import('../launcher/launch.js');
      const { closeSelectedText } = await import('../launcher/windowList.js');
      const mode = request.closeMode || 'all';
      if (!['all', 'except-leader', 'selected'].includes(mode)) throw new Error('Недопустимый режим закрытия.');
      let report;
      if (mode === 'all') report = await closeAllClients();
      else {
        const current = await listMacroWindows();
        const { selectCloseTargets } = await import('./closeTargets.js');
        const targets = selectCloseTargets(current, request, config(), state);
        if (!targets.length) throw new Error('Нет выбранных актуальных окон. Обновите список.');
        if (cancelled) throw new Error('Остановлено пользователем.');
        report = await native('game_macro_close_targets', {
          targets: targets.map(({ pid, startedAt, hwnd }) => ({ pid, startedAt, hwnd }))
        });
      }
      overlayWindowNotice = closeSelectedText(report);
      const rows = await listMacroWindows();
      overlayWindows = rows.map(toOverlayWindow);
      return;
    }
    if (request.action === 'party-launch') {
      const party = (state.parties || []).find(p => p.id === request.partyId);
      if (!party) throw new Error('Выберите существующую пати.');
      let memberIds;
      if (Array.isArray(request.memberIds)) {
        const ordered = charactersInPartyOrdered(state.characters, party.id);
        const { selected, droppedIds } = selectMembersById(ordered, request.memberIds);
        if (droppedIds.length) {
          log(`Запуск пати «${party.name}»: отброшены неизвестные id (${droppedIds.join(', ')}).`);
        }
        if (!selected.length) throw new Error('Выберите хотя бы одного персонажа.');
        memberIds = selected.map(m => String(m.id));
      }
      overlayWindowNotice = `Запуск пати: ${party.name}…`;
      void broadcast();
      const { launchPartyByName } = await import('../launcher/partyLaunch.js');
      if (cancelled) throw new Error('Остановлено пользователем.');
      const result = await launchPartyByName(party.name, {
        ...(memberIds ? { memberIds } : {}),
        cancelled: () => cancelled,
        onProgress: progress => {
          launchProgress = progress;
          void broadcast();
        }
      });
      if (!result || result.some(r => r.ok === false || r.cancelled))
        throw new Error('Запуск пати не завершён. Проверьте журнал скриптов.');
    }
    if (request.action === 'party-redecorate') {
      const windows = await listMacroWindows();
      const { redecorateRunningWindows, redecorateText } = await import('../launcher/launch.js');
      const report = await redecorateRunningWindows(windows);
      const summary = redecorateText(report);
      completionNotice = report.denied
        ? `Windows не дал доступ к части окон. ${summary || report.details.join('; ')}`
        : summary ||
          (report.details.length
            ? report.details.join('; ')
            : `Оформление проверено: без изменений (${report.ok} окон актуальны).`);
    }
    const rows = await listMacroWindows();
    overlayWindows = rows.map(toOverlayWindow);
    overlayWindowNotice = cancelled
      ? 'Остановлено пользователем.'
      : completionNotice || `Найдено окон: ${rows.length}. Обновите список после входа персонажей.`;
  } catch (error) {
    overlayWindowNotice = macroErrorText(error);
  } finally {
    busy = false;
    await broadcast();
  }
}

export async function diagnoseBackground(charId, key = 'B', activityTest = false) {
  if (busy || mirroring || mirrorPending) throw new Error('Завершите команду и выключите повтор перед диагностикой.');
  busy = true;
  cancelled = false;
  notice = activityTest
    ? 'Через 5 секунд — тест активности и один B. Перейдите в другой клиент; проверяемое окно оставьте неактивным.'
    : 'Диагностика фона без клавиш…';
  void broadcast();
  try {
    if (activityTest) {
      for (let tick = 0; tick < 100; tick++) {
        if (cancelled || paused) throw new Error('cancel');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (cancelled || paused) throw new Error('cancel');
    }
    const rows = await listMacroWindows();
    const row = rows.find(row => row.known && row.charId === charId && row.hwnd && row.startedAt);
    if (!row) throw new Error('Не найдено однозначно распознанное окно выбранного персонажа.');
    if (cancelled) throw new Error('Остановлено пользователем.');
    const report = await native('game_macro_background_probe', {
      target: { pid: row.pid, startedAt: row.startedAt, hwnd: row.hwnd },
      key: activityTest ? 'B' : key,
      ...(activityTest ? { activityTest: true } : {})
    });
    const lines = [
      `${activityTest ? 'Эксперимент активности + B' : 'Диагностика фона без клавиш'} → ${row.nick || row.pid}:`,
      ...backgroundReport(report)
    ];
    for (const line of lines) log(line, '', false);
    notice = cancelled
      ? 'Проверка остановлена.'
      : activityTest
        ? 'Эксперимент завершён. Смотрите отчёт; реакция игры не подтверждена.'
        : 'Диагностика фона завершена. Клавиши не отправлялись.';
    return lines.join('\n');
  } catch (error) {
    notice = macroErrorText(error);
    log(notice, '', false);
    throw new Error(notice, { cause: error });
  } finally {
    busy = false;
    void broadcast();
  }
}

// Receiver operations can never target arbitrary HWNDs. Native owns the handle.
export async function controlReceiver(operation, key = 'B', method = 'post') {
  const sending = operation === 'send';
  if (sending && (busy || paused || mirroring || mirrorPending))
    throw new Error('Завершите команду, снимите паузу и выключите повтор.');
  if (sending) busy = true;
  try {
    return await native('game_macro_receiver', { operation, key, method });
  } finally {
    if (sending) {
      busy = false;
      void broadcast();
    }
  }
}
