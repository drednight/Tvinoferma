import { describe, it, expect, beforeEach, vi } from 'vitest';

// Диалог передачи предметов и вид «Передачи» в «Настройки → Журналы» (Issue #26)
const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  confirm: vi.fn(async () => true),
  toast: vi.fn(),
  backup: vi.fn(async () => 'b')
}));
vi.mock('../js/core/storage.js', () => ({
  persist: vi.fn(async () => {}),
  saveNow: vi.fn(async () => {}),
  createBackup: mocks.backup
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd, args) =>
    ['resume_scope_command', 'cancel_scope_command'].includes(cmd) ? Promise.resolve() : mocks.invoke(cmd, args)
}));
vi.mock('../js/modules/sync/syncManager.js', () => ({ scriptSettings: () => ({ retries: 0, retryDelayMs: 0 }) }));
vi.mock('../js/modules/sync/queue.js', async orig => ({ ...(await orig()), sleep: async () => {} })); // без реальных пауз
vi.mock('../js/core/ui.js', () => ({ toast: mocks.toast, confirmModal: mocks.confirm }));

const $ = s => document.querySelector(s);
const wait = (ms = 50) => new Promise(r => setTimeout(r, ms));
let state, openTransferDialog, setRoster, loadPrefs, loadTransferLog, mountLogHub;
// «Настройки → Журналы», вид «Передачи» (единый модуль логов)
const renderTransferLog = () => {
  $('#transfer-log-root').innerHTML = '';
  mountLogHub($('#transfer-log-root'), { source: 'transfer' });
};

const chars = [
  { id: 'a', nick: 'Аа' },
  { id: 'b', nick: 'Бб' },
  { id: 'c', nick: 'Вв', isLoggedIn: true }
];
const K = (shard, ch) => `100_${shard}_${ch}`;
const rosterOf = (siteId, extra = {}) => ({
  siteId,
  accountName: `u_${siteId}`,
  shards: [
    {
      id: '3',
      name: 'Фенрир',
      chars: [
        { key: K(3, 1), name: 'Первый', cls: 'Лучник', level: 105 },
        { key: K(3, 2), name: 'Второй', cls: 'Жрец', level: 90 }
      ]
    },
    { id: '5', name: 'Мицар', chars: [{ key: K(5, 7), name: 'Одинокий', cls: 'Бард', level: 80 }] }
  ],
  items: [{ id: '1', name: 'Метеорит', qty: 100 }],
  chests: 1,
  locked: 0,
  ...extra
});
const MSK = () => new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
const sent = (a, extra = {}) => ({
  charId: a.charId,
  status: 'submitted',
  clicked: true,
  count: 1,
  items: [{ name: 'Метеорит', qty: 100 }],
  history: [{ name: 'Метеорит', qty: 100, char: 'Первый', server: 'Фенрир', status: 'В обработке', at: MSK() }],
  ...extra
});

beforeEach(async () => {
  vi.resetModules();
  window.localStorage.clear();
  mocks.invoke.mockReset();
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.toast.mockReset();
  mocks.backup.mockClear();
  document.body.innerHTML =
    '<div id="modal-root"></div><p id="transfer-log-summary"></p><div id="transfer-log-root"></div>';
  ({ state } = await import('../js/core/state.js'));
  state.characters = chars.map(c => ({ ...c }));
  state.parties = [];
  ({ openTransferDialog } = await import('../js/modules/automation/transfer.js'));
  await import('../js/modules/automation/transferLogView.js');
  ({ mountLogHub } = await import('../js/core/logHub.js'));
  ({ setRoster, loadPrefs, loadTransferLog } = await import('../js/modules/automation/transferStore.js'));
});

const openConfirmation = async ({ selectAll = true } = {}) => {
  if (!$('[data-preview-send]')) {
    const previous = mocks.invoke.getMockImplementation();
    const { loadRosters } = await import('../js/modules/automation/transferStore.js');
    mocks.invoke.mockImplementation((cmd, args) => {
      if (cmd !== 'read_transfer_page') return previous(cmd, args);
      const roster = loadRosters()[args.charId];
      return Promise.resolve({
        status: 'ok',
        roster: roster ? { ...roster, items: roster.pending.items } : rosterOf(args.charId)
      });
    });
    $('#tr-plan-btn').click();
    await vi.waitFor(() => expect($('[data-items-all]')).not.toBeNull());
    if (selectAll) $('[data-items-all]').click();
  }
  await vi.waitFor(() => expect($('[data-preview-send]').disabled).toBe(false));
  $('[data-preview-send]').click();
};
const confirmTransfer = async options => {
  await openConfirmation(options);
  await vi.waitFor(() => expect($('.tr-confirm-dialog')).not.toBeNull());
  $('#tr-ack').click();
  $('[data-confirm-transfer]').click();
};
const preload = () => {
  setRoster('a', rosterOf('77'));
  setRoster('b', rosterOf('88'));
};
const pick = (sel, value) => {
  const el = $(sel);
  el.value = value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
};

const pickRow = (id, sid) => pick(`[data-srv="${id}"]`, sid);
const rowOf = id => document.querySelector(`.tr-row[data-row="${id}"]`);

describe('форма', () => {
  const STATUS = {
    status: 'ok',
    recommended: 'Капелла',
    servers: [
      { name: 'Центавр', online: true },
      { name: 'Фенрир', online: true },
      { name: 'Мицар', online: false },
      { name: 'Капелла', online: true }
    ]
  };
  const answer = (cmd, a) =>
    cmd === 'read_server_status'
      ? { ...STATUS }
      : { charId: a.charId, status: 'ok', roster: rosterOf(a.charId === 'a' ? '77' : '88') };

  it('строка браузера: галочка · персонаж · что известно · сервер · получатель с этого сервера', () => {
    preload();
    openTransferDialog({ ids: ['a'] });
    const cells = [...rowOf('a').children].map(
      el => el.className.split(' ').find(c => c.startsWith('tr-')) || el.tagName
    );
    expect(cells).toEqual(['tr-pick', 'tr-refresh', 'tr-info', 'tr-server', 'tr-recipient']);
    expect(rowOf('a').querySelector('input[type=checkbox]').checked).toBe(true);
    expect(rowOf('a').querySelector('.tr-pick b').textContent).toBe('Аа');
    expect(rowOf('a').querySelector('.tr-info').textContent).toContain('Мицар, Фенрир');
    // сервер не выбран → получатель недоступен
    expect(rowOf('a').querySelector('.tr-recipient').disabled).toBe(true);
    pickRow('a', '3');
    expect(rowOf('a').querySelector('.tr-recipient').disabled).toBe(false);
    expect([...rowOf('a').querySelectorAll('.tr-recipient option')].map(o => o.textContent)).toEqual([
      '— не выбран: не передавать —',
      'Первый (Лучник, ур. 105)',
      'Второй (Жрец, ур. 90)'
    ]);
    // другой сервер: получатели другого сервера
    pickRow('a', '5');
    expect([...rowOf('a').querySelectorAll('.tr-recipient option')].map(o => o.textContent)).toEqual([
      'Авто: Одинокий (Бард, ур. 80)',
      'Одинокий (Бард, ур. 80)'
    ]);
  });

  it('у каждого браузера свой сервер и свой получатель: передача идёт по выбранному серверу + персонажу в его строке', async () => {
    mocks.invoke.mockImplementation(async (_, a) => sent(a));
    preload();
    openTransferDialog({ ids: ['a', 'b'] });
    pickRow('a', '3');
    pick('[data-pick="a"]', K(3, 2));
    pickRow('b', '5');
    await confirmTransfer();
    await wait(400);
    const calls = Object.fromEntries(
      mocks.invoke.mock.calls.filter(c => c[0] === 'transfer_items').map(c => [c[1].charId, c[1]])
    );
    expect(calls.a).toMatchObject({ shardId: '3', recipient: K(3, 2), charName: 'Второй' });
    expect(calls.b).toMatchObject({ shardId: '5', recipient: K(5, 7), charName: 'Одинокий' });
  });

  it('сервер не выбран в строке — браузер пропускается с понятной причиной; остальные идут', async () => {
    preload();
    openTransferDialog({ ids: ['a', 'b'] });
    pickRow('b', '5');
    expect($('#tr-summary').textContent).toContain('Будет передано с аккаунтов: 0 из 2');
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'read_transfer_page') {
        const { loadRosters } = await import('../js/modules/automation/transferStore.js');
        const roster = loadRosters()[args.charId];
        return {
          status: 'ok',
          roster: roster ? { ...roster, items: roster.pending.items } : { ...rosterOf('99'), items: [] }
        };
      }
      return answer(command, args);
    });
    $('#tr-plan-btn').click();
    await vi.waitFor(() => expect($('.tr-preview-dialog .tf-dialog-body').textContent).not.toContain('Читаю сайт…'));
    expect($('.tr-preview-dialog .tf-dialog-body').textContent).toContain('Сервер не выбран');
  });

  it('сервер и получатель каждой строки запоминаются между открытиями', () => {
    preload();
    openTransferDialog({ ids: ['a'] });
    pickRow('a', '3');
    pick('[data-pick="a"]', K(3, 2));
    expect(loadPrefs()).toEqual({ servers: { a: '3' }, picks: { a: { 3: K(3, 2) } } });
    document.querySelector('.tf-dialog [data-act="close"]').click();
    openTransferDialog({ ids: ['a'] });
    expect(rowOf('a').querySelector('.tr-server').value).toBe('3');
    expect(rowOf('a').querySelector('.tr-recipient').value).toBe(K(3, 2));
  });

  it('сохранённый сервер, где у аккаунта больше нет персонажей, не применяется', () => {
    preload();
    window.localStorage.setItem('tf_transfer_prefs_v1', JSON.stringify({ servers: { a: '9' }, picks: {} }));
    openTransferDialog({ ids: ['a'] });
    expect(rowOf('a').querySelector('.tr-server').value).toBe('');
  });

  it('сверху нет выбора сервера «для всех»: вместо него свёрнутая плашка «Статус серверов» без управляющих элементов', () => {
    preload();
    openTransferDialog({ ids: ['a'] });
    expect($('#tr-server-all')).toBeNull();
    // Плашка свёрнута: серверы в передаче не выбираются, они нужны только для точек в списках
    const box = $('#tr-servers');
    expect(box.open).toBe(false);
    expect(box.querySelector('summary').textContent).toContain('Статус серверов');
    const plaque = $('.tr-top .server-status');
    expect(plaque.querySelector('b').textContent).toBe('Статус серверов');
    expect(plaque.querySelectorAll('button, select, input, a')).toHaveLength(0);
    expect(plaque.textContent).toContain('нет данных');
  });

  it('«Обновить сервера» спрятано в свёрнутом блоке и читает только «Статус серверов» (без аккаунтов)', async () => {
    mocks.invoke.mockImplementation(async (cmd, a) => answer(cmd, a));
    preload();
    openTransferDialog({ ids: [] });
    // Кнопка осталась, но спрятана в свёрнутом блоке и на экране не занимает места
    expect($('#tr-servers [data-act="refresh-servers"]')).not.toBeNull();
    expect($('#tr-servers').open).toBe(false);
    $('[data-act="refresh-servers"]').click();
    await wait(300);
    expect(mocks.invoke.mock.calls.map(c => c[0])).toEqual(['read_server_status']);
    expect(mocks.invoke.mock.calls[0][1]).toEqual({ timeoutSeconds: 20 }); // без charId: страница открыта всем
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(document.querySelector('[data-task-card]')).toBeNull(); // фоновая запись не занимает док
    await vi.waitFor(() => {
      const journal = JSON.parse(window.localStorage.getItem('tf_task_journal_v1') || '[]');
      const checks = journal.filter(task => task.title === 'Фоновая задача: Проверка серверов');
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({
        status: 'done',
        dock: false,
        waiting: false,
        summary: 'Статус серверов обновлён.'
      });
      expect(checks[0].entries.map(entry => entry.message)).toEqual([
        'Начато: Фоновая задача: Проверка серверов',
        'Статус серверов обновлён.'
      ]);
    });
    const names = [...document.querySelectorAll('.tr-top .srv')].map(li => li.textContent);
    expect(names).toEqual(['Центавр', 'Фенрир', 'Мицар', 'Капелла']); // как на странице сайта
    expect(document.querySelector('.tr-top .srv.is-off').textContent).toBe('Мицар');
    expect($('.tr-top .srv-plaque').title).toContain('Рекомендуемый сервер: Капелла');
    const opts = [...rowOf('a').querySelectorAll('.tr-server option')];
    const byName = n => opts.find(o => o.textContent.includes(n));
    expect(byName('Фенрир').disabled).toBe(false);
    expect(byName('Мицар').textContent).toContain('🔴');
    // серверы появились и в строках
    expect(rowOf('a').querySelector('.tr-server').textContent).toContain('Мицар');
  });

  it('«Обновить информацию по всем персонажам» — читает ВСЕХ, даже если никто не отмечен; серверы тоже', async () => {
    mocks.invoke.mockImplementation(async (cmd, a) => answer(cmd, a));
    openTransferDialog({ ids: [] });
    $('[data-q="none"]').click();
    $('[data-act="refresh-all"]').click();
    await wait(900);
    const reads = mocks.invoke.mock.calls
      .filter(c => c[0] === 'read_transfer_page')
      .map(c => c[1].charId)
      .sort();
    expect(reads).toEqual(['a', 'b', 'c']);
    expect(mocks.invoke.mock.calls.filter(c => c[0] === 'read_server_status')).toHaveLength(1);
    expect(rowOf('c').querySelector('.tr-info').textContent).toContain('Фенрир');
    expect($('#tr-list input[type=checkbox]:checked')).toBeNull(); // отметки не появились сами
  });

  it('keeps acknowledgement and override in a per-launch modal; cancelling never sends items', async () => {
    const { saveLimits, loadLimits } = await import('../js/modules/automation/transferStore.js');
    saveLimits({ server: 'Мицар', sources: ['Акция Мицара'] });
    mocks.invoke.mockImplementation(async (_, args) => sent(args));
    preload();
    openTransferDialog({ ids: ['a'] });
    pickRow('a', '5');
    expect($('#tr-ack')).toBeNull();
    expect($('#tr-force')).toBeNull();
    await openConfirmation();
    await vi.waitFor(() => expect($('.tr-confirm-dialog')).not.toBeNull());
    expect($('#tr-ack').checked).toBe(false);
    expect($('[data-confirm-transfer]').disabled).toBe(true);
    expect($('#tr-forget').textContent).toContain('(1)');
    $('[data-confirm-cancel]').click();
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'transfer_items')).toBe(false);
    expect($('.tf-overlay').inert).toBe(false);
    await wait(0);
    await confirmTransfer();
    await wait(300);
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'transfer_items')).toBe(true);
    expect(Object.keys(loadLimits())).toHaveLength(1);
  });

  it('персонаж без ника на сайте: он в списке получателей как «без ника (Класс, ур. N)» и подставляется сам', async () => {
    setRoster('a', {
      ...rosterOf('77'),
      shards: [{ id: '3', name: 'Фенрир', chars: [{ key: K(3, 9), name: '', cls: 'Призрак', level: 103 }] }]
    });
    openTransferDialog({ ids: ['a'] });
    pickRow('a', '3');
    expect([...rowOf('a').querySelectorAll('.tr-recipient option')].map(o => o.textContent)).toEqual([
      'Авто: без ника (Призрак, ур. 103)',
      'без ника (Призрак, ур. 103)'
    ]);
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'read_transfer_page') {
        const { loadRosters } = await import('../js/modules/automation/transferStore.js');
        const roster = loadRosters()[args.charId];
        return {
          status: 'ok',
          roster: roster ? { ...roster, items: roster.pending.items } : { ...rosterOf('99'), items: [] }
        };
      }
      return answer(command, args);
    });
    $('#tr-plan-btn').click();
    await vi.waitFor(() => expect($('.tr-preview-dialog .tf-dialog-body').textContent).not.toContain('Читаю сайт…'));
    expect($('.tr-preview-dialog .tf-dialog-body').textContent).toContain('без ника (Призрак, ур. 103)');
  });

  it('🔄 в строке читает только этого персонажа (без «Статуса серверов»)', async () => {
    preload();
    mocks.invoke.mockImplementation(async (cmd, a) => answer(cmd, a));
    openTransferDialog({ ids: ['a', 'b'] });
    rowOf('b').querySelector('[data-act="refresh-one"]').click();
    await wait(500);
    expect(mocks.invoke.mock.calls.map(c => [c[0], c[1].charId])).toEqual([['read_transfer_page', 'b']]);
    expect(rowOf('b')).not.toBeNull();
  });

  it('«Проверить персонажа» слева от «Что будет передано»: читает только отмеченных; без отметок — подсказка', async () => {
    preload();
    setRoster('c', rosterOf('99'));
    mocks.invoke.mockImplementation(async (cmd, a) => answer(cmd, a));
    openTransferDialog({ ids: ['a', 'c'] });
    const btns = [...document.querySelectorAll('.promo-quick button')];
    expect(btns).toContain($('#tr-check-btn'));
    expect($('#tr-plan-btn').closest('.tf-dialog-foot')).not.toBeNull();
    expect($('#tr-check-btn').textContent).toContain('Проверить персонажей (2)');
    $('#tr-check-btn').click();
    await wait(600);
    expect(
      mocks.invoke.mock.calls
        .filter(c => c[0] === 'read_transfer_page')
        .map(c => c[1].charId)
        .sort()
    ).toEqual(['a', 'c']);
    expect(mocks.invoke.mock.calls.some(c => c[0] === 'read_server_status')).toBe(false);
    mocks.invoke.mockClear();
    $('[data-q="none"]').click();
    $('#tr-check-btn').click();
    await wait(100);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalled();
  });

  it('без списков: выбранный браузер читается автоматически', async () => {
    mocks.invoke.mockImplementation(async (cmd, a) => answer(cmd, a));
    openTransferDialog({ ids: ['a'] });
    await wait(500);
    expect(mocks.invoke.mock.calls.map(c => c[0])).toEqual(['read_transfer_page', 'read_server_status']);
    expect(rowOf('a').querySelector('.tr-server').textContent).toContain('Фенрир');
    expect($('[data-act="start"]')).toBeNull();
  });

  it('страница «Статус серверов» не прочиталась: ни уведомлений, ни записей в журнале; предупреждение только на плашке; серверы с персонажами всё равно есть', async () => {
    mocks.invoke.mockImplementation(async (cmd, a) =>
      cmd === 'read_server_status' ? { status: 'challenge' } : answer(cmd, a)
    );
    openTransferDialog({ ids: ['a'] });
    await wait(500);
    expect($('#tr-notes').textContent).toBe('');
    expect(mocks.toast).not.toHaveBeenCalled();
    expect($('.tr-top .srv-plaque').classList.contains('is-warn')).toBe(true);
    expect(rowOf('a').querySelector('.tr-server').textContent).toContain('Фенрир');
    expect(rowOf('a').querySelector('.tr-server').textContent).not.toContain('Капелла');
  });

  it('кнопка «Передать» открывает подтверждение, пробный запуск доступен без боковой галочки', () => {
    preload();
    openTransferDialog({ ids: ['a'] });
    expect($('[data-act="dry"]').disabled).toBe(true);
    pickRow('a', '3');
    // на «Фенрире» два персонажа и получатель не выбран → некому передавать
    expect($('#tr-summary').textContent).toContain('Будет передано с аккаунтов: 0 из 1');
    pick('[data-pick="a"]', K(3, 2));
    expect($('#tr-summary').textContent).toContain('Будет передано с аккаунтов: 0 из 1');
    expect($('[data-act="dry"]').disabled).toBe(true);
    expect($('#tr-plan-btn').disabled).toBe(false);
    expect($('#tr-ack')).toBeNull();
  });

  it('единственный персонаж на сервере — получатель подставляется сам', async () => {
    preload();
    openTransferDialog({ ids: ['a'] });
    pickRow('a', '5');
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'read_transfer_page') {
        const { loadRosters } = await import('../js/modules/automation/transferStore.js');
        const roster = loadRosters()[args.charId];
        return {
          status: 'ok',
          roster: roster ? { ...roster, items: roster.pending.items } : { ...rosterOf('99'), items: [] }
        };
      }
      return answer(command, args);
    });
    $('#tr-plan-btn').click();
    await vi.waitFor(() => expect($('.tr-preview-dialog .tf-dialog-body').textContent).not.toContain('Читаю сайт…'));
    expect($('.tr-preview-dialog .tf-dialog-body').textContent).toContain('выбран автоматически');
    expect($('[data-act="dry"]').disabled).toBe(true);
  });

  it('«Что будет передано»: после выбора персонажей, раскрывает ПОЛНЫЙ список предметов (без «ещё N»), список браузеров остаётся', async () => {
    const items = Array.from({ length: 13 }, (_, i) => ({ id: String(i), name: `Награда ${i}`, qty: i === 0 ? 5 : 1 }));
    setRoster('a', rosterOf('77', { items }));
    setRoster('b', rosterOf('88'));
    openTransferDialog({ ids: [] });
    $('[data-q="all"]').click();
    ['a', 'b'].forEach(id => pickRow(id, '5'));
    expect($('.tr-preview-dialog')).toBeNull();
    expect($('#tr-summary').textContent).not.toContain('Награда');
    expect($('#tr-plan-btn').textContent).toContain('Далее');
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'read_transfer_page') {
        const { loadRosters } = await import('../js/modules/automation/transferStore.js');
        const roster = loadRosters()[args.charId];
        return {
          status: 'ok',
          roster: roster ? { ...roster, items: roster.pending.items } : { ...rosterOf('99'), items: [] }
        };
      }
      return answer(command, args);
    });
    $('#tr-plan-btn').click();
    await vi.waitFor(() => expect($('.tr-preview-dialog .tf-dialog-body').textContent).not.toContain('Читаю сайт…'));
    expect($('.tr-preview-dialog')).not.toBeNull();
    expect($('.tr-preview-dialog').querySelectorAll('[data-item-group]')).toHaveLength(13 + 1); // 13 предметов у «Аа» и 1 у «Бб»
    expect($('.tr-preview-dialog .tf-dialog-body').textContent).not.toContain('ещё');
    expect($('.tr-preview-dialog .tf-dialog-body').textContent).toContain('×5');
    // окно прокручивается, блоки не сжимаются: список браузеров остался на месте
    expect($('.tf-dialog-body').classList.contains('tr-body')).toBe(true);
    expect(document.querySelectorAll('#tr-list .tr-row')).toHaveLength(3);
    $('.tr-preview-dialog .tf-close').click();
    expect($('.tr-preview-dialog')).toBeNull();
  });

  it('сохранённый получатель пропал с сайта: в плане подсказка «выберите заново»', async () => {
    preload();
    window.localStorage.setItem(
      'tf_transfer_prefs_v1',
      JSON.stringify({ servers: { a: '3' }, picks: { a: { 3: K(3, 99) } } })
    );
    openTransferDialog({ ids: ['a'] });
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'read_transfer_page') {
        const { loadRosters } = await import('../js/modules/automation/transferStore.js');
        const roster = loadRosters()[args.charId];
        return {
          status: 'ok',
          roster: roster ? { ...roster, items: roster.pending.items } : { ...rosterOf('99'), items: [] }
        };
      }
      return answer(command, args);
    });
    $('#tr-plan-btn').click();
    await vi.waitFor(() => expect($('.tr-preview-dialog .tf-dialog-body').textContent).not.toContain('Читаю сайт…'));
    expect($('.tr-preview-dialog .tf-dialog-body').textContent).toContain('выберите заново');
  });

  it('два браузера одного аккаунта сайта передают один раз', () => {
    setRoster('a', rosterOf('77'));
    setRoster('b', rosterOf('77'));
    openTransferDialog({ ids: ['a', 'b'] });
    pickRow('a', '5');
    pickRow('b', '5');
    expect($('#tr-summary').textContent).toContain('Будет передано с аккаунтов: 0 из 2');
  });
});

describe('запуск', () => {
  const open = (ids = ['a', 'b']) => {
    preload();
    openTransferDialog({ ids });
    ids.forEach(id => {
      pickRow(id, '3');
      pick(`[data-pick="${id}"]`, K(3, 1));
    });
  };

  it('пробный запуск: dryRun=true, без бэкапа и без записи в журнал', async () => {
    mocks.invoke.mockImplementation(async (_, a) => ({
      charId: a.charId,
      status: 'dry_run',
      clicked: false,
      count: 1,
      items: [{ name: 'Метеорит', qty: 100 }]
    }));
    open();
    const previous = mocks.invoke.getMockImplementation();
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd !== 'read_transfer_page') return previous(cmd, args);
      const { loadRosters } = await import('../js/modules/automation/transferStore.js');
      const roster = loadRosters()[args.charId];
      return { status: 'ok', roster: { ...roster, items: roster.pending.items } };
    });
    $('#tr-plan-btn').click();
    await vi.waitFor(() => expect($('[data-items-all]')).not.toBeNull());
    $('[data-items-all]').click();
    $('.tr-preview-dialog [data-preview-close]').click();
    mocks.invoke.mockClear();
    $('[data-act="dry"]').click();
    await wait(400);
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(mocks.invoke.mock.calls.every(c => c[0] === 'transfer_items' && c[1].dryRun === true)).toBe(true);
    expect(mocks.invoke.mock.calls[0][1]).toMatchObject({ shardId: '3', recipient: K(3, 1), charName: 'Первый' });
    expect(mocks.backup).not.toHaveBeenCalled();
    expect(loadTransferLog()).toHaveLength(0);
    expect($('.tf-dialog-sub').textContent).toContain('Пробный запуск');
  });

  it('реальная передача: бэкап один раз, вызовы transfer_items, итог и журнал; сайт, где «Передать» нажато, пишется в журнал', async () => {
    mocks.invoke.mockImplementation(async (_, a) => sent(a));
    open();
    await confirmTransfer();
    await wait(400);
    expect(mocks.backup).toHaveBeenCalledTimes(1);
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'transfer_items')).toHaveLength(2);
    expect(mocks.invoke.mock.calls.filter(c => c[0] === 'transfer_items').every(c => c[1].dryRun === false)).toBe(true);
    expect($('.tf-dialog-sub').textContent).toContain('Передано: 2 из 2');
    expect(loadTransferLog()).toHaveLength(2);
    renderTransferLog();
    expect(document.querySelectorAll('[data-lh-key]')).toHaveLength(2);
    // «что ждёт» после передачи считается устаревшим
    expect($('[data-act="back"]')).not.toBeNull();
    $('[data-act="report"]').click();
    const report = [...document.querySelectorAll('.tf-dialog')].at(-1);
    expect(report.textContent).toContain('Метеорит');
    expect(report.textContent).toContain('Первый');
    expect(report.textContent).toContain('не подтверждает получение');
  });

  it('«Стоп»: начатая передача завершается и записывается, остальные не начинаются', async () => {
    let release;
    const { browserSlots } = await import('../js/modules/sync/queue.js');
    browserSlots.max = 1;
    mocks.invoke.mockImplementation(
      (_, a) =>
        new Promise(res => {
          release = () => res(sent(a));
        })
    );
    open();
    await confirmTransfer();
    await wait(100);
    const stop = $('[data-act="stop"]');
    expect(stop).not.toBeNull();
    stop.click();
    release();
    await wait(300);
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'transfer_items')).toHaveLength(1);
    expect(loadTransferLog()).toHaveLength(1);
    expect($('.tf-dialog-sub').textContent).toContain('Остановлено');
  });

  it('«Не распознано» не повторяется автоматически; «Повторить неудачные» берёт только ошибки', async () => {
    mocks.invoke.mockImplementation(async (_, a) =>
      a.charId === 'a' ? { charId: 'a', status: 'challenge', clicked: false } : sent(a)
    );
    open();
    await confirmTransfer();
    await wait(400);
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'transfer_items')).toHaveLength(2);
    mocks.invoke.mockClear();
    mocks.invoke.mockImplementation(async (_, a) => sent(a));
    $('[data-act="retry"]').click();
    await wait(400);
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'transfer_items')).toHaveLength(1);
    expect(mocks.invoke.mock.calls[0][1].charId).toBe('a');
  });

  it('сайт принял не всё: «Предупреждение… только на сервер «Мицар»» — сверка по истории, итог «Не всё», акция запоминается и в следующий раз пропускается', async () => {
    const MIC = 'День рождения «Мицара»',
      SUB = 'Подарки за подписку';
    const items = [
      { name: 'Метеорит', qty: 100, source: MIC },
      { name: 'Коробочка', qty: 1, source: SUB }
    ];
    mocks.invoke.mockImplementation(async (_, a) => ({
      charId: a.charId,
      status: 'submitted',
      clicked: true,
      count: 2,
      items,
      history: [{ name: 'Коробочка', qty: 1, char: 'Первый', server: 'Фенрир', status: 'В обработке', at: MSK() }],
      warning: {
        message: 'Уважаемый пользователь, данные предметы можно перевести только на сервер «Мицар»',
        onlyServer: 'Мицар'
      }
    }));
    open(['a']);
    await confirmTransfer();
    await wait(400);
    expect($('.tf-dialog-sub').textContent).toContain('Не всё: 1');
    expect(document.body.textContent).toContain('Мицар');
    const { loadLimits } = await import('../js/modules/automation/transferStore.js');
    const { normKey } = await import('../js/modules/automation/transferCore.js');
    expect(Object.keys(loadLimits())).toEqual([normKey(MIC)]);
    const [entry] = loadTransferLog();
    expect(entry.done).toHaveLength(1);
    expect(entry.missing).toHaveLength(1);
    // следующий запуск: акция «Мицара» на другом сервере не отмечается
    mocks.invoke.mockClear();
    mocks.invoke.mockImplementation(async (_, a) => ({
      charId: a.charId,
      status: 'dry_run',
      clicked: false,
      count: 1,
      items: []
    }));
    $('[data-act="back"]').click();
    expect($('[data-act="dry"]').disabled).toBe(true);
    mocks.invoke.mockImplementation(async (cmd, args) =>
      cmd === 'read_transfer_page'
        ? {
            status: 'ok',
            roster: rosterOf('77', {
              items: [
                { id: '11', name: 'Метеорит', qty: 100, source: MIC },
                { id: '12', name: 'Коробочка', qty: 1, source: SUB }
              ]
            })
          }
        : { charId: args.charId, status: 'dry_run', clicked: false, count: 1, items: [] }
    );
    $('#tr-plan-btn').click();
    await vi.waitFor(() => expect($('[data-items-all]')).not.toBeNull());
    expect($('[data-transfer-total]').textContent).toContain('0 наборов');
    $('[data-items-all]').click();
    $('.tr-preview-dialog [data-preview-close]').click();
    mocks.invoke.mockClear();
    $('[data-act="dry"]').click();
    await wait(300);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke.mock.calls[0][1].skipSources).toEqual([normKey(MIC)]);
  });

  it('отказ от резервной копии останавливает передачу', async () => {
    mocks.backup.mockRejectedValueOnce(new Error('disk'));
    mocks.confirm.mockReturnValue(false);
    open(['a']);
    await confirmTransfer();
    await wait(100);
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'transfer_items')).toBe(false);
  });
});

describe('Журналы → Передачи', () => {
  it('пустой журнал: кнопка очистки неактивна', () => {
    renderTransferLog();
    expect($('#transfer-log-root').textContent).toContain('Ничего не найдено');
    expect($('[data-lh-clear]').disabled).toBe(true);
  });

  it('кнопка «Журнал» в диалоге открывает единый журнал на виде «Передачи»; запись открывает подробности передачи', async () => {
    mocks.invoke.mockImplementation(async (_, a) => sent(a));
    preload();
    openTransferDialog({ ids: ['a'] });
    pickRow('a', '3');
    pick('[data-pick="a"]', K(3, 1));
    await confirmTransfer();
    await wait(400);
    $('[data-act="log"]').click();
    const dialogs = document.querySelectorAll('.tf-dialog');
    const hub = dialogs[dialogs.length - 1];
    expect(hub.querySelector('.lh-chip.active').textContent).toContain('Передачи');
    const row = hub.querySelector('[data-lh-key]');
    expect(row.textContent).toContain('Первый');
    row.click();
    const all = document.querySelectorAll('.tf-dialog');
    expect(all[all.length - 1].textContent).toContain('Метеорит');
  });
});

it('fresh preview omits empty characters, shows available packet quantities and carries exact checkboxes into native transfer', async () => {
  preload();
  const items = [
    { id: '11', name: 'Пакет', qty: 5 },
    { id: '12', name: 'Оставить на сайте', qty: 2 }
  ];
  mocks.invoke.mockImplementation(async (command, args) =>
    command === 'read_transfer_page'
      ? { status: 'ok', roster: rosterOf(args.charId, { items: args.charId === 'a' ? items : [] }) }
      : sent(args)
  );
  openTransferDialog({ ids: ['a', 'b'] });
  ['a', 'b'].forEach(id => pickRow(id, '5'));
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect(document.querySelectorAll('[data-item-group]')).toHaveLength(2));
  expect(
    [...document.querySelectorAll('.tr-preview-dialog h4')].map(el => el.textContent.trim().endsWith('Аа'))
  ).toEqual([true]);
  expect($('.tr-preview-dialog').textContent).toContain('×5');
  $('[data-group-max]').click();
  const unchecked = $('[data-item-group="1"]');
  unchecked.value = '0';
  unchecked.dispatchEvent(new Event('change', { bubbles: true }));
  $('.tr-preview-dialog [data-preview-close]').click();
  await confirmTransfer({ selectAll: false });
  await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'transfer_items')).toBe(true));
  const calls = mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'transfer_items');
  expect(calls).toHaveLength(1);
  expect(calls[0][1].itemSelection).toEqual([{ id: '11', name: 'Пакет', qty: 5, source: '', until: '' }]);
  await wait(100);
});
it('the shared Кого запускать radio actually filters the visible transfer roster', () => {
  preload();
  openTransferDialog();
  const all = $('.script-target input[value="all"]');
  all.checked = true;
  all.dispatchEvent(new Event('change', { bubbles: true }));
  expect(document.querySelectorAll('#tr-list .tr-row')).toHaveLength(3);
  const logged = $('.script-target input[value="logged"]');
  logged.checked = true;
  logged.dispatchEvent(new Event('change', { bubbles: true }));
  expect([...document.querySelectorAll('#tr-list .tr-row')].map(el => el.dataset.row)).toEqual(['c']);
});
it('closing preview before async setup does not start a website scan', async () => {
  preload();
  openTransferDialog({ ids: ['a'] });
  $('#tr-plan-btn').click();
  $('.tr-preview-dialog [data-preview-close]').click();
  await wait(150);
  expect(mocks.invoke).not.toHaveBeenCalled();
});
it('groups five identical packets into one row, rejects fractional counts and sends only two exact IDs', async () => {
  preload();
  const items = ['11', '12', '13', '14', '15'].map(id => ({ id, name: 'Набор', qty: 50 }));
  items.push({ id: '16', name: 'Набор', qty: 1 });
  mocks.invoke.mockImplementation(async (command, args) =>
    command === 'read_transfer_page' ? { status: 'ok', roster: rosterOf(args.charId, { items }) } : sent(args)
  );
  openTransferDialog({ ids: ['a'] });
  pickRow('a', '5');
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect(document.querySelectorAll('[data-item-group]')).toHaveLength(2));
  const count = $('[data-item-group="0"]');
  expect(count.max).toBe('5');
  expect(count.step).toBe('1');
  expect($('.tr-preview-dialog .tr-packet-details')).toBeNull();
  expect($('.tr-preview-dialog').textContent).toContain('250 шт.');
  count.value = '1.5';
  count.dispatchEvent(new Event('change', { bubbles: true }));
  expect($('[data-act="start"]')).toBeNull();
  expect($('#tr-summary').textContent).toContain('Исправьте количество');
  count.value = '2';
  count.dispatchEvent(new Event('change', { bubbles: true }));
  const other = $('[data-item-group="1"]');
  other.value = '0';
  other.dispatchEvent(new Event('change', { bubbles: true }));
  expect($('.tr-preview-dialog [data-selected-quantity]').textContent).toBe('Выбрано: 2 набора (100 шт.)');
  $('.tr-preview-dialog [data-preview-close]').click();
  expect($('#tr-plan-btn').disabled).toBe(false);
  await confirmTransfer({ selectAll: false });
  await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'transfer_items')).toBe(true));
  const args = mocks.invoke.mock.calls.find(([cmd]) => cmd === 'transfer_items')[1];
  expect(args.itemSelection.map(item => item.id)).toEqual(['11', '12']);
  expect(args.itemSelection.map(item => item.qty)).toEqual([50, 50]);
  await wait(100);
});
it('merges categories/deadlines, chooses earliest exact packets, supports All and search without losing choices', async () => {
  preload();
  const items = [
    { id: 'late', name: 'Набор', qty: 50, source: 'Акция A', until: '23:59 10.11.2026' },
    { id: 'unknown', name: 'Набор', qty: 50, source: 'Акция B', until: '' },
    { id: 'early', name: 'Набор', qty: 50, source: 'Акция C', until: '08:00 04.11.2026' },
    { id: 'other', name: 'Другое', qty: 1, source: 'Акция A', until: '' }
  ];
  mocks.invoke.mockImplementation(async (command, args) =>
    command === 'read_transfer_page' ? { status: 'ok', roster: rosterOf(args.charId, { items }) } : sent(args)
  );
  openTransferDialog({ ids: ['a'] });
  pickRow('a', '5');
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect(document.querySelectorAll('[data-item-group]')).toHaveLength(2));
  const count = $('[data-item-group="0"]');
  expect(count.max).toBe('3');
  expect($('.tr-packet-details').open).toBe(false);
  count.value = '0';
  count.dispatchEvent(new Event('change', { bubbles: true }));
  $('[data-group-max]').click();
  expect(count.value).toBe('3');
  $('[data-items-clear]').click();
  $('[data-items-all]').click();
  expect(count.value).toBe('3');
  expect($('[data-item-group="1"]').value).toBe('1');
  $('[data-items-clear]').click();
  expect($('[data-transfer-total]').textContent).toBe('Выбрано: 0 шт. (0 наборов)');
  count.value = '1';
  count.dispatchEvent(new Event('change', { bubbles: true }));
  const other = $('[data-item-group="1"]');
  other.value = '0';
  other.dispatchEvent(new Event('change', { bubbles: true }));
  const search = $('[data-item-search]');
  search.value = 'Другое';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  expect(count.closest('tr').hidden).toBe(true);
  expect($('[data-transfer-total]').textContent).toBe('Выбрано: 50 шт. (1 набор)');
  $('.tr-preview-dialog [data-preview-close]').click();
  await confirmTransfer({ selectAll: false });
  await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'transfer_items')).toBe(true));
  expect(mocks.invoke.mock.calls.find(([cmd]) => cmd === 'transfer_items')[1].itemSelection).toEqual([
    { id: 'early', name: 'Набор', qty: 50, source: 'Акция C', until: '08:00 04.11.2026' }
  ]);
  await wait(100);
});

it('applies one server to all characters, including unselected ones, without inventing missing recipients', () => {
  preload();
  openTransferDialog({ ids: ['a'] });
  const bulk = $('[data-bulk-server]');
  expect(bulk.closest('.sp-side')).not.toBeNull();
  expect(bulk.closest('details')).toBeNull();
  bulk.value = '5';
  $('[data-act="bulk-server"]').click();
  expect(loadPrefs().servers).toMatchObject({ a: '5', b: '5', c: '5' });
  expect($('[data-srv="a"]').value).toBe('5');
  expect($('[data-srv="b"]').value).toBe('5');
  expect(rowOf('c').textContent).toContain('не загружено');
  expect([...document.querySelectorAll('#tr-list [data-id]:checked')].map(input => input.dataset.id)).toEqual(['a']);
});

it('selects 20 out of 21 real sets of 25, not fractional items, and preserves exact native fingerprints', async () => {
  preload();
  const items = Array.from({ length: 21 }, (_, i) => ({
    id: String(i + 1),
    name: 'Небесная пилюля',
    qty: 25,
    source: 'Акция',
    until: '23:59 12.11.2026'
  }));
  mocks.invoke.mockImplementation(async (command, args) =>
    command === 'read_transfer_page' ? { status: 'ok', roster: rosterOf(args.charId, { items }) } : sent(args)
  );
  openTransferDialog({ ids: ['a'] });
  pickRow('a', '5');
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect($('[data-item-group]')).not.toBeNull());
  const input = $('[data-item-group]');
  expect(input.max).toBe('21');
  expect(input.step).toBe('1');
  expect(input.closest('tr').textContent).toContain('21 набор');
  input.value = '20';
  input.dispatchEvent(new Event('change', { bubbles: true }));
  expect(input.closest('tr').textContent).toContain('20 наборов (500 шт.)');
  $('.tr-preview-dialog [data-preview-close]').click();
  await confirmTransfer({ selectAll: false });
  await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'transfer_items')).toBe(true));
  const selection = mocks.invoke.mock.calls.find(([cmd]) => cmd === 'transfer_items')[1].itemSelection;
  expect(selection).toEqual(items.slice(0, 20));
  await wait(100);
});

it('акция с временем разблокировки показывается в «Что будет передано»', async () => {
  const TEXT = '20:00 10.04.2099';
  const AT = Date.UTC(2099, 3, 10, 17, 0);
  const items = [
    { id: 'wait', name: 'Закрытый подарок', qty: 1, source: 'Закрытая акция', availableAfter: TEXT, availableAt: AT },
    { id: 'ok', name: 'Открытый метеорит', qty: 100, source: 'Открытая акция' }
  ];
  setRoster('a', rosterOf('77', { items }));
  mocks.invoke.mockImplementation(async cmd =>
    cmd === 'read_transfer_page' ? { status: 'ok', roster: rosterOf('a', { items }) } : { charId: 'a' }
  );
  openTransferDialog({ ids: ['a'] });
  pickRow('a', '3');
  pick('[data-pick="a"]', K(3, 2));
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect($('.tr-preview-dialog .tf-dialog-body').textContent).not.toContain('Читаю сайт…'));
  const body = $('.tr-preview-dialog .tf-dialog-body').textContent;
  expect(body).toContain('Доступно после 20:00 10.04.2099');
  expect(body).toContain('Закрытый подарок');
  expect(body).toContain('Открытый метеорит');
  $('.tr-preview-dialog .tf-close').click();
});

it('предупреждение с временем разблокировки: «Доступно позже» в итоге и журнале', async () => {
  const TEXT = '20:00 10.04.2099';
  const AT = Date.UTC(2099, 3, 10, 17, 0);
  const SRC = 'Закрытая акция';
  const items = [{ id: '1', name: 'Метеорит', qty: 100, source: SRC }];
  preload();
  setRoster('a', rosterOf('77', { items }));
  mocks.invoke.mockImplementation(async (cmd, a) =>
    cmd === 'read_transfer_page'
      ? { status: 'ok', roster: rosterOf(a.charId, { items }) }
      : {
          charId: a.charId,
          status: 'submitted',
          clicked: true,
          count: 1,
          items: [{ name: 'Метеорит', qty: 100, source: SRC }],
          history: [
            {
              name: 'Старый',
              qty: 1,
              char: 'Первый',
              server: 'Фенрир',
              status: 'В обработке',
              at: '2020-01-01 00:00:00'
            }
          ],
          warning: {
            message: `награды можно будет перевести после ${TEXT}`,
            onlyServer: '',
            availableAfter: TEXT,
            availableAt: AT
          }
        }
  );
  openTransferDialog({ ids: ['a'] });
  pickRow('a', '3');
  pick('[data-pick="a"]', K(3, 1));
  await confirmTransfer();
  await wait(400);
  expect($('.tf-dialog-sub').textContent).toContain('Доступно позже');
  expect(document.body.textContent).toContain('Доступно после 20:00 10.04.2099');
  const { loadAvailability } = await import('../js/modules/automation/transferStore.js');
  expect(Object.keys(loadAvailability())).toHaveLength(1);
  const log = loadTransferLog();
  expect(log[0].status).toBe('too_early');
  renderTransferLog();
  expect(document.body.textContent).toContain('Доступно позже');
});

it('an explicit override in the confirmation can run an otherwise restricted selection; it is not remembered', async () => {
  const { saveLimits, loadLimits } = await import('../js/modules/automation/transferStore.js');
  preload();
  saveLimits({ server: 'Мицар', sources: ['Акция Мицара'] });
  setRoster(
    'a',
    rosterOf('77', { items: [{ id: '11', name: 'Метеорит', qty: 100, source: 'Акция Мицара', until: '' }] })
  );
  mocks.invoke.mockImplementation(async (_, args) => sent(args));
  openTransferDialog({ ids: ['a'] });
  pickRow('a', '3');
  pick('[data-pick="a"]', K(3, 1));
  expect($('#tr-plan-btn').disabled).toBe(false);
  await openConfirmation();
  await vi.waitFor(() => expect($('.tr-confirm-dialog')).not.toBeNull());
  $('#tr-ack').click();
  expect($('[data-confirm-transfer]').disabled).toBe(true);
  $('#tr-force').click();
  expect($('[data-confirm-transfer]').disabled).toBe(false);
  $('[data-confirm-transfer]').click();
  await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'transfer_items')).toBe(true));
  expect(mocks.invoke.mock.calls.find(([cmd]) => cmd === 'transfer_items')[1].skipSources).toEqual([]);
  expect(Object.keys(loadLimits())).toHaveLength(1);
  await wait(100);
});

it('closing the parent while confirmation is open cancels the launch without a backup or send', async () => {
  preload();
  const dlg = openTransferDialog({ ids: ['a'] });
  pickRow('a', '3');
  pick('[data-pick="a"]', K(3, 1));
  await openConfirmation();
  await vi.waitFor(() => expect($('.tr-confirm-dialog')).not.toBeNull());
  dlg.close();
  await wait();
  expect($('.tr-confirm-dialog')).toBeNull();
  expect(mocks.backup).not.toHaveBeenCalled();
  expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'transfer_items')).toBe(false);
});
it('closing during the backup never starts the accepted plan afterwards', async () => {
  let release;
  mocks.backup.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = resolve;
      })
  );
  preload();
  const dlg = openTransferDialog({ ids: ['a'] });
  pickRow('a', '3');
  pick('[data-pick="a"]', K(3, 1));
  await confirmTransfer();
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  expect(dlg.el.inert).toBe(true);
  dlg.close();
  release('backup');
  await wait(100);
  expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'transfer_items')).toBe(false);
});
it('closing while a retry confirmation is pending does not send after the answer', async () => {
  mocks.invoke.mockResolvedValue({ status: 'error', clicked: false, error: 'load_failed' });
  preload();
  const dlg = openTransferDialog({ ids: ['a'] });
  pickRow('a', '3');
  pick('[data-pick="a"]', K(3, 1));
  await confirmTransfer();
  await vi.waitFor(() => expect($('[data-act=retry]')).not.toBeNull());
  let release;
  mocks.confirm.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = resolve;
      })
  );
  $('[data-act=retry]').click();
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  dlg.close();
  release(true);
  await wait(100);
  expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'transfer_items')).toHaveLength(1);
});

it('footer places Next to the right of Dry Run', async () => {
  openTransferDialog();
  await wait();
  const foot = $('.tf-dialog-foot');
  expect(foot.querySelector('[data-act="dry"]').nextElementSibling).toBe($('#tr-plan-btn'));
});

it('starts empty, filters multiple item names without changing selection, and max applies only to visible rows of one character', async () => {
  const a = [
    { id: '1', name: 'Аметист', qty: 5 },
    { id: '2', name: 'Аметист', qty: 5 },
    { id: '3', name: 'Бриллиант', qty: 1 },
    { id: '4', name: 'Зелье <тест>', qty: 1 }
  ];
  const b = [
    { id: '5', name: 'Аметист', qty: 5 },
    { id: '6', name: 'Зелье <тест>', qty: 1 }
  ];
  setRoster('a', rosterOf('77', { items: a }));
  setRoster('b', rosterOf('88', { items: b }));
  mocks.invoke.mockImplementation(async (cmd, args) => {
    if (cmd !== 'read_transfer_page') return sent(args);
    return {
      status: 'ok',
      roster: rosterOf(args.charId === 'a' ? '77' : '88', { items: args.charId === 'a' ? a : b })
    };
  });
  const dlg = openTransferDialog({ ids: ['a', 'b'] });
  pickRow('a', '5');
  pickRow('b', '5');
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect(document.querySelectorAll('[data-item-group]')).toHaveLength(5));
  expect([...document.querySelectorAll('[data-item-group]')].every(el => el.value === '0')).toBe(true);
  expect($('[data-transfer-total]').textContent).toContain('0 наборов');
  expect($('[data-preview-send]').disabled).toBe(true);
  expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'transfer_items')).toBe(false);
  const labels = [...document.querySelectorAll('[data-item-filter]')].map(el => el.closest('label'));
  expect(labels.map(label => label.textContent)).toEqual(['Аметист', 'Бриллиант', 'Зелье <тест>']);
  labels[0].querySelector('input').click();
  labels[2].querySelector('input').click();
  const sections = [...document.querySelectorAll('[data-transfer-section]')];
  sections[0].querySelector('[data-char-max]').click();
  const values = section => [...section.querySelectorAll('[data-item-group]')].map(input => input.value);
  expect(values(sections[0])).toEqual(['2', '0', '1']);
  expect(values(sections[1])).toEqual(['0', '0']);
  expect($('[data-transfer-total]').textContent).toContain('3 набора');
  labels[0].querySelector('input').click();
  labels[2].querySelector('input').click();
  labels[1].querySelector('input').click();
  expect(sections[1].hidden).toBe(true);
  expect($('[data-transfer-total]').textContent).toContain('3 набора');
  sections[0].querySelector('[data-char-max]').click();
  expect(values(sections[0])).toEqual(['2', '1', '1']);
  $('[data-item-filter-clear]').click();
  expect(sections[1].hidden).toBe(false);
  sections[1].querySelector('[data-char-max]').click();
  expect(values(sections[1])).toEqual(['1', '1']);
  $('[data-items-clear]').click();
  expect([...document.querySelectorAll('[data-item-group]')].every(el => el.value === '0')).toBe(true);
  expect($('[data-preview-send]').disabled).toBe(true);
  dlg.close();
  openTransferDialog({ ids: ['a'] });
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect($('[data-item-group]')).not.toBeNull());
  expect($('[data-transfer-total]').textContent).toContain('0 наборов');
  expect($('[data-preview-send]').disabled).toBe(true);
});

it('global max applies only to filtered visible rows across characters and keeps earlier choices', async () => {
  const a = [
    { id: '1', name: 'Аметист', qty: 5 },
    { id: '2', name: 'Аметист', qty: 5 },
    { id: '3', name: 'Бриллиант', qty: 1 },
    { id: '4', name: 'Зелье <тест>', qty: 1 }
  ];
  const b = [
    { id: '5', name: 'Аметист', qty: 5 },
    { id: '6', name: 'Зелье <тест>', qty: 1 }
  ];
  setRoster('a', rosterOf('77', { items: a }));
  setRoster('b', rosterOf('88', { items: b }));
  mocks.invoke.mockImplementation(async (cmd, args) => {
    if (cmd !== 'read_transfer_page') return sent(args);
    return {
      status: 'ok',
      roster: rosterOf(args.charId === 'a' ? '77' : '88', { items: args.charId === 'a' ? a : b })
    };
  });
  const dlg = openTransferDialog({ ids: ['a', 'b'] });
  pickRow('a', '5');
  pickRow('b', '5');
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect(document.querySelectorAll('[data-item-group]')).toHaveLength(5));
  const labels = [...document.querySelectorAll('[data-item-filter]')].map(el => el.closest('label'));
  const sections = [...document.querySelectorAll('[data-transfer-section]')];
  const values = section => [...section.querySelectorAll('[data-item-group]')].map(input => input.value);
  labels[0].querySelector('input').click();
  $('[data-items-max-visible]').click();
  expect(values(sections[0])).toEqual(['2', '0', '0']);
  expect(values(sections[1])).toEqual(['1', '0']);
  expect($('[data-transfer-total]').textContent).toContain('3 набора');
  labels[0].querySelector('input').click();
  labels[2].querySelector('input').click();
  $('[data-items-max-visible]').click();
  expect(values(sections[0])).toEqual(['2', '0', '1']);
  expect(values(sections[1])).toEqual(['1', '1']);
  expect($('[data-transfer-total]').textContent).toContain('5 наборов');
  $('[data-items-clear]').click();
  expect([...document.querySelectorAll('[data-item-group]')].every(el => el.value === '0')).toBe(true);
  dlg.close();
});

it('does not retain a selection if a refreshed site reuses an ID for a different item', async () => {
  let items = [{ id: '1', name: 'Старый', qty: 1, source: 'Одна акция' }];
  setRoster('a', rosterOf('77', { items }));
  mocks.invoke.mockImplementation(async (cmd, args) =>
    cmd === 'read_transfer_page' ? { status: 'ok', roster: rosterOf('77', { items }) } : sent(args)
  );
  openTransferDialog({ ids: ['a'] });
  pickRow('a', '5');
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect($('[data-group-max]')).not.toBeNull());
  $('[data-group-max]').click();
  $('.tr-preview-dialog [data-preview-close]').click();
  items = [{ id: '1', name: 'Другой', qty: 10, source: 'Другая акция' }];
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect($('.tr-preview-dialog').textContent).toContain('Другой'));
  expect($('[data-item-group]').value).toBe('0');
  expect($('[data-preview-send]').disabled).toBe(true);
  expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'transfer_items')).toBe(false);
});

it('does not send previously selected items for an account whose latest preview scan fails', async () => {
  preload();
  let failB = false;
  mocks.invoke.mockImplementation(async (cmd, args) => {
    if (cmd !== 'read_transfer_page') return sent(args);
    if (args.charId === 'b' && failB) return { status: 'error', error: 'load_failed' };
    return { status: 'ok', roster: rosterOf(args.charId === 'a' ? '77' : '88') };
  });
  openTransferDialog({ ids: ['a', 'b'] });
  pickRow('a', '5');
  pickRow('b', '5');
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect(document.querySelectorAll('[data-item-group]')).toHaveLength(2));
  $('[data-items-all]').click();
  $('.tr-preview-dialog [data-preview-close]').click();
  failB = true;
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect(document.querySelectorAll('[data-item-group]')).toHaveLength(1));
  expect($('[data-transfer-total]').textContent).toContain('1 набор');
  $('[data-preview-send]').click();
  await vi.waitFor(() => expect($('.tr-confirm-dialog')).not.toBeNull());
  expect($('[data-confirm-summary]').textContent).toContain('Аккаунтов: 1. Наборов: 1.');
  $('#tr-ack').click();
  $('[data-confirm-transfer]').click();
  await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'transfer_items')).toBe(true));
  expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'transfer_items').map(([, args]) => args.charId)).toEqual([
    'a'
  ]);
});

it('clears old selection when a manual refresh occurs between two previews', async () => {
  let items = [{ id: '1', name: 'Старый', qty: 1 }];
  setRoster('a', rosterOf('77', { items }));
  mocks.invoke.mockImplementation(async (cmd, args) =>
    cmd === 'read_transfer_page' ? { status: 'ok', roster: rosterOf('77', { items }) } : sent(args)
  );
  openTransferDialog({ ids: ['a'] });
  pickRow('a', '5');
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect($('[data-group-max]')).not.toBeNull());
  $('[data-group-max]').click();
  $('.tr-preview-dialog [data-preview-close]').click();
  items = [{ id: '1', name: 'Новый', qty: 1 }];
  $('[data-act="refresh-one"][data-char="a"]').click();
  await vi.waitFor(() => expect($('#tr-plan-btn')).not.toBeNull());
  $('#tr-plan-btn').click();
  await vi.waitFor(() => expect($('.tr-preview-dialog').textContent).toContain('Новый'));
  expect($('[data-item-group]').value).toBe('0');
  expect($('[data-preview-send]').disabled).toBe(true);
});
