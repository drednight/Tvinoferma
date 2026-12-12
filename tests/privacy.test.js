// Режим стримера: личные данные скрыты и не раскрываются кликом ни в списке, ни в профиле.
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ editForm: vi.fn(), site: vi.fn(), auth: vi.fn(), balance: vi.fn(), byTag: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => ({})) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../js/core/storage.js', () => ({
  persist: vi.fn(async () => {}),
  saveNow: vi.fn(async () => {}),
  isTauri: () => false
}));
vi.mock('../js/core/ui.js', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, toast: vi.fn(), confirmModal: vi.fn(async () => false) };
});
vi.mock('../js/modules/characters/formEditor.js', () => ({ openCharacterForm: mocks.editForm }));
vi.mock('../js/modules/sync/syncManager.js', () => ({
  openSyncHelper: mocks.site,
  refreshAuthFor: mocks.auth,
  refreshBalanceFor: mocks.balance
}));

const body = `
  <div id="character-grid"></div>
  <span id="active-character-count"></span>
  <span id="archived-character-count"></span>
  <button id="show-active-characters"></button>
  <button id="show-archived-characters"></button>
  <div id="bulk-bar" hidden></div>
  <div id="welcome-row" hidden></div>
  <b id="kpi-total-chars"></b><b id="kpi-active-parties"></b><b id="kpi-no-party"></b>
  <b id="kpi-coins"></b><b id="kpi-online-count"></b><b id="kpi-offline-count"></b>
  <div id="modal-root"></div>`;

const mkChar = (extra = {}) => ({
  id: 'c1',
  nick: 'СекретныйНик',
  class: 'Воин',
  level: 100,
  ancientCoins: 0,
  dungeonPasses: {},
  contacts: { email: 'player@example.com', password: 'SuperSecret123', phone: '+79990001122' },
  partyIds: [],
  ...extra
});

let state, list, privacy, profile;
const wait = (ms = 120) => new Promise(r => setTimeout(r, ms));

beforeEach(async () => {
  vi.resetModules();
  document.body.innerHTML = body;
  ({ state } = await import('../js/core/state.js'));
  privacy = await import('../js/core/privacy.js');
  list = await import('../js/modules/characters/list.js');
  profile = await import('../js/modules/characters/profileView.js');
  state.parties = [];
  state.archivedCharacters = [];
  state.archivedParties = [];
  state.marathons = [];
  state.settings.privacy.streamerMode = false;
  state.settings.privacy.maskNicks = false;
  state.characters = [mkChar()];
});

describe('маскирование', () => {
  it('короткое значение скрывается целиком, длинное — по краям', () => {
    expect(privacy.maskText('1234')).toBe('••••');
    const masked = privacy.maskText('player@example.com');
    expect(masked).toContain('•');
    expect(masked.startsWith('pl')).toBe(true);
    expect(masked).not.toContain('example');
  });

  it('ники маскируются только при включённом режиме стримера', () => {
    expect(privacy.displayNick('СекретныйНик')).toBe('СекретныйНик');
    state.settings.privacy.streamerMode = true;
    state.settings.privacy.maskNicks = true;
    expect(privacy.displayNick('СекретныйНик')).not.toBe('СекретныйНик');
  });
});

describe('карточка в режиме стримера', () => {
  it('email и пароль только маской: ни глаза, ни копирования', () => {
    state.settings.privacy.streamerMode = true;
    list.renderCharacters();
    const email = document.querySelector('.mini-copy-trigger[data-type="email"]');
    expect(email.textContent).toContain('•');
    expect(email.dataset.original).toBeUndefined();
    expect(document.querySelector('.mini-toggle-eye')).toBeNull();
  });

  it('без режима стримера всё работает как раньше', () => {
    list.renderCharacters();
    const email = document.querySelector('.mini-copy-trigger[data-type="email"]');
    expect(email.dataset.original).toBe('player@example.com');
    expect(document.querySelector('.mini-toggle-eye')).not.toBeNull();
  });
});

describe('профиль в режиме стримера', () => {
  it('контакты нельзя раскрыть и скопировать, «Показать все» скрыта', async () => {
    state.settings.privacy.streamerMode = true;
    profile.openCharacterProfile(mkChar());
    await wait();
    const value = document.querySelector('.profile-copy-trigger');
    expect(value.textContent).toContain('•');
    expect(value.dataset.original).toBeUndefined();
    expect(document.querySelector('.profile-toggle-eye')).toBeNull();
    expect(document.getElementById('pf-contacts-toggle-all')).toBeNull();
  });

  it('ник в шапке профиля маскируется', async () => {
    state.settings.privacy.streamerMode = true;
    state.settings.privacy.maskNicks = true;
    profile.openCharacterProfile(mkChar());
    await wait();
    expect(document.querySelector('.pf-nick').textContent).not.toBe('СекретныйНик');
  });
});
