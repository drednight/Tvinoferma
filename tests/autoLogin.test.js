import { describe, it, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  apply: vi.fn(),
  rerender: vi.fn(),
  toast: vi.fn()
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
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
  ({ state } = await import('../js/core/state.js'));
  state.settings = { scripts: { concurrency: 2, retries: 2, retryDelayMs: 0, authIntervalHours: 0 } };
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

  it('строки итоговой таблицы различают успех, ошибку и пропуск', () => {
    const ok = { id: 'ok', nick: 'Ок', isLoggedIn: true };
    const bad = { id: 'bad', nick: 'Бад', isLoggedIn: false, lastLoginReason: 'bad_credentials' };
    const missing = { id: 'missing', nick: 'Без', isLoggedIn: false, lastLoginReason: 'no_credentials' };
    const map = new Map([
      ['ok', { item: ok, result: { status: 'online' } }],
      ['bad', { item: bad, result: { status: 'offline', reason: 'bad_credentials' } }],
      ['missing', { item: missing, result: { status: 'skipped', reason: 'no_credentials' } }]
    ]);
    const rows = autoLogin.autoLoginSummaryRows([ok, bad, missing], map);
    expect(rows.map(r => [r.name, r.status, r.tone])).toEqual([
      ['Ок', 'Вход выполнен', 'ok'],
      ['Бад', 'Не удалось', 'warn'],
      ['Без', 'Пропущен', 'info']
    ]);
  });
});
