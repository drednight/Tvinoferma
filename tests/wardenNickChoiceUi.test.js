// Warden: при расхождении ника карточки и ника из игры пользователь выбирает,
// менять ли ник, не давая Warden молча переименовать карточку другого персонажа.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));

import { state } from '../js/core/state.js';
import { rememberLaunched } from '../js/modules/launcher/launchedWindows.js';
import { clearWardenNickChoices } from '../js/modules/warden/liveSync.js';
import { renderWardenPage } from '../js/modules/warden/page.js';

function mockWarden(summary) {
  mocks.invoke.mockImplementation(async command => {
    if (command === 'warden_status') return { enabled: true, root: null, rootExists: false, admin: true };
    if (command === 'warden_capture_status') {
      return {
        running: false,
        admin: true,
        recording: null,
        pcap: null,
        keys: null,
        packets: 0,
        bytes: 0,
        skipped: 0,
        seconds: 0,
        keysCount: 0,
        decodedPackets: 0
      };
    }
    if (command === 'warden_summary') return summary;
    return null;
  });
}

beforeEach(() => {
  window.localStorage.clear();
  vi.clearAllMocks();
  clearWardenNickChoices();
  state.settings.warden = {
    enabled: true,
    showInMenu: true,
    autoCapture: false,
    syncPasses: false,
    syncStats: false,
    syncSky: false,
    syncNick: true
  };
  state.characters = [
    {
      id: 'first',
      nick: 'Первый',
      favorite: false,
      class: '',
      partyIds: [],
      mainPartyId: null,
      partyOrder: {},
      notes: '',
      level: 1,
      sky: { name: null, level: null },
      contacts: {},
      launch: {},
      dungeonPasses: { weapon: 0, armor: 0, relic: 0 },
      stats: {},
      statsHistory: [],
      statsSets: { pa: null, pz: null },
      wardenStatsDay: null,
      tags: []
    }
  ];
  state.archivedCharacters = [];
  state.parties = [];
  state.archivedParties = [];
  state.marathons = [];
  state.ui = {
    ...state.ui,
    selection: new Set(),
    selectionMode: false,
    expandedCharacterId: null,
    authCheck: {},
    revealedContacts: {}
  };
  document.body.innerHTML = '<div id="warden-root"></div>';
  rememberLaunched(101, 'first');
});

describe('Warden: выбор ника при расхождении', () => {
  it('показывает кнопки «Поменять ник» и «Оставить ник» и меняет ник только по согласию', async () => {
    mockWarden({
      recording: null,
      characters: [{ character_id: 1, character: 'НовыйНик', pid: 101, has_inventory: false }]
    });
    const root = document.getElementById('warden-root');
    renderWardenPage(root);
    await vi.waitFor(() => expect(root.querySelector('[data-w-nick-accept="first"]')).not.toBeNull());
    expect(root.textContent).toContain('Ник в игре отличается от карточки');
    expect(root.textContent).toContain('Первый');
    expect(root.textContent).toContain('НовыйНик');
    expect(root.textContent).toContain('Поменять ник');
    expect(root.textContent).toContain('Оставить ник');
    expect(state.characters[0].nick).toBe('Первый');

    root.querySelector('[data-w-nick-accept="first"]').click();
    await vi.waitFor(() => expect(state.characters[0].nick).toBe('НовыйНик'));
    await vi.waitFor(() => expect(state.characters[0].id).toBe('NovyyNik'));
    await vi.waitFor(() => expect(root.querySelector('[data-w-nick-accept]')).toBeNull());
  });

  it('по кнопке «Оставить ник» карточка остаётся прежней', async () => {
    mockWarden({
      recording: null,
      characters: [{ character_id: 1, character: 'НовыйНик', pid: 101, has_inventory: false }]
    });
    const root = document.getElementById('warden-root');
    renderWardenPage(root);
    await vi.waitFor(() => expect(root.querySelector('[data-w-nick-decline="first"]')).not.toBeNull());
    root.querySelector('[data-w-nick-decline="first"]').click();
    await vi.waitFor(() => expect(root.textContent).toContain('Ник оставлен без изменений'));
    expect(state.characters[0].nick).toBe('Первый');
    expect(state.characters[0].id).toBe('first');
    expect(root.querySelector('[data-w-nick-decline]')).toBeNull();
  });
});
