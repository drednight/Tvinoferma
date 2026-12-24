import { beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeCharacter } from '../js/core/state/character.js';
import {
  REALM_EXP_TABLE,
  REALM_LEVEL_MAX,
  SKY_DAILY_CAPS,
  skyDailyProgress,
  skyFromRealmLevel,
  realmLevelFromSky,
  skyProgress
} from '../js/modules/characters/skyProgress.js';

describe('небо и прогресс духовного знания', () => {
  it('уровень неба 1…100 переводится в название неба и подуровень', () => {
    expect(skyFromRealmLevel(1)).toEqual({ name: 'Тайное небо', level: 1 });
    expect(skyFromRealmLevel(10)).toEqual({ name: 'Тайное небо', level: 10 });
    expect(skyFromRealmLevel(11)).toEqual({ name: 'Небо Миражей', level: 1 });
    expect(skyFromRealmLevel(30)).toEqual({ name: 'Совершенное небо', level: 10 });
    expect(skyFromRealmLevel(45)).toEqual({ name: 'Небо ясности', level: 5 });
    expect(skyFromRealmLevel(100)).toEqual({ name: 'Небо предела', level: 10 });
    expect(skyFromRealmLevel(0)).toBeNull();
    expect(skyFromRealmLevel(101)).toBeNull();
  });

  it('обратное преобразование и таблица опыта согласованы', () => {
    for (let level = 1; level <= REALM_LEVEL_MAX; level++) {
      const sky = skyFromRealmLevel(level);
      expect(realmLevelFromSky(sky)).toBe(level);
    }
    expect(REALM_EXP_TABLE).toHaveLength(REALM_LEVEL_MAX);
    expect(REALM_EXP_TABLE[0]).toBe(1073);
    expect(REALM_EXP_TABLE[REALM_LEVEL_MAX - 1]).toBe(0);
    expect(realmLevelFromSky({ name: 'Неизвестное небо', level: 5 })).toBe(0);
    expect(realmLevelFromSky(null)).toBe(0);
  });

  it('считает прогресс и остаток до следующего уровня неба', () => {
    const progress = skyProgress({ name: 'Тайное небо', level: 1 }, 500);
    expect(progress).toMatchObject({
      realm: 1,
      required: 1073,
      current: 500,
      remaining: 573,
      max: false,
      next: { name: 'Тайное небо', level: 2 }
    });
    expect(progress.percent).toBeCloseTo((500 / 1073) * 100, 5);

    const almost = skyProgress({ name: 'Небо ясности', level: 5 }, 999999);
    expect(almost.percent).toBe(100);
    expect(almost.remaining).toBe(0);
  });

  it('без данных о духовном знании прогресс неизвестен, а не нулевой', () => {
    const unknown = skyProgress({ name: 'Тайное небо', level: 1 }, null);
    expect(unknown.current).toBeNull();
    expect(unknown.remaining).toBe(1073);
    expect(unknown.percent).toBe(0);
  });

  it('на максимальном уровне неба полоска заполнена', () => {
    const max = skyProgress({ name: 'Небо предела', level: 10 }, 0);
    expect(max).toMatchObject({ realm: 100, max: true, percent: 100, remaining: 0, next: null });
  });

  it('дневной прогресс дополнительного духовного знания зависит от неба', () => {
    expect(SKY_DAILY_CAPS).toHaveLength(10);
    const first = skyDailyProgress({ name: 'Тайное небо', level: 1 }, 1500);
    expect(first).toMatchObject({ cap: 4000, current: 1500, remaining: 2500 });
    expect(first.percent).toBeCloseTo((1500 / 4000) * 100, 5);
    const last = skyDailyProgress({ name: 'Небо предела', level: 10 }, 200000);
    expect(last).toMatchObject({ cap: 130000, current: 200000, remaining: 0, percent: 100 });
    expect(skyDailyProgress({ name: 'Тайное небо', level: 1 }, null).current).toBeNull();
  });

  it('духовное знание сохраняется в нормализованной карточке', () => {
    const char = normalizeCharacter({
      sky: { name: 'Тайное небо', level: 2 },
      skyExp: '500',
      skyDailyExp: '120'
    });
    expect(char.skyExp).toBe(500);
    expect(char.skyDailyExp).toBe(120);
    expect(normalizeCharacter({ skyExp: null }).skyExp).toBeNull();
    expect(normalizeCharacter({ skyExp: 'мусор' }).skyExp).toBeNull();
  });
});

describe('полоска неба в профиле', () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = '<div id="modal-root"></div>';
  });

  it('показывает набранное и оставшееся духовное знание до следующего уровня', async () => {
    vi.doMock('../js/core/storage.js', () => ({ persist: vi.fn(async () => {}) }));
    const { openCharacterProfile } = await import('../js/modules/characters/profileView.js');
    openCharacterProfile({
      id: 'c1',
      nick: 'Ник',
      class: 'Маг',
      level: 105,
      sky: { name: 'Тайное небо', level: 1 },
      skyExp: 500,
      stats: {}
    });
    await new Promise(r => setTimeout(r, 150));
    const bar = document.querySelector('.pf-sky-progress');
    expect(bar).not.toBeNull();
    expect(bar.textContent).toContain('573');
    expect(bar.querySelector('.pf-sky-progress-bar > span').getAttribute('style')).toContain('width:');
  });
});
