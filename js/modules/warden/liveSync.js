// js/modules/warden/liveSync.js
// Живая синхронизация разбора Warden с карточками персонажей.
// Пока идёт запись (и один раз после остановки) читает сводку по записи,
// сопоставляет персонажей по PID запущенного клиента (или точному нику) и
// сохраняет проходки; по отдельной галочке может менять ник на игровой.
// Модуль работает в фоне, даже если страница Warden не открыта.

import { state } from '../../core/state.js';
import { persist } from '../../core/storage.js';
import { launchedOwners, rememberLaunched, renameLaunchedCharacter } from '../launcher/launchedWindows.js';
import { rememberStatsBefore } from '../characters/statsHistory.js';
import { skyFromRealmLevel } from '../characters/skyProgress.js';
import { wardenEnabled, wardenSyncOptions } from './state.js';
import * as warden from './client.js';

const POLL_MS = 2000;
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
const validGameNick = value => {
  const text = String(value || '').trim();
  return !!text && !/^#\d+$/.test(text);
};

let sessionOwners = {};
let cachedSummary = null;
const summaryListeners = new Set();
let pollTimer = null;
let polling = false;
let wasRunning = false;
let lastRecordingName = null;
let applyQueue = Promise.resolve();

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
  for (const character of characters || []) {
    if (!character) continue;
    byId.set(String(character.id), character);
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

async function rerenderCharacters() {
  try {
    const { renderCharacters } = await import('../characters/list.js');
    renderCharacters();
    const { renderParties } = await import('../parties/index.js');
    renderParties();
  } catch {
    /* вне интерфейса (тесты/фон) перерисовка не обязательна */
  }
}

async function applyWardenSummaryInner(summary, options = {}) {
  if (!options.force && !wardenEnabled()) return { changed: false, renamed: 0 };
  mergeOwners();
  const settings = wardenSyncOptions();
  const syncPasses = options.syncPasses ?? settings.syncPasses;
  const syncStats = options.syncStats ?? settings.syncStats;
  const syncSky = options.syncSky ?? settings.syncSky;
  const syncNick = options.syncNick ?? settings.syncNick;
  if (!syncPasses && !syncStats && !syncSky && !syncNick) return { changed: false, renamed: 0 };

  const matched = matchWardenCharacters(summary);
  const now = new Date().toISOString();
  let changed = false;
  const renames = [];

  for (const row of matched) {
    const character = row.appCharacter;
    if (!character) continue;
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
      if (statsChanged) {
        character.stats = next;
        rememberStatsBefore(character, previous, now);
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
      if (nextNick && character.nick !== nextNick) {
        const oldId = String(character.id || '');
        character.nick = nextNick;
        character.updatedAt = now;
        changed = true;
        renames.push({ character, oldId, pid: row.pid != null ? Number(row.pid) : null });
      }
    }
  }

  if (renames.length) {
    try {
      const { syncIdWithNick } = await import('../characters/identity.js');
      for (const item of renames) {
        const res = await syncIdWithNick(item.character);
        if (res.changed) {
          renameLaunchedCharacter(item.oldId, item.character.id);
          if (item.pid && !launchedOwners()[String(item.pid)]) rememberLaunched(item.pid, item.character.id);
          for (const [pid, charId] of Object.entries(sessionOwners)) {
            if (charId === item.oldId) sessionOwners[pid] = item.character.id;
          }
        } else if (res.error) {
          console.warn('[WARDEN] nick sync:', res.error);
        }
      }
    } catch (error) {
      console.warn('[WARDEN] nick sync failed:', error);
    }
  }

  if (changed) {
    try {
      await persist();
      await rerenderCharacters();
    } catch (error) {
      console.warn('[WARDEN] save pass/nick update failed:', error);
    }
  }
  return { changed, renamed: renames.length, rows: matched };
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
    characters: [],
    arena: { matches: [], sessions: 0, note: 'Записей ещё нет.' }
  };
  lastRecordingName = null;
  publishSummary(empty);
  return empty;
}

export function onWardenSummary(fn) {
  summaryListeners.add(fn);
  return () => summaryListeners.delete(fn);
}

function publishSummary(summary) {
  cachedSummary = summary;
  for (const fn of summaryListeners) {
    try {
      fn(summary);
    } catch {
      /* подписчик не должен ломать разбор */
    }
  }
}

function stopPollTimer() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

async function liveTick() {
  if (polling) return;
  if (!wardenEnabled()) {
    stopPollTimer();
    return;
  }
  polling = true;
  try {
    const cap = await warden.wardenCaptureStatus().catch(() => null);
    if (!cap) return;
    if (cap.running) {
      wasRunning = true;
      if (cap.recording) lastRecordingName = cap.recording;
      mergeOwners();
      const summary = await warden.wardenSummary(lastRecordingName).catch(() => null);
      if (summary) {
        publishSummary(summary);
        await applyWardenSummary(summary);
      }
      return;
    }
    if (wasRunning) {
      wasRunning = false;
      mergeOwners();
      const name = lastRecordingName;
      const summary = await warden.wardenSummary(name).catch(() => null);
      lastRecordingName = null;
      if (summary) {
        publishSummary(summary);
        await applyWardenSummary(summary);
      }
    }
    stopPollTimer();
  } finally {
    polling = false;
  }
}

/** Запустить фоновое слежение (пока идёт запись) и один раз применить итог после остановки. */
export function ensureWardenLiveSync() {
  if (!pollTimer) pollTimer = setInterval(() => void liveTick(), POLL_MS);
  void liveTick();
}

/** Явно прочитать и применить сводку (например, сразу после остановки записи). */
export async function syncWardenNow(name = null) {
  mergeOwners();
  const target = name || lastRecordingName || null;
  const summary = await warden.wardenSummary(target).catch(() => null);
  if (!summary) return null;
  publishSummary(summary);
  await applyWardenSummary(summary);
  return summary;
}
