// js/modules/characters/statsHistory.js
// История характеристик персонажа: какие значения были до последнего изменения.
//
// Зачем: характеристики набираются месяцами, а по одному текущему числу не видно, что
// именно выросло — приходилось держать в голове. Здесь хранится снимок значений *до*
// изменения, поэтому рядом с текущим числом можно показать и разницу («было 96 467,
// стало 96 587»), и дату, когда это было.
//
// Хранится у персонажа (`statsHistory`), а не в общем месте: история относится к нему.
// Снимков немного — 10 последних: за это время уже видно и рост, и просадку, а файл
// не растёт от каждого сохранения формы.

import { mskDate } from '../../core/msk.js';

/** Сколько последних снимков держим. */
export const STATS_HISTORY_LIMIT = 10;

/** Значение как число: в state.json числа могут прийти строками. */
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Все ли характеристики совпадают — чтобы не писать снимок «без изменений». */
function sameStats(a, b) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const key of keys) {
    if (num(a?.[key]) !== num(b?.[key])) return false;
  }
  return true;
}

/** Снимки приведены к виду `{ at, stats }` — старые и битые записи не ломают показ. */
export function statsHistory(char) {
  const list = char?.statsHistory;
  if (!Array.isArray(list)) return [];
  return list
    .filter(entry => entry && typeof entry.stats === 'object' && entry.stats !== null)
    .map(entry => ({
      at: entry.at || null,
      stats: Object.fromEntries(Object.entries(entry.stats).map(([key, value]) => [key, num(value)]))
    }));
}

/**
 * Есть ли в истории снимок за указанный московский день (`ГГГГ-ММ-ДД`).
 * Нужен, чтобы Warden не добавлял второй вариант того же дня для сравнения.
 */
export function hasStatsSnapshotOnDay(char, day) {
  if (!day) return false;
  return statsHistory(char).some(entry => entry.at && mskDate(entry.at) === day);
}

/**
 * Заметное ли изменение характеристик: для дневного варианта сравнения Warden
 * незначительными считаются колебания не больше 2% и не больше одной единицы.
 */
export function meaningfulStatsChange(before, after) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const key of keys) {
    const from = num(before?.[key]);
    const to = num(after?.[key]);
    const delta = Math.abs(to - from);
    if (!delta) continue;
    const scale = Math.max(Math.abs(from), Math.abs(to));
    if (delta > Math.max(1, scale / 50)) return true;
  }
  return false;
}

/**
 * Запомнить состояние «до изменения».
 *
 * Вызывается после того, как у персонажа уже записаны новые характеристики, а
 * `previousStats` — те значения, которые были до этого. Если ничего не поменялось,
 * снимок не добавляется: иначе история забивалась бы одинаковыми записями.
 *
 * @param {object} char персонаж, у которого уже стоят новые `stats`
 * @param {object} previousStats значения, которые были до изменения
 * @param {string} [at] дата изменения (для тестов — задаётся явно)
 * @returns {object} тот же персонаж
 */
/** Приведение набора к числам: в state.json значения могут прийти строками. */
function numStats(input) {
  return Object.fromEntries(Object.entries(input || {}).map(([key, value]) => [key, num(value)]));
}

export function rememberStatsBefore(char, previousStats, at = new Date().toISOString()) {
  if (!char) return char;
  const before = numStats(previousStats);
  if (sameStats(before, char.stats)) return char;
  const list = statsHistory(char).slice(0, STATS_HISTORY_LIMIT - 1);
  // Кладём именно прежние значения: по ним и считается разница «было → стало»
  char.statsHistory = [{ at, stats: before }, ...list];
  return char;
}

/**
 * Прошлое значение характеристики: самое свежее из сохранённых снимков.
 *
 * Снимки могут перескакивать через характеристику (например, меняли только здоровье),
 * поэтому берём не первый снимок, а первый, где значение отличается от текущего.
 *
 * @returns {{ value: number, at: string|null } | null} `null` — истории по стату нет
 */
export function previousStat(char, key) {
  const current = num(char?.stats?.[key]);
  for (const entry of statsHistory(char)) {
    if (entry.stats[key] === undefined) continue;
    if (num(entry.stats[key]) === current) continue;
    return { value: num(entry.stats[key]), at: entry.at };
  }
  return null;
}

/**
 * Снимок истории по номеру: 0 — самый свежий, дальше старые.
 *
 * @returns {{ at: string|null, stats: Record<string, number> } | null}
 */
export function statsSnapshot(char, index = 0) {
  const list = statsHistory(char);
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= list.length) return null;
  return list[i];
}

/**
 * Разница показателя с выбранным снимком истории (например, «с 1 октября»).
 * В отличие от `statChange`, берёт именно указанный снимок, а не ближайший,
 * где значение отличается.
 *
 * @returns {{ current: number, previous: number, delta: number, at: string|null } | null}
 */
export function statChangeAt(char, key, index = 0) {
  const snapshot = statsSnapshot(char, index);
  if (!snapshot || snapshot.stats[key] === undefined) return null;
  const current = num(char?.stats?.[key]);
  const previous = num(snapshot.stats[key]);
  return { current, previous, delta: current - previous, at: snapshot.at };
}

/**
 * Сравнение текущих характеристик с выбранным снимком истории.
 * Возвращает только изменившиеся показатели и дату снимка.
 *
 * @returns {{ at: string|null, changes: Array<{ key: string, from: number, to: number, delta: number }> } | null}
 */
export function statsComparison(char, index = 0) {
  const snapshot = statsSnapshot(char, index);
  if (!snapshot) return null;
  return { at: snapshot.at, changes: statsDiff(snapshot.stats, char?.stats || {}) };
}

/**
 * Разница между текущим и прошлым значением.
 *
 * @returns {{ current: number, previous: number, delta: number, at: string|null } | null}
 *   `null` — истории нет или значение не менялось: показывать нечего
 */
export function statChange(char, key) {
  const previous = previousStat(char, key);
  if (!previous) return null;
  const current = num(char?.stats?.[key]);
  return { current, previous: previous.value, delta: current - previous.value, at: previous.at };
}

/**
 * Что изменилось между двумя наборами — для списка «последние изменения».
 *
 * Характеристика, которой нет в одном из наборов, пропускается: её отсутствие значит
 * «не знаем», а не «стала нулём» (в тестах и при импорте наборы бывают неполными).
 *
 * @returns {Array<{ key: string, from: number, to: number, delta: number }>}
 */
export function statsDiff(before, after) {
  const out = [];
  for (const key of Object.keys(before || {})) {
    if (!(key in (after || {}))) continue;
    const from = num(before[key]);
    const to = num(after[key]);
    if (from === to) continue;
    out.push({ key, from, to, delta: to - from });
  }
  return out;
}

/**
 * Последние изменения по датам: для панели «История характеристик».
 * @returns {Array<{ at: string|null, changes: Array<{ key: string, from: number, to: number, delta: number }> }>}
 */
export function statsChangeLog(char, limit = 6) {
  const entries = statsHistory(char);
  const log = [];
  let current = char?.stats || {};
  for (const entry of entries) {
    const changes = statsDiff(entry.stats, current);
    if (changes.length) log.push({ at: entry.at, changes });
    current = entry.stats;
    if (log.length >= limit) break;
  }
  return log;
}
