// Живая синхронизация Warden с карточками персонажей: PID, проходки, ник.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ persist: vi.fn(async () => {}) }));
vi.mock('../js/core/storage.js', () => ({
  persist: mocks.persist,
  saveNow: vi.fn(async () => {}),
  createBackup: vi.fn(async () => ''),
  isTauri: () => false
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

import { state } from '../js/core/state.js';
import { rememberLaunched, launchedOwners } from '../js/modules/launcher/launchedWindows.js';
import { applyWardenSummary, matchWardenCharacters } from '../js/modules/warden/liveSync.js';

beforeEach(() => {
  window.localStorage.clear();
  mocks.persist.mockClear();
  state.settings.warden = {
    enabled: true,
    autoCapture: false,
    syncPasses: true,
    syncStats: true,
    syncSky: true,
    syncNick: false
  };
  state.characters = [
    {
      id: 'first',
      nick: 'Первый',
      level: 1,
      stats: { hp: 0, mp: 0, physAttack: 0, critDamage: 200, magDefense: 777 },
      dungeonPasses: { weapon: 0, armor: 0, relic: 0 }
    },
    {
      id: 'second',
      nick: 'Второй',
      level: 1,
      stats: { hp: 0, mp: 0, physAttack: 0 },
      dungeonPasses: { weapon: 0, armor: 0, relic: 0 }
    }
  ];
  state.archivedCharacters = [];
});

describe('Warden: обновление проходок по записи', () => {
  it('сопоставляет персонажей по PID, даже если ник в игре отличается', async () => {
    rememberLaunched(101, 'first');
    rememberLaunched(202, 'second');
    const summary = {
      characters: [
        { character_id: 1, character: 'ДругойНик', pid: 101, has_inventory: true, weapon: 4, relic: 2, armor: 1 },
        { character_id: 2, character: 'ЕщёНик', pid: 202, has_inventory: true, weapon: 0, relic: 5, armor: 3 }
      ]
    };
    const matched = matchWardenCharacters(summary);
    expect(matched.map(row => [row.appCharacterId, row.matchedBy])).toEqual([
      ['first', 'pid'],
      ['second', 'pid']
    ]);
    await applyWardenSummary(summary);
    expect(state.characters[0].dungeonPasses).toEqual({ weapon: 4, armor: 1, relic: 2 });
    expect(state.characters[1].dungeonPasses).toEqual({ weapon: 0, armor: 3, relic: 5 });
    expect(mocks.persist).toHaveBeenCalled();
  });

  it('если PID неизвестен, находит персонажа по точному нику', async () => {
    const summary = {
      characters: [
        { character_id: 2, character: 'Второй', pid: null, has_inventory: true, weapon: 7, relic: 1, armor: 2 }
      ]
    };
    const matched = matchWardenCharacters(summary);
    expect(matched[0]).toMatchObject({ appCharacterId: 'second', matchedBy: 'nick' });
    await applyWardenSummary(summary);
    expect(state.characters[1].dungeonPasses).toEqual({ weapon: 7, armor: 2, relic: 1 });
  });

  it('не перезаписывает проходки, когда галочка выключена', async () => {
    state.settings.warden.syncPasses = false;
    rememberLaunched(101, 'first');
    await applyWardenSummary({
      characters: [
        { character_id: 1, character: 'Первый', pid: 101, has_inventory: true, weapon: 9, relic: 9, armor: 9 }
      ]
    });
    expect(state.characters[0].dungeonPasses).toEqual({ weapon: 0, armor: 0, relic: 0 });
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it('меняет ник и id только при включённой галочке и переносит привязку PID', async () => {
    rememberLaunched(101, 'first');
    state.settings.warden.syncNick = true;
    await applyWardenSummary({
      characters: [
        {
          character_id: 1,
          character: 'ТочныйНик',
          pid: 101,
          has_inventory: true,
          weapon: 1,
          relic: 1,
          armor: 1
        }
      ]
    });
    expect(state.characters[0].nick).toBe('ТочныйНик');
    expect(state.characters[0].id).toBe('TochnyyNik');
    expect(launchedOwners()['101']).toBe('TochnyyNik');
  });

  it('сохраняет характеристики и уровень персонажа, не затирая неизвестные поля', async () => {
    rememberLaunched(101, 'first');
    await applyWardenSummary({
      characters: [
        {
          character_id: 1,
          character: 'Первый',
          pid: 101,
          has_inventory: false,
          stats: {
            level: 105,
            hp: 99126,
            mp: 5661,
            physAttack: 169193,
            magAttack: 15000,
            physDefense: 123205,
            endurance: 133,
            intelligence: 55,
            strength: 109,
            agility: 849,
            critChance: 79,
            evasion: 7588,
            accuracy: 33815,
            pa: 554,
            pz: 413,
            morale: 10762,
            physPenetration: 4218,
            magPenetration: 821,
            pvePa: 650,
            pvePz: 526,
            levelBonus: 72
          },
          stats_sets: {
            pa: { hp: 99126, pa: 700, pz: 413, physAttack: 190000 },
            pz: { hp: 99126, pa: 554, pz: 650, physDefense: 150000 }
          }
        }
      ]
    });
    expect(state.characters[0].level).toBe(105);
    expect(state.characters[0].statsSets.pa).toMatchObject({ pa: 700, physAttack: 190000 });
    expect(state.characters[0].statsSets.pz).toMatchObject({ pz: 650, physDefense: 150000 });
    expect(state.characters[0].stats).toMatchObject({
      hp: 99126,
      mp: 5661,
      physAttack: 169193,
      magAttack: 15000,
      physDefense: 123205,
      endurance: 133,
      critChance: 79,
      pa: 554,
      pz: 413,
      pvePa: 650
    });
    // Поля, которых нет в разборе, сохраняют прежние значения.
    expect(state.characters[0].stats.critDamage).toBe(200);
    expect(state.characters[0].stats.magDefense).toBe(777);
    expect(state.characters[0].statsHistory?.length).toBe(1);
    expect(mocks.persist).toHaveBeenCalled();
  });

  it('не обновляет характеристики, когда галочка выключена', async () => {
    state.settings.warden.syncStats = false;
    rememberLaunched(101, 'first');
    await applyWardenSummary({
      characters: [
        {
          character_id: 1,
          character: 'Первый',
          pid: 101,
          stats: { level: 105, hp: 99126, physAttack: 169193 }
        }
      ]
    });
    expect(state.characters[0].level).toBe(1);
    expect(state.characters[0].stats.hp).toBe(0);
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it('ловит небо и уровень неба по записи и сохраняет духовное знание', async () => {
    rememberLaunched(101, 'first');
    await applyWardenSummary({
      characters: [
        {
          character_id: 1,
          character: 'Первый',
          pid: 101,
          realm: { level: 45, exp: 1234, receiveExp: 55 }
        }
      ]
    });
    expect(state.characters[0].sky).toEqual({ name: 'Небо ясности', level: 5 });
    expect(state.characters[0].skyExp).toBe(1234);
    expect(state.characters[0].skyDailyExp).toBe(55);
    expect(mocks.persist).toHaveBeenCalled();

    // Смена уровня неба пересчитывает название неба и подуровень.
    await applyWardenSummary({
      characters: [
        {
          character_id: 1,
          character: 'Первый',
          pid: 101,
          realm: { level: 46, exp: 0 }
        }
      ]
    });
    expect(state.characters[0].sky).toEqual({ name: 'Небо ясности', level: 6 });
    expect(state.characters[0].skyExp).toBe(0);
  });

  it('не обновляет небо, когда галочка выключена', async () => {
    state.settings.warden.syncSky = false;
    rememberLaunched(101, 'first');
    await applyWardenSummary({
      characters: [
        {
          character_id: 1,
          character: 'Первый',
          pid: 101,
          realm: { level: 30, exp: 500 }
        }
      ]
    });
    expect(state.characters[0].sky).toBeUndefined();
    expect(state.characters[0].skyExp).toBeUndefined();
    expect(state.characters[0].skyDailyExp).toBeUndefined();
    expect(mocks.persist).not.toHaveBeenCalled();
  });
});
