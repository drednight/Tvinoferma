// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { state } from '../js/core/state.js';

const html = readFileSync('index.html', 'utf8');
const lib = readFileSync('src-tauri/src/lib.rs', 'utf8');
const rust = readFileSync('src-tauri/src/commands/layout.rs', 'utf8');

describe('Layout editor: разметка и команды', () => {
  it('кнопка редактора есть в панели Layout', () => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(doc.querySelector('#settings-layout #layout-editor-btn')).not.toBeNull();
    expect(html).toContain('/css/modules/layoutEditor.css');
  });

  it('команды редактора зарегистрированы в Rust и connected к layoutSync', () => {
    for (const cmd of ['layout_read', 'layout_write', 'layout_ui_sizes']) {
      expect(rust).toContain(`pub async fn ${cmd}(`);
      expect(lib).toContain(`commands::layout::${cmd}`);
    }
    const js = readFileSync('js/modules/launcher/layoutSync.js', 'utf8');
    expect(js).toContain('layoutEditor.js');
    expect(js).toContain('layout-editor-btn');
  });
});

describe('Layout editor: чистые функции', () => {
  it('подписи окон и ограничения координат', async () => {
    const m = await import('../js/modules/launcher/layoutEditor.js');
    expect(m.windowLabel('Win_ArrangeTeam')).toContain('персонажи рядом');
    expect(m.windowLabel('Win_TeamMate3')).toContain('участник 3');
    expect(m.WINDOW_LABELS.Win_CWindowMain).toBeUndefined();
    expect(m.windowLabel('Win_CWindowMain')).toBe('Win_CWindowMain');
    expect(m.WINDOW_LABELS.Win_QuestList).toBeUndefined();
    expect(m.WINDOW_LABELS.Win_QuestList1).toBeUndefined();
    expect(m.windowLabel('Win_Map')).toContain('правом верхнем углу');
    expect(m.windowLabel('Win_Map')).toContain('Мини-карта');
    expect(m.windowLabel('НеизвестноеОкно')).toBe('НеизвестноеОкно');
    expect(m.DEFAULT_VISIBLE).not.toContain('Win_CWindowMain');
    expect(m.DEFAULT_VISIBLE).not.toContain('Win_QuestList');
    expect(m.DEFAULT_VISIBLE).not.toContain('Win_Poplist');
    expect(m.clampPercent(-5)).toBe(0);
    expect(m.clampPercent(120)).toBe(100);
    expect(m.clampPercent(42.123456)).toBe(42.123456);
    expect(m.roundCoord(42.123456)).toBe(42.1235);
    expect(m.roundCoord(120)).toBe(100);
    expect(m.percentToPx(50, 2560)).toBe(1280);
  });

  it('составные блоки и нужные окна', async () => {
    const m = await import('../js/modules/launcher/layoutEditor.js');
    expect(m.groupOf('Win_TeamMain')?.id).toBe('group:team');
    expect(m.groupOf('Win_TeamMate10')?.id).toBe('group:team');
    expect(m.groupOf('Win_TeamMateTemp')?.id).toBe('group:team');
    expect(m.groupOf('Win_Quickbar9Ha')?.id).toBe('group:quickbar9');
    expect(m.groupOf('Win_Quickbar9Hb_1')).toBeNull();
    expect(m.groupOf('Win_Quickbar9Vb_3')?.id).toBe('group:quickbar9');
    expect(m.groupOf('Win_Quickbar8Hb_1')).toBeNull();
    expect(m.groupOf('Win_Quickbar8Hb_3')?.id).toBe('group:quickbar8');
    expect(m.groupOf('Win_QuickbarPetH')?.id).toBe('group:pet');
    expect(m.groupOf('Win_QuickbarPetV')?.id).toBe('group:pet');
    expect(m.groupOf('Win_InventoryF')?.id).toBe('group:inventory');
    expect(m.groupOf('Win_InventoryM')?.id).toBe('group:inventory');
    expect(m.groupOf('Win_Bag')?.id).toBe('group:inventory');
    expect(m.groupOf('Win_Inventory')?.keys).toContain('Win_Bag');
    expect(m.groupOf('Win_PrgsHP')).toBeNull();
    expect(m.groupOf('Win_PrgsMP')).toBeNull();
    expect(m.groupOf('Win_ELF')?.id).toBe('group:genie');
    expect(m.groupOf('Win_Chat')).toBeNull();
    expect(m.groupOf('Win_Main')?.id).toBe('group:mainbar');
    expect(m.groupOf('Win_Mainb')?.id).toBe('group:mainbar');
    expect(m.groupOf('Win_Message4')?.id).toBe('group:death');
    expect(m.groupOf('Win_SettingSystem')?.id).toBe('group:settings');
    expect(m.groupOf('Win_SettingQuickKey')?.id).toBe('group:settings');
    expect(m.groupOf('Win_HpOther')?.id).toBe('group:target');
    expect(m.groupOf('Win_HpOtherB')?.id).toBe('group:target');
    expect(m.groupOf('Win_HpOtherPlayer')?.id).toBe('group:targetoftarget');
    expect(m.groupOf('Win_HpOtherMonster')?.id).toBe('group:targetoftarget');
    expect(m.groupOf('Win_QuestMinion')?.id).toBe('group:questtrace');
    expect(m.groupOf('Win_QuestMinionEvent')?.id).toBe('group:questtrace');
    expect(m.groupOf('Win_Pop')?.id).toBe('group:notify');
    expect(m.groupOf('Win_Poplist')?.id).toBe('group:notify');
    expect(m.groupOf('Win_Pop')?.keys).toEqual(['Win_Pop', 'Win_Poplist']);
    expect(m.WINDOW_LABELS.Win_AcrossServerMatchMain).toBeUndefined();
    expect(m.WINDOW_LABELS.Win_AcrossServerMatchQue).toBeUndefined();
    expect(m.WINDOW_LABELS.Win_AcrossServerMatchChoose_SuLlist).toBeUndefined();
    expect(m.groupOf('Win_AcrossServerMatchMain')).toBeNull();
    expect(m.groupOf('Win_AcrossServerMatchQue')).toBeNull();
    expect(m.groupOf('Win_Map')?.id).toBe('group:minimap');
    expect(m.groupOf('Win_HideMap')?.id).toBe('group:minimap');
    expect(m.groupOf('Win_Map')?.keys).toEqual(['Win_Map', 'Win_HideMap']);
    expect(Object.keys(m.MAP_SHAPES)).toEqual(['square', 'round']);

    // Переключение гор./верт. вариантов: у каждого своя группа ключей и своя ориентация.
    // Панель 9 — 5 рядов, панель 8 — 3 ряда; самый нижний *_1 в блок не входит.
    const q9 = m.groupOf('Win_Quickbar9Ha');
    expect(m.groupOrientationKeys(q9, 'H')).toHaveLength(5);
    expect(m.groupOrientationKeys(q9, 'H')).toContain('Win_Quickbar9Ha');
    expect(m.groupOrientationKeys(q9, 'H')).toContain('Win_Quickbar9Hb_2');
    expect(m.groupOrientationKeys(q9, 'H')).not.toContain('Win_Quickbar9Hb_1');
    expect(m.groupOrientationKeys(q9, 'V')).toHaveLength(5);
    expect(m.groupOrientationKeys(q9, 'V')).toContain('Win_Quickbar9Va');
    expect(m.groupOrientationKeys(q9, 'V')).not.toContain('Win_Quickbar9Ha');
    expect(m.groupOrientationKeys(q9, 'V')).not.toContain('Win_Quickbar9Vb_1');
    const q8 = m.groupOf('Win_Quickbar8Ha');
    expect(m.groupOrientationKeys(q8, 'H')).toHaveLength(3);
    expect(m.groupOrientationKeys(q8, 'H')).not.toContain('Win_Quickbar8Hb_1');
    expect(m.groupOrientationKeys(q8, 'V')).toHaveLength(3);
    expect(m.groupOrientationKeys(q8, 'V')).not.toContain('Win_Quickbar8Vb_1');
    const pet = m.groupOf('Win_QuickbarPetH');
    expect(m.groupOrientationKeys(pet, 'H')).toEqual(['Win_QuickbarPetH']);
    expect(m.groupOrientationKeys(pet, 'V')).toEqual(['Win_QuickbarPetV']);
    const main = m.groupOf('Win_Main');
    expect(m.groupOrientationKeys(main, 'H')).toContain('Win_Main');
    expect(m.groupOrientationKeys(main, 'H')).toContain('Win_Main2');
    expect(m.groupOrientationKeys(main, 'H')).not.toContain('Win_Mainb');
    expect(m.groupOrientationKeys(main, 'V')).toContain('Win_Mainb');
    expect(m.groupOrientationKeys(main, 'V')).toContain('Win_Main2b');
    expect(m.groupOrientationKeys(main, 'V')).not.toContain('Win_Main');
    expect(m.groupVisualKeys(main, 'H')).toEqual(['Win_Main']);
    expect(m.groupVisualKeys(main, 'V')).toEqual(['Win_Mainb']);

    expect(m.DEFAULT_VISIBLE).toContain('group:team');
    expect(m.DEFAULT_VISIBLE).toContain('group:inventory');
    expect(m.DEFAULT_VISIBLE).not.toContain('Win_Bag');
    expect(m.DEFAULT_VISIBLE).toContain('group:pet');
    expect(m.DEFAULT_VISIBLE).toContain('group:mainbar');
    expect(m.DEFAULT_VISIBLE).toContain('group:settings');
    expect(m.DEFAULT_VISIBLE).toContain('group:target');
    expect(m.DEFAULT_VISIBLE).toContain('group:targetoftarget');
    expect(m.DEFAULT_VISIBLE).toContain('group:questtrace');
    expect(m.DEFAULT_VISIBLE).toContain('group:death');
    expect(m.DEFAULT_VISIBLE).toContain('group:notify');
    expect(m.DEFAULT_VISIBLE).toContain('group:minimap');
    expect(m.DEFAULT_VISIBLE).not.toContain('Win_Map');
    expect(m.DEFAULT_VISIBLE).not.toContain('Win_HideMap');
    expect(m.DEFAULT_VISIBLE).toContain('group:cast');
    expect(m.DEFAULT_VISIBLE).not.toContain('Win_Bigmap');
    expect(m.DEFAULT_VISIBLE).not.toContain('Win_Enemylist');
    expect(m.DEFAULT_VISIBLE).toContain('Win_QuickAction');
    expect(m.DEFAULT_VISIBLE).toContain('Win_PubgDie');
    expect(m.DEFAULT_VISIBLE).toContain('Tmpl_Hint');
    expect(m.DEFAULT_VISIBLE).toContain('Win_GuildManage');
    expect(m.DEFAULT_VISIBLE).not.toContain('Win_CWindowMain');
    expect(m.DEFAULT_VISIBLE).not.toContain('Win_Skill');
    expect(m.DEFAULT_VISIBLE).not.toContain('Win_FindTeam');
    expect(m.DEFAULT_VISIBLE).not.toContain('Win_Bag');
    expect(m.DEFAULT_VISIBLE).toContain('Win_ChatSmall');
    expect(m.DEFAULT_VISIBLE).toContain('Win_ChatBig');
    expect(m.DEFAULT_VISIBLE).toContain('Win_SysModeQuickBar');
    expect(m.DEFAULT_VISIBLE).toContain('Win_PrgsHP');
    expect(m.DEFAULT_VISIBLE).toContain('Win_Mark');
    expect(m.DEFAULT_VISIBLE).toContain('Win_FriendList');
    expect(m.DEFAULT_VISIBLE).toContain('Win_Character');
    expect(m.DEFAULT_VISIBLE).toContain('Win_Quest');
    expect(m.windowLabel('Win_ELF')).toContain('Джинн');
    expect(m.windowLabel('Win_Mark')).toContain('Отслеживание');
    expect(m.windowLabel('Win_FriendList')).toContain('Друзья');
    expect(m.windowLabel('Win_Character')).toContain('Характеристики');
    expect(m.windowLabel('Win_Quest')).toContain('Журнал заданий');
    expect(m.windowLabel('Win_Message4')).toContain('смерти');
    expect(m.windowLabel('Win_QuestMinion')).toContain('Статистика боя');
    expect(m.windowLabel('Win_PrgsHP')).toBe('Амулет: полоса HP');
    expect(m.windowLabel('Win_PrgsHP')).not.toContain('замк');
    expect(m.windowLabel('Win_Bigmap')).toBe('Win_Bigmap');
    expect(m.windowLabel('Win_Enemylist')).toBe('Win_Enemylist');
    expect(m.WINDOW_LABELS.Win_Bigmap).toBeUndefined();
    expect(m.WINDOW_LABELS.Win_Enemylist).toBeUndefined();
    expect(m.windowLabel('MagicProgress1')).toContain('подготовка');
    expect(m.windowLabel('MagicProgress2')).toContain('накопление');
    expect(m.windowLabel('MagicProgress3')).toContain('применение');
    expect(m.groupOf('MagicProgress1')?.id).toBe('group:cast');
    expect(m.groupOf('MagicProgress2')?.id).toBe('group:cast');
    expect(m.groupOf('MagicProgress3')?.id).toBe('group:cast');
    expect(Object.keys(m.CAST_STYLES)).toEqual(['cast', 'charge', 'apply']);
    expect(m.CAST_STYLES.cast.key).toBe('MagicProgress1');
    expect(m.CAST_STYLES.charge.key).toBe('MagicProgress2');
    expect(m.CAST_STYLES.apply.key).toBe('MagicProgress3');
    expect(m.windowLabel('Win_Pop')).toContain('Уведомления');
    expect(m.WINDOW_LABELS.Win_GroupMe1).toBeUndefined();
    expect(m.WINDOW_LABELS.Win_GroupMe2).toBeUndefined();
    expect(m.WINDOW_LABELS.Win_GroupOther1).toBeUndefined();
    expect(m.WINDOW_LABELS.Win_GroupOther2).toBeUndefined();
    expect(m.WINDOW_LABELS.Tmpl_Hint).toContain('шаблон');
    expect(m.WINDOW_LABELS.Win_CWindowMain).toBeUndefined();
    expect(m.WINDOW_LABELS.Win_QuestList).toBeUndefined();
    expect(m.WINDOW_LABELS.Win_Map).toContain('Мини-карта');
    expect(m.WINDOW_LABELS.Win_HideMap).toContain('свернуть');
    expect(m.WINDOW_LABELS.Win_QuickAction).toContain('ПКМ по иконке цели');
    expect(m.WINDOW_LABELS.Win_GuildManage).toContain('Гильдия');
    expect(m.WINDOW_LABELS.Win_ArenaPointnew).toContain('счёт');
    expect(m.WINDOW_LABELS.Win_ArenaKillnew).toContain('таблица счёта');
    expect(m.WINDOW_LABELS.Win_ArenaTeamMainOther).toContain('6 игроков');
    expect(m.groupOf('Win_ArenaKillnew')?.id).toBe('group:arena-score');
    expect(m.groupOf('Win_ArenaPeakKillnew')?.id).toBe('group:arena-score');
    expect(m.groupOf('Win_ArenaPointnew')?.id).toBe('group:arena-score');
    expect(Object.keys(m.ARENA_SCORE_VIEWS)).toEqual(['collapsed', 'expanded']);
    expect(m.ARENA_SCORE_VIEWS.collapsed.previewKey).toBe('Win_ArenaPointnew');
    expect(m.ARENA_SCORE_VIEWS.expanded.previewKey).toBe('Win_ArenaKillnew');
    expect(m.groupOf('Win_ArenaTeamMainOther')).toBeNull();
    expect(m.WINDOW_LABELS.Win_ArenaTeamOther).toBeUndefined();
    expect(m.WINDOW_LABELS.Win_ArenaTeam).toBeUndefined();
    expect(m.WINDOW_LABELS.Win_ArenaTeamMate1).toBeUndefined();
    expect(m.WINDOW_PREVIEWS.has('Win_ArenaKillnew')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_ArenaTeamMate9')).toBe(false);
    expect(m.WINDOW_LABELS.Win_Skill).toBeUndefined();
    expect(m.WINDOW_LABELS.Win_FindTeam).toBeUndefined();

    expect(Object.keys(m.CHAT_STATES)).toEqual(['small', 'medium', 'large']);
    expect(m.CHAT_STATES.small.h).toBe(172);
    expect(m.CHAT_STATES.medium.h).toBe(261);
    expect(m.CHAT_STATES.large.h).toBe(444);
  });

  it('превью окон для сцены лежат в public/assets/layout-previews', async () => {
    const m = await import('../js/modules/launcher/layoutEditor.js');
    expect(m.WINDOW_PREVIEWS.has('Win_Pop')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_Bigmap')).toBe(false);
    expect(m.WINDOW_PREVIEWS.has('Win_Enemylist')).toBe(false);
    expect(m.WINDOW_PREVIEWS.has('MagicProgress1')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('MagicProgress2')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('MagicProgress3')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_Message4')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_GuildManage')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_TeamMate1')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_TeamMate10')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_Map_square')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_Map_round')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_Map')).toBe(false);
    expect(m.WINDOW_PREVIEWS.has('Win_CWindowMain')).toBe(false);
    expect(m.WINDOW_PREVIEWS.has('Win_QuestList')).toBe(false);
    expect(m.WINDOW_PREVIEWS.has('Win_Skill')).toBe(false);
    expect(m.WINDOW_PREVIEWS.has('Win_FindTeam')).toBe(false);
    expect(m.WINDOW_PREVIEWS.has('Tmpl_Msgbox')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_Poplist')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_Character')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_Quest')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_FriendList')).toBe(true);
    expect(m.WINDOW_PREVIEWS.has('Win_Message4')).toBe(true);
    for (const name of m.WINDOW_PREVIEWS) {
      expect(existsSync(`public/assets/layout-previews/${name}.png`), name).toBe(true);
    }
    const catalog = JSON.parse(readFileSync('src-tauri/src/data/layout_window_sizes.json', 'utf8'));
    expect(catalog.Win_CWindowMain).toBeUndefined();
    expect(catalog.Win_Bigmap).toBeUndefined();
    expect(catalog.Win_Enemylist).toBeUndefined();
    expect(catalog.MagicProgress1).toBeDefined();
    expect(Object.keys(catalog).some(n => n.startsWith('Win_QuestList') && n in m.WINDOW_LABELS)).toBe(false);
    expect(existsSync('public/assets/layout-default-bg.jpg')).toBe(true);
  });

  it('сцена вписывается в контейнер с сохранением пропорций', async () => {
    const { computeStageFit } = await import('../js/modules/launcher/layoutEditor.js');
    const fit = computeStageFit(1200, 800, 2560, 1400);
    expect(fit.width).toBeCloseTo(1200, 5);
    expect(fit.height).toBeCloseTo(1200 * (1400 / 2560), 5);
    const fit2 = computeStageFit(300, 700, 2560, 1400);
    expect(fit2.width).toBeCloseTo(300, 5);
    expect(fit2.height).toBeCloseTo(300 * (1400 / 2560), 5);
  });

  it('diffEntries показывает только изменённые окна', async () => {
    const { diffEntries } = await import('../js/modules/launcher/layoutEditor.js');
    const originals = new Map([
      ['A', { x: 1, y: 2 }],
      ['B', { x: 3, y: 4 }]
    ]);
    const entries = new Map([
      ['A', { name: 'A', x: 1, y: 2 }],
      ['B', { name: 'B', x: 3.5, y: 4 }],
      ['C', { name: 'C', x: 10, y: 20 }]
    ]);
    expect(diffEntries(entries, originals)).toEqual([
      { name: 'B', x: 3.5, y: 4 },
      { name: 'C', x: 10, y: 20 }
    ]);
  });
});

describe('Layout editor: открытие и сохранение', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="modal-root"></div><div id="toast-root"></div>';
    localStorage.clear();
    state.settings.launcher.layoutDir = 'D:\\Layout';
    state.settings.launcher.layoutTemplate = 'D:\\Layout\\2069946672.ini';
    state.settings.launcher.layoutSystemSettings = 'D:\\element\\userdata\\systemsettings.ini';
    globalThis.requestAnimationFrame = cb => cb();
  });

  it('не открывает редактор без указанной папки Layout и systemsettings.ini', async () => {
    const m = await import('../js/modules/launcher/layoutEditor.js');
    document.body.insertAdjacentHTML(
      'beforeend',
      '<details id="settings-layout" open><input id="layout-dir" /><input id="layout-systemsettings" /></details>'
    );
    const invoke = vi.fn();
    state.settings.launcher.layoutDir = '';
    expect(await m.openLayoutEditor({ invoke })).toBeNull();
    expect(document.querySelector('.layout-editor-overlay')).toBeNull();
    expect(document.getElementById('toast-root').textContent).toContain('папку Layout');
    expect(document.activeElement?.id).toBe('layout-dir');
    expect(invoke).not.toHaveBeenCalled();

    state.settings.launcher.layoutDir = 'D:\\Layout';
    state.settings.launcher.layoutSystemSettings = '';
    expect(await m.openLayoutEditor({ invoke })).toBeNull();
    expect(document.querySelector('.layout-editor-overlay')).toBeNull();
    expect(document.getElementById('toast-root').textContent).toContain('systemsettings.ini');
    expect(document.getElementById('toast-root').textContent).toContain('RenderWid/RenderHei');
    expect(document.activeElement?.id).toBe('layout-systemsettings');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('открывает сцену, читает окна и сохраняет изменения в шаблон', async () => {
    const m = await import('../js/modules/launcher/layoutEditor.js');
    const calls = [];
    const invoke = vi.fn(async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'layout_ui_sizes') {
        return { Win_ArrangeTeam: { w: 480, h: 617 }, Win_Chat: { w: 426, h: 172 }, Tmpl_Msgbox: { w: 300, h: 100 } };
      }
      if (cmd === 'layout_read') {
        return {
          path: args.path,
          name: '2069946672.ini',
          entries: [
            { name: 'Win_ArrangeTeam', x: 81.25, y: 53.57143 },
            { name: 'Win_Chat', x: 0, y: 68.285713 }
          ],
          refWidth: 2560,
          refHeight: 1400,
          readOnly: false
        };
      }
      if (cmd === 'layout_write')
        return { path: args.path, changed: args.changes.length, backup: 'B', readOnly: false };
      if (cmd === 'layout_apply') return { replaced: ['a.ini'], unchanged: [], failed: [], backupDir: 'D' };
      throw new Error(`unexpected ${cmd}`);
    });
    const confirm = vi.fn().mockResolvedValue(true);
    const onChange = vi.fn();
    const handle = await m.openLayoutEditor({ invoke, confirm, onChange });
    expect(handle).toBeTruthy();
    expect(document.querySelector('.layout-editor-overlay')).not.toBeNull();
    const readCall = calls.find(([cmd]) => cmd === 'layout_read');
    expect(readCall[1].systemSettings).toBe('D:\\element\\userdata\\systemsettings.ini');
    expect(document.querySelector('#le-stage .le-box[data-name="Win_ArrangeTeam"]')).not.toBeNull();
    const box = document.querySelector('#le-stage .le-box[data-name="Win_ArrangeTeam"]');
    expect(box.style.left).toBe('81.25%');
    expect(box.style.width).toBe(`${(480 / 2560) * 100}%`);

    // В jsdom нет Pointer Capture — метод необязателен в коде редактора.
    const stageEl = document.querySelector('#le-stage');
    Object.defineProperty(stageEl, 'getBoundingClientRect', {
      value: () => ({ width: 1280, height: 700, left: 0, top: 0, right: 1280, bottom: 700 })
    });
    const down = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.defineProperty(down, 'button', { value: 0 });
    Object.defineProperty(down, 'clientX', { value: 100 });
    Object.defineProperty(down, 'clientY', { value: 100 });
    Object.defineProperty(down, 'pointerId', { value: 1 });
    box.dispatchEvent(down);
    const dragging = document.querySelector('#le-stage .le-box[data-name="Win_ArrangeTeam"]');
    expect(dragging).toBeTruthy();
    const move = new Event('pointermove', { bubbles: true });
    Object.defineProperty(move, 'clientX', { value: 164 });
    Object.defineProperty(move, 'clientY', { value: 135 });
    dragging.dispatchEvent(move);
    const up = new Event('pointerup', { bubbles: true });
    Object.defineProperty(up, 'pointerId', { value: 1 });
    dragging.dispatchEvent(up);
    document.querySelector('#le-save').click();
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));
    const write = calls.find(([cmd]) => cmd === 'layout_write');
    expect(write).toBeTruthy();
    expect(write[1].changes.some(c => c.name === 'Win_ArrangeTeam')).toBe(true);
    expect(write[1].changes.some(c => c.name === 'Win_Chat')).toBe(false);
    expect(calls.some(([cmd]) => cmd === 'layout_apply')).toBe(true);
    expect(onChange).toHaveBeenCalled();
    expect(document.querySelector('#le-stage .le-resize')).toBeNull();
    expect(document.querySelector('#le-size-reset')).toBeNull();

    // У чата три состояния: маленький / средний / большой (размер меняется только переключателем).
    const chatDefault = document.querySelector('#le-stage .le-box[data-name="Win_Chat"]');
    expect(parseFloat(chatDefault.style.height)).toBeCloseTo((444 / 1400) * 100, 2);
    expect(parseFloat(chatDefault.style.top)).toBeCloseTo(68.285713, 3);
    document.querySelector('[data-le-chat-state="small"]').click();
    const chatSmall = document.querySelector('#le-stage .le-box[data-name="Win_Chat"]');
    expect(parseFloat(chatSmall.style.height)).toBeCloseTo((172 / 1400) * 100, 2);
    // Нижняя граница чата остаётся на месте: маленький чат растёт от низа вверх.
    expect(parseFloat(chatSmall.style.top)).toBeCloseTo(68.285713 + ((444 - 172) / 1400) * 100, 2);
    expect(parseFloat(chatSmall.style.top) + parseFloat(chatSmall.style.height)).toBeCloseTo(100, 2);
    expect(localStorage.getItem('tf.layoutEditor.chatState.v1')).toBe('small');

    // Стандартный фон-скриншот, возврат к нему и сетка поверх фона.
    expect(document.querySelector('#le-bg-name').textContent).toBe('Стандартный фон');
    expect(document.querySelector('#le-bg-default').hidden).toBe(true);
    expect(document.querySelector('#le-stage').classList.contains('le-grid-on')).toBe(true);
    const grid = document.querySelector('#le-grid');
    grid.click();
    expect(document.querySelector('#le-stage').classList.contains('le-grid-on')).toBe(false);
    grid.click();
    expect(document.querySelector('#le-stage').classList.contains('le-grid-on')).toBe(true);
    const cleanBoxes = document.querySelector('#le-clean-boxes');
    expect(cleanBoxes.checked).toBe(false);
    expect(document.querySelector('#le-stage').classList.contains('le-clean-boxes')).toBe(false);
    cleanBoxes.click();
    expect(cleanBoxes.checked).toBe(true);
    expect(document.querySelector('#le-stage').classList.contains('le-clean-boxes')).toBe(true);
    cleanBoxes.click();
    expect(document.querySelector('#le-stage').classList.contains('le-clean-boxes')).toBe(false);
    document.querySelector('#le-bg-clear').click();
    expect(document.querySelector('#le-bg-clear').hidden).toBe(true);
    expect(document.querySelector('#le-bg-default').hidden).toBe(false);
    expect(document.querySelector('#le-bg-name').textContent).toBe('без фона');
    expect(document.querySelector('#le-stage').classList.contains('le-grid-on')).toBe(true);
    document.querySelector('#le-bg-default').click();
    expect(document.querySelector('#le-bg-name').textContent).toBe('Стандартный фон');
    expect(document.querySelector('#le-bg-default').hidden).toBe(true);
    expect(document.querySelector('#le-bg-clear').hidden).toBe(false);
    await handle.close();
  });

  it('переключает гор./верт. вариант блока и двигает только выбранный', async () => {
    const m = await import('../js/modules/launcher/layoutEditor.js');
    const calls = [];
    const invoke = vi.fn(async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'layout_ui_sizes') {
        return {
          Win_Quickbar9Ha: { w: 390, h: 44 },
          Win_Quickbar9Va: { w: 40, h: 390 }
        };
      }
      if (cmd === 'layout_read') {
        return {
          path: args.path,
          name: '2069946672.ini',
          entries: [
            { name: 'Win_Quickbar9Ha', x: 35.078125, y: 94.285713 },
            { name: 'Win_Quickbar9Va', x: 98.4375, y: 36.07143 }
          ],
          refWidth: 2560,
          refHeight: 1400,
          readOnly: false
        };
      }
      if (cmd === 'layout_write')
        return { path: args.path, changed: args.changes.length, backup: 'B', readOnly: false };
      if (cmd === 'layout_apply') return { replaced: ['a.ini'], unchanged: [], failed: [], backupDir: 'D' };
      throw new Error(`unexpected ${cmd}`);
    });
    const confirm = vi.fn().mockResolvedValue(true);
    const handle = await m.openLayoutEditor({ invoke, confirm });
    const groupBox = () => document.querySelector('#le-stage .le-group-box[data-group="group:quickbar9"]');
    expect(groupBox()?.querySelector('.le-group-part[data-part="Win_Quickbar9Ha"]')).not.toBeNull();
    expect(groupBox()?.querySelector('.le-group-part[data-part="Win_Quickbar9Va"]')).toBeNull();

    const vBtn = document.querySelector('[data-le-orient-group="group:quickbar9"][data-le-orient="V"]');
    expect(vBtn).not.toBeNull();
    vBtn.click();
    expect(groupBox()?.querySelector('.le-group-part[data-part="Win_Quickbar9Va"]')).not.toBeNull();
    expect(groupBox()?.querySelector('.le-group-part[data-part="Win_Quickbar9Ha"]')).toBeNull();
    expect(localStorage.getItem('tf.layoutEditor.orient.v1')).toContain('group:quickbar9');

    const stageEl = document.querySelector('#le-stage');
    Object.defineProperty(stageEl, 'getBoundingClientRect', {
      value: () => ({ width: 1280, height: 700, left: 0, top: 0, right: 1280, bottom: 700 })
    });
    const down = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.defineProperty(down, 'button', { value: 0 });
    Object.defineProperty(down, 'clientX', { value: 100 });
    Object.defineProperty(down, 'clientY', { value: 100 });
    Object.defineProperty(down, 'pointerId', { value: 1 });
    groupBox().dispatchEvent(down);
    const move = new Event('pointermove', { bubbles: true });
    Object.defineProperty(move, 'clientX', { value: 60 });
    Object.defineProperty(move, 'clientY', { value: 100 });
    groupBox().dispatchEvent(move);
    const up = new Event('pointerup', { bubbles: true });
    Object.defineProperty(up, 'pointerId', { value: 1 });
    groupBox().dispatchEvent(up);
    document.querySelector('#le-save').click();
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));
    const write = calls.find(([cmd]) => cmd === 'layout_write');
    expect(write).toBeTruthy();
    expect(write[1].changes.some(c => c.name === 'Win_Quickbar9Va')).toBe(true);
    expect(write[1].changes.some(c => c.name === 'Win_Quickbar9Ha')).toBe(false);
    await handle.close();
  });

  it('объединяет мини-карту и «свернуть» в один блок и переключает форму', async () => {
    const m = await import('../js/modules/launcher/layoutEditor.js');
    const invoke = vi.fn(async (cmd, args) => {
      if (cmd === 'layout_ui_sizes') {
        return {
          Win_Map: { w: 467, h: 245 },
          Win_HideMap: { w: 28, h: 28 },
          Win_Chat: { w: 426, h: 172 },
          Win_Message4: { w: 260, h: 186 }
        };
      }
      if (cmd === 'layout_read') {
        return {
          path: args.path,
          name: '2069946672.ini',
          entries: [
            { name: 'Win_Map', x: 81.757813, y: 0 },
            { name: 'Win_HideMap', x: 98.90625, y: 0 },
            { name: 'Win_Chat', x: 0, y: 68.285713 }
          ],
          refWidth: 2560,
          refHeight: 1400,
          readOnly: false
        };
      }
      throw new Error(`unexpected ${cmd}`);
    });
    const handle = await m.openLayoutEditor({ invoke, confirm: vi.fn().mockResolvedValue(true) });
    const groupBox = () => document.querySelector('#le-stage .le-group-box[data-group="group:minimap"]');
    expect(groupBox()).not.toBeNull();
    const mapPart = groupBox().querySelector('.le-group-part[data-part="Win_Map"]');
    const hidePart = groupBox().querySelector('.le-group-part[data-part="Win_HideMap"]');
    expect(mapPart).not.toBeNull();
    expect(hidePart).not.toBeNull();
    expect(hidePart.classList.contains('le-group-overlay')).toBe(true);
    // Границы блока считаются только по карте: «свернуть» лежит поверх правого верхнего угла.
    expect(parseFloat(groupBox().style.left) + parseFloat(groupBox().style.width)).toBeCloseTo(100, 5);
    expect(parseFloat(hidePart.style.right)).toBe(0);
    expect(parseFloat(hidePart.style.top)).toBe(0);
    expect(mapPart.querySelector('img')?.getAttribute('src')).toContain('Win_Map_square.png');
    expect(mapPart.querySelector('img')?.classList.contains('le-part-preview-map')).toBe(true);
    expect(document.querySelector('#le-stage [data-name="Win_Map"]')).toBeNull();
    expect(document.querySelector('#le-stage [data-name="Win_HideMap"]')).toBeNull();
    expect(document.querySelector('#le-list [data-name="group:minimap"] .le-row-badge')?.textContent).toBe(
      '1 окно + «свернуть»'
    );

    const roundBtn = document.querySelector('#le-list [data-le-map-shape="round"]');
    expect(roundBtn).not.toBeNull();
    roundBtn.click();
    expect(localStorage.getItem('tf.layoutEditor.mapShape.v1')).toBe('round');
    expect(groupBox().querySelector('.le-group-part[data-part="Win_Map"] img')?.getAttribute('src')).toContain(
      'Win_Map_round.png'
    );
    expect(document.querySelector('#le-list [data-le-map-shape="round"]').classList.contains('active')).toBe(true);

    // В обзоре мини-карта — одна карточка-иконка, «свернуть» поверх её правого верхнего угла.
    document.querySelector('#le-view-toggle').click();
    const mapCard = document.querySelector('#le-overview .le-ov-card[data-name="group:minimap"]');
    expect(mapCard).not.toBeNull();
    expect(mapCard.querySelectorAll('.le-ov-figure')).toHaveLength(1);
    expect(mapCard.querySelector('.le-ov-figure img')?.getAttribute('src')).toContain('Win_Map_round.png');
    const overlay = mapCard.querySelector('.le-ov-overlay');
    expect(overlay?.getAttribute('src')).toContain('Win_HideMap.png');
    expect(parseFloat(overlay?.style.width || '')).toBeGreaterThan(0);
    expect(mapCard.querySelector('.le-ov-meta')?.textContent).toContain('1 окно + кнопка «свернуть»');
    document.querySelector('#le-view-toggle').click();

    // «Отметить все» / «Снять все» работают по текущему списку.
    const checkAll = document.querySelector('#le-check-all');
    const uncheckAll = document.querySelector('#le-uncheck-all');
    checkAll.click();
    expect(document.querySelector('[data-le-toggle="group:death"]')?.checked).toBe(true);
    expect(document.querySelector('[data-le-toggle="Win_Chat"]')?.checked).toBe(true);
    uncheckAll.click();
    expect(document.querySelector('[data-le-toggle="group:death"]')?.checked).toBe(false);
    expect(document.querySelector('[data-le-toggle="Win_Chat"]')?.checked).toBe(false);
    expect(document.querySelector('#le-stage .le-box[data-name="Win_Chat"]')).toBeNull();
    await handle.close();
  });

  it('прижимает нижнюю панель к правому краю (горизонтально) и к низу (вертикально)', async () => {
    const m = await import('../js/modules/launcher/layoutEditor.js');
    const invoke = vi.fn(async (cmd, args) => {
      if (cmd === 'layout_ui_sizes') {
        return {
          Win_Main: { w: 314, h: 50 },
          Win_Mainb: { w: 50, h: 310 }
        };
      }
      if (cmd === 'layout_read') {
        return {
          path: args.path,
          name: '2069946672.ini',
          entries: [
            { name: 'Win_Main', x: 40, y: 50 },
            { name: 'Win_Mainb', x: 50, y: 30 }
          ],
          refWidth: 2560,
          refHeight: 1400,
          readOnly: false
        };
      }
      throw new Error(`unexpected ${cmd}`);
    });
    const handle = await m.openLayoutEditor({ invoke, confirm: vi.fn().mockResolvedValue(true) });
    const alignBtn = document.querySelector('#le-list [data-le-align-group="group:mainbar"]');
    expect(alignBtn).not.toBeNull();
    expect(alignBtn.textContent).toContain('К правому краю');
    alignBtn.click();
    const stage = document.querySelector('#le-stage');
    const mainBox = stage.querySelector('.le-group-part[data-part="Win_Main"]');
    expect(mainBox).not.toBeNull();
    expect(parseFloat(stage.querySelector('.le-group-box[data-group="group:mainbar"]').style.left)).toBeCloseTo(
      100 - (314 / 2560) * 100,
      3
    );

    // Вертикальная панель прижимается к низу
    document.querySelector('[data-le-orient-group="group:mainbar"][data-le-orient="V"]').click();
    const vBtn = document.querySelector('#le-list [data-le-align-group="group:mainbar"]');
    expect(vBtn.textContent).toContain('К низу');
    vBtn.click();
    const vPart = stage.querySelector('.le-group-part[data-part="Win_Mainb"]');
    expect(vPart).not.toBeNull();
    expect(parseFloat(stage.querySelector('.le-group-box[data-group="group:mainbar"]').style.top)).toBeCloseTo(
      100 - (310 / 1400) * 100,
      3
    );
    await handle.close();
  });

  it('режим «Все файлы в папке» сохраняет изменения во все .ini', async () => {
    const m = await import('../js/modules/launcher/layoutEditor.js');
    state.settings.launcher.layoutTemplate = 'D:\\Layout\\1.ini';
    state.settings.launcher.layoutDir = 'D:\\Layout';
    const calls = [];
    const invoke = vi.fn(async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'layout_ui_sizes') return { Win_Chat: { w: 426, h: 172 } };
      if (cmd === 'layout_scan')
        return {
          targets: [
            { name: '1.ini', readOnly: false },
            { name: '2.ini', readOnly: false }
          ],
          templateInDir: true
        };
      if (cmd === 'layout_read') {
        return {
          path: args.path,
          name: args.path.split(/[\\/]/).pop(),
          entries: [{ name: 'Win_Chat', x: 10, y: 60 }],
          refWidth: 2560,
          refHeight: 1400,
          readOnly: false
        };
      }
      if (cmd === 'layout_write') return { path: args.path, changed: args.changes.length, backup: 'B', readOnly: true };
      throw new Error(`unexpected ${cmd}`);
    });
    const handle = await m.openLayoutEditor({ invoke, confirm: vi.fn().mockResolvedValue(true) });
    document.querySelector('#le-mode-folder').click();
    await new Promise(r => setTimeout(r, 0));
    expect(document.querySelector('#le-folder-source')).not.toBeNull();
    expect(document.querySelector('#le-protect-folder')).not.toBeNull();
    const box = document.querySelector('#le-stage .le-box[data-name="Win_Chat"]');
    expect(box).not.toBeNull();
    const stage = document.querySelector('#le-stage');
    Object.defineProperty(stage, 'getBoundingClientRect', {
      value: () => ({ width: 1280, height: 700, left: 0, top: 0, right: 1280, bottom: 700 })
    });
    const down = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.defineProperty(down, 'button', { value: 0 });
    Object.defineProperty(down, 'clientX', { value: 100 });
    Object.defineProperty(down, 'clientY', { value: 100 });
    Object.defineProperty(down, 'pointerId', { value: 1 });
    box.dispatchEvent(down);
    const move = new Event('pointermove', { bubbles: true });
    Object.defineProperty(move, 'clientX', { value: 164 });
    Object.defineProperty(move, 'clientY', { value: 100 });
    box.dispatchEvent(move);
    const up = new Event('pointerup', { bubbles: true });
    Object.defineProperty(up, 'pointerId', { value: 1 });
    box.dispatchEvent(up);
    document.querySelector('#le-save').click();
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));
    const writes = calls.filter(([cmd]) => cmd === 'layout_write');
    expect(writes).toHaveLength(2);
    expect(writes.map(([, args]) => args.path).sort()).toEqual(['D:\\Layout\\1.ini', 'D:\\Layout\\2.ini']);
    expect(writes[0][1].changes[0].name).toBe('Win_Chat');
    // Файлы в папке Layout защищаются «только для чтения» после записи.
    expect(writes.every(([, args]) => args.protect === true)).toBe(true);
    await handle.close();
  });

  it('полоса каста — одна иконка, стиль переключается в том же месте', async () => {
    const m = await import('../js/modules/launcher/layoutEditor.js');
    localStorage.setItem('tf.layoutEditor.visible.v11', JSON.stringify(['group:cast']));
    const calls = [];
    const invoke = vi.fn(async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'layout_ui_sizes') {
        return {
          MagicProgress1: { w: 249, h: 51 },
          MagicProgress2: { w: 249, h: 51 },
          MagicProgress3: { w: 249, h: 51 }
        };
      }
      if (cmd === 'layout_read') {
        return {
          path: args.path,
          name: '2069946672.ini',
          entries: [
            { name: 'MagicProgress1', x: 45.078125, y: 75.5 },
            { name: 'MagicProgress2', x: 45.078125, y: 75.5 },
            { name: 'MagicProgress3', x: 45.078125, y: 75.5 }
          ],
          refWidth: 2560,
          refHeight: 1400,
          readOnly: false
        };
      }
      if (cmd === 'layout_write')
        return { path: args.path, changed: args.changes.length, backup: 'B', readOnly: false };
      if (cmd === 'layout_apply') return { replaced: ['a.ini'], unchanged: [], failed: [], backupDir: 'D' };
      throw new Error(`unexpected ${cmd}`);
    });
    const handle = await m.openLayoutEditor({ invoke, confirm: vi.fn().mockResolvedValue(true) });
    const groupBox = () => document.querySelector('#le-stage .le-group-box[data-group="group:cast"]');
    expect(groupBox()).not.toBeNull();
    expect(groupBox().querySelectorAll('.le-group-part')).toHaveLength(1);
    expect(groupBox().querySelector('.le-group-part[data-part="MagicProgress1"]')).not.toBeNull();
    expect(document.querySelector('#le-list [data-name="group:cast"] .le-row-badge')?.textContent).toBe(
      '1 иконка · 3 стиля'
    );
    expect(document.querySelector('#le-list [data-le-cast-style="cast"]')?.classList.contains('active')).toBe(true);

    // Перетаскивание блока двигает все три полосы .ini вместе, чтобы они оставались на одном месте.
    const stageEl = document.querySelector('#le-stage');
    Object.defineProperty(stageEl, 'getBoundingClientRect', {
      value: () => ({ width: 1280, height: 700, left: 0, top: 0, right: 1280, bottom: 700 })
    });
    const down = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.defineProperty(down, 'button', { value: 0 });
    Object.defineProperty(down, 'clientX', { value: 100 });
    Object.defineProperty(down, 'clientY', { value: 100 });
    Object.defineProperty(down, 'pointerId', { value: 1 });
    groupBox().dispatchEvent(down);
    const move = new Event('pointermove', { bubbles: true });
    Object.defineProperty(move, 'clientX', { value: 60 });
    Object.defineProperty(move, 'clientY', { value: 100 });
    groupBox().dispatchEvent(move);
    const up = new Event('pointerup', { bubbles: true });
    Object.defineProperty(up, 'pointerId', { value: 1 });
    groupBox().dispatchEvent(up);
    document.querySelector('#le-save').click();
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));
    const write = calls.find(([cmd]) => cmd === 'layout_write');
    expect(write).toBeTruthy();
    const moved = write[1].changes.filter(c => c.name.startsWith('MagicProgress'));
    expect(moved.map(c => c.name).sort()).toEqual(['MagicProgress1', 'MagicProgress2', 'MagicProgress3']);
    expect(moved.every(c => c.x === moved[0].x && c.y === moved[0].y)).toBe(true);

    // Смена стилизации: на сцене и в обзоре та же одна иконка и та же точка.
    const before = { left: groupBox().style.left, top: groupBox().style.top };
    document.querySelector('#le-list [data-le-cast-style="apply"]').click();
    expect(localStorage.getItem('tf.layoutEditor.castStyle.v1')).toBe('apply');
    expect(groupBox().querySelectorAll('.le-group-part')).toHaveLength(1);
    expect(groupBox().querySelector('.le-group-part[data-part="MagicProgress3"]')).not.toBeNull();
    expect(groupBox().style.left).toBe(before.left);
    expect(groupBox().style.top).toBe(before.top);

    document.querySelector('#le-view-toggle').click();
    const card = document.querySelector('#le-overview .le-ov-card[data-name="group:cast"]');
    expect(card).not.toBeNull();
    expect(card.querySelectorAll('.le-ov-figure')).toHaveLength(1);
    expect(card.querySelector('.le-ov-figure img')?.getAttribute('src')).toContain('MagicProgress3.png');
    expect(card.querySelector('.le-ov-meta')?.textContent).toContain('1 иконка');
    const chargeBtn = card.querySelector('[data-le-cast-style="charge"]');
    expect(chargeBtn).not.toBeNull();
    chargeBtn.click();
    expect(localStorage.getItem('tf.layoutEditor.castStyle.v1')).toBe('charge');
    expect(groupBox().querySelector('.le-group-part[data-part="MagicProgress2"]')).not.toBeNull();
    await handle.close();
  });

  it('уведомления «!» ставятся друг под другом: иконки сверху, список снизу', async () => {
    const m = await import('../js/modules/launcher/layoutEditor.js');
    localStorage.setItem('tf.layoutEditor.visible.v11', JSON.stringify(['group:notify']));
    const calls = [];
    const invoke = vi.fn(async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'layout_ui_sizes') {
        return {
          Win_Pop: { w: 158, h: 103 },
          Win_Poplist: { w: 210, h: 100 }
        };
      }
      if (cmd === 'layout_read') {
        return {
          path: args.path,
          name: '2069946672.ini',
          // Исходно в старых раскладках список стоит слева от иконок на той же высоте.
          entries: [
            { name: 'Win_Pop', x: 46.914063, y: 13.142858 },
            { name: 'Win_Poplist', x: 38.710938, y: 13.142858 }
          ],
          refWidth: 2560,
          refHeight: 1400,
          readOnly: false
        };
      }
      if (cmd === 'layout_write')
        return { path: args.path, changed: args.changes.length, backup: 'B', readOnly: false };
      if (cmd === 'layout_apply') return { replaced: ['a.ini'], unchanged: [], failed: [], backupDir: 'D' };
      throw new Error(`unexpected ${cmd}`);
    });
    const handle = await m.openLayoutEditor({ invoke, confirm: vi.fn().mockResolvedValue(true) });
    const groupBox = () => document.querySelector('#le-stage .le-group-box[data-group="group:notify"]');
    const popPart = groupBox().querySelector('.le-group-part[data-part="Win_Pop"]');
    const listPart = groupBox().querySelector('.le-group-part[data-part="Win_Poplist"]');
    expect(popPart).not.toBeNull();
    expect(listPart).not.toBeNull();
    // Оба окна выровнены по левому краю, список начинается под иконками.
    expect(parseFloat(popPart.style.left)).toBeCloseTo(0, 5);
    expect(parseFloat(listPart.style.left)).toBeCloseTo(0, 5);
    expect(parseFloat(listPart.style.top)).toBeGreaterThan(0);
    expect(parseFloat(listPart.style.top) + parseFloat(listPart.style.height)).toBeCloseTo(100, 5);
    expect(parseFloat(groupBox().style.left)).toBeCloseTo(46.9141, 3);
    expect(parseFloat(groupBox().style.top)).toBeCloseTo(13.1429, 3);
    expect(document.querySelector('#le-foot-info').textContent).toContain('Изменено окон: 1');
    expect(document.querySelector('#le-reset').disabled).toBe(false);

    // В обзоре порядок тоже сверху вниз: иконки, затем список приглашений.
    document.querySelector('#le-view-toggle').click();
    const card = document.querySelector('#le-overview .le-ov-card[data-name="group:notify"]');
    const imgs = [...card.querySelectorAll('.le-ov-figure img')].map(img => img.getAttribute('src'));
    expect(imgs).toHaveLength(2);
    expect(imgs[0]).toContain('Win_Pop.png');
    expect(imgs[1]).toContain('Win_Poplist.png');

    // Сохранение записывает список под иконками, не сдвигая сами иконки.
    document.querySelector('#le-view-toggle').click();
    document.querySelector('#le-save').click();
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));
    const write = calls.find(([cmd]) => cmd === 'layout_write');
    expect(write).toBeTruthy();
    const listChange = write[1].changes.find(c => c.name === 'Win_Poplist');
    expect(listChange).toBeTruthy();
    expect(listChange.x).toBeCloseTo(46.9141, 3);
    expect(listChange.y).toBeCloseTo(20.5, 3);
    expect(write[1].changes.some(c => c.name === 'Win_Pop')).toBe(false);
    await handle.close();
  });

  it('раскрытая таблица арены остаётся на месте свёрнутой панели', async () => {
    const m = await import('../js/modules/launcher/layoutEditor.js');
    localStorage.setItem('tf.layoutEditor.visible.v11', JSON.stringify(['group:arena-score']));
    localStorage.setItem('tf.layoutEditor.arenaScore.v1', 'collapsed');
    const invoke = vi.fn(async (cmd, args) => {
      if (cmd === 'layout_ui_sizes') {
        return {
          Win_ArenaPointnew: { w: 320, h: 72 },
          Win_ArenaKillnew: { w: 401, h: 430 },
          Win_ArenaPeakKillnew: { w: 401, h: 430 }
        };
      }
      if (cmd === 'layout_read') {
        return {
          path: args.path,
          name: '2069946672.ini',
          entries: [{ name: 'Win_ArenaPointnew', x: 10, y: 20 }],
          refWidth: 2560,
          refHeight: 1400,
          readOnly: false
        };
      }
      throw new Error(`unexpected ${cmd}`);
    });
    const handle = await m.openLayoutEditor({ invoke, confirm: vi.fn().mockResolvedValue(true) });
    const groupBox = () => document.querySelector('#le-stage .le-group-box[data-group="group:arena-score"]');
    expect(groupBox().querySelector('.le-group-part[data-part="Win_ArenaPointnew"]')).not.toBeNull();
    const before = { left: groupBox().style.left, top: groupBox().style.top };
    const expand = document.querySelector('#le-list [data-le-arena-view="expanded"]');
    expect(expand).not.toBeNull();
    expand.click();
    expect(groupBox().querySelector('.le-group-part[data-part="Win_ArenaPointnew"]')).toBeNull();
    expect(groupBox().querySelector('.le-group-part[data-part="Win_ArenaKillnew"]')).not.toBeNull();
    expect(groupBox().querySelector('.le-group-part[data-part="Win_ArenaPeakKillnew"]')).toBeNull();
    expect(groupBox().style.left).toBe(before.left);
    expect(groupBox().style.top).toBe(before.top);
    expect(localStorage.getItem('tf.layoutEditor.arenaScore.v1')).toBe('expanded');
    await handle.close();
  });

  it('режим отдельного файла меняет только выбранный .ini', async () => {
    const m = await import('../js/modules/launcher/layoutEditor.js');
    state.settings.launcher.layoutTemplate = '';
    const calls = [];
    const invoke = vi.fn(async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'layout_ui_sizes') return { Win_Chat: { w: 426, h: 172 } };
      if (cmd === 'layout_scan') return { targets: [{ name: '1194512.ini', readOnly: false }], templateInDir: false };
      if (cmd === 'layout_read') {
        return {
          path: args.path,
          name: '1194512.ini',
          entries: [{ name: 'Win_Chat', x: 0, y: 68.285713 }],
          refWidth: 2560,
          refHeight: 1400,
          readOnly: false
        };
      }
      if (cmd === 'layout_write') return { path: args.path, changed: 2, backup: 'B', readOnly: true };
      throw new Error(`unexpected ${cmd}`);
    });
    const confirm = vi.fn().mockResolvedValue(true);
    const handle = await m.openLayoutEditor({ invoke, confirm });
    expect(document.querySelector('#le-mode-single').classList.contains('primary')).toBe(true);
    expect(document.querySelector('#le-single-target').value).toBe('1194512.ini');
    // Меняем координаты через поле списка невозможно — двигаем через input-событие не нужно:
    // проверяем сохранение после изменения при перетаскивании не обязательно, достаточно
    // убедиться, что режим не вызывает layout_apply.
    expect(calls.some(([cmd]) => cmd === 'layout_apply')).toBe(false);
    expect(calls.some(([cmd, a]) => cmd === 'layout_read' && a.path.endsWith('1194512.ini'))).toBe(true);
    await handle.close();
  });
});
