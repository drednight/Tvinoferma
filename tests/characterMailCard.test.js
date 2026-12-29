// Карточка персонажа: почта из Warden на маленькой карточке и в раскрытой панели.
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openCharacterProfile: vi.fn(),
  openSyncHelper: vi.fn(),
  launchOne: vi.fn(async () => true)
}));

vi.mock('../js/modules/characters/index.js', () => ({
  openCharacterProfile: mocks.openCharacterProfile,
  openCharacterForm: vi.fn()
}));
vi.mock('../js/modules/sync/syncManager.js', () => ({
  openSyncHelper: mocks.openSyncHelper,
  refreshAllBalances: vi.fn(),
  refreshAllLoginStatuses: vi.fn()
}));
vi.mock('../js/modules/launcher/partyLaunch.js', () => ({ launchOne: mocks.launchOne }));
vi.mock('../js/core/storage.js', () => ({ persist: vi.fn(async () => {}), saveNow: vi.fn(async () => {}) }));

const body = `
  <input id="search-input" class="input" />
  <select id="class-filter"><option value="">Все классы</option></select>
  <select id="party-filter"><option value="">Все пати</option></select>
  <select id="auth-filter"><option value="">Все статусы</option><option value="online">онлайн</option></select>
  <select id="tag-filter"><option value="">Все теги</option></select>
  <button id="filters-clear" hidden></button>
  <button id="show-active-characters"></button><button id="show-archived-characters"></button>
  <span id="active-character-count"></span><span id="archived-character-count"></span>
  <div id="bulk-bar" hidden></div><div id="character-grid"></div>
  <b id="kpi-total-chars"></b><b id="kpi-active-parties"></b><b id="kpi-no-party"></b>
  <b id="kpi-coins"></b><b id="kpi-online-count"></b><b id="kpi-offline-count"></b>
  <div id="modal-root"></div><div id="toast-root"></div>`;

const withMail = () => ({
  id: 'a',
  nick: 'Твин',
  class: 'Воин',
  level: 130,
  sky: { name: 'Небесный пет', level: 5 },
  isLoggedIn: true,
  lastLoginCheck: new Date().toISOString(),
  partyIds: ['p1'],
  mainPartyId: 'p1',
  stats: { hp: 12345, pa: 5678, pz: 91011, pvePa: 1213, pvePz: 1415 },
  contacts: { email: '', password: '' },
  dungeonPasses: { weapon: 0, armor: 0, relic: 0 },
  tags: [],
  ancientCoins: 0,
  launch: { gcPath: 'C:\\GameCenter' },
  mail: {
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
        body: null,
        attachments: []
      }
    ],
    events: []
  }
});

describe('почта на карточке персонажа', () => {
  it('на карточке только значок «Есть почта», без панели и количества', async () => {
    vi.resetModules();
    vi.clearAllMocks();
    document.body.innerHTML = body;
    const { state } = await import('../js/core/state.js');
    const { renderCharacters, bindCharacters } = await import('../js/modules/characters/list.js');
    state.parties = [{ id: 'p1', name: 'Основная', memberLinks: [{ characterId: 'a', isMain: true }] }];
    state.archivedParties = [];
    state.characters = [withMail()];
    bindCharacters();
    renderCharacters();

    const badge = document.querySelector('.card-mail-badge');
    expect(badge).not.toBeNull();
    expect(badge.textContent).toContain('Есть почта');
    expect(badge.textContent).not.toContain('2');
    expect(badge.querySelector('.card-mail-ico')?.getAttribute('src')).toBe('assets/icons/mail/mail-new.webp');
    expect(document.querySelector('.card-mail-panel')).toBeNull();
    expect(document.querySelector('.card-mail-toggle')).toBeNull();
  });

  it('при заполненном ящике значок «Почта заполнена»', async () => {
    vi.resetModules();
    vi.clearAllMocks();
    document.body.innerHTML = body;
    const { state } = await import('../js/core/state.js');
    const { renderCharacters, bindCharacters } = await import('../js/modules/characters/list.js');
    state.parties = [];
    state.archivedParties = [];
    state.characters = [
      {
        ...withMail(),
        mail: { known: true, count: 40, hasMail: true, full: true, mails: [], events: [] },
        partyIds: [],
        mainPartyId: null
      }
    ];
    bindCharacters();
    renderCharacters();
    const badge = document.querySelector('.card-mail-badge');
    expect(badge).not.toBeNull();
    expect(badge.textContent).toContain('Почта заполнена');
    expect(badge.classList.contains('is-full')).toBe(true);
  });

  it('у карточки без почты или с пустым ящиком значка почты нет', async () => {
    vi.resetModules();
    vi.clearAllMocks();
    document.body.innerHTML = body;
    const { state } = await import('../js/core/state.js');
    const { renderCharacters, bindCharacters } = await import('../js/modules/characters/list.js');
    state.parties = [];
    state.archivedParties = [];
    state.characters = [
      { ...withMail(), mail: null, partyIds: [], mainPartyId: null },
      {
        ...withMail(),
        id: 'b',
        mail: { known: true, count: 0, hasMail: false, full: false, mails: [], events: [] },
        partyIds: [],
        mainPartyId: null
      }
    ];
    bindCharacters();
    renderCharacters();
    expect(document.querySelector('.card-mail-badge')).toBeNull();
    expect(document.querySelector('.card-mail-panel')).toBeNull();
  });
});
