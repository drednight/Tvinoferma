// js/modules/warden/liveSync.js
// Живая синхронизация разбора Warden с карточками персонажей.
// Пока идёт запись (и один раз после остановки) читает сводку по записи,
// сопоставляет персонажей по PID запущенного клиента (или точному нику) и
// сохраняет проходки; по отдельной галочке может менять ник на игровой.
// Модуль работает в фоне, даже если страница Warden не открыта.

import { state, normalizeGameCharacterId } from '../../core/state.js';
import { persist } from '../../core/storage.js';
import { mskDate } from '../../core/msk.js';
import { applyGameMoney } from '../../core/gameMoney.js';
import { buildGameTeam } from '../../core/gameTeam.js';
import { mailStateKey, normalizeMailState } from '../characters/mail.js';
import { launchedOwners, rememberLaunched, renameLaunchedCharacter } from '../launcher/launchedWindows.js';
import { hasStatsSnapshotOnDay, meaningfulStatsChange, rememberStatsBefore } from '../characters/statsHistory.js';
import { skyFromRealmLevel } from '../characters/skyProgress.js';
import { wardenEnabled, wardenSyncOptions } from './state.js';
import * as warden from './client.js';

// Сводка читается не слишком часто: полный разбор растёт вместе с записью.
// Интервал сам увеличивается, если очередной разбор занял заметное время.
const POLL_MS = 10_000;
const POLL_MAX_MS = 60_000;
const STAT_LIMIT = 1_000_000_000;
const STAT_KEYS = [
  'endurance',
  'intelligence',
  'strength',
  'agility',
  'hp',
  'mp',
  'levelBonus',
  'physAttack',
  'physDefense',
  'magAttack',
  'critChance',
  'evasion',
  'accuracy',
  'pa',
  'pz',
  'morale',
  'physPenetration',
  'magPenetration',
  'pvePa',
  'pvePz'
];

function mergeStatValues(current, raw) {
  const previous = { ...(current || {}) };
  const next = { ...previous };
  let changed = false;
  for (const key of STAT_KEYS) {
    const value = raw?.[key];
    if (value == null || value === '') continue;
    const n = Number(value);
    if (!Number.isFinite(n)) continue;
    const clamped = Math.max(0, Math.min(STAT_LIMIT, Math.trunc(n)));
    if (Number(next[key] ?? 0) !== clamped) {
      next[key] = clamped;
      changed = true;
    }
  }
  return { previous, next, changed };
}
const normNick = value =>
  String(value || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase('ru-RU');
const gameIdKey = value => normalizeGameCharacterId(value) ?? '';
const validGameNick = value => {
  const text = String(value || '').trim();
  return !!text && !/^#\d+$/.test(text);
};

let sessionOwners = {};
let cachedSummary = null;
const summaryListeners = new Set();
// Предложения сменить ник: Warden не переименовывает карточку сам, если включена
// смена ника. Выбор делает пользователь на странице Warden (одна запись на карточку).
const pendingNickChoices = new Map();
// Отказ запоминаем для пары «ник карточки → ник из игры», чтобы не спрашивать снова.
const declinedNickChoices = new Map();
let pollTimer = null;
let polling = false;
let wasRunning = false;
let lastRecordingName = null;
let lastSummaryAt = 0;
let lastWorkMs = 0;
let lastDiagnostics = {
  at: 0,
  workMs: 0,
  pollMs: POLL_MS,
  scanMs: null,
  rows: 0,
  recording: null
};
let applyQueue = Promise.resolve();

/** Диагностика фонового опроса Warden (для консоли и отладки нагрузки). */
export function wardenLiveDiagnostics() {
  return { ...lastDiagnostics };
}

function mergeOwners() {
  sessionOwners = { ...sessionOwners, ...launchedOwners() };
}

function allCharacters() {
  return [...(state.characters || []), ...(state.archivedCharacters || [])];
}

function currentOwners() {
  return { ...sessionOwners, ...launchedOwners() };
}

/**
 * Сопоставить строки сводки Warden с персонажами Твинофермы.
 * PID — основной признак (его помнит память запусков), точный ник — запасной.
 * @param {any} summary ответ `warden_summary`
 * @param {any[]} [characters]
 * @param {Record<string, string>} [owners]
 */
export function matchWardenCharacters(summary, characters = allCharacters(), owners = currentOwners()) {
  const rows = Array.isArray(summary?.characters) ? summary.characters : [];
  const byId = new Map();
  const nickCount = new Map();
  const byNick = new Map();
  const gameCount = new Map();
  const byGame = new Map();
  for (const character of characters || []) {
    if (!character) continue;
    byId.set(String(character.id), character);
    const gameKey = gameIdKey(character.gameCharacterId);
    if (gameKey) {
      gameCount.set(gameKey, (gameCount.get(gameKey) || 0) + 1);
      byGame.set(gameKey, character);
    }
    const key = normNick(character.nick);
    if (!key) continue;
    nickCount.set(key, (nickCount.get(key) || 0) + 1);
    byNick.set(key, character);
  }
  return rows.filter(Boolean).map(row => {
    let appCharacter = null;
    let matchedBy = '';
    const pid = row.pid != null ? String(row.pid) : '';
    if (pid && owners?.[pid]) {
      appCharacter = byId.get(String(owners[pid])) || null;
      if (appCharacter) matchedBy = 'pid';
    }
    const gameKey = gameIdKey(row.character_id);
    if (!appCharacter && gameKey && gameCount.get(gameKey) === 1) {
      appCharacter = byGame.get(gameKey) || null;
      if (appCharacter) matchedBy = 'game';
    }
    if (!appCharacter && validGameNick(row.character)) {
      const key = normNick(row.character);
      if (nickCount.get(key) === 1) {
        appCharacter = byNick.get(key) || null;
        if (appCharacter) matchedBy = 'nick';
      }
    }
    return {
      ...row,
      appCharacter,
      appCharacterId: appCharacter?.id || null,
      appNick: appCharacter?.nick || null,
      matchedBy
    };
  });
}

/**
 * Реальные игровые ники из последней сводки Warden.
 * byChar — по id карточки, byPid — по PID окна игры. Нужны, когда карточка или
 * заголовок окна подписаны не тем ником, который реально у персонажа в игре.
 */
export function wardenGameNicknames(summary = cachedSummary) {
  const byChar = new Map();
  const byPid = new Map();
  const rows = Array.isArray(summary?.characters) ? summary.characters : [];
  if (!rows.length) return { byChar, byPid };
  const owners = currentOwners();
  const byGameId = new Map();
  for (const character of allCharacters()) {
    if (!character) continue;
    const key = gameIdKey(character.gameCharacterId);
    if (key && !byGameId.has(key)) byGameId.set(key, String(character.id));
  }
  for (const row of rows) {
    const nick = String(row?.character ?? '').trim();
    if (!validGameNick(nick)) continue;
    if (row.pid != null) {
      const pid = String(row.pid);
      byPid.set(pid, nick);
      const ownerId = owners[pid];
      if (ownerId) byChar.set(String(ownerId), nick);
    }
    const key = gameIdKey(row.character_id);
    const charId = key ? byGameId.get(key) : '';
    if (charId) byChar.set(charId, nick);
  }
  return { byChar, byPid };
}

async function rerenderCharacters() {
  try {
    if (typeof document === 'undefined') return;
    // Перерисовываем только видимую вкладку: скрытые разделы отрисуются при переходе
    // в них, поэтому не тратим CPU на невидимый DOM.
    const section = document.querySelector('.page.active')?.dataset?.section;
    if (section === 'characters') {
      const [{ renderCharacters }, { withPreservedScroll }] = await Promise.all([
        import('../characters/list.js'),
        import('../../core/scrollPreservation.js')
      ]);
      withPreservedScroll(renderCharacters, { scope: document.body, key: 'characters', focus: false });
    } else if (section === 'parties') {
      const { renderParties } = await import('../parties/index.js');
      renderParties();
    }
  } catch {
    /* вне интерфейса (тесты/фон) перерисовка не обязательна */
  }
}

/** Текущие предложения Warden по нику (копии, чтобы интерфейс не менял внутреннюю карту). */
export function wardenNickChoices() {
  const alive = new Map(
    allCharacters()
      .filter(Boolean)
      .map(c => [String(c.id), c])
  );
  for (const [id, choice] of pendingNickChoices) {
    const character = alive.get(id);
    if (!character || character.nick !== choice.oldNick) pendingNickChoices.delete(id);
  }
  return [...pendingNickChoices.values()].map(choice => ({ ...choice }));
}

/** Сбросить предложения и отказы Warden по нику (например, при выключении опции). */
export function clearWardenNickChoices() {
  pendingNickChoices.clear();
  declinedNickChoices.clear();
}

/**
 * Применить выбор пользователя по предложенному нику.
 * @param {string} characterId id карточки, для которой показано предложение
 * @param {boolean} accept true — поменять ник, false — оставить как есть
 */
export async function resolveWardenNickChoice(characterId, accept) {
  const id = String(characterId || '');
  const choice = pendingNickChoices.get(id);
  if (!choice) return { changed: false, error: 'missing' };
  const character = allCharacters().find(c => c && String(c.id) === id);
  if (!character || character.nick !== choice.oldNick) {
    pendingNickChoices.delete(id);
    return { changed: false, error: 'stale' };
  }
  if (!accept) {
    pendingNickChoices.delete(id);
    declinedNickChoices.set(id, `${choice.oldNick}\u0000${choice.nextNick}`);
    return { changed: false, declined: true };
  }
  if (!validGameNick(choice.nextNick)) {
    pendingNickChoices.delete(id);
    return { changed: false, error: 'invalid_nick' };
  }
  const oldId = String(character.id);
  character.nick = choice.nextNick;
  character.updatedAt = new Date().toISOString();
  let renameResult = { changed: false };
  try {
    const { syncIdWithNick } = await import('../characters/identity.js');
    renameResult = await syncIdWithNick(character);
    if (renameResult.error) console.warn('[WARDEN] nick sync:', renameResult.error);
  } catch (error) {
    console.warn('[WARDEN] nick sync failed:', error);
  }
  if (renameResult.changed) {
    renameLaunchedCharacter(oldId, character.id);
    if (choice.pid && !launchedOwners()[String(choice.pid)]) rememberLaunched(choice.pid, character.id);
    for (const [pid, charId] of Object.entries(sessionOwners)) {
      if (charId === oldId) sessionOwners[pid] = character.id;
    }
  }
  pendingNickChoices.delete(id);
  pendingNickChoices.delete(String(character.id));
  declinedNickChoices.delete(oldId);
  declinedNickChoices.delete(String(character.id));
  try {
    await persist();
    await rerenderCharacters();
  } catch (error) {
    console.warn('[WARDEN] save nick update failed:', error);
  }
  return { changed: true, id: character.id, nick: character.nick, renamedId: renameResult.changed === true };
}

async function applyWardenSummaryInner(summary, options = {}) {
  if (!options.force && !wardenEnabled()) return { changed: false, renamed: 0 };
  mergeOwners();
  const settings = wardenSyncOptions();
  const syncPasses = options.syncPasses ?? settings.syncPasses;
  const syncStats = options.syncStats ?? settings.syncStats;
  const syncSky = options.syncSky ?? settings.syncSky;
  const syncNick = options.syncNick ?? settings.syncNick;

  const matched = matchWardenCharacters(summary);
  const now = new Date().toISOString();
  const today = mskDate(now);
  let changed = false;
  if (!syncNick) pendingNickChoices.clear();

  for (const row of matched) {
    const character = row.appCharacter;
    if (!character) continue;
    const gameId = normalizeGameCharacterId(row.character_id);
    if (gameId != null && normalizeGameCharacterId(character.gameCharacterId) !== gameId) {
      character.gameCharacterId = gameId;
      character.updatedAt = now;
      changed = true;
    }
    // Золото (юани) и серебро из инвентаря по записи Warden; история пишется в карточку.
    if (row.gold != null && row.silver != null) {
      const money = applyGameMoney(
        character,
        { gold: Number(row.gold), silver: Number(row.silver) },
        { now, note: 'Warden: инвентарь' }
      );
      if (money.changed) {
        character.updatedAt = now;
        changed = true;
      }
    }
    // Живой состав группы/рейда из Warden (команда 639): храним последний подтверждённый состав.
    if (row.team && typeof row.team === 'object') {
      const nextTeam = buildGameTeam(row.team, allCharacters(), now);
      if (nextTeam) {
        const prev = character.gameTeam;
        const signature = team =>
          JSON.stringify({
            leaderId: team?.leaderId ?? null,
            members: (team?.members || []).map(member => [
              member.id,
              member.order,
              member.nick || '',
              member.appCharacterId || null
            ])
          });
        if (signature(prev) !== signature(nextTeam)) {
          character.gameTeam = nextTeam;
          character.updatedAt = now;
          changed = true;
        }
      }
    }
    // Почта: обновляем всегда (независимо от галочек проходок/характеристик),
    // пока Warden включён; сводка перечитывается по мере роста записи.
    if (row.mail && typeof row.mail === 'object') {
      const nextMail = normalizeMailState(row.mail);
      if (nextMail && mailStateKey(character.mail) !== mailStateKey(nextMail)) {
        character.mail = nextMail;
        character.updatedAt = now;
        changed = true;
      }
    }
    if (syncPasses && row.has_inventory && row.weapon != null && row.relic != null && row.armor != null) {
      const next = {
        weapon: Math.max(0, Math.trunc(Number(row.weapon) || 0)),
        armor: Math.max(0, Math.trunc(Number(row.armor) || 0)),
        relic: Math.max(0, Math.trunc(Number(row.relic) || 0))
      };
      const prev = character.dungeonPasses || {};
      if (
        Number(prev.weapon) !== next.weapon ||
        Number(prev.armor) !== next.armor ||
        Number(prev.relic) !== next.relic
      ) {
        character.dungeonPasses = next;
        character.updatedAt = now;
        changed = true;
      }
    }
    if (syncStats && row.stats && typeof row.stats === 'object') {
      const { previous, next, changed: statsChanged } = mergeStatValues(character.stats, row.stats);
      // Записанные Warden характеристики меняются не чаще одного раза в московские сутки.
      // Дневной вариант сравнения добавляется только при заметном изменении и не дублируется.
      if (statsChanged && character.wardenStatsDay !== today) {
        character.stats = next;
        character.wardenStatsDay = today;
        if (meaningfulStatsChange(previous, next) && !hasStatsSnapshotOnDay(character, today)) {
          rememberStatsBefore(character, previous, now);
        }
        character.updatedAt = now;
        changed = true;
      }
      const level = Number(row.stats.level);
      if (Number.isFinite(level) && Math.trunc(level) > 0 && Number(character.level) !== Math.trunc(level)) {
        character.level = Math.trunc(level);
        character.updatedAt = now;
        changed = true;
      }
    }
    if (syncStats && row.stats_sets && typeof row.stats_sets === 'object') {
      const previousSets = character.statsSets || {};
      const nextSets = { ...previousSets };
      let setsChanged = false;
      for (const key of ['pa', 'pz']) {
        const source = row.stats_sets[key];
        if (!source || typeof source !== 'object') continue;
        const merged = mergeStatValues(previousSets[key], source);
        if (merged.changed) {
          nextSets[key] = merged.next;
          setsChanged = true;
        }
      }
      if (setsChanged) {
        character.statsSets = nextSets;
        character.updatedAt = now;
        changed = true;
      }
    }
    if (syncSky && row.realm && typeof row.realm === 'object') {
      let skyChanged = false;
      const realmLevel = Math.trunc(Number(row.realm.level));
      if (Number.isFinite(realmLevel) && realmLevel >= 1 && realmLevel <= 100) {
        const mapped = skyFromRealmLevel(realmLevel);
        if (mapped && (character.sky?.name !== mapped.name || Number(character.sky?.level) !== mapped.level)) {
          character.sky = { name: mapped.name, level: mapped.level };
          skyChanged = true;
          changed = true;
        }
      }
      const rawExp = row.realm.exp;
      const hasExp = rawExp !== null && rawExp !== undefined && rawExp !== '' && Number.isFinite(Number(rawExp));
      if (hasExp) {
        const exp = Math.max(0, Math.trunc(Number(rawExp)));
        if (character.skyExp !== exp) {
          character.skyExp = exp;
          changed = true;
        }
      } else if (skyChanged && character.skyExp != null) {
        character.skyExp = null;
        changed = true;
      }
      const rawDaily = row.realm.receiveExp;
      const hasDaily =
        rawDaily !== null && rawDaily !== undefined && rawDaily !== '' && Number.isFinite(Number(rawDaily));
      if (hasDaily) {
        const daily = Math.max(0, Math.trunc(Number(rawDaily)));
        if (character.skyDailyExp !== daily) {
          character.skyDailyExp = daily;
          changed = true;
        }
      } else if (skyChanged && character.skyDailyExp != null) {
        character.skyDailyExp = null;
        changed = true;
      }
      if (skyChanged || hasExp || hasDaily) character.updatedAt = now;
    }
    if (syncNick && validGameNick(row.character)) {
      const nextNick = String(row.character).trim();
      const id = String(character.id || '');
      if (nextNick && character.nick !== nextNick) {
        const oldNick = character.nick;
        const declinedKey = `${oldNick}\u0000${nextNick}`;
        if (declinedNickChoices.get(id) === declinedKey) {
          pendingNickChoices.delete(id);
        } else {
          pendingNickChoices.set(id, {
            characterId: id,
            oldNick,
            nextNick,
            pid: row.pid != null && Number.isFinite(Number(row.pid)) ? Number(row.pid) : null,
            matchedBy: row.matchedBy || '',
            seenAt: now
          });
        }
      } else if (nextNick === character.nick) {
        pendingNickChoices.delete(id);
      }
    }
  }

  const alive = new Map(
    allCharacters()
      .filter(Boolean)
      .map(c => [String(c.id), c])
  );
  for (const [id, choice] of pendingNickChoices) {
    const character = alive.get(id);
    if (!character || character.nick !== choice.oldNick) pendingNickChoices.delete(id);
  }

  if (changed) {
    try {
      await persist();
      await rerenderCharacters();
    } catch (error) {
      console.warn('[WARDEN] save pass/stats update failed:', error);
    }
  }
  return {
    changed,
    renamed: 0,
    nickChoices: pendingNickChoices.size,
    rows: matched
  };
}

/** Применить сводку к персонажам (вызовы выполняются по очереди). */
export function applyWardenSummary(summary, options = {}) {
  if (!summary) return Promise.resolve({ changed: false, renamed: 0 });
  const job = applyQueue.catch(() => {}).then(() => applyWardenSummaryInner(summary, options));
  applyQueue = job.catch(() => {});
  return job;
}

export function wardenSummaryCache() {
  return cachedSummary;
}

/** Очистить показанную сводку до новой записи (сама страница вызывает и сброс в Rust). */
export function clearWardenSummary() {
  const empty = {
    ok: true,
    recording: null,
    characters: []
  };
  lastRecordingName = null;
  lastSummaryAt = 0;
  clearWardenNickChoices();
  publishSummary(empty);
  return empty;
}

/**
 * Лёгкая сводка с составом группы лидера: читается только хвост его потока.
 * Остальные строки (ники/игровые ID) берутся из последней полной сводки.
 */
export async function fetchWardenTeamSummary(pid) {
  const num = Number(pid);
  if (!Number.isFinite(num) || num <= 0) return null;
  const live = await warden.wardenLiveTeam(num).catch(() => null);
  if (!live?.ok || live.known !== true) return null;
  const cached = cachedSummary;
  const rows = Array.isArray(cached?.characters) ? cached.characters.map(row => ({ ...row })) : [];
  if (live.team && Array.isArray(live.team.members)) {
    const at = rows.findIndex(row => row?.pid != null && String(row.pid) === String(num));
    const previous = at >= 0 ? rows[at] : { character_id: null, character: '', pid: num };
    const next = { ...previous, pid: num, team: live.team };
    if (at >= 0) rows[at] = next;
    else rows.push(next);
  }
  return {
    ...(cached || {}),
    ok: true,
    recording: live.recording ?? cached?.recording ?? null,
    characters: rows
  };
}

export function onWardenSummary(fn) {
  summaryListeners.add(fn);
  return () => summaryListeners.delete(fn);
}

function publishSummary(summary) {
  cachedSummary = summary;
  lastSummaryAt = Date.now();
  for (const fn of summaryListeners) {
    try {
      fn(summary);
    } catch {
      /* подписчик не должен ломать разбор */
    }
  }
}

function stopPollTimer() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
}

function schedulePoll(delay) {
  stopPollTimer();
  pollTimer = setTimeout(() => {
    pollTimer = null;
    void pollOnce();
  }, delay);
}

function adaptiveDelay() {
  // Если разбор занял 200 мс — опрашиваем раз в 10 с; 3 с — раз в 30 с; максимум 60 с.
  return Math.min(POLL_MAX_MS, Math.max(POLL_MS, Math.round(lastWorkMs * 10)));
}

async function pollOnce() {
  if (polling) return;
  if (!wardenEnabled()) {
    stopPollTimer();
    return;
  }
  const started = performance.now();
  let keep = true;
  try {
    keep = await liveTick();
  } catch (error) {
    console.warn('[WARDEN] live sync tick failed:', error);
  }
  lastWorkMs = performance.now() - started;
  const delay = adaptiveDelay();
  lastDiagnostics = { ...lastDiagnostics, at: Date.now(), workMs: lastWorkMs, pollMs: delay };
  if (lastWorkMs > 1500) console.debug('[WARDEN] live diagnostics', wardenLiveDiagnostics());
  if (keep && wardenEnabled() && !pollTimer) schedulePoll(delay);
}

async function liveTick() {
  if (polling) return false;
  if (!wardenEnabled()) {
    stopPollTimer();
    return false;
  }
  polling = true;
  try {
    const cap = await warden.wardenCaptureStatus().catch(() => null);
    if (!cap) return true;
    if (cap.running) {
      wasRunning = true;
      if (cap.recording) lastRecordingName = cap.recording;
      mergeOwners();
      const summary = await warden.wardenSummary(lastRecordingName).catch(() => null);
      if (summary) {
        lastDiagnostics.scanMs =
          summary.scanMs != null && Number.isFinite(Number(summary.scanMs)) ? Number(summary.scanMs) : null;
        lastDiagnostics.rows = Array.isArray(summary.characters) ? summary.characters.length : 0;
        lastDiagnostics.recording = summary.recording ?? cap.recording ?? null;
        await applyWardenSummary(summary);
        publishSummary(summary);
      }
      return true;
    }
    if (wasRunning) {
      wasRunning = false;
      mergeOwners();
      const name = lastRecordingName;
      const summary = await warden.wardenSummary(name).catch(() => null);
      lastRecordingName = null;
      if (summary) {
        await applyWardenSummary(summary);
        publishSummary(summary);
      }
    }
    stopPollTimer();
    return false;
  } finally {
    polling = false;
  }
}

/** Запустить фоновое слежение (пока идёт запись) и один раз применить итог после остановки. */
export function ensureWardenLiveSync() {
  if (!wardenEnabled()) return;
  if (pollTimer || polling) return;
  void pollOnce();
}

/**
 * Явно прочитать и применить сводку (например, сразу после остановки записи).
 * maxAgeMs позволяет переиспользовать недавно полученную сводку без нового полного разбора.
 */
export async function syncWardenNow(name = null, { maxAgeMs = 0 } = {}) {
  mergeOwners();
  const target = name || lastRecordingName || null;
  if (maxAgeMs > 0 && cachedSummary && lastSummaryAt && Date.now() - lastSummaryAt <= maxAgeMs) {
    const cachedName = cachedSummary.recording ?? null;
    if (!target || !cachedName || String(cachedName) === String(target)) return cachedSummary;
  }
  const summary = await warden.wardenSummary(target).catch(() => null);
  if (!summary) return null;
  await applyWardenSummary(summary);
  publishSummary(summary);
  return summary;
}
