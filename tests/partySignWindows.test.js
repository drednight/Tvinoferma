// Кнопка «🔖» в карточке пати: подписать окна игры участников пати (название «Ник — Класс»
// и значок класса). Кнопка появляется только когда у пати реально есть запущенные окна.
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  launchGroup: vi.fn(),
  closePartyWindows: vi.fn(),
  signPartyWindows: vi.fn(),
  focusClient: vi.fn(async () => true),
  openCharacterProfile: vi.fn(),
  running: [],
  wardenNicks: { byChar: new Map(), byPid: new Map() }
}));

vi.mock('../js/core/storage.js', () => ({
  persist: vi.fn(async () => {}),
  saveNow: vi.fn(async () => {}),
  isTauri: () => true
}));
vi.mock('../js/modules/launcher/partyLaunch.js', () => ({
  launchGroup: mocks.launchGroup,
  launchPartyByName: vi.fn(),
  closePartyWindows: mocks.closePartyWindows,
  signPartyWindows: mocks.signPartyWindows
}));
vi.mock('../js/modules/launcher/launch.js', () => ({
  hasGameCenterPath: () => true,
  loginStatusText: () => '',
  launchContext: () => ({ gameCenters: [], preferredId: '' }),
  focusClient: mocks.focusClient
}));
// Список запущенных окон: кэш общий на приложение, поэтому подменяем его
vi.mock('../js/modules/launcher/runningWindows.js', () => ({
  runningWindows: () => mocks.running,
  onRunningWindows: () => () => {},
  windowOfCharacter: charId => mocks.running.find(r => r.known && String(r.charId) === String(charId)) || null
}));
vi.mock('../js/modules/warden/liveSync.js', () => ({
  wardenGameNicknames: () => mocks.wardenNicks
}));
vi.mock('../js/core/ui.js', () => ({
  toast: vi.fn(),
  confirmModal: vi.fn(async () => true),
  showModal: vi.fn(),
  closeModal: vi.fn()
}));
vi.mock('../js/modules/characters/profileView.js', () => ({
  openCharacterProfile: mocks.openCharacterProfile
}));

let state, renderParties;

const cards = () => [...document.querySelectorAll('.pt-card')];
const cardOf = name => cards().find(c => c.dataset.partyName === name);
const signBtn = name => cardOf(name)?.querySelector('.sign-party-action-btn');

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.running = [];
  mocks.wardenNicks = { byChar: new Map(), byPid: new Map() };
  document.body.innerHTML =
    '<div id="party-summary"></div><div id="party-list"></div><div id="modal-root"></div><div id="toast-root"></div>';
  ({ state } = await import('../js/core/state.js'));
  ({ renderPartiesGrid: renderParties } = await import('../js/modules/parties/renderer.js'));
  state.parties = [
    { id: 'p1', name: 'Основа', order: 1 },
    { id: 'p2', name: 'Фарм', order: 2 }
  ];
  state.characters = [
    {
      id: 'a',
      nick: 'Аа',
      class: 'Воин',
      partyIds: ['p1'],
      mainPartyId: 'p1',
      isLoggedIn: true,
      launch: { gcPath: 'D:\\GC', gcAccount: true }
    },
    {
      id: 'b',
      nick: 'Бб',
      class: 'Маг',
      partyIds: ['p2'],
      mainPartyId: 'p2',
      isLoggedIn: false,
      launch: { gcPath: 'D:\\GC', gcAccount: true }
    }
  ];
});

describe('кнопка подписи окон в карточке пати', () => {
  it('появляется у пати с запущенными окнами и стоит рядом с «Запустить»', () => {
    mocks.running = [{ charId: 'a', known: true, nick: 'Аа' }];
    renderParties();
    const btn = signBtn('Основа');
    expect(btn).not.toBeNull();
    expect(btn.closest('.pt-actions')).toBe(cardOf('Основа').querySelector('.pt-actions'));
    expect(cardOf('Основа').querySelector('.launch-party-action-btn')).not.toBeNull();
    // У другой пати своих окон нет — и кнопки у неё нет
    expect(signBtn('Фарм')).toBeNull();
  });

  it('без запущенных окон кнопки нет: подписывать нечего', () => {
    renderParties();
    expect(signBtn('Основа')).toBeNull();
    expect(signBtn('Фарм')).toBeNull();
  });

  it('клик подписывает окна именно этой пати и не раскрывает карточку', async () => {
    mocks.running = [{ charId: 'a', known: true, nick: 'Аа' }];
    renderParties();
    const card = cardOf('Основа');
    signBtn('Основа').click();
    await vi.waitFor(() => expect(mocks.signPartyWindows).toHaveBeenCalledWith('Основа'));
    expect(card.classList.contains('is-expanded')).toBe(false);
  });

  it('в подписи карточки в игре только участники этой пати с запущенным окном', () => {
    state.characters.push({
      id: 'c',
      nick: 'Вв',
      class: 'Лучник',
      partyIds: ['p1'],
      mainPartyId: 'p1',
      isLoggedIn: true,
      launch: { gcPath: 'D:\\GC', gcAccount: true }
    });
    mocks.running = [
      { charId: 'a', known: true, nick: 'Аа' },
      { charId: 'c', known: true, nick: 'Вв' },
      { charId: 'b', known: true, nick: 'Бб' },
      { charId: 'x', known: true, nick: 'Чужой' },
      { charId: 'a', known: false, nick: 'Нераспознанное' }
    ];
    renderParties();
    const osnovaSub = cardOf('Основа').querySelector('.pt-sub').textContent;
    expect(osnovaSub).toContain('в игре: Аа, Вв');
    expect(osnovaSub).not.toContain('Бб');
    expect(osnovaSub).not.toContain('Чужой');
    expect(osnovaSub).not.toContain('Нераспознанное');
    const farmSub = cardOf('Фарм').querySelector('.pt-sub').textContent;
    expect(farmSub).toContain('в игре: Бб');
    expect(farmSub).not.toContain('Аа');
    expect(cardOf('Основа').querySelector('.pt-member[data-char-id="a"] .pt-dot').title).toBe('В игре');
    expect(cardOf('Фарм').querySelector('.pt-member[data-char-id="b"] .pt-dot').title).toBe('В игре');
  });

  it('без запущенных окон в карточке написано «в игре: никого»', () => {
    mocks.running = [];
    renderParties();
    expect(cardOf('Основа').querySelector('.pt-sub').textContent).toContain('в игре: никого');
  });

  it('в игре пишет реальный ник из Warden, а не перезаписанную подпись окна или карточки', () => {
    mocks.running = [{ charId: 'a', known: true, nick: 'СтараяПодпись', pid: 101 }];
    mocks.wardenNicks = {
      byChar: new Map([['a', 'РеальныйНик']]),
      byPid: new Map([['101', 'РеальныйНик']])
    };
    renderParties();
    const sub = cardOf('Основа').querySelector('.pt-sub').textContent;
    expect(sub).toContain('в игре: РеальныйНик');
    expect(sub).not.toContain('СтараяПодпись');
    expect(sub).not.toContain('Аа');
  });

  it('клик по участнику с запущенным окном переключает на окно, «Открыть» ведёт в профиль', async () => {
    mocks.running = [{ charId: 'a', known: true, nick: 'Аа', pid: 101 }];
    renderParties();
    const row = cardOf('Основа').querySelector('.party-member-row[data-char-id="a"]');
    row.click();
    await vi.waitFor(() => expect(mocks.focusClient).toHaveBeenCalledWith(101));
    expect(mocks.openCharacterProfile).not.toHaveBeenCalled();

    row.querySelector('.open-profile-btn').click();
    expect(mocks.openCharacterProfile).toHaveBeenCalledWith(state.characters[0]);
  });

  it('если окно персонажа не запущено, клик по строке открывает профиль', () => {
    mocks.running = [];
    renderParties();
    cardOf('Основа').querySelector('.party-member-row[data-char-id="a"]').click();
    expect(mocks.openCharacterProfile).toHaveBeenCalledWith(state.characters[0]);
    expect(mocks.focusClient).not.toHaveBeenCalled();
  });

  it('живой состав в игре у каждой пати показывает только участников этой пати', () => {
    state.parties.push({ id: 'p3', name: 'Третья', order: 3 });
    state.characters.push({
      id: 'c',
      nick: 'Вв',
      class: 'Лучник',
      partyIds: ['p3'],
      mainPartyId: 'p3',
      gameCharacterId: 3
    });
    const team = {
      leaderId: 1,
      updatedAt: '2026-12-28T10:00:00.000Z',
      members: [
        { id: 1, nick: 'Аа', appCharacterId: 'a' },
        { id: 2, nick: 'Бб', appCharacterId: 'b' }
      ]
    };
    state.characters[0].gameCharacterId = 1;
    state.characters[1].gameCharacterId = 2;
    state.characters[0].gameTeam = team;
    state.characters[1].gameTeam = team;
    state.characters[2].gameTeam = team;
    renderParties();

    const osnovaLive = cardOf('Основа').querySelector('.pt-live-team')?.textContent || '';
    expect(osnovaLive).toContain('Аа');
    expect(osnovaLive).not.toContain('Бб');
    const farmLive = cardOf('Фарм').querySelector('.pt-live-team')?.textContent || '';
    expect(farmLive).toContain('Бб');
    expect(farmLive).not.toContain('Аа');
    // В пати, где участников из этой игры нет, чужой состав не показывается
    expect(cardOf('Третья').querySelector('.pt-live-team')).toBeNull();
  });
});
