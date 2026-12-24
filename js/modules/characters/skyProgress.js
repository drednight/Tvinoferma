// js/modules/characters/skyProgress.js
// Небо персонажа: уровень 1…100 (10 небес по 10 подуровней) и прогресс
// духовного знания до следующего уровня.
//
// Таблица — первая колонка PLAYER_REALM_CONFIG из elements.data: сколько
// духовного знания нужно набрать на каждом уровне неба; у 100-го (максимум)
// требования нет. Значения совпадают с клиентом 1.7.6/1.8.x.

import { SKIES } from '../../core/constants.js';

export const REALM_LEVEL_MAX = 100;

export const REALM_EXP_TABLE = [
  1073, 1288, 1545, 1854, 2225, 2670, 3204, 3845, 4614, 5075, 5583, 6141, 6755, 7430, 8173, 8991, 9890, 10879, 11967,
  13163, 14480, 15928, 17521, 19273, 21200, 23320, 25652, 28217, 31039, 34143, 37557, 41312, 45444, 49988, 54987, 60486,
  66534, 73188, 80506, 88557, 97413, 107154, 117869, 129656, 142622, 156884, 172573, 189830, 208813, 229694, 252663,
  277930, 305723, 336295, 369925, 406917, 447609, 492370, 541607, 595767, 655344, 720878, 792966, 872263, 959489,
  1055438, 1160982, 1277080, 1404788, 1545267, 1699794, 1869773, 2056750, 2262425, 2488668, 2737534, 3011288, 3312417,
  3643658, 4008024, 4208024, 4408024, 4608024, 4808024, 5008024, 5208024, 5408024, 5608024, 5808024, 6008024, 6208024,
  6408024, 6608024, 6808024, 7008024, 7208024, 7408024, 7608024, 7808024, 0
];

/** Дневной лимит дополнительного духовного знания по небесам (10 небес). */
export const SKY_DAILY_CAPS = [4000, 8000, 12000, 16000, 20000, 30000, 50000, 90000, 110000, 130000];

/**
 * Преобразовать уровень неба Warden (1…100) в название неба и подуровень.
 * @returns {{ name: string, level: number } | null}
 */
export function skyFromRealmLevel(realmLevel) {
  const level = Number(realmLevel);
  if (!Number.isInteger(level) || level < 1 || level > REALM_LEVEL_MAX) return null;
  return {
    name: SKIES[Math.floor((level - 1) / 10)],
    level: ((level - 1) % 10) + 1
  };
}

/**
 * Обратное преобразование: название неба + подуровень → уровень 1…100.
 * @returns {number} 0, если небо/подуровень не заданы или неизвестны.
 */
export function realmLevelFromSky(sky) {
  const index = SKIES.indexOf(String(sky?.name || ''));
  const level = Number(sky?.level);
  if (index < 0 || !Number.isInteger(level) || level < 1 || level > 10) return 0;
  return index * 10 + level;
}

/**
 * Прогресс духовного знания до следующего уровня неба.
 *
 * `exp` может быть `null`/`undefined`, если запись ещё не приносила духовное
 * знание: тогда прогресс считается неизвестным, а не нулевым.
 *
 * @param {{ name?: string|null, level?: number|null } | null | undefined} sky
 * @param {number|null|undefined} exp
 */
export function skyProgress(sky, exp) {
  const realm = realmLevelFromSky(sky);
  if (!realm) return null;
  const required = Math.max(0, Number(REALM_EXP_TABLE[realm - 1]) || 0);
  const rawExp = Number(exp);
  const current =
    exp !== null && exp !== undefined && exp !== '' && Number.isFinite(rawExp) ? Math.max(0, Math.floor(rawExp)) : null;
  if (realm >= REALM_LEVEL_MAX || required <= 0) {
    return { realm, required: 0, current, remaining: 0, percent: 100, max: true, next: null };
  }
  const next = skyFromRealmLevel(realm + 1);
  if (current === null) {
    return { realm, required, current: null, remaining: required, percent: 0, max: false, next };
  }
  const remaining = Math.max(0, required - current);
  const percent = Math.min(100, Math.max(0, (current / required) * 100));
  return { realm, required, current, remaining, percent, max: false, next };
}

/**
 * Дневной прогресс дополнительного духовного знания (вторая шкала в игре).
 * Лимит зависит от текущего неба (10 небес).
 *
 * @param {{ name?: string|null, level?: number|null } | null | undefined} sky
 * @param {number|null|undefined} dailyExp
 */
export function skyDailyProgress(sky, dailyExp) {
  const realm = realmLevelFromSky(sky);
  if (!realm) return null;
  const cap = Number(SKY_DAILY_CAPS[Math.floor((realm - 1) / 10)]) || 0;
  if (cap <= 0) return null;
  const raw = Number(dailyExp);
  const current =
    dailyExp !== null && dailyExp !== undefined && dailyExp !== '' && Number.isFinite(raw)
      ? Math.max(0, Math.floor(raw))
      : null;
  if (current === null) {
    return { cap, current: null, remaining: cap, percent: 0 };
  }
  return {
    cap,
    current,
    remaining: Math.max(0, cap - current),
    percent: Math.min(100, Math.max(0, (current / cap) * 100))
  };
}
