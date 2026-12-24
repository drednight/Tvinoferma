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
    syncNick: false
  };
  state.characters = [
    { id: 'first', nick: 'Первый', dungeonPasses: { weapon: 0, armor: 0, relic: 0 } },
    { id: 'second', nick: 'Второй', dungeonPasses: { weapon: 0, armor: 0, relic: 0 } }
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
});
