// Живая синхронизация Warden с карточками персонажей: PID, проходки, ник.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import {
  applyWardenSummary,
  clearWardenNickChoices,
  matchWardenCharacters,
  resolveWardenNickChoice,
  wardenGameNicknames,
  wardenNickChoices
} from '../js/modules/warden/liveSync.js';

beforeEach(() => {
  vi.useRealTimers();
  window.localStorage.clear();
  clearWardenNickChoices();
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
afterEach(() => {
  vi.useRealTimers();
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
    state.characters[0].gameCharacterId = 1;
    rememberLaunched(101, 'first');
    await applyWardenSummary({
      characters: [
        { character_id: 1, character: 'Первый', pid: 101, has_inventory: true, weapon: 9, relic: 9, armor: 9 }
      ]
    });
    expect(state.characters[0].dungeonPasses).toEqual({ weapon: 0, armor: 0, relic: 0 });
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it('сохраняет ID персонажа из игры и находит карточку по нему, даже если ник другой', async () => {
    state.characters[0].gameCharacterId = 2068489648;
    const summary = {
      characters: [
        {
          character_id: 2068489648,
          character: 'ДругойНик',
          pid: null,
          has_inventory: true,
          weapon: 4,
          relic: 2,
          armor: 1
        }
      ]
    };
    const matched = matchWardenCharacters(summary);
    expect(matched[0]).toMatchObject({ appCharacterId: 'first', matchedBy: 'game' });
    await applyWardenSummary(summary);
    expect(state.characters[0].gameCharacterId).toBe(2068489648);
    expect(state.characters[0].dungeonPasses).toEqual({ weapon: 4, armor: 1, relic: 2 });
    expect(mocks.persist).toHaveBeenCalled();
  });

  it('запоминает ID в игре у персонажа, найденного по нику', async () => {
    state.settings.warden.syncPasses = false;
    state.settings.warden.syncStats = false;
    state.settings.warden.syncSky = false;
    await applyWardenSummary({
      characters: [{ character_id: 2068489648, character: 'Второй', pid: null, has_inventory: false }]
    });
    expect(state.characters[1].gameCharacterId).toBe(2068489648);
    expect(mocks.persist).toHaveBeenCalled();
  });

  it('при включённой смене ника не переименовывает карточку, а предлагает выбор', async () => {
    state.characters[0].gameCharacterId = 1;
    rememberLaunched(101, 'first');
    state.settings.warden.syncNick = true;
    state.settings.warden.syncPasses = false;
    state.settings.warden.syncStats = false;
    state.settings.warden.syncSky = false;
    await applyWardenSummary({
      characters: [
        {
          character_id: 1,
          character: 'ТочныйНик',
          pid: 101,
          has_inventory: false
        }
      ]
    });
    expect(state.characters[0].nick).toBe('Первый');
    expect(state.characters[0].id).toBe('first');
    expect(wardenNickChoices()).toEqual([
      expect.objectContaining({
        characterId: 'first',
        oldNick: 'Первый',
        nextNick: 'ТочныйНик',
        pid: 101
      })
    ]);
    expect(mocks.persist).not.toHaveBeenCalled();

    const result = await resolveWardenNickChoice('first', true);
    expect(result).toMatchObject({ changed: true, nick: 'ТочныйНик' });
    expect(state.characters[0].nick).toBe('ТочныйНик');
    expect(state.characters[0].id).toBe('TochnyyNik');
    expect(launchedOwners()['101']).toBe('TochnyyNik');
    expect(wardenNickChoices()).toEqual([]);
    expect(mocks.persist).toHaveBeenCalled();
  });

  it('отказ оставить ник не меняет карточку и не предлагает ту же пару снова', async () => {
    rememberLaunched(101, 'first');
    state.settings.warden.syncNick = true;
    state.settings.warden.syncPasses = false;
    state.settings.warden.syncStats = false;
    state.settings.warden.syncSky = false;
    const summary = {
      characters: [{ character_id: 1, character: 'ТочныйНик', pid: 101, has_inventory: false }]
    };
    await applyWardenSummary(summary);
    expect(wardenNickChoices()).toHaveLength(1);
    const result = await resolveWardenNickChoice('first', false);
    expect(result).toMatchObject({ changed: false, declined: true });
    expect(state.characters[0].nick).toBe('Первый');
    expect(state.characters[0].id).toBe('first');
    expect(wardenNickChoices()).toEqual([]);

    await applyWardenSummary(summary);
    expect(wardenNickChoices()).toEqual([]);

    await applyWardenSummary({
      characters: [{ character_id: 1, character: 'ДругойНик', pid: 101, has_inventory: false }]
    });
    expect(wardenNickChoices()).toEqual([expect.objectContaining({ characterId: 'first', nextNick: 'ДругойНик' })]);
  });

  it('не предлагает смену ника, когда галочка выключена', async () => {
    rememberLaunched(101, 'first');
    await applyWardenSummary({
      characters: [{ character_id: 1, character: 'ТочныйНик', pid: 101, has_inventory: false }]
    });
    expect(wardenNickChoices()).toEqual([]);
    expect(state.characters[0].nick).toBe('Первый');
  });

  it('обновляет записанные характеристики не чаще раза в сутки и не дублирует день сравнения', async () => {
    state.settings.warden.syncPasses = false;
    state.settings.warden.syncSky = false;
    state.settings.warden.syncNick = false;
    rememberLaunched(101, 'first');
    const summary = stats => ({
      characters: [{ character_id: 1, character: 'Первый', pid: 101, has_inventory: false, stats }]
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-01T10:00:00Z')); // 13:00 по Москве
    await applyWardenSummary(summary({ hp: 100000, mp: 5000, physAttack: 100000 }));
    expect(state.characters[0].stats).toMatchObject({ hp: 100000, mp: 5000, physAttack: 100000 });
    expect(state.characters[0].statsHistory).toHaveLength(1);
    expect(state.characters[0].wardenStatsDay).toBe('2026-10-01');
    mocks.persist.mockClear();

    // В тот же день повторная запись характеристики не меняет и день не дублирует.
    await applyWardenSummary(summary({ hp: 150000, mp: 6000, physAttack: 120000 }));
    expect(state.characters[0].stats).toMatchObject({ hp: 100000, mp: 5000, physAttack: 100000 });
    expect(state.characters[0].statsHistory).toHaveLength(1);
    expect(mocks.persist).not.toHaveBeenCalled();

    // На следующий день небольшое изменение обновляет текущие значения, но не добавляет вариант дня.
    vi.setSystemTime(new Date('2026-10-02T10:00:00Z'));
    await applyWardenSummary(summary({ hp: 100100, mp: 5000, physAttack: 100000 }));
    expect(state.characters[0].stats.hp).toBe(100100);
    expect(state.characters[0].statsHistory).toHaveLength(1);
    expect(state.characters[0].wardenStatsDay).toBe('2026-10-02');

    // Заметное изменение добавляет один вариант дня и хранит прежние значения.
    vi.setSystemTime(new Date('2026-10-03T10:00:00Z'));
    await applyWardenSummary(summary({ hp: 150000, mp: 5000, physAttack: 100000 }));
    expect(state.characters[0].stats.hp).toBe(150000);
    expect(state.characters[0].statsHistory).toHaveLength(2);
    expect(state.characters[0].statsHistory[0].stats.hp).toBe(100100);
    expect(state.characters[0].wardenStatsDay).toBe('2026-10-03');

    // Совпадающие значения не расходуют день: позже в тот же день изменение ещё применится.
    vi.setSystemTime(new Date('2026-10-04T10:00:00Z'));
    await applyWardenSummary(summary({ hp: 150000, mp: 5000, physAttack: 100000 }));
    expect(state.characters[0].wardenStatsDay).toBe('2026-10-03');
    await applyWardenSummary(summary({ hp: 160000, mp: 5000, physAttack: 100000 }));
    expect(state.characters[0].stats.hp).toBe(160000);
    expect(state.characters[0].wardenStatsDay).toBe('2026-10-04');
    expect(state.characters[0].statsHistory).toHaveLength(3);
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
    state.characters[0].gameCharacterId = 1;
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
    state.characters[0].gameCharacterId = 1;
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

describe('Warden: золото и серебро из инвентаря', () => {
  it('сохраняет баланс в карточку и ведёт историю только при изменении', async () => {
    const summary = {
      characters: [
        {
          character_id: 2,
          character: 'Второй',
          pid: null,
          has_inventory: true,
          gold: 0,
          silver: 1478000423
        }
      ]
    };
    await applyWardenSummary(summary);
    expect(state.characters[1].gameGold).toBe(0);
    expect(state.characters[1].gameSilver).toBe(1478000423);
    expect(state.characters[1].gameMoneyHistory).toHaveLength(1);
    expect(mocks.persist).toHaveBeenCalled();
    mocks.persist.mockClear();
    await applyWardenSummary(summary);
    expect(state.characters[1].gameMoneyHistory).toHaveLength(1);
    expect(mocks.persist).not.toHaveBeenCalled();
    await applyWardenSummary({
      characters: [{ ...summary.characters[0], gold: 3, silver: 1477954423 }]
    });
    expect(state.characters[1].gameGold).toBe(3);
    expect(state.characters[1].gameSilver).toBe(1477954423);
    expect(state.characters[1].gameMoneyHistory).toHaveLength(2);
    expect(state.characters[1].gameMoneyHistory[0]).toMatchObject({ deltaGold: 3, deltaSilver: -46000 });
  });
});

describe('Warden: почта персонажа', () => {
  it('сохраняет почту в карточку, обновляет её и не пишет повторно без изменений', async () => {
    rememberLaunched(101, 'first');
    const mail = {
      known: true,
      count: 2,
      hasMail: true,
      full: false,
      mails: [
        {
          index: 0,
          subject: 'Активка',
          sender: 'Crаg_Hack',
          time: 1_796_498_464,
          opened: true,
          body: 'Текст письма',
          attachments: [{ itemId: 42_765, count: 25 }]
        },
        {
          index: 1,
          subject: 'Овервайты',
          sender: 'Crаg_Hack',
          time: 1_796_551_342,
          opened: false,
          attachments: []
        }
      ],
      events: [{ action: 'deleted', index: 2, subject: 'Старое', sender: 'GM', time: 1_796_400_000 }]
    };
    await applyWardenSummary({
      characters: [{ character_id: 1, character: 'Первый', pid: 101, has_inventory: false, mail }]
    });
    expect(state.characters[0].mail).toMatchObject({ count: 2, hasMail: true, full: false });
    expect(state.characters[0].mail.mails[0].body).toBe('Текст письма');
    expect(state.characters[0].mail.mails[0].attachments).toEqual([{ itemId: 42_765, count: 25 }]);
    expect(state.characters[0].mail.events).toHaveLength(1);
    expect(mocks.persist).toHaveBeenCalled();
    mocks.persist.mockClear();

    await applyWardenSummary({
      characters: [{ character_id: 1, character: 'Первый', pid: 101, has_inventory: false, mail }]
    });
    expect(mocks.persist).not.toHaveBeenCalled();

    await applyWardenSummary({
      characters: [
        {
          character_id: 1,
          character: 'Первый',
          pid: 101,
          has_inventory: false,
          mail: { ...mail, count: 40, full: true, mails: [] }
        }
      ]
    });
    expect(state.characters[0].mail).toMatchObject({ count: 40, full: true });
    expect(mocks.persist).toHaveBeenCalled();
  });
});

describe('Warden: реальные ники для карточек и окон', () => {
  it('отдаёт ники из сводки по PID и по id карточки с игровым ID', () => {
    rememberLaunched(9101, 'first');
    state.characters[1].gameCharacterId = 555;
    const nicks = wardenGameNicknames({
      characters: [
        { pid: 9101, character_id: 44, character: 'НастоящийПервый' },
        { pid: 9202, character_id: 555, character: 'НастоящийВторой' }
      ]
    });
    expect(nicks.byPid.get('9101')).toBe('НастоящийПервый');
    expect(nicks.byChar.get('first')).toBe('НастоящийПервый');
    expect(nicks.byPid.get('9202')).toBe('НастоящийВторой');
    expect(nicks.byChar.get('second')).toBe('НастоящийВторой');
  });
});

describe('Warden: живой состав группы', () => {
  it('сохраняет состав в карточку и подставляет имена своих персонажей', async () => {
    state.characters[0].gameCharacterId = 101;
    state.characters[1].gameCharacterId = 202;
    await applyWardenSummary({
      characters: [
        {
          character_id: 202,
          character: 'Второй',
          pid: null,
          team: {
            leader_id: 202,
            members: [
              { id: 202, order: 0 },
              { id: 101, order: 1 }
            ]
          }
        }
      ]
    });
    const team = state.characters[1].gameTeam;
    expect(team).toBeTruthy();
    expect(team.leaderId).toBe(202);
    expect(team.members.map(member => member.nick)).toEqual(['Второй', 'Первый']);
    expect(team.members[1].appCharacterId).toBe('first');
  });
});
