import { describe, it, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  apply: vi.fn(),
  rerender: vi.fn(),
  toast: vi.fn(),
  listener: null,
  unlisten: vi.fn()
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_name, callback) => {
    mocks.listener = callback;
    return mocks.unlisten;
  })
}));
vi.mock('../js/core/storage.js', () => ({ persist: vi.fn(async () => {}) }));
vi.mock('../js/core/ui.js', () => ({ toast: mocks.toast }));
vi.mock('../js/modules/sync/syncManager.js', () => ({
  applyLoginResult: mocks.apply,
  rerenderLists: mocks.rerender,
  scriptSettings: vi.fn(() => ({ retries: 0, retryDelayMs: 0 }))
}));

let state, autoLogin;

const mk = (id, isLoggedIn, contacts = {}) => ({
  id,
  nick: id,
  isLoggedIn,
  contacts: { email: `${id}@example.test`, password: `SECRET_${id}`, ...contacts }
});

beforeEach(async () => {
  vi.resetModules();
  mocks.invoke.mockReset();
  mocks.apply.mockReset();
  mocks.rerender.mockReset();
  mocks.toast.mockReset();
  mocks.listener = null;
  mocks.unlisten.mockReset();
  ({ state } = await import('../js/core/state.js'));
  state.settings = {
    scripts: {
      concurrency: 2,
      retries: 2,
      retryDelayMs: 0,
      authIntervalHours: 0,
      autoLoginTryGameCenter: true,
      autoLoginManualWaitSec: 60,
      autoLoginRetries: 0,
      autoLoginPauseSec: 0
    },
    launcher: { gameCenters: [], preferredGcId: '' }
  };
  state.ui = { authCheck: {} };
  mocks.apply.mockImplementation(payload => {
    const char = state.characters.find(c => c.id === payload.charId);
    if (!char) return null;
    if (payload.status === 'online') {
      char.isLoggedIn = true;
      char.lastLoginReason = null;
      char.lastLoginCheck = '2026-12-26T10:00:00.000Z';
    }
    return { char, changed: payload.status === 'online' };
  });
  autoLogin = await import('../js/modules/sync/autoLogin.js');
});

describe('autoLogin: кандидаты и контакты', () => {
  it('в автовход попадают только персонажи без подтверждённого входа', () => {
    const online = mk('online', true);
    const offline = mk('offline', false);
    const unknown = mk('unknown', null);
    expect(autoLogin.autoLoginCandidates([online, offline, unknown]).map(c => c.id)).toEqual(['offline', 'unknown']);
  });

  it('проверяет наличие и очевидный формат почты и пароля', () => {
    expect(autoLogin.loginCredentials(mk('a', false))).toEqual({
      email: 'a@example.test',
      password: 'SECRET_a'
    });
    expect(autoLogin.loginCredentials({ contacts: { email: '', password: 'x' } })).toEqual({
      reason: 'no_credentials'
    });
    expect(autoLogin.loginCredentials({ contacts: { email: 'a@b.test', password: '' } })).toEqual({
      reason: 'no_credentials'
    });
    expect(autoLogin.loginCredentials({ contacts: { email: 'bad email', password: 'x' } })).toEqual({
      reason: 'login_bad_data'
    });
    expect(autoLogin.loginCredentials({ contacts: { email: 'a@b.test', password: 'bad\0pass' } })).toEqual({
      reason: 'login_bad_data'
    });
    // Пробелы в пароле допустимы и не обрезаются.
    expect(autoLogin.loginCredentials({ contacts: { email: 'a@b.test', password: ' pass ' } })).toEqual({
      email: 'a@b.test',
      password: ' pass '
    });
  });
});

describe('runAutoLogin: массовый автоматический вход', () => {
  it('входит через сохранённые контакты, пропускает без данных и не светит секреты в журнале', async () => {
    const online = mk('online', true);
    const ok = mk('ok', false);
    const missing = mk('missing', false, { email: '', password: '' });
    const bad = mk('bad', false);
    state.characters = [online, ok, missing, bad];
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command !== 'site_auto_login') throw new Error('unexpected command');
      if (args.charId === 'ok') return { charId: 'ok', status: 'online', reason: null };
      if (args.charId === 'bad') return { charId: 'bad', status: 'offline', reason: 'bad_credentials' };
      throw new Error('unexpected char');
    });

    const { onTaskChange } = await import('../js/core/taskLog.js');
    const captured = [];
    const unsub = onTaskChange(task => {
      if (task && String(task.title || '').includes('Автовход')) captured.push(JSON.stringify(task.entries || []));
    });
    const res = await autoLogin.runAutoLogin();
    unsub();

    expect(res.online).toBe(1);
    expect(res.failed).toBe(1);
    expect(res.skipped).toBe(1);
    // Онлайн-персонажа не трогали, для missing не вызывали команду с пустыми контактами.
    expect(
      mocks.invoke.mock.calls
        .filter(([command]) => command === 'site_auto_login')
        .map(([, args]) => args.charId)
        .sort()
    ).toEqual(['bad', 'ok']);
    expect(ok.isLoggedIn).toBe(true);
    expect(ok.lastLoginCheck).toBe('2026-12-26T10:00:00.000Z');
    expect(missing.lastLoginReason).toBe('no_credentials');
    expect(bad.lastLoginReason).toBe('bad_credentials');
    expect(mocks.rerender).toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('вошли 1 из 3'), 'warning');
    // В журнал задачи и toast не попадают ни почта, ни пароль.
    const combined = JSON.stringify(mocks.toast.mock.calls) + captured.join('');
    expect(combined).not.toContain('SECRET_');
    expect(combined).not.toContain('@example.test');
  });

  it('открытое окно — пропуск, а не смена статуса входа', async () => {
    const char = mk('busy', false);
    char.lastLoginReason = 'not_logged_in';
    state.characters = [char];
    mocks.invoke.mockResolvedValue({ charId: 'busy', status: 'skipped', reason: 'window_open', skipped: true });

    const res = await autoLogin.runAutoLogin();

    expect(res.skipped).toBe(1);
    expect(res.failed).toBe(0);
    expect(char.lastLoginReason).toBe('not_logged_in');
  });

  it('ошибка IPC не раскрывается пользователю и превращается в короткий код', async () => {
    const char = mk('err', false);
    state.characters = [char];
    mocks.invoke.mockRejectedValue('raw secret: err@example.test SECRET_pass');

    const res = await autoLogin.runAutoLogin();

    expect(res.failed).toBe(1);
    expect(char.lastLoginReason).toBe('login_failed');
    expect(JSON.stringify(mocks.toast.mock.calls)).not.toContain('SECRET');
    expect(JSON.stringify(mocks.toast.mock.calls)).not.toContain('secret');
  });

  it('если пароль не подошёл, входит через сохранённый вход GameCenter', async () => {
    const char = mk('hero', false);
    char.launch = { gcIds: ['gc-1'], gcAccounts: { 'gc-1': { nick: 'Hero' } } };
    state.settings.launcher = {
      gameCenters: [{ id: 'gc-1', name: 'Основной', path: 'C:\\GameCenter\\GameCenter.exe' }],
      preferredGcId: 'gc-1'
    };
    state.characters = [char];
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'site_auto_login') {
        return { charId: 'hero', status: 'offline', reason: 'bad_credentials' };
      }
      if (command === 'gc_site_login_open') {
        expect(args.hidden).toBe(true);
        mocks.listener?.({ payload: args.requestId });
        return 'opened';
      }
      if (command === 'check_login_status_http') {
        return { charId: 'hero', status: 'online', reason: null };
      }
      throw new Error(`unexpected ${command}`);
    });

    const res = await autoLogin.runAutoLogin();

    expect(res.online).toBe(1);
    expect(res.failed).toBe(0);
    expect(char.isLoggedIn).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith(
      'gc_site_login_open',
      expect.objectContaining({
        charId: 'hero',
        charNick: 'hero',
        accountKey: 'hero@gc-1',
        hidden: true
      })
    );
    expect(mocks.unlisten).toHaveBeenCalled();
  });

  it('без сохранённых контактов тоже пробует GameCenter и не вызывает вход по паролю', async () => {
    const char = mk('hero', false, { email: '', password: '' });
    char.launch = { gcIds: ['gc-1'], gcAccounts: { 'gc-1': { nick: 'Hero' } } };
    state.settings.launcher = {
      gameCenters: [{ id: 'gc-1', name: 'Основной', path: 'C:\\GameCenter\\GameCenter.exe' }],
      preferredGcId: 'gc-1'
    };
    state.characters = [char];
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'gc_site_login_open') {
        mocks.listener?.({ payload: args.requestId });
        return 'opened';
      }
      if (command === 'check_login_status_http') return { charId: 'hero', status: 'online', reason: null };
      throw new Error(`unexpected ${command}`);
    });

    const res = await autoLogin.runAutoLogin();

    expect(res.online).toBe(1);
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'site_auto_login')).toBe(false);
  });

  it('если не помогли ни пароль, ни GameCenter — ставит общую причину', async () => {
    const char = mk('hero', false);
    char.launch = { gcIds: ['gc-1'], gcAccounts: { 'gc-1': { nick: 'Hero' } } };
    state.settings.launcher = {
      gameCenters: [{ id: 'gc-1', name: 'Основной', path: 'C:\\GameCenter\\GameCenter.exe' }],
      preferredGcId: 'gc-1'
    };
    state.characters = [char];
    mocks.invoke.mockImplementation(async command => {
      if (command === 'site_auto_login') {
        return { charId: 'hero', status: 'offline', reason: 'bad_credentials' };
      }
      if (command === 'gc_site_login_open') throw 'portal_failed';
      throw new Error(`unexpected ${command}`);
    });

    const res = await autoLogin.runAutoLogin();

    expect(res.failed).toBe(1);
    expect(char.lastLoginReason).toBe('password_and_gamecenter_failed');
  });

  it('строки итоговой таблицы различают успех, ошибку и пропуск', () => {
    const ok = { id: 'ok', nick: 'Ок', isLoggedIn: true };
    const bad = { id: 'bad', nick: 'Бад', isLoggedIn: false, lastLoginReason: 'bad_credentials' };
    const missing = { id: 'missing', nick: 'Без', isLoggedIn: false, lastLoginReason: 'no_credentials' };
    const map = new Map([
      ['ok', { item: ok, result: { status: 'online' } }],
      ['bad', { item: bad, result: { status: 'offline', reason: 'bad_credentials' } }],
      ['missing', { item: missing, result: { status: 'skipped', reason: 'no_credentials' } }]
    ]);
    const actual = autoLogin.autoLoginSummaryRows([ok, bad, missing], map);
    expect(actual.map(r => [r.name, r.status, r.tone])).toEqual([
      ['Ок', 'Вход выполнен', 'ok'],
      ['Бад', 'Не удалось', 'warn'],
      ['Без', 'Пропущен', 'info']
    ]);
  });

  it('настройки автовхода читаются с умолчаниями и ограничениями', () => {
    expect(autoLogin.autoLoginSettings({})).toEqual({
      tryGameCenter: true,
      manualWaitSec: 60,
      retries: 1,
      pauseSec: 1,
      retryDelayMs: 2000
    });
    expect(
      autoLogin.autoLoginSettings({
        autoLoginTryGameCenter: false,
        autoLoginManualWaitSec: 9999,
        autoLoginRetries: -5,
        autoLoginPauseSec: 999,
        retryDelayMs: 0
      })
    ).toEqual({
      tryGameCenter: false,
      manualWaitSec: 600,
      retries: 0,
      pauseSec: 30,
      retryDelayMs: 0
    });
  });

  it('передаёт ожидание ручного входа и повторяет временную ошибку', async () => {
    const char = mk('hero', false);
    state.settings.scripts.autoLoginRetries = 1;
    state.characters = [char];
    let calls = 0;
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command !== 'site_auto_login') throw new Error(`unexpected ${command}`);
      calls++;
      expect(args.charNick).toBe('hero');
      expect(args.manualWaitSec).toBe(60);
      if (calls === 1) return { charId: 'hero', status: 'offline', reason: 'login_timeout' };
      return { charId: 'hero', status: 'online', reason: null, accountMatch: 'match' };
    });

    const res = await autoLogin.runAutoLogin();

    expect(calls).toBe(2);
    expect(res.online).toBe(1);
    expect(char.lastLoginReason).toBeNull();
  });

  it('не повторяет неверный пароль и ручное подтверждение', async () => {
    for (const reason of ['bad_credentials', 'login_manual_timeout', 'login_captcha']) {
      mocks.invoke.mockReset();
      state.settings.scripts = {
        ...state.settings.scripts,
        autoLoginTryGameCenter: false,
        autoLoginRetries: 2,
        autoLoginPauseSec: 0
      };
      const char = mk(`hero-${reason}`, false);
      state.characters = [char];
      mocks.invoke.mockImplementation(async command => {
        if (command === 'site_auto_login') return { charId: char.id, status: 'offline', reason };
        throw new Error(`unexpected ${command}`);
      });
      const res = await autoLogin.runAutoLogin();
      expect(mocks.invoke.mock.calls.filter(([command]) => command === 'site_auto_login')).toHaveLength(1);
      expect(res.failed).toBe(1);
    }
  });

  it('настройка может отключить fallback на GameCenter', async () => {
    const char = mk('hero', false);
    char.launch = { gcIds: ['gc-1'], gcAccounts: { 'gc-1': { nick: 'Hero' } } };
    state.settings.scripts.autoLoginTryGameCenter = false;
    state.settings.launcher = {
      gameCenters: [{ id: 'gc-1', name: 'Основной', path: 'C:\\GameCenter\\GameCenter.exe' }],
      preferredGcId: 'gc-1'
    };
    state.characters = [char];
    mocks.invoke.mockImplementation(async command => {
      if (command === 'site_auto_login') {
        return { charId: 'hero', status: 'offline', reason: 'bad_credentials' };
      }
      throw new Error(`unexpected ${command}`);
    });

    const res = await autoLogin.runAutoLogin();

    expect(res.failed).toBe(1);
    expect(char.lastLoginReason).toBe('bad_credentials');
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'gc_site_login_open')).toBe(false);
  });

  it('режим «только GameCenter» не вводит пароль и пропускает без сохранённого входа', async () => {
    const withGc = mk('with-gc', false);
    withGc.launch = { gcIds: ['gc-1'], gcAccounts: { 'gc-1': { nick: 'Hero' } } };
    const withoutGc = mk('without-gc', false);
    state.settings.launcher = {
      gameCenters: [{ id: 'gc-1', name: 'Основной', path: 'C:\\GameCenter\\GameCenter.exe' }],
      preferredGcId: 'gc-1'
    };
    state.characters = [withGc, withoutGc];
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'gc_site_login_open') {
        mocks.listener?.({ payload: args.requestId });
        return 'opened';
      }
      if (command === 'check_login_status_http') {
        return { charId: args.charId, status: 'online', reason: null, accountMatch: 'match' };
      }
      throw new Error(`unexpected ${command}`);
    });

    const res = await autoLogin.runAutoLogin(undefined, { mode: 'gamecenter_only' });

    expect(res.online).toBe(1);
    expect(res.skipped).toBe(1);
    expect(withoutGc.lastLoginReason).toBe('no_gamecenter_login');
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'site_auto_login')).toBe(false);
  });

  it('пишет в журнал подробные этапы входа через GameCenter и прогресс', async () => {
    const char = mk('hero', false);
    char.launch = { gcIds: ['gc-1'], gcAccounts: { 'gc-1': { nick: 'Hero' } } };
    state.settings.launcher = {
      gameCenters: [{ id: 'gc-1', name: 'Основной', path: 'C:\\GameCenter\\GameCenter.exe' }],
      preferredGcId: 'gc-1'
    };
    state.characters = [char];
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'site_auto_login') {
        return { charId: 'hero', status: 'offline', reason: 'bad_credentials' };
      }
      if (command === 'gc_site_login_open') {
        mocks.listener?.({ payload: args.requestId });
        return 'opened';
      }
      if (command === 'check_login_status_http') {
        return { charId: 'hero', status: 'online', reason: null, accountMatch: 'match' };
      }
      throw new Error(`unexpected ${command}`);
    });

    const { onTaskChange } = await import('../js/core/taskLog.js');
    const logs = [];
    const steps = [];
    const unsub = onTaskChange(task => {
      if (task && String(task.title || '').includes('Автовход')) {
        logs.push(...(task.entries || []).map(entry => entry.message));
        steps.push(task.step);
      }
    });
    await autoLogin.runAutoLogin();
    unsub();

    const text = logs.join('\n');
    expect(text).toContain('получаю свежую ссылку входа');
    expect(text).toContain('окно входа открыто');
    expect(text).toContain('возврат на сайт, проверяю сессию');
    expect(text).toContain('вход подтверждён');
    expect(text).toContain('Автовход занял');
    expect(steps.some(step => /\(1\/1\)/.test(step))).toBe(true);
  });

  it('AstrumPlay при отказе сервера даёт понятную инструкцию и не повторяет попытку', async () => {
    const char = mk('hero', false);
    char.launch = { gcIds: ['gc-astrum'], gcAccounts: { 'gc-astrum': { nick: 'Hero' } } };
    state.settings.scripts.autoLoginRetries = 2;
    state.settings.launcher = {
      gameCenters: [{ id: 'gc-astrum', name: 'Astrum', path: 'C:\\AstrumPlay\\AstrumPlay.exe', kind: 'astrum' }],
      preferredGcId: 'gc-astrum'
    };
    state.characters = [char];
    mocks.invoke.mockImplementation(async command => {
      if (command === 'site_auto_login') {
        return { charId: 'hero', status: 'offline', reason: 'bad_credentials' };
      }
      if (command === 'gc_site_login_open') throw 'portal_failed';
      throw new Error(`unexpected ${command}`);
    });
    const { onTaskChange } = await import('../js/core/taskLog.js');
    const logs = [];
    const unsub = onTaskChange(task => {
      if (task && String(task.title || '').includes('Автовход')) {
        logs.push(...(task.entries || []).map(entry => entry.message));
      }
    });
    const res = await autoLogin.runAutoLogin();
    unsub();

    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'gc_site_login_open')).toHaveLength(1);
    expect(char.lastLoginReason).toBe('astrum_manual_required');
    expect(logs.join('\n')).toContain('AstrumPlay не выдал автоматическую ссылку входа');
    expect(res.failed).toBe(1);
  });

  it('несовпадающий ник на сайте даёт предупреждение в итогах и журнале', async () => {
    const char = mk('hero', false);
    state.settings.scripts.autoLoginTryGameCenter = false;
    state.characters = [char];
    mocks.invoke.mockImplementation(async () => ({
      charId: 'hero',
      status: 'online',
      reason: null,
      accountMatch: 'mismatch'
    }));
    const { onTaskChange } = await import('../js/core/taskLog.js');
    const logs = [];
    const unsub = onTaskChange(task => {
      if (task && String(task.title || '').includes('Автовход')) {
        logs.push(...(task.entries || []).map(entry => entry.message));
      }
    });
    await autoLogin.runAutoLogin();
    unsub();

    expect(logs.join('\n')).toContain('ник на сайте не совпадает с ником персонажа');
    const rows = autoLogin.autoLoginSummaryRows(
      [char],
      new Map([['hero', { item: char, result: { status: 'online', accountMatch: 'mismatch' } }]])
    );
    expect(rows[0].tone).toBe('warn');
    expect(rows[0].note).toContain('не совпадает');
  });

  it('в строках итогов есть действия для упавших персонажей', () => {
    const withGc = mk('hero', false);
    withGc.launch = { gcIds: ['gc-1'], gcAccounts: { 'gc-1': { nick: 'Hero' } } };
    state.settings.launcher = {
      gameCenters: [{ id: 'gc-1', name: 'Основной', path: 'C:\\GameCenter\\GameCenter.exe' }],
      preferredGcId: 'gc-1'
    };
    const withoutGc = mk('solo', false);
    const map = new Map([
      ['hero', { item: withGc, result: { status: 'offline', reason: 'password_and_gamecenter_failed' } }],
      ['solo', { item: withoutGc, result: { status: 'offline', reason: 'bad_credentials' } }]
    ]);
    const rows = autoLogin.autoLoginSummaryRows([withGc, withoutGc], map);
    expect(rows[0].charId).toBe('hero');
    expect(rows[0].actions.map(a => a.id)).toEqual(['open-window', 'remember-gc', 'gc-site', 'retry']);
    expect(rows[1].actions.map(a => a.id)).toEqual(['open-window', 'retry']);
  });
});
