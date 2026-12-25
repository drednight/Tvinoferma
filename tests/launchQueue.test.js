import { describe, it, expect, beforeEach, vi } from 'vitest';

// Запуск игры во время другого скрипта: не отказ «запуск уже идёт», а очередь в доке.
// Раньше второй запуск просто отказывал, и приходилось ждать и повторять руками.
const invoke = vi.fn(async () => ({}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../js/core/storage.js', () => ({ persist: vi.fn(async () => {}), isTauri: () => true }));
vi.mock('../js/core/ui.js', async orig => {
  const actual = await orig();
  return { ...actual, toast: vi.fn(), confirmModal: vi.fn(async () => true) };
});
vi.mock('../js/modules/sync/queue.js', async orig => ({ ...(await orig()), sleep: async () => {} }));

const GC1 = { id: 'gc-1', name: 'Папка 1', path: 'D:\\GC1\\GameCenter.exe' };
const A = () => ({
  id: 'a',
  nick: 'Аа',
  class: 'Воин',
  launch: { gcIds: ['gc-1'], gcAccounts: { 'gc-1': { nick: 'Аа' } } }
});
const B = () => ({
  id: 'b',
  nick: 'Бэ',
  class: 'Лучник',
  launch: { gcIds: ['gc-1'], gcAccounts: { 'gc-1': { nick: 'Бэ' } } }
});
const C = () => ({
  id: 'c',
  nick: 'Цэ',
  class: 'Маг',
  launch: { gcIds: ['gc-1'], gcAccounts: { 'gc-1': { nick: 'Цэ' } } }
});
const minutesAgo = n => new Date(Date.now() - n * 60 * 1000).toISOString();

let state, partyLaunch, ui, taskLog;
beforeEach(async () => {
  window.localStorage.clear();
  document.body.innerHTML = '<div id="modal-root"></div><div class="topbar-right"></div>';
  invoke.mockReset();
  invoke.mockImplementation(async cmd => {
    if (cmd === 'launcher_running_details') return [];
    if (cmd === 'launcher_self_elevated') return false;
    return {};
  });
  vi.resetModules();
  ({ state } = await import('../js/core/state.js'));
  state.settings.launcher = {
    ...(state.settings.launcher || {}),
    gameCenters: [GC1],
    preferredGcId: '',
    decorateWindows: false,
    skipRunning: true,
    preflight: 'issues',
    delaySec: 0
  };
  partyLaunch = await import('../js/modules/launcher/partyLaunch.js');
  ui = await import('../js/core/ui.js');
  taskLog = await import('../js/core/taskLog.js');
});

const started = () =>
  invoke.mock.calls.filter(c => c[0] === 'launcher_start').map(c => String(c[1].charId).split('@')[0]);
const dockRow = title =>
  [...document.querySelectorAll('#tf-task-dock .tf-dock-row')].find(r => r.textContent.includes(title));

describe('очередь запуска игры', () => {
  it('запуск во время другого скрипта встаёт в очередь дока, а не отказывает', async () => {
    const busy = taskLog.startTask('Другой скрипт', { total: 1, cancelable: true });
    const p = partyLaunch.launchGroup('Пати', [A()]);
    await Promise.resolve();

    expect(ui.toast.mock.calls.flat().join(' ')).not.toContain('Запуск уже идёт');
    const row = dockRow('Пати');
    expect(row).toBeTruthy();
    expect(row.className).toContain('is-queued');
    expect(started()).toEqual([]); // очередь ждёт — игру ещё не запускали

    busy.finish('Готово'); // место освободилось — запуск пошёл
    await p;
    expect(started()).toEqual(['a']);
  });

  it('запуск в очереди отменяется крестиком и не начинает работу', async () => {
    const busy = taskLog.startTask('Другой скрипт', { total: 1, cancelable: true });
    const p = partyLaunch.launchGroup('Пати', [A()]);
    await Promise.resolve();

    const cancel = document.querySelector('#tf-task-dock [data-dock-cancel]');
    expect(cancel).toBeTruthy();
    cancel.click();

    busy.finish('Готово');
    expect(await p).toBeNull();
    expect(started()).toEqual([]);
  });

  it('отменённый в очереди не держит очередь: следующий запуск проходит', async () => {
    const busy = taskLog.startTask('Другой скрипт', { total: 1, cancelable: true });
    const first = partyLaunch.launchGroup('Пати', [A()]);
    await Promise.resolve();
    document.querySelector('#tf-task-dock [data-dock-cancel]').click();

    const second = partyLaunch.launchGroup('Пати 2', [A()]);
    await Promise.resolve();
    busy.finish('Готово');
    await first;
    await second;
    expect(started()).toEqual(['a']);
  });

  it('зависшая задача снимается сама и не держит очередь', async () => {
    const busy = taskLog.startTask('Зависший скрипт', { total: 1, cancelable: true });
    busy.updatedAt = minutesAgo(4);

    await partyLaunch.launchGroup('Пати', [A()]);

    expect(started()).toEqual(['a']);
    expect(busy.status).toBe('warn');
    expect(busy.summary).toBe('Прервано: задача зависла');
    expect(busy.entries.some(e => e.message.includes('Прервано'))).toBe(true);
  });

  it('свежая задача не снимается: запуск ждёт в очереди', async () => {
    const busy = taskLog.startTask('Другой скрипт', { total: 1, cancelable: true });
    const p = partyLaunch.launchGroup('Пати', [A()]);
    await Promise.resolve();

    expect(busy.status).toBe('running');
    expect(dockRow('Пати').className).toContain('is-queued');
    expect(started()).toEqual([]);
    expect(busy.entries.some(e => e.message.includes('Прервано'))).toBe(false);

    busy.finish('Готово');
    await p;
    expect(started()).toEqual(['a']);
  });

  it('задача на паузе не считается зависшей', async () => {
    const busy = taskLog.startTask('Другой скрипт', { total: 1, cancelable: true });
    busy.paused = true;
    busy.updatedAt = minutesAgo(10);

    const p = partyLaunch.launchGroup('Пати', [A()]);
    await Promise.resolve();

    expect(busy.status).toBe('running');
    expect(dockRow('Пати').className).toContain('is-queued');
    expect(started()).toEqual([]);

    busy.paused = false;
    busy.finish('Готово');
    await p;
    expect(started()).toEqual(['a']);
  });

  it('после автоснятия зависшей очередь соблюдает порядок', async () => {
    const busy = taskLog.startTask('Зависший скрипт', { total: 1, cancelable: true });
    const b = partyLaunch.launchGroup('Пати B', [B()]);
    await Promise.resolve();
    expect(started()).toEqual([]);

    busy.updatedAt = minutesAgo(4);
    const c = partyLaunch.launchGroup('Пати C', [C()]);
    await Promise.resolve();
    await Promise.resolve();

    expect(started()).not.toContain('c');
    expect(dockRow('Пати C').className).toContain('is-queued');

    await b;
    await c;
    expect(started()).toEqual(['b', 'c']);
  });
});

it('остановка во время ожидания клиента сразу прерывает запуск и отпускает очередь', async () => {
  let rejectFirst;
  let starts = 0;
  invoke.mockImplementation((cmd, args) => {
    if (cmd === 'launcher_running_details') return Promise.resolve([]);
    if (cmd === 'launcher_self_elevated') return Promise.resolve(false);
    if (cmd === 'launcher_start') {
      starts += 1;
      if (starts === 1)
        return new Promise((_, reject) => {
          rejectFirst = () => reject(new Error('cancelled'));
        });
      return Promise.resolve({ clientPid: 222 });
    }
    if (cmd === 'cancel_scope_command') {
      rejectFirst?.();
      return Promise.resolve({});
    }
    return Promise.resolve({});
  });
  const first = partyLaunch.launchGroup('Пати A', [A()]);
  await vi.waitFor(() => expect(starts).toBe(1));
  const second = partyLaunch.launchGroup('Пати B', [B()]);
  await Promise.resolve();
  expect(dockRow('Пати B').className).toContain('is-queued');

  document.querySelector('#tf-task-dock [data-dock-stop]').click();
  const firstResult = await first;
  expect(firstResult?.[0]?.cancelled).toBe(true);
  expect(invoke).toHaveBeenCalledWith('cancel_scope_command', { scope: expect.stringMatching(/^launch:/) });
  expect(invoke.mock.calls.find(([cmd]) => cmd === 'launcher_start')[1].scope).toMatch(/^launch:/);

  await second;
  expect(starts).toBe(2);
});

it('preserves the per-request GameCenter and account when another character is added to the queue', async () => {
  const second = { id: 'gc-2', name: 'Папка 2', path: 'D:\\GC2\\GameCenter.exe' };
  state.settings.launcher.gameCenters = [GC1, second];
  state.settings.launcher.preferredGcId = 'gc-1';
  const a = A(),
    b = B();
  b.launch.gcIds = ['gc-1', 'gc-2'];
  b.launch.gcAccounts = { 'gc-2': { nick: b.nick } };
  state.characters = [a, b];
  const blocker = taskLog.startTask('Занято', { cancelable: true });
  const first = partyLaunch.launchOne(a, { interactive: false });
  const secondLaunch = partyLaunch.launchOne(b, { interactive: false, gcId: 'gc-2' });
  expect(started()).toEqual([]);
  blocker.finish('Готово');
  await Promise.all([first, secondLaunch]);
  const args = invoke.mock.calls.filter(([cmd]) => cmd === 'launcher_start').map(([, args]) => args);
  expect(args).toHaveLength(2);
  expect(args[0]).toMatchObject({ path: GC1.path, charId: 'a@gc-1', loginSaved: true });
  expect(args[1]).toMatchObject({ path: second.path, charId: 'b@gc-2', loginSaved: true });
});
