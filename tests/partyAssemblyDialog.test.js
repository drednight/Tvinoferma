// Окно «Собрать пати»: запущенные окна показывают только участников этой пати,
// а новые настройки пакетного подтверждения уходят в запуск сборки.
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  running: [],
  refresh: vi.fn(async () => true),
  run: vi.fn(),
  config: null
}));

vi.mock('../js/modules/launcher/runningWindows.js', () => ({
  runningWindows: () => mocks.running,
  refreshRunningWindows: mocks.refresh
}));
vi.mock('../js/modules/gameMacros/runtime.js', () => ({
  config: () => mocks.config,
  runPartyAssembly: (...args) => mocks.run(...args),
  stop: vi.fn(),
  pickPoint: vi.fn(),
  configure: vi.fn(),
  snapshot: () => ({ hotkeysEnabled: true, hotkeyFailures: [] }),
  inspectPartyAssembly: vi.fn()
}));
vi.mock('../js/core/storage.js', () => ({
  persist: vi.fn(async () => {}),
  saveNow: vi.fn(async () => {}),
  isTauri: () => true
}));
vi.mock('../js/core/ui.js', () => ({
  toast: vi.fn(),
  confirmModal: vi.fn(async () => true),
  showModal: vi.fn(),
  closeModal: vi.fn()
}));

const points = [
  {
    id: 'p0',
    name: 'Пати: кнопка «Социальные действия»',
    uiScale: 'Ручная',
    x: 5,
    y: 5,
    width: 1920,
    height: 1080,
    dpi: 96
  },
  { id: 'p1', name: 'Пати: кнопка открытия', uiScale: 'Ручная', x: 10, y: 10, width: 1920, height: 1080, dpi: 96 },
  { id: 'p2', name: 'Пати: поле ника', uiScale: 'Ручная', x: 20, y: 20, width: 1920, height: 1080, dpi: 96 },
  {
    id: 'p3',
    name: 'Пати: отправить приглашение',
    uiScale: 'Ручная',
    x: 30,
    y: 30,
    width: 1920,
    height: 1080,
    dpi: 96
  },
  { id: 'p4', name: 'Пати: иконка !', uiScale: 'Ручная', x: 40, y: 40, width: 1920, height: 1080, dpi: 96 },
  { id: 'p5', name: 'Пати: кнопка «Да»', uiScale: 'Ручная', x: 50, y: 50, width: 1920, height: 1080, dpi: 96 }
];

let state, openPartyAssemblyDialog;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.running = [];
  mocks.refresh.mockResolvedValue(true);
  mocks.run.mockResolvedValue({ invited: 2, autoAccepted: 1, elapsedMs: 1234, skipped: [] });
  document.body.innerHTML = '<div id="modal-root"></div>';
  ({ state } = await import('../js/core/state.js'));
  state.parties = [
    { id: 'p', name: 'Основа' },
    { id: 'other', name: 'Другая' }
  ];
  state.characters = [
    { id: 'a', nick: 'Альфа', class: 'Жрец', partyIds: ['p'], mainPartyId: 'p' },
    { id: 'b', nick: 'Бета', class: 'Воин', partyIds: ['p'], mainPartyId: 'p' },
    { id: 'c', nick: 'Гамма', class: 'Маг', partyIds: ['other'], mainPartyId: 'other' }
  ];
  state.archivedCharacters = [];
  state.settings.gameMacros = {
    points,
    leaders: { p: 'a' },
    partyHotkeys: {},
    nickGroups: [],
    commands: []
  };
  mocks.config = state.settings.gameMacros;
  ({ openPartyAssemblyDialog } = await import('../js/modules/gameMacros/partyAssembly.js'));
});

describe('окно сборки пати', () => {
  it('в списке запущенных окон показывает только участников этой пати', async () => {
    openPartyAssemblyDialog('p');
    const body = document.querySelector('.tf-dialog-body');
    expect(body.textContent).toContain('Запущенных окон этой пати не найдено');

    // Есть окно участника этой пати и окна чужих персонажей.
    mocks.running = [
      { known: true, charId: 'b', nick: 'Бета', pid: 20 },
      { known: true, charId: 'c', nick: 'Гамма', pid: 30 },
      { known: true, charId: 'x', nick: 'Чужой', pid: 40 }
    ];
    body.querySelector('[data-refresh-windows]').click();
    await vi.waitFor(() => expect(body.textContent).toContain('Запущенные окна: Бета.'));
    expect(body.textContent).not.toContain('Гамма');
    expect(body.textContent).not.toContain('Чужой');
    const options = [...body.querySelectorAll('[data-leader-override] option')].map(option => option.value);
    expect(options).toEqual(['', 'b']);
  });

  it('передаёт пакетное подтверждение, задержку, клавишу открытия и закрытие окна', async () => {
    mocks.running = [{ known: true, charId: 'b', nick: 'Бета', pid: 20 }];
    mocks.config.partyOpenKeys = { p: 'T' };
    openPartyAssemblyDialog('p');
    const body = document.querySelector('.tf-dialog-body');
    const batch = body.querySelector('[data-batch]');
    const acceptAll = body.querySelector('[data-accept-all]');
    const acceptDelay = body.querySelector('[data-accept-delay]');
    expect(batch).not.toBeNull();
    expect(batch.checked).toBe(true);
    expect(acceptAll).not.toBeNull();
    expect(acceptAll.checked).toBe(false);
    expect(acceptAll.disabled).toBe(false);
    acceptAll.checked = true;
    expect(acceptDelay.value).toBe('120');
    expect(body.querySelector('[data-delay]').value).toBe('500');
    expect(body.querySelector('[data-party-open-key]').value).toBe('T');
    expect(body.querySelector('[data-close-party]').checked).toBe(true);

    // Без окна ПЛ выбираем ведущим запущенное окно участника пати.
    const leaderSelect = body.querySelector('[data-leader-override]');
    leaderSelect.value = 'b';
    leaderSelect.dispatchEvent(new Event('change', { bubbles: true }));
    // С заданной клавишей открытия точки social/party не обязательны.
    const social = body.querySelector('[data-role="social"]');
    const party = body.querySelector('[data-role="party"]');
    social.value = '';
    party.value = '';
    social.dispatchEvent(new Event('change', { bubbles: true }));
    acceptDelay.value = '150';
    batch.checked = false;
    batch.dispatchEvent(new Event('change', { bubbles: true }));
    expect(acceptAll.disabled).toBe(true);
    expect(acceptAll.checked).toBe(false);
    const runBtn = document.querySelector('[data-run]');
    expect(runBtn.disabled).toBe(false);
    runBtn.click();

    await vi.waitFor(() => expect(mocks.run).toHaveBeenCalled());
    expect(mocks.run).toHaveBeenCalledWith(
      'p',
      expect.objectContaining({
        delayMs: 500,
        acceptSwitchMs: 150,
        batch: false,
        acceptAll: false,
        closeParty: true,
        partyOpenKey: 'T',
        leaderCharId: 'b',
        points: { social: '', party: '', nick: 'p2', invite: 'p3', notify: 'p4', accept: 'p5' }
      })
    );
  });

  it('передаёт галочку одновременного принятия приглашений во всех окнах', async () => {
    mocks.running = [{ known: true, charId: 'b', nick: 'Бета', pid: 20 }];
    mocks.config.partyOpenKeys = { p: 'T' };
    openPartyAssemblyDialog('p');
    const body = document.querySelector('.tf-dialog-body');
    const leaderSelect = body.querySelector('[data-leader-override]');
    leaderSelect.value = 'b';
    leaderSelect.dispatchEvent(new Event('change', { bubbles: true }));
    body.querySelector('[data-accept-all]').checked = true;
    document.querySelector('[data-run]').click();
    await vi.waitFor(() => expect(mocks.run).toHaveBeenCalled());
    expect(mocks.run).toHaveBeenCalledWith(
      'p',
      expect.objectContaining({ batch: true, acceptAll: true, partyOpenKey: 'T' })
    );
  });
});
