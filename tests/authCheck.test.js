import { describe, it, expect, beforeEach, vi } from 'vitest';

// Ручная проверка входа и отмена массовой проверки (issue #21)
const mocks = vi.hoisted(() => ({ calls: [], release: null, gate: null, balCalls: [], closed: 0 }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => ({})) }));
vi.mock('../js/core/storage.js', () => ({ persist: vi.fn(async () => {}), saveNow: vi.fn(async () => {}) }));
vi.mock('../js/core/ui.js', () => ({
  toast: vi.fn(),
  showModal: vi.fn(),
  closeModal: vi.fn(),
  confirmModal: vi.fn(async () => true)
}));
vi.mock('../js/modules/characters/list.js', () => ({ renderCharacters: vi.fn() }));
vi.mock('../js/modules/parties/index.js', () => ({ renderParties: vi.fn() }));
vi.mock('../js/modules/marathons/siteSync.js', () => ({
  onCharMarathonData: vi.fn(),
  syncAllActiveMarathons: vi.fn()
}));
vi.mock('../js/modules/sync/getBalance.js', () => ({
  getCharacterBalance: vi.fn(async charId => {
    mocks.balCalls.push(charId);
    if (mocks.gate) await mocks.gate;
    return { charId, balance: 28.5, error: null };
  })
}));
vi.mock('../js/modules/sync/checkAuth.js', () => ({
  closeAuthPopups: vi.fn(async () => mocks.closed),
  checkCharacterAuth: vi.fn(async charId => {
    mocks.calls.push(charId);
    if (mocks.gate) await mocks.gate; // первая проверка «висит», пока тест не отпустит
    return charId === 'bad'
      ? { charId, status: 'offline', reason: 'not_logged_in' }
      : { charId, status: 'online', reason: null };
  })
}));

let state, sync, authStatus, authDetails, startTask;
const mk = id => ({ id, nick: id, isLoggedIn: true, lastLoginCheck: null });

// Ответы по умолчанию. Тесты про пропуск подменяют их, поэтому стандартные возвращаем
// в beforeEach: иначе подмена утекла бы в следующие тесты (мок живёт весь файл).
const defaultAuth = async charId => {
  mocks.calls.push(charId);
  if (mocks.gate) await mocks.gate; // первая проверка «висит», пока тест не отпустит
  return charId === 'bad'
    ? { charId, status: 'offline', reason: 'not_logged_in' }
    : { charId, status: 'online', reason: null };
};
const defaultBalance = async charId => {
  mocks.balCalls.push(charId);
  if (mocks.gate) await mocks.gate;
  return { charId, balance: 28.5, error: null };
};

beforeEach(async () => {
  vi.resetModules();
  mocks.calls.length = 0;
  mocks.balCalls.length = 0;
  mocks.gate = null;
  mocks.closed = 0;
  ({ state } = await import('../js/core/state.js'));
  // authIntervalHours: 0 — иначе к статусу дописывается «автопроверка …» и проверки текста ниже видят лишнее
  state.settings = { scripts: { concurrency: 1, retries: 0, retryDelayMs: 0, authIntervalHours: 0 } };
  (await import('../js/modules/sync/checkAuth.js')).checkCharacterAuth.mockImplementation(defaultAuth);
  (await import('../js/modules/sync/getBalance.js')).getCharacterBalance.mockImplementation(defaultBalance);
  sync = await import('../js/modules/sync/syncManager.js');
  authStatus = await import('../js/modules/sync/authStatus.js');
  ({ authDetails } = authStatus);
  ({ startTask } = await import('../js/core/taskLog.js'));
  // Здоровье парсеров проверяем «с нуля»: иначе состояние прошлых тестов сделало бы проверку неверной
  (await import('../js/core/parserHealth.js')).resetParserHealth();
});

describe('authDetails: результат и время последней проверки', () => {
  it('не проверялся / онлайн / оффлайн с понятной причиной', () => {
    expect(authDetails({ id: 'a' })).toBe('Оффлайн · ещё не проверялся');
    // Время проверки показывается по Москве, поэтому момент задаётся явным UTC:
    // 15:20 UTC = 18:20 МСК. Без «Z» JS счёл бы строку местным временем и на CI (UTC)
    // получилось бы другое значение — тест зависел бы от пояса машины.
    expect(authDetails({ id: 'a', isLoggedIn: true, lastLoginCheck: '2026-10-02T15:20:00Z' })).toMatch(
      /^Онлайн · проверено 02\.10\.2026 18:20$/
    );
    expect(
      authDetails({
        id: 'a',
        isLoggedIn: false,
        lastLoginReason: 'not_logged_in',
        lastLoginCheck: '2026-10-02T15:20:00Z'
      })
    ).toBe('Оффлайн: не выполнен вход на сайт · проверено 02.10.2026 18:20');
  });
});

describe('refreshAuthFor: ручная проверка одного персонажа', () => {
  it('онлайн: пишет время; оффлайн: причину', async () => {
    const ok = mk('ok'),
      bad = mk('bad');
    state.characters = [ok, bad];
    await sync.refreshAuthFor(ok);
    expect(ok.isLoggedIn).toBe(true);
    expect(ok.lastLoginCheck).toBeTruthy();
    expect(ok.lastLoginReason).toBeNull();
    await sync.refreshAuthFor(bad);
    expect(bad.isLoggedIn).toBe(false);
    expect(bad.lastLoginReason).toBe('not_logged_in');
    expect(authDetails(bad)).toMatch(/Оффлайн: не выполнен вход на сайт · проверено/);
  });
});

describe('автопроверка при запуске: интервал по времени последней проверки', () => {
  const hoursAgo = h => new Date(Date.now() - h * 3600_000).toISOString();

  beforeEach(() => {
    state.settings.scripts = { ...state.settings.scripts, authIntervalHours: 6 };
    state.settings.freshness = { ...(state.settings.freshness || {}), loginHours: 24 };
  });

  it('свежепроверенных не трогаем, устаревших и непроверенных — проверяем', () => {
    state.characters = [
      { id: 'fresh', nick: 'Свежий', isLoggedIn: true, lastLoginCheck: hoursAgo(2) },
      { id: 'stale', nick: 'Устаревший', isLoggedIn: true, lastLoginCheck: hoursAgo(8) },
      { id: 'never', nick: 'Новый', isLoggedIn: null, lastLoginCheck: null },
      // Раньше отбор шёл по isLoggedIn === true, и персонаж с «нет входа» выпадал навсегда.
      // Интервал применяется ко всем: пора проверить — значит пора.
      { id: 'offline', nick: 'Без входа', isLoggedIn: false, lastLoginCheck: hoursAgo(8) }
    ];
    expect(sync.authCheckCandidates(state.characters).map(r => r.char.id)).toEqual(['stale', 'never', 'offline']);
  });

  it('интервал — отдельная настройка, а не порог устаревания данных', () => {
    state.characters = [{ id: 'a', isLoggedIn: true, lastLoginCheck: hoursAgo(2) }];
    // Подсветка устаревания может стоять хоть 720 ч, интервал автопроверки от неё не зависит
    state.settings.freshness.loginHours = 720;
    expect(sync.authCheckCandidates(state.characters)).toHaveLength(0);
    state.settings.scripts.authIntervalHours = 1; // пользователь поставил час
    expect(sync.authCheckCandidates(state.characters).map(r => r.char.id)).toEqual(['a']);
  });

  it('интервал 0 — автопроверка выключена, проверяются только непроверенные', () => {
    state.settings.scripts.authIntervalHours = 0;
    state.characters = [
      { id: 'old', isLoggedIn: true, lastLoginCheck: hoursAgo(500) },
      { id: 'never', isLoggedIn: true, lastLoginCheck: null }
    ];
    expect(sync.authCheckCandidates(state.characters).map(r => r.char.id)).toEqual(['never']);
  });

  it('ручная проверка входа обходит интервал', async () => {
    // Кнопка «проверить сейчас» должна работать всегда, иначе нельзя починить персонажа вручную
    const char = { id: 'a', nick: 'Аа', isLoggedIn: true, lastLoginCheck: hoursAgo(1) };
    state.characters = [char];
    await sync.refreshAuthFor(char);
    expect(mocks.calls).toEqual(['a']);
  });

  it('при запуске проверяются только кандидаты, а не все подряд', async () => {
    const fresh = { id: 'fresh', nick: 'Свежий', isLoggedIn: true, lastLoginCheck: hoursAgo(1) };
    const stale = { id: 'stale', nick: 'Устаревший', isLoggedIn: true, lastLoginCheck: hoursAgo(8) };
    state.characters = [fresh, stale];
    await sync.verifySavedLoginsOnStartup({ quiet: true });
    expect(mocks.calls).toEqual(['stale']);
  });
});

describe('статус входа: когда следующая автопроверка', () => {
  const NOW = Date.parse('2026-10-09T12:00:00Z');
  const at = hoursAgo => new Date(NOW - hoursAgo * 3600_000).toISOString();
  const S = { scripts: { authIntervalHours: 6 } };

  it('остаток интервала словами: минуты, часы, «сейчас», выключено', () => {
    expect(authStatus.nextAutoAuthText(at(0), S, NOW)).toBe('через 6 ч');
    expect(authStatus.nextAutoAuthText(at(5.5), S, NOW)).toBe('через 30 мин');
    expect(authStatus.nextAutoAuthText(at(2), S, NOW)).toBe('через 4 ч');
    expect(authStatus.nextAutoAuthText(at(9), S, NOW)).toBe('сейчас'); // интервал вышел
    // Никогда не проверялся: ждать нечего
    expect(authStatus.nextAutoAuthText(null, S, NOW)).toBe('сейчас');
    // Автопроверка выключена — дописывать нечего
    expect(authStatus.nextAutoAuthText(at(0), { scripts: { authIntervalHours: 0 } }, NOW)).toBe('');
  });

  it('в статусе персонажа видно, когда будет следующая проверка', () => {
    state.settings.scripts = { authIntervalHours: 6 };
    const char = { id: 'a', isLoggedIn: true, lastLoginCheck: new Date(NOW - 2 * 3600_000).toISOString() };
    expect(authStatus.authDetails(char, NOW)).toContain('автопроверка через 4 ч');
    // Дробный остаток не округляем до нуля: «через 0 ч» — это не «осталось 40 минут»
    expect(authStatus.nextAutoAuthText(at(0), { scripts: { authIntervalHours: 1 } }, NOW)).toBe('через 1 ч');
    expect(authStatus.nextAutoAuthText(at(0), { scripts: { authIntervalHours: 1.5 } }, NOW)).toBe('через 1,5 ч');
    expect(authStatus.nextAutoAuthText(at(0), { scripts: { authIntervalHours: 0.5 } }, NOW)).toBe('через 30 мин');
  });
});

describe('сетевая ошибка не считается выходом из аккаунта', () => {
  it('таймаут, проверка безопасности, pending и ошибка скрипта сохраняют вход и время подтверждения', async () => {
    const char = {
      id: 'a',
      nick: 'Аа',
      isLoggedIn: true,
      lastLoginCheck: '2026-10-02T15:20:00Z',
      lastLoginReason: null
    };
    state.characters = [char];
    for (const reason of ['timeout', 'challenge', 'pending', 'exception_test']) {
      const res = sync.applyLoginResult({ charId: 'a', status: 'offline', reason });
      expect(res).toMatchObject({ changed: false });
      expect(char.isLoggedIn).toBe(true);
      expect(char.lastLoginCheck).toBe('2026-10-02T15:20:00Z');
      expect(char.lastLoginReason).toBeNull();
    }
    const { getParserHealth } = await import('../js/core/parserHealth.js');
    expect(getParserHealth().auth.status).toBe('layout_changed');
  });

  it('явный ответ сайта not_logged_in переводит в оффлайн и обновляет причину и время', () => {
    const char = { id: 'a', nick: 'Аа', isLoggedIn: true, lastLoginCheck: '2026-10-02T15:20:00Z' };
    state.characters = [char];
    const res = sync.applyLoginResult({ charId: 'a', status: 'offline', reason: 'not_logged_in' });
    expect(res).toMatchObject({ changed: true });
    expect(char.isLoggedIn).toBe(false);
    expect(char.lastLoginReason).toBe('not_logged_in');
    expect(char.lastLoginCheck).not.toBe('2026-10-02T15:20:00Z');
  });

  it('массовая проверка при таймауте не сбрасывает isLoggedIn', async () => {
    const char = mk('slow');
    state.characters = [char];
    const { checkCharacterAuth } = await import('../js/modules/sync/checkAuth.js');
    checkCharacterAuth.mockImplementation(async charId => ({ charId, status: 'offline', reason: 'timeout' }));
    await sync.runAuthChecks([char], { baseTimeout: 1 });
    expect(char.isLoggedIn).toBe(true);
    expect(char.lastLoginCheck).toBeNull();
  });

  it('ошибка сети при обновлении баланса не сбрасывает вход', () => {
    const char = { id: 'a', nick: 'Аа', isLoggedIn: true, ancientCoins: 100 };
    state.characters = [char];
    sync.applyBalanceResult({ charId: 'a', balance: null, error: 'timeout' });
    expect(char.isLoggedIn).toBe(true);
    expect(char.ancientCoins).toBe(100);
  });
});

describe('открытое окно персонажа: пропуск вместо переключения страницы', () => {
  it('проверка входа не трогает статус, время проверки и здоровье парсеров', async () => {
    const char = { id: 'a', nick: 'Аа', isLoggedIn: false, lastLoginReason: 'not_logged_in', lastLoginCheck: null };
    state.characters = [char];
    const res = sync.applyLoginResult({ charId: 'a', status: 'skipped', reason: 'window_open', skipped: true });
    expect(res.changed).toBe(false);
    // Прежний статус и время не меняются: мы не проверяли, а не «нет входа»
    expect(char.isLoggedIn).toBe(false);
    expect(char.lastLoginReason).toBe('not_logged_in');
    expect(char.lastLoginCheck).toBeNull();
    const { getParserHealth } = await import('../js/core/parserHealth.js');
    expect(getParserHealth().auth.status).toBeNull();
  });

  it('массовая проверка считает такого персонажа пропущенным, а не оффлайн', async () => {
    const busy = { id: 'busy', nick: 'Бб', isLoggedIn: true };
    const ok = { id: 'ok', nick: 'Ок', isLoggedIn: true };
    state.characters = [busy, ok];
    const { checkCharacterAuth } = await import('../js/modules/sync/checkAuth.js');
    checkCharacterAuth.mockImplementation(async charId => {
      mocks.calls.push(charId);
      return charId === 'busy'
        ? { charId, status: 'skipped', reason: 'window_open', skipped: true }
        : { charId, status: 'online', reason: null };
    });

    const res = await sync.runAuthChecks([busy, ok]);
    expect(res.busy).toEqual(['Бб']);
    expect(res.online).toBe(1);
    expect(res.offline).toEqual([]); // «пропущен» ≠ «нет входа»
    expect(busy.isLoggedIn).toBe(true); // статус прежний
  });

  it('в журнале видно, что персонаж пропущен', async () => {
    const { startTask } = await import('../js/core/taskLog.js');
    const char = { id: 'busy', nick: 'Бб', isLoggedIn: true };
    state.characters = [char];
    const task = startTask('Проверка входа', { dock: false });
    task.watch('char:busy');
    sync.applyLoginResult({ charId: 'busy', status: 'skipped', reason: 'window_open', skipped: true });
    expect(task.entries.some(e => e.level === 'warn' && /пропущен/.test(e.message))).toBe(true);
    task.finish('Готово', 'warn');
  });

  it('баланс: открытое окно — пропуск, а не ошибка (прежние монеты и вход не трогаем)', async () => {
    const char = { id: 'a', nick: 'Аа', isLoggedIn: true, ancientCoins: 100 };
    state.characters = [char];
    const res = sync.applyBalanceResult({ charId: 'a', balance: null, error: 'window_open', skipped: true });
    expect(res.skipped).toBe(true);
    expect(res.changed).toBe(false);
    expect(char.ancientCoins).toBe(100);
    expect(char.isLoggedIn).toBe(true);
    const { getParserHealth } = await import('../js/core/parserHealth.js');
    expect(getParserHealth().balance.status).toBeNull();
  });

  it('массовое обновление балансов: пропущенные отдельно от ошибок', async () => {
    const busy = { id: 'busy', nick: 'Бб', isLoggedIn: true, ancientCoins: 5 };
    const ok = { id: 'ok', nick: 'Ок', isLoggedIn: true, ancientCoins: 0 };
    state.characters = [busy, ok];
    const { getCharacterBalance } = await import('../js/modules/sync/getBalance.js');
    getCharacterBalance.mockImplementation(async charId => {
      mocks.balCalls.push(charId);
      return charId === 'busy'
        ? { charId, balance: null, error: 'window_open', skipped: true }
        : { charId, balance: 28.5, error: null };
    });

    const res = await sync.refreshAllBalances([busy, ok]);
    expect(res.skipped).toBe(1);
    expect(res.updated).toBe(1);
    expect(res.failed).toBe(0);
  });

  it('Rust: проверка входа читает видимое окно без перехода, а остальные скрипты его не берут', async () => {
    const { readFileSync } = await import('node:fs');
    const auth = readFileSync('src-tauri/src/auth.rs', 'utf8');
    const visible = readFileSync('src-tauri/src/scripts/check_auth_visible.js', 'utf8');
    const balance = readFileSync('src-tauri/src/balance.rs', 'utf8');
    const windows = readFileSync('src-tauri/src/windows.rs', 'utf8');
    // Проверка входа сначала читает признаки на открытой странице pwonline.ru,
    // и только при нераспознанном состоянии сообщает о пропуске.
    expect(auth).toMatch(/window_is_open[\s\S]*?check_visible_login/);
    expect(auth).toMatch(/check_visible_login[\s\S]*?окно занято, персонаж пропущен/);
    expect(auth).toContain('check_auth_visible.js');
    expect(visible).toContain('auth.loginButton');
    expect(visible).toContain('auth.nick');
    expect(visible).not.toContain('window.location.href');
    expect(visible).not.toContain('window.location.assign');
    expect(balance).toMatch(/window_is_open[\s\S]{0,200}окно занято, персонаж пропущен/);
    // Центральная функция не отдаёт видимое окно ни одному скрипту
    expect(windows).toMatch(/get_or_create_hidden_window[\s\S]{0,900}is_visible[\s\S]{0,120}ERR_WINDOW_OPEN/);
    // Сканирование тоже не берёт окно, в котором работает пользователь
    expect(windows).toMatch(/pick_scan_window[\s\S]{0,600}!window\.is_visible/);
  });
});

describe('отмена массовой проверки', () => {
  it('Task.cancel вызывает onCancel один раз и пишет в журнал', () => {
    const t = startTask('x', { cancelable: true, dock: false });
    const fn = vi.fn();
    t.onCancel(fn);
    t.cancel();
    t.cancel();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(t.cancelled).toBe(true);
    t.finish('', 'warn');
    t.cancel(); // после завершения — игнорируется
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('после отмены оставшиеся персонажи не проверяются и их статус не меняется', async () => {
    const chars = ['a', 'b', 'c', 'd'].map(mk);
    state.characters = chars;
    let open;
    mocks.gate = new Promise(r => {
      open = r;
    });
    const pending = sync.runAuthChecks(chars, { title: 'тест', baseTimeout: 1 });
    await vi.waitFor(() => expect(mocks.calls).toEqual(['a'])); // concurrency = 1: идёт только первая
    // Останавливаем так же, как пользователь: кнопкой «■» на плашке скриптов в шапке.
    // В выпадающем списке задач кнопок нет намеренно — он только показывает состояние.
    const btn = await vi.waitFor(() => {
      const el = document.querySelector('[data-dock-stop]');
      expect(el).not.toBeNull();
      return el;
    });
    btn.click();
    open();
    const res = await pending;
    expect(res.cancelled).toBe(true);
    expect(mocks.calls).toEqual(['a']); // b, c, d даже не запускались
    expect(res.skipped).toBe(3);
    // Б, В, Г не трогаем вообще. А прерван на середине, поэтому результат не применяется:
    // прежний статус остаётся, отметки о проверке нет.
    expect(chars.slice(1).map(c => c.isLoggedIn)).toEqual([true, true, true]);
    expect(chars.slice(1).every(c => !c.lastLoginCheck)).toBe(true);
    expect(chars[0].isLoggedIn).toBe(true);
    expect(chars[0].lastLoginCheck).toBeFalsy();
    expect(state.ui.authCheck).toEqual({}); // «Проверка…» снято у всех
  });
});

describe('отмена массового обновления балансов', () => {
  it('после «Отмена» остальные персонажи не запрашиваются, итог — «Отменено»', async () => {
    const chars = ['a', 'b', 'c'].map(mk);
    state.characters = chars;
    let open;
    mocks.gate = new Promise(r => {
      open = r;
    });
    const pending = sync.refreshAllBalances(chars);
    await vi.waitFor(() => expect(mocks.balCalls).toEqual(['a']));
    const btn = await vi.waitFor(() => {
      const el = document.querySelector('[data-dock-stop]');
      expect(el).not.toBeNull();
      return el;
    });
    btn.click();
    open();
    const res = await pending;
    expect(res.cancelled).toBe(true);
    expect(res.updated).toBe(1);
    expect(mocks.balCalls).toEqual(['a']);
    expect(chars[0].ancientCoins).toBe(28.5);
    expect(chars[1].ancientCoins ?? 0).toBe(0);
  });
  it('для одного персонажа кнопки «Отмена» нет', async () => {
    const c = mk('a');
    state.characters = [c];
    mocks.gate = new Promise(() => {});
    sync.refreshAllBalances([c]);
    await vi.waitFor(() => expect(mocks.balCalls).toEqual(['a']));
    expect(document.querySelector('[data-task-cancel]')).toBeNull();
  });
});

describe('открытие сайта вручную', () => {
  it('пока идёт проверка персонажа, окно не открывается', async () => {
    const { invoke } = await import('@tauri-apps/api/core');
    invoke.mockClear();
    state.characters = [mk('a')];
    state.ui.authCheck = { a: 'checking' };
    expect(sync.isCheckInProgress('a')).toBe(true);
    await sync.openSyncHelper('a');
    expect(invoke).not.toHaveBeenCalledWith('open_sync_window', expect.anything());
    state.ui.authCheck = {};
    await sync.openSyncHelper('a');
    expect(invoke).toHaveBeenCalledWith('open_sync_window', expect.anything());
  });
});

describe('закрытие окна браузера', () => {
  it('метка окна и метка окна авторизации дают id персонажа', () => {
    expect(sync.charIdFromWindowLabel('sync-win-DragonSlayer_1')).toBe('DragonSlayer_1');
    // Раньше закрытие окна авторизации не давало эффекта: id получался «popup-<id>-<N>»
    expect(sync.charIdFromWindowLabel('popup-sync-win-DragonSlayer_1-1')).toBe('DragonSlayer_1');
    expect(sync.charIdFromWindowLabel('popup-sync-win-a-b-12')).toBe('a-b');
    // Ник с дефисом: у основного окна «-b» — часть id, а не номер окна
    expect(sync.charIdFromWindowLabel('sync-win-a-b')).toBe('a-b');
    expect(sync.charIdFromWindowLabel('main')).toBeNull();
    expect(sync.charIdFromWindowLabel('sync-win-')).toBeNull();
  });

  it('закрытие окна авторизации перепроверяет вход и закрывает оставшиеся окна', async () => {
    const { closeAuthPopups } = await import('../js/modules/sync/checkAuth.js');
    const { toast } = await import('../js/core/ui.js');
    mocks.closed = 1;
    state.characters = [mk('a')];

    await sync.handleBrowserWindowClosed('popup-sync-win-a-1');

    // Вход подтверждён → перепроверка выполнена и лишние окна авторизации закрыты
    await vi.waitFor(() => expect(mocks.calls).toEqual(['a']));
    await vi.waitFor(() => expect(closeAuthPopups).toHaveBeenCalledWith('a'));
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('Вход выполнен'), 'success');
  });

  it('если вход не подтверждён, окна авторизации не трогаем', async () => {
    const { closeAuthPopups } = await import('../js/modules/sync/checkAuth.js');
    state.characters = [mk('bad')];

    await sync.handleBrowserWindowClosed('popup-sync-win-bad-1');

    await vi.waitFor(() => expect(mocks.calls).toEqual(['bad']));
    expect(state.characters[0].isLoggedIn).toBe(false);
    expect(closeAuthPopups).not.toHaveBeenCalled();
  });

  // Окно возврата OAuth (`oauth2.htm`) остаётся белым, если не закрылось само. Раньше закрытие
  // висело на событии закрытия окна — то есть на том действии, которого не происходит: окно не
  // закрылось, события не было, закрывать некому. Теперь триггер — подтверждённый вход, поэтому
  // безо всякой надежды на событие. Проверяем вход вручную, как это делает пользователь.
  it('подтверждение входа закрывает белое окно возврата (окно само не закрылось)', async () => {
    const { closeAuthPopups } = await import('../js/modules/sync/checkAuth.js');
    mocks.closed = 1;
    state.characters = [mk('a')];

    await sync.runAuthChecks([state.characters[0]]);

    await vi.waitFor(() => expect(closeAuthPopups).toHaveBeenCalledWith('a'));
    expect(state.characters[0].isLoggedIn).toBe(true);
  });

  it('окно закрывается и когда статус не менялся: сессия была жива весь вход', async () => {
    const { closeAuthPopups } = await import('../js/modules/sync/checkAuth.js');
    mocks.closed = 1;
    state.characters = [mk('a')];
    state.characters[0].isLoggedIn = true; // сессия и до входа была жива → changed === false

    await sync.runAuthChecks([state.characters[0]]);

    await vi.waitFor(() => expect(closeAuthPopups).toHaveBeenCalledWith('a'));
  });

  it('если входа нет, белое окно оставляем: код мог ещё прийти', async () => {
    const { closeAuthPopups } = await import('../js/modules/sync/checkAuth.js');
    mocks.closed = 1;
    state.characters = [mk('bad')];

    await sync.runAuthChecks([state.characters[0]]);

    await vi.waitFor(() => expect(state.characters[0].isLoggedIn).toBe(false));
    expect(closeAuthPopups).not.toHaveBeenCalled();
  });

  it('чужое окно не вызывает проверку', async () => {
    state.characters = [mk('a')];
    await sync.handleBrowserWindowClosed('main');
    await sync.handleBrowserWindowClosed('popup-sync-win-другой-1');
    expect(mocks.calls).toEqual([]);
  });
});

it('restarts progress from zero for the recheck subset and advances it per character', async () => {
  state.characters = [mk('ok'), mk('bad')];
  const { onTaskChange } = await import('../js/core/taskLog.js');
  const seen = [];
  const unsub = onTaskChange(task => {
    if (task) seen.push({ done: task.done, total: task.total, step: task.step });
  });
  try {
    await sync.runAuthChecks(state.characters);
  } finally {
    unsub();
  }
  expect(seen.some(s => s.done === 0 && s.total === 1 && s.step === 'Перепроверка входа')).toBe(true);
  expect(seen.some(s => s.done === 1 && s.total === 1 && s.step === 'Перепроверка: bad')).toBe(true);
});
