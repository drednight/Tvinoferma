// @ts-check
// Визуальный редактор раскладки интерфейса игры (Настройки → Layout игры).
//
// Источник координат — Layout\<roleid>.ini: левый верхний угол окна в процентах экрана.
// Размеры окон берутся из interfaces.pck (таблица в data/layout_window_sizes.json,
// отдаётся командой layout_ui_sizes). Редактор меняет только выбранные окна;
// сохранение пишет .ini через Rust и делает резервную копию.
//
// Два режима:
//   all    — один файл-образец на всех: сохранить шаблон и (по желанию) применить ко всем .ini;
//   single — отдельный файл персонажа: меняется только выбранный .ini (можно защитить read-only).

import { state } from '../../core/state.js';
import { persist } from '../../core/storage.js';
import { toast, confirmModal } from '../../core/ui.js';
import { registerModal, isTopModal } from '../../core/modalLifecycle.js';
import { escapeHtml } from '../../core/utils.js';
import { layoutPaths, baseName } from './layoutSync.js';

const VISIBLE_KEY = 'tf.layoutEditor.visible.v11';
const ORIENT_KEY = 'tf.layoutEditor.orient.v1';
const CHAT_STATE_KEY = 'tf.layoutEditor.chatState.v1';
const MAP_SHAPE_KEY = 'tf.layoutEditor.mapShape.v1';
const ARENA_SCORE_KEY = 'tf.layoutEditor.arenaScore.v1';
const CAST_STYLE_KEY = 'tf.layoutEditor.castStyle.v1';
const DEFAULT_BG_URL = '/assets/layout-default-bg.jpg';
const DEFAULT_BG_NAME = 'Стандартный фон';

/** Окна, скрытые из редактора: их иконки уже входят в составные блоки «Мой отряд» / «Противники». */
const HIDDEN_ARENA_WINDOWS = new Set([
  'Win_ArenaTeam',
  'Win_ArenaTeamOther',
  ...Array.from({ length: 9 }, (_, i) => `Win_ArenaTeamMate${i + 1}`)
]);

/** Убранные из редактора окна: межсерверные локации не настраиваются. */
const HIDDEN_LAYOUT_WINDOWS = new Set([
  ...HIDDEN_ARENA_WINDOWS,
  'Win_AcrossServerMatchMain',
  'Win_AcrossServerMatchQue',
  'Win_AcrossServerMatchSuc',
  'Win_AcrossServerMatchVoteResult',
  'Win_AcrossServerMatchChoose_SuLlist'
]);

export const MAP_SHAPES = {
  square: { label: 'Квадратная' },
  round: { label: 'Круглая' }
};

/** Стили одной полосы каста/применения: окна MagicProgress1–3 стоят в одном месте. */
export const CAST_STYLES = {
  cast: { label: 'Подготовка', title: 'Синяя полоса — подготовка умения', key: 'MagicProgress1' },
  charge: { label: 'Накопление', title: 'Фиолетовая полоса — накопление энергии', key: 'MagicProgress2' },
  apply: { label: 'Применение', title: 'Красная полоса — применение умения', key: 'MagicProgress3' }
};

/** Состояния блока счёта арены: свёрнутая панель раскрывается в таблицу счёта и урона. */
export const ARENA_SCORE_VIEWS = {
  collapsed: { label: 'Свёрнуто', previewKey: 'Win_ArenaPointnew' },
  expanded: { label: 'Раскрыто', previewKey: 'Win_ArenaKillnew' }
};

/** Три состояния чата Win_Chat: 128 / 217 / 400 px контента + 44 px панель ввода (DlgChat.cpp). */
export const CHAT_STATES = {
  small: { label: 'Маленький', h: 172 },
  medium: { label: 'Средний', h: 261 },
  large: { label: 'Большой', h: 444 }
};

/** Окна, для которых в проекте есть готовые превью из текстур surfaces.pck. */
export const WINDOW_PREVIEWS = new Set([
  'Win_ArrangeTeam',
  'MagicProgress1',
  'MagicProgress2',
  'MagicProgress3',
  'Tmpl_Hint',
  'Tmpl_Msgbox',
  'Win_ArenaPoint',
  'Win_ArenaPointnew',
  'Win_ArenaKillnew',
  'Win_ArenaPeakKillnew',
  'Win_ArenaResult',
  'Win_ArenaTeamMain',
  'Win_ArenaTeamMainOther',
  'Win_Bag',
  'Win_Character',
  'Win_Chat',
  'Win_ChatBig',
  'Win_ChatSmall',
  'Win_Chat_large',
  'Win_Chat_medium',
  'Win_Chat_small',
  'Win_Confirm',
  'Win_ELF',
  'Win_ELFZoom',
  'Win_FindPlayer',
  'Win_FriendList',
  'Win_GuildManage',
  'Win_HideMap',
  'Win_HpOther',
  'Win_HpOtherB',
  'Win_HpOtherMonster',
  'Win_HpOtherPlayer',
  'Win_Inventory',
  'Win_InventoryF',
  'Win_InventoryM',
  'Win_Main',
  'Win_Main2',
  'Win_Main2b',
  'Win_Main3',
  'Win_Main3b',
  'Win_Main4',
  'Win_Main4b',
  'Win_Main5',
  'Win_Main5b',
  'Win_Main6',
  'Win_Main6b',
  'Win_Main7',
  'Win_Main7b',
  'Win_Mainb',
  'Win_Map_square',
  'Win_Map_round',
  'Win_Mark',
  'Win_Message1',
  'Win_Message3',
  'Win_Message4',
  'Win_Message6',
  'Win_MessageBox',
  'Win_Message_withCheckBox',
  'Win_Pop',
  'Win_Poplist',
  'Win_PrgsHP',
  'Win_PrgsMP',
  'Win_PubgDie',
  'Win_Quest',
  'Win_QuestMinion',
  'Win_QuestMinionEvent',
  'Win_QuickAction',
  'Win_Quickbar8Ha',
  'Win_Quickbar8Hb_2',
  'Win_Quickbar8Hb_3',
  'Win_Quickbar8Va',
  'Win_Quickbar8Vb_2',
  'Win_Quickbar8Vb_3',
  'Win_Quickbar9Ha',
  'Win_Quickbar9Hb_2',
  'Win_Quickbar9Hb_3',
  'Win_Quickbar9Hb_4',
  'Win_Quickbar9Hb_5',
  'Win_Quickbar9Va',
  'Win_Quickbar9Vb_2',
  'Win_Quickbar9Vb_3',
  'Win_Quickbar9Vb_4',
  'Win_Quickbar9Vb_5',
  'Win_QuickbarPetH',
  'Win_QuickbarPetV',
  'Win_SettingGame',
  'Win_SettingQuickKey',
  'Win_SettingSystem',
  'Win_SettingVideo',
  'Win_SysModeQuickBar',
  'Win_TeamMain',
  'Win_TeamMate1',
  'Win_TeamMate10',
  'Win_TeamMate2',
  'Win_TeamMate3',
  'Win_TeamMate4',
  'Win_TeamMate5',
  'Win_TeamMate6',
  'Win_TeamMate7',
  'Win_TeamMate8',
  'Win_TeamMate9',
  'Win_TeamMateTemp'
]);

/** Понятные подписи для часто нужных окна (названия сверены с interfaces.pck). */
export const WINDOW_LABELS = {
  Win_ArrangeTeam: 'Группа · персонажи рядом',
  Tmpl_Msgbox: 'Сообщение / приглашение в пати',
  Tmpl_Hint: 'Tmpl_Hint · шаблон всплывающей подсказки (не окно)',
  Win_TeamMain: 'Группа · заголовок',
  Win_TeamMateTemp: 'Группа · шаблон участника',
  Win_FindPlayer: 'Поиск игрока в окне гильдии',
  Win_GuildManage: 'Гильдия — управление и состав',
  Win_Chat: 'Чат',
  Win_ChatSmall: 'Чат · отдельное окно',
  Win_ChatBig: 'Чат · канал горна',
  Win_Map: 'Мини-карта в правом верхнем углу (радар и кнопки)',
  Win_HideMap: 'Мини-карта: кнопка «свернуть» (в том же блоке)',
  Win_Bag: 'Инвентарь (сумка)',
  Win_Inventory: 'Инвентарь / экипировка (базовый ключ)',
  Win_InventoryF: 'Инвентарь / экипировка (женский вариант)',
  Win_InventoryM: 'Инвентарь / экипировка (мужской вариант)',
  MagicProgress1: 'Каст / подготовка умения (синяя полоса)',
  MagicProgress2: 'Каст / накопление энергии (фиолетовая полоса)',
  MagicProgress3: 'Каст / применение умения (красная полоса)',
  Win_ArenaPoint: 'Арена · компактный счёт команд (синие : красные, таймер)',
  Win_ArenaPointnew: 'Арена · счёт и названия команд (свёрнуто; кнопка → таблица счёта и урона)',
  Win_ArenaKillnew: 'Арена · таблица счёта и урона (раскрывается из Win_ArenaPointnew)',
  Win_ArenaPeakKillnew: 'Арена · таблица счёта пиковой арены (тот же блок, что Win_ArenaKillnew)',
  Win_ArenaResult: 'Арена · итоги боя (таблица обеих команд)',
  Win_ArenaTeamMain: 'Арена · «Мой отряд» — заголовок и список из 5 игроков',
  Win_ArenaTeamMainOther: 'Арена · «Противники» — заголовок и список из 6 игроков',
  Win_ELF: 'Джинн: энергия и сила',
  Win_ELFZoom: 'Джинн: кнопка масштаба',
  Win_Mark: 'Отслеживание координат',
  Win_PrgsHP: 'Амулет: полоса HP',
  Win_PrgsMP: 'Амулет: полоса MP',
  Win_Quickbar9Ha: 'Панель умений 9: ряд 1',
  Win_Quickbar9Hb_2: 'Панель умений 9: ряд 2',
  Win_Quickbar9Hb_3: 'Панель умений 9: ряд 3',
  Win_Quickbar9Hb_4: 'Панель умений 9: ряд 4',
  Win_Quickbar9Hb_5: 'Панель умений 9: ряд 5',
  Win_Quickbar8Ha: 'Панель умений 8: ряд 1',
  Win_Quickbar8Hb_2: 'Панель умений 8: ряд 2',
  Win_Quickbar8Hb_3: 'Панель умений 8: ряд 3',
  Win_QuickbarPetH: 'Панель питомца: горизонтальная',
  Win_QuickbarPetV: 'Панель питомца: вертикальная',
  Win_SysModeQuickBar: 'Системная панель быстрого доступа (сворачиваемая)',
  Win_FriendList: 'Друзья — панель друзей / врагов / ЧС',
  Win_Character: 'Характеристики персонажа',
  Win_Quest: 'Журнал заданий',
  Win_QuestMinion: 'Отслеживание заданий: Принятые / Мировые / Статистика боя',
  Win_QuestMinionEvent: 'Отслеживание заданий (событие)',
  Win_Message4: 'Окно смерти — способы воскрешения',
  Win_PubgDie: 'Окно выбывания в PUBG-режиме',
  Win_HpOther: 'Моя цель — иконка и HP цели',
  Win_HpOtherB: 'Моя цель — расширенная информация',
  Win_HpOtherPlayer: 'Цель врага — игрок',
  Win_HpOtherMonster: 'Цель врага — монстр',
  Win_SettingSystem: 'Настройки · система',
  Win_SettingGame: 'Настройки · игра',
  Win_SettingVideo: 'Настройки · видео',
  Win_SettingQuickKey: 'Настройки · клавиши',
  Win_Main: 'Нижняя панель быстрого доступа (гор.)',
  Win_Mainb: 'Нижняя панель быстрого доступа (верт.)',
  Win_Pop: 'Уведомления «!»: иконки событий / приглашений',
  Win_Poplist: 'Список уведомлений «!» (несколько приглашений: группа / обмен / друзья / гильдия)',
  Win_QuickAction: 'Меню действий игрока (открывается в точке ПКМ по иконке цели)'
};
for (let i = 1; i <= 10; i++) WINDOW_LABELS[`Win_TeamMate${i}`] = `Группа · участник ${i}`;

/**
 * Составные блоки: в .ini это отдельные ключи, но в редакторе двигаются одним блоком.
 * id блока хранится в visible вместо имён его участников.
 * orientations — переключаемые горизонтальный/вертикальный варианты окна:
 * перетаскивание двигает только выбранный вариант, второй остаётся на своём месте.
 */
// «самый нижний» ряд *_Hb_1 / *_Vb_1 в панель не входит (см. DlgQuickBar.cpp и разбор .ini):
// панель 9 = Ha + Hb_2..5 (5 рядов), панель 8 = Ha + Hb_2..3 (3 ряда).
const quickbar9H = [
  'Win_Quickbar9Ha',
  'Win_Quickbar9Hb_2',
  'Win_Quickbar9Hb_3',
  'Win_Quickbar9Hb_4',
  'Win_Quickbar9Hb_5'
];
const quickbar9V = [
  'Win_Quickbar9Va',
  'Win_Quickbar9Vb_2',
  'Win_Quickbar9Vb_3',
  'Win_Quickbar9Vb_4',
  'Win_Quickbar9Vb_5'
];
const quickbar8H = ['Win_Quickbar8Ha', 'Win_Quickbar8Hb_2', 'Win_Quickbar8Hb_3'];
const quickbar8V = ['Win_Quickbar8Va', 'Win_Quickbar8Vb_2', 'Win_Quickbar8Vb_3'];

export const UI_GROUPS = [
  {
    id: 'group:team',
    label: 'Группа — заголовок и участники',
    keys: ['Win_TeamMain', ...Array.from({ length: 10 }, (_, i) => `Win_TeamMate${i + 1}`), 'Win_TeamMateTemp']
  },
  {
    id: 'group:inventory',
    label: 'Инвентарь / экипировка (сумка)',
    keys: ['Win_InventoryF', 'Win_InventoryM', 'Win_Inventory', 'Win_Bag']
  },
  {
    id: 'group:quickbar9',
    label: 'Панель умений 9 — 5 рядов (гор./верт.)',
    keys: [...quickbar9H, ...quickbar9V],
    orientations: {
      H: { label: 'Горизонтально', keys: quickbar9H },
      V: { label: 'Вертикально', keys: quickbar9V }
    }
  },
  {
    id: 'group:quickbar8',
    label: 'Панель умений 8 — 3 ряда (гор./верт.)',
    keys: [...quickbar8H, ...quickbar8V],
    orientations: {
      H: { label: 'Горизонтально', keys: quickbar8H },
      V: { label: 'Вертикально', keys: quickbar8V }
    }
  },
  {
    id: 'group:pet',
    label: 'Панель питомца (гор./верт.)',
    keys: ['Win_QuickbarPetH', 'Win_QuickbarPetV'],
    orientations: {
      H: { label: 'Горизонтально', keys: ['Win_QuickbarPetH'] },
      V: { label: 'Вертикально', keys: ['Win_QuickbarPetV'] }
    }
  },
  {
    id: 'group:mainbar',
    label: 'Нижняя панель быстрого доступа (правый нижний угол)',
    keys: [
      'Win_Main',
      'Win_Main2',
      'Win_Main3',
      'Win_Main4',
      'Win_Main5',
      'Win_Main6',
      'Win_Main7',
      'Win_Mainb',
      'Win_Main2b',
      'Win_Main3b',
      'Win_Main4b',
      'Win_Main5b',
      'Win_Main6b',
      'Win_Main7b'
    ],
    orientations: {
      H: {
        label: 'Горизонтально',
        keys: ['Win_Main', 'Win_Main2', 'Win_Main3', 'Win_Main4', 'Win_Main5', 'Win_Main6', 'Win_Main7'],
        visualKeys: ['Win_Main']
      },
      V: {
        label: 'Вертикально',
        keys: ['Win_Mainb', 'Win_Main2b', 'Win_Main3b', 'Win_Main4b', 'Win_Main5b', 'Win_Main6b', 'Win_Main7b'],
        visualKeys: ['Win_Mainb']
      }
    },
    align: {
      H: { edge: 'right', label: '⇥ К правому краю', title: 'Прижать горизонтальную панель к правому краю' },
      V: { edge: 'bottom', label: '⤓ К низу', title: 'Прижать вертикальную панель к нижнему краю' }
    }
  },
  {
    id: 'group:settings',
    label: 'Панель настроек (система / игра / видео / клавиши)',
    keys: ['Win_SettingSystem', 'Win_SettingGame', 'Win_SettingVideo', 'Win_SettingQuickKey'],
    visualKeys: ['Win_SettingSystem']
  },
  {
    id: 'group:target',
    label: 'Моя цель — иконка и HP цели',
    keys: ['Win_HpOther', 'Win_HpOtherB'],
    visualKeys: ['Win_HpOther']
  },
  {
    id: 'group:targetoftarget',
    label: 'Цель врага (цель моей цели)',
    keys: ['Win_HpOtherPlayer', 'Win_HpOtherMonster'],
    visualKeys: ['Win_HpOtherPlayer']
  },
  {
    id: 'group:questtrace',
    label: 'Отслеживание заданий — Принятые / Мировые / Статистика боя',
    keys: ['Win_QuestMinion', 'Win_QuestMinionEvent'],
    visualKeys: ['Win_QuestMinion']
  },
  {
    id: 'group:death',
    label: 'Окно смерти — способы воскрешения',
    keys: ['Win_Message4']
  },
  {
    id: 'group:notify',
    label: 'Уведомления «!» — иконки, список приглашений (друг под другом)',
    keys: ['Win_Pop', 'Win_Poplist'],
    // Иконки сверху, список приглашений сразу под ними слева по той же границе.
    stack: ['Win_Pop', 'Win_Poplist']
  },
  {
    id: 'group:cast',
    label: 'Каст / применение способности — одна полоса (стиль на выбор)',
    keys: ['MagicProgress1', 'MagicProgress2', 'MagicProgress3'],
    styles: CAST_STYLES,
    defaultStyle: 'cast'
  },
  {
    id: 'group:arena-score',
    label: 'Арена — счёт и названия команд → таблица счёта и урона',
    keys: ['Win_ArenaPointnew', 'Win_ArenaKillnew', 'Win_ArenaPeakKillnew'],
    variants: {
      collapsed: {
        label: 'Свёрнуто',
        keys: ['Win_ArenaPointnew'],
        visualKeys: ['Win_ArenaPointnew']
      },
      expanded: {
        label: 'Раскрыто',
        keys: ['Win_ArenaKillnew', 'Win_ArenaPeakKillnew'],
        visualKeys: ['Win_ArenaKillnew']
      }
    },
    seedMissing: true
  },
  {
    id: 'group:minimap',
    label: 'Мини-карта (правый верхний угол) — радар, кнопки и «свернуть»',
    keys: ['Win_Map', 'Win_HideMap'],
    // «Свернуть» — не отдельная иконка в блоке, а кнопка поверх правого верхнего угла карты.
    overlays: [{ key: 'Win_HideMap' }]
  },
  {
    id: 'group:genie',
    label: 'Джинн — энергия и сила',
    keys: ['Win_ELF', 'Win_ELFZoom']
  }
];
export const GROUP_KEYS = new Set(UI_GROUPS.flatMap(g => g.keys));

/** Составной блок, к которому относится ключ .ini (или null). */
export function groupOf(name) {
  return UI_GROUPS.find(g => g.keys.includes(name)) || null;
}

/** Вариант ориентации блока (H/V) или null для обычных групп. */
export function groupOrientation(group, orientation) {
  if (!group?.orientations) return null;
  return group.orientations[orientation] || group.orientations.H || Object.values(group.orientations)[0] || null;
}

/** Ключи, которые двигаются вместе в выбранной ориентации блока. */
export function groupOrientationKeys(group, orientation = 'H') {
  const o = groupOrientation(group, orientation);
  return o ? o.keys : group.keys;
}

/** Ключи, которыми блок рисуется на сцене в выбранной ориентации. */
export function groupVisualKeys(group, orientation = 'H') {
  const o = groupOrientation(group, orientation);
  if (o) return o.visualKeys || o.keys;
  return group.visualKeys && group.visualKeys.length ? group.visualKeys : group.keys;
}

/** Окна, которые показываются на сцене по умолчанию: основные окна игры, а не все ключи .ini. */
export const DEFAULT_VISIBLE = [
  'group:team',
  'group:inventory',
  'Win_ArrangeTeam',
  'Tmpl_Msgbox',
  'Win_Chat',
  'Win_ChatSmall',
  'Win_ChatBig',
  'group:minimap',
  'group:cast',
  'Win_FindPlayer',
  'Win_Mark',
  'Win_QuickAction',
  'Win_PubgDie',
  'Tmpl_Hint',
  'Win_GuildManage',
  'group:genie',
  'group:quickbar9',
  'group:quickbar8',
  'group:pet',
  'group:notify',
  'group:mainbar',
  'group:settings',
  'group:target',
  'group:targetoftarget',
  'group:questtrace',
  'group:death',
  'Win_FriendList',
  'Win_Character',
  'Win_Quest',
  'Win_SysModeQuickBar',
  'Win_PrgsHP',
  'Win_PrgsMP'
];

/** Подпись окна для списка и сцены. */
export function windowLabel(name) {
  return WINDOW_LABELS[name] || name;
}

/** Ограничить процент координаты разумным диапазоном. */
export function clampPercent(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

/** Точность координат при перетаскивании (4 знака после запятой). */
export function roundCoord(value) {
  return Math.round(clampPercent(value) * 10000) / 10000;
}

/** Вписать экран refW×refH в контейнер, сохранив пропорции. */
export function computeStageFit(containerW, containerH, refW, refH) {
  const rw = Number(refW) > 0 ? Number(refW) : 1920;
  const rh = Number(refH) > 0 ? Number(refH) : 1080;
  const cw = Math.max(1, Number(containerW) || 1);
  const ch = Math.max(1, Number(containerH) || 1);
  const scale = Math.min(cw / rw, ch / rh);
  return { width: Math.max(1, rw * scale), height: Math.max(1, rh * scale), scale };
}

/** Изменённые и добавленные окна относительно исходных значений. */
export function diffEntries(entries, originals) {
  const out = [];
  for (const [name, cur] of entries) {
    const orig = originals.get(name);
    if (!orig) {
      out.push({ name, x: roundCoord(cur.x), y: roundCoord(cur.y) });
      continue;
    }
    if (Math.abs(cur.x - orig.x) > 1e-9 || Math.abs(cur.y - orig.y) > 1e-9) {
      out.push({ name, x: roundCoord(cur.x), y: roundCoord(cur.y) });
    }
  }
  return out;
}

/** Преобразовать пиксель экрана в процент (для подсказок). */
export function percentToPx(value, screenSize) {
  return (Number(value) / 100) * (Number(screenSize) || 0);
}

function readStoredVisible() {
  try {
    const raw = localStorage.getItem(VISIBLE_KEY);
    if (!raw) return null;
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || !arr.every(x => typeof x === 'string')) return null;
    // Удалённые/устаревшие окна и старые раздельные ключи мини-карты не должны возвращаться из localStorage.
    const set = new Set(
      arr.filter(
        x =>
          !HIDDEN_LAYOUT_WINDOWS.has(x) &&
          x !== 'Win_CWindowMain' &&
          x !== 'Win_QuestList' &&
          !x.startsWith('Win_QuestList') &&
          x !== 'Win_Map' &&
          x !== 'Win_HideMap' &&
          x !== 'Win_Bigmap' &&
          x !== 'Win_Enemylist'
      )
    );
    for (const item of [...set]) {
      if (item.startsWith('group:') && !UI_GROUPS.some(g => g.id === item)) set.delete(item);
    }
    if (arr.includes('Win_Map') || arr.includes('Win_HideMap')) set.add('group:minimap');
    // Старые отдельные отметки участников блока превращаем в отметку самого блока.
    for (const group of UI_GROUPS) {
      if (!group.keys.some(k => set.has(k))) continue;
      for (const k of group.keys) set.delete(k);
      set.add(group.id);
    }
    return set;
  } catch {
    return null;
  }
}

function storeVisible(set) {
  try {
    localStorage.setItem(VISIBLE_KEY, JSON.stringify([...set]));
  } catch {
    /* ignore */
  }
}

function readStoredOrientations() {
  try {
    const raw = localStorage.getItem(ORIENT_KEY);
    if (!raw) return {};
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out = {};
    for (const [id, val] of Object.entries(obj)) {
      if (val === 'H' || val === 'V') out[id] = val;
    }
    return out;
  } catch {
    return {};
  }
}

function storeOrientations(obj) {
  try {
    localStorage.setItem(ORIENT_KEY, JSON.stringify(obj));
  } catch {
    /* ignore */
  }
}

function readStoredChatState() {
  try {
    const val = localStorage.getItem(CHAT_STATE_KEY);
    return val && Object.prototype.hasOwnProperty.call(CHAT_STATES, val) ? val : 'large';
  } catch {
    return 'large';
  }
}

function storeChatState(val) {
  try {
    localStorage.setItem(CHAT_STATE_KEY, val);
  } catch {
    /* ignore */
  }
}

function readStoredMapShape() {
  try {
    const val = localStorage.getItem(MAP_SHAPE_KEY);
    return val && Object.prototype.hasOwnProperty.call(MAP_SHAPES, val) ? val : 'square';
  } catch {
    return 'square';
  }
}

function storeMapShape(val) {
  try {
    localStorage.setItem(MAP_SHAPE_KEY, val);
  } catch {
    /* ignore */
  }
}

function readStoredArenaScoreView() {
  try {
    const val = localStorage.getItem(ARENA_SCORE_KEY);
    return val && Object.prototype.hasOwnProperty.call(ARENA_SCORE_VIEWS, val) ? val : 'collapsed';
  } catch {
    return 'collapsed';
  }
}

function storeArenaScoreView(val) {
  try {
    localStorage.setItem(ARENA_SCORE_KEY, val);
  } catch {
    /* ignore */
  }
}

function readStoredCastStyle() {
  try {
    const val = localStorage.getItem(CAST_STYLE_KEY);
    return val && Object.prototype.hasOwnProperty.call(CAST_STYLES, val) ? val : 'cast';
  } catch {
    return 'cast';
  }
}

function storeCastStyle(val) {
  try {
    localStorage.setItem(CAST_STYLE_KEY, val);
  } catch {
    /* ignore */
  }
}

function joinPath(dir, name) {
  const base = String(dir || '').replace(/[\\/]+$/, '');
  return base ? `${base}\\${name}` : name;
}

async function loadSizes(invoke) {
  try {
    const data = await invoke('layout_ui_sizes');
    return data && typeof data === 'object' ? data : {};
  } catch (e) {
    console.warn('[LAYOUT EDITOR] размеры окон недоступны', e);
    return {};
  }
}

function focusLayoutSetting(id) {
  try {
    const details = document.getElementById('settings-layout');
    if (details instanceof HTMLDetailsElement) details.open = true;
    const field = document.getElementById(id);
    if (field instanceof HTMLElement) {
      field.scrollIntoView?.({ block: 'center' });
      field.focus?.();
    }
  } catch {
    /* настройки могут быть не в DOM (например, предпросмотр) */
  }
}

/**
 * Открыть окно визуального редактора раскладки.
 * @param {{ invoke?: Function, confirm?: Function, onChange?: () => void }} [deps]
 */
export async function openLayoutEditor(deps = {}) {
  const invoke =
    deps.invoke ||
    (async (cmd, args) => {
      const { invoke: tauriInvoke } = await import('@tauri-apps/api/core');
      return tauriInvoke(cmd, args);
    });
  const ask = deps.confirm || confirmModal;
  const onChange = deps.onChange || (() => {});

  // Без явно указанных папки Layout и systemsettings.ini редактор не открываем:
  // разрешение окон берётся из RenderWid/RenderHei выбранного файла игры.
  const { dir, systemSettings } = layoutPaths();
  if (!dir) {
    toast('Сначала укажите папку Layout в разделе «Настройки → Layout игры».', 'warning', 6000);
    focusLayoutSetting('layout-dir');
    return null;
  }
  if (!systemSettings) {
    toast(
      'Сначала укажите файл systemsettings.ini игры в разделе «Настройки → Layout игры» — из него берётся разрешение окон (RenderWid/RenderHei).',
      'warning',
      7000
    );
    focusLayoutSetting('layout-systemsettings');
    return null;
  }

  const root = document.getElementById('modal-root');
  if (!root) return null;

  const sizes = await loadSizes(invoke);
  let mode = layoutPaths().template ? 'all' : 'single';
  let applyAll = true;
  let protectSingle = true;
  let folderProtect = true;
  let showGrid = true;
  let cleanBoxes = false;
  let loaded = null;
  let entries = new Map();
  let originals = new Map();
  let visible = readStoredVisible() || new Set(DEFAULT_VISIBLE);
  let selectedName = null;
  let selectedGroup = null;
  let orientations = readStoredOrientations();
  let chatState = readStoredChatState();
  let mapShape = readStoredMapShape();
  let arenaScoreView = readStoredArenaScoreView();
  let castStyle = readStoredCastStyle();
  let listedControls = [];
  let targets = [];
  let targetName = '';
  let listTab = 'core';
  let listLimit = 160;
  let dirty = false;
  let saveBusy = false;
  let bgUrl = DEFAULT_BG_URL;
  let bgName = DEFAULT_BG_NAME;
  let lastMessage = '';
  let viewMode = 'layout';
  let resizeObserver = null;

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay layout-editor-overlay';
  overlay.innerHTML = `
    <div class="layout-editor-modal" role="dialog" aria-modal="true" aria-label="Редактор раскладки игры">
      <div class="layout-editor-head">
        <div class="layout-editor-title">
          <h3>🎨 Редактор раскладки игры</h3>
          <div class="layout-editor-sub" id="le-sub"></div>
        </div>
        <button type="button" class="btn ghost small" id="le-close" title="Закрыть редактор">Закрыть</button>
      </div>
      <div class="layout-editor-toolbar">
        <div class="le-mode-tabs" role="group" aria-label="Куда сохранять раскладку">
          <button type="button" class="btn small" id="le-mode-all">Один шаблон для всех</button>
          <button type="button" class="btn small" id="le-mode-folder">Все файлы в папке</button>
          <button type="button" class="btn small" id="le-mode-single">Файл персонажа</button>
        </div>
        <div class="le-toolbar-spacer"></div>
        <button type="button" class="btn ghost small" id="le-view-toggle" title="Показать отмеченные окна отдельными карточками">👁 Обзор окон</button>
        <label class="le-check" title="Показывать сетку 5% и 10% поверх фона"><input type="checkbox" id="le-grid" checked /> Сетка</label>
        <label class="le-check" title="Скрыть обводку по границам и названия окон и групп"><input type="checkbox" id="le-clean-boxes" /> Без рамок и названий</label>
        <button type="button" class="btn secondary small" id="le-bg-btn" title="Выбрать свой фон-скриншот">🖼 Фон: скриншот…</button>
        <button type="button" class="btn ghost small" id="le-bg-default" hidden title="Вернуть стандартный фон-скриншот">Стандартный фон</button>
        <button type="button" class="btn ghost small" id="le-bg-clear" hidden title="Показать сцену без фона — останется только сетка">Убрать фон</button>
        <span class="le-bg-name muted" id="le-bg-name"></span>
        <input type="file" id="le-bg-input" accept="image/*" hidden />
      </div>
      <div class="layout-editor-targetbar" id="le-targetbar"></div>
      <div class="layout-editor-body">
        <aside class="layout-editor-side">
          <div class="le-list-tabs" id="le-list-tabs" role="group" aria-label="Какие окна показывать">
            <button type="button" class="le-list-tab" data-list-tab="core">Основные</button>
            <button type="button" class="le-list-tab" data-list-tab="all">Все окна</button>
            <button type="button" class="le-list-tab" data-list-tab="service">Служебные .ini</button>
          </div>
          <div class="layout-editor-side-head">
            <input type="search" class="input" id="le-search" placeholder="Поиск: группа, инвентарь, Win_Map…" />
            <div class="le-bulk" role="group" aria-label="Отметить окна в списке">
              <button type="button" class="btn ghost small" id="le-check-all" title="Отметить все показанные окна">☑ Отметить все</button>
              <button type="button" class="btn ghost small" id="le-uncheck-all" title="Снять все отметки в списке">☐ Снять все</button>
            </div>
          </div>
          <div class="layout-editor-list" id="le-list"></div>
          <div class="layout-editor-side-foot muted" id="le-list-info"></div>
        </aside>
        <main class="layout-editor-main">
          <div class="layout-editor-stage-wrap" id="le-stage-wrap">
            <div class="layout-editor-stage" id="le-stage"></div>
          </div>
          <div class="layout-editor-overview" id="le-overview" hidden></div>
          <div class="layout-editor-status" id="le-status"></div>
        </main>
      </div>
      <div class="layout-editor-foot">
        <div class="layout-editor-foot-info" id="le-foot-info"></div>
        <div class="layout-editor-foot-actions">
          <button type="button" class="btn ghost" id="le-reset">Сбросить изменения</button>
          <button type="button" class="btn primary" id="le-save">Сохранить</button>
        </div>
      </div>
    </div>`;
  root.appendChild(overlay);

  const $ = id => /** @type {HTMLElement | null} */ (overlay.querySelector(`#${id}`));
  const sub = $('le-sub');
  const targetbar = $('le-targetbar');
  const listTabs = $('le-list-tabs');
  const searchInput = /** @type {HTMLInputElement | null} */ ($('le-search'));
  const checkAllBtn = /** @type {HTMLButtonElement | null} */ ($('le-check-all'));
  const uncheckAllBtn = /** @type {HTMLButtonElement | null} */ ($('le-uncheck-all'));
  const listEl = $('le-list');
  const listInfo = $('le-list-info');
  const stageWrap = $('le-stage-wrap');
  const stage = $('le-stage');
  const statusEl = $('le-status');
  const footInfo = $('le-foot-info');
  const saveBtn = /** @type {HTMLButtonElement | null} */ ($('le-save'));
  const resetBtn = /** @type {HTMLButtonElement | null} */ ($('le-reset'));
  const closeBtn = $('le-close');
  const modeAllBtn = /** @type {HTMLButtonElement | null} */ ($('le-mode-all'));
  const modeFolderBtn = /** @type {HTMLButtonElement | null} */ ($('le-mode-folder'));
  const modeSingleBtn = /** @type {HTMLButtonElement | null} */ ($('le-mode-single'));
  const gridCheck = /** @type {HTMLInputElement | null} */ ($('le-grid'));
  const cleanBoxesCheck = /** @type {HTMLInputElement | null} */ ($('le-clean-boxes'));
  const viewToggleBtn = /** @type {HTMLButtonElement | null} */ ($('le-view-toggle'));
  const overviewEl = $('le-overview');
  const bgInput = /** @type {HTMLInputElement | null} */ ($('le-bg-input'));
  const bgBtn = $('le-bg-btn');
  const bgDefaultBtn = /** @type {HTMLButtonElement | null} */ ($('le-bg-default'));
  const bgClear = /** @type {HTMLButtonElement | null} */ ($('le-bg-clear'));
  const bgNameEl = $('le-bg-name');

  function releaseBgObjectUrl() {
    if (bgUrl && bgUrl.startsWith('blob:')) URL.revokeObjectURL(bgUrl);
  }

  function updateBgControls() {
    if (bgNameEl) {
      bgNameEl.textContent = bgUrl ? bgName : 'без фона';
      bgNameEl.title = bgName || '';
    }
    if (bgClear) bgClear.hidden = !bgUrl;
    if (bgDefaultBtn) bgDefaultBtn.hidden = bgUrl === DEFAULT_BG_URL;
  }

  function setBg(url, name) {
    releaseBgObjectUrl();
    bgUrl = url;
    bgName = name;
    if (bgInput) bgInput.value = '';
    updateBgControls();
  }

  const baseSizeOf = name => {
    const v = sizes[name];
    if (Array.isArray(v) && v.length >= 2) {
      return { w: Number(v[0]) || 120, h: Number(v[1]) || 40, box: null };
    }
    if (v && typeof v === 'object') {
      const w = Number(v.w) || 120;
      const h = Number(v.h) || 40;
      const box =
        Array.isArray(v.box) && v.box.length >= 4
          ? {
              x: Number(v.box[0]) || 0,
              y: Number(v.box[1]) || 0,
              w: Number(v.box[2]) || w,
              h: Number(v.box[3]) || h
            }
          : null;
      return { w, h, box };
    }
    return null;
  };

  const sizeOf = name => {
    const base = baseSizeOf(name);
    if (!base) return null;
    if (name === 'Win_Chat') {
      const st = CHAT_STATES[chatState] || CHAT_STATES.large;
      return { w: base.w, h: st.h, box: base.box };
    }
    return base;
  };

  /** Чат растёт от нижнего края вверх: нижняя граница остаётся на месте при смене состояния. */
  const displayTopPct = (name, entryY, refH) => {
    if (name !== 'Win_Chat') return entryY;
    const baseH = CHAT_STATES.large.h;
    const currentH = (CHAT_STATES[chatState] || CHAT_STATES.large).h;
    return entryY + ((baseH - currentH) / refH) * 100;
  };

  const titleOf = name =>
    WINDOW_LABELS[name] || (sizes[name] && typeof sizes[name] === 'object' && sizes[name].title) || name;

  /** Ключ файла превью: у чата 3 состояния, у мини-карты 2 формы. */
  const previewKeyFor = name => {
    if (name === 'Win_Chat') return `Win_Chat_${chatState}`;
    if (name === 'Win_Map') return `Win_Map_${mapShape}`;
    return name;
  };

  /** Добавить окно из каталога игры, которого ещё нет в .ini (по центру экрана). */
  function ensureEntry(name) {
    if (entries.has(name) || !loaded) return;
    const info = sizeOf(name) || { w: 140, h: 40, box: null };
    const refW = loaded.refWidth || 1920;
    const refH = loaded.refHeight || 1080;
    const x = roundCoord(Math.max(0, Math.min(100, 50 - (info.w / refW) * 50)));
    const y = roundCoord(Math.max(0, Math.min(100, 50 - (info.h / refH) * 50)));
    entries.set(name, { name, x, y });
  }

  const inventoryGroup = () => UI_GROUPS.find(g => g.id === 'group:inventory') || null;
  const orientOf = group => (group?.orientations ? orientations[group.id] || 'H' : 'H');
  const variantOf = group =>
    group?.variants
      ? Object.prototype.hasOwnProperty.call(group.variants, arenaScoreView)
        ? arenaScoreView
        : Object.keys(group.variants)[0]
      : '';
  const groupVariant = (group, view = variantOf(group)) => (group?.variants ? group.variants[view] || null : null);
  const groupStyleId = group => {
    if (!group?.styles) return '';
    return Object.prototype.hasOwnProperty.call(group.styles, castStyle)
      ? castStyle
      : group.defaultStyle || Object.keys(group.styles)[0];
  };
  const groupStyleItem = group => {
    if (!group?.styles) return null;
    return group.styles[groupStyleId(group)] || null;
  };
  const groupStyleKey = group => groupStyleItem(group)?.key || '';
  const groupActiveKeys = group => {
    if (group?.variants) return groupVariant(group)?.keys || group.keys;
    if (group?.styles) return groupStyleKey(group) ? [groupStyleKey(group)] : group.keys;
    return group?.orientations ? groupOrientationKeys(group, orientOf(group)) : group.keys;
  };
  const groupActiveVisualKeys = group => {
    if (group?.variants) return groupVariant(group)?.visualKeys || groupActiveKeys(group);
    if (group?.styles) return groupStyleKey(group) ? [groupStyleKey(group)] : group.keys;
    return groupVisualKeys(group, orientOf(group));
  };
  const groupMoveKeys = group => [
    ...(group?.variants || group?.styles ? group.keys : groupActiveKeys(group)),
    ...(group.linkedKeys || [])
  ];
  /** Ключи блока, которые рисуются поверх основных окон (например, кнопка «свернуть» карты). */
  const groupOverlayKeys = group => (group?.overlays || []).map(o => o.key).filter(Boolean);

  /** Добавить отмеченные окна из каталога, если их ключей ещё нет в .ini. */
  function seedVisibleEntries() {
    if (!loaded) return;
    for (const key of visible) {
      if (GROUP_KEYS.has(key) || entries.has(key)) continue;
      if (!Object.prototype.hasOwnProperty.call(sizes, key)) continue;
      ensureEntry(key);
    }
  }

  /** Добавить ключи группы, помеченной seedMissing, если их ещё нет в .ini. */
  function seedGroupEntries(group) {
    if (!loaded || !group?.seedMissing) return;
    const anchor = group.keys.map(key => entries.get(key)).find(Boolean);
    for (const key of group.keys) {
      if (entries.has(key)) continue;
      if (!Object.prototype.hasOwnProperty.call(sizes, key)) continue;
      if (group.variants && anchor) {
        entries.set(key, { name: key, x: anchor.x, y: anchor.y });
      } else {
        ensureEntry(key);
      }
    }
  }

  function seedVisibleGroups() {
    for (const id of visible) {
      const group = UI_GROUPS.find(g => g.id === id);
      if (group) seedGroupEntries(group);
    }
  }

  /** Добавить отсутствующий F/M-вариант инвентаря с позицией текущего варианта. */
  function seedInventoryVariants() {
    const group = inventoryGroup();
    if (!group) return;
    const refKey = ['Win_InventoryF', 'Win_InventoryM', 'Win_Inventory'].find(k => entries.has(k));
    if (!refKey) return;
    const ref = entries.get(refKey);
    if (!ref) return;
    for (const key of ['Win_InventoryF', 'Win_InventoryM']) {
      if (!entries.has(key)) {
        entries.set(key, { name: key, x: ref.x, y: ref.y });
        originals.set(key, { x: ref.x, y: ref.y });
      }
    }
  }

  /** Поставить окна составного блока друг под другом (например, уведомления: иконки сверху, список снизу). */
  function normalizeStackGroups() {
    if (!loaded) return false;
    const refH = loaded.refHeight || 1080;
    let changed = false;
    for (const group of UI_GROUPS) {
      if (!group.stack || group.stack.length < 2) continue;
      const keys = group.stack.filter(k => entries.has(k));
      if (keys.length < 2) continue;
      const first = entries.get(keys[0]);
      if (!first) continue;
      let cursorY = first.y;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const entry = entries.get(key);
        const info = sizeOf(key) || { w: 140, h: 40, box: null };
        const rect = info.box || { x: 0, y: 0, w: info.w, h: info.h };
        if (i > 0) {
          const targetX = first.x;
          const targetY = roundCoord(cursorY);
          // Если окно уже стоит под предыдущим (с допуском на округление), координаты не трогаем.
          if (Math.abs(entry.y - targetY) > 0.05) {
            entry.y = targetY;
            changed = true;
          }
          if (Math.abs(entry.x - targetX) > 0.5) {
            entry.x = targetX;
            changed = true;
          }
        }
        cursorY += (rect.h / refH) * 100;
      }
    }
    return changed;
  }

  /** Геометрия составного блока по его участникам. */
  function groupBounds(group) {
    if (!loaded) return null;
    const refW = loaded.refWidth || 1920;
    const refH = loaded.refHeight || 1080;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const parts = [];
    const overlays = new Set(groupOverlayKeys(group));
    let visual = groupActiveVisualKeys(group).filter(k => !overlays.has(k));
    if (!visual.some(k => entries.has(k))) {
      visual = groupActiveKeys(group).filter(k => !overlays.has(k));
    }
    if (!visual.some(k => entries.has(k)) && group?.styles) {
      visual = group.keys.filter(k => entries.has(k) && !overlays.has(k));
    }
    for (const key of visual) {
      const entry = entries.get(key);
      if (!entry) continue;
      const info = sizeOf(key) || { w: 140, h: 40, box: null };
      const rect = info.box || { x: 0, y: 0, w: info.w, h: info.h };
      const xPct = entry.x + (rect.x / refW) * 100;
      const yPct = entry.y + (rect.y / refH) * 100;
      const wPct = (rect.w / refW) * 100;
      const hPct = (rect.h / refH) * 100;
      minX = Math.min(minX, xPct);
      minY = Math.min(minY, yPct);
      maxX = Math.max(maxX, xPct + wPct);
      maxY = Math.max(maxY, yPct + hPct);
      parts.push({ key, xPct, yPct, wPct, hPct });
    }
    if (!parts.length) return null;
    return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY, parts };
  }

  function commitChanges(changes) {
    for (const c of changes) {
      const cur = entries.get(c.name);
      if (!cur) continue;
      cur.x = c.x;
      cur.y = c.y;
      originals.set(c.name, { x: c.x, y: c.y });
    }
    if (loaded) {
      loaded.entries = [...originals].map(([name, v]) => ({ name, x: v.x, y: v.y }));
    }
  }

  const catalogNames = () => Object.keys(sizes).filter(n => !HIDDEN_LAYOUT_WINDOWS.has(n));
  const serviceNames = () => {
    const names = new Set([...originals.keys(), ...entries.keys()]);
    return [...names]
      .filter(n => !Object.prototype.hasOwnProperty.call(sizes, n) && !HIDDEN_LAYOUT_WINDOWS.has(n))
      .sort((a, b) => a.localeCompare(b));
  };

  function updateDirty() {
    dirty = diffEntries(entries, originals).length > 0;
    renderFoot();
  }

  function renderFoot() {
    const changes = diffEntries(entries, originals);
    const n = changes.length;
    if (resetBtn) resetBtn.disabled = !dirty || saveBusy;
    if (saveBtn) {
      saveBtn.disabled = !loaded || saveBusy;
      saveBtn.textContent =
        mode === 'all'
          ? applyAll
            ? 'Сохранить и применить'
            : 'Сохранить шаблон'
          : mode === 'folder'
            ? `Сохранить во все файлы (${targets.length})`
            : 'Сохранить в файл';
    }
    if (footInfo) {
      const parts = [];
      if (lastMessage) parts.push(lastMessage);
      if (!loaded) parts.push('Файл не выбран');
      else if (n) parts.push(`Изменено окон: ${n}`);
      else parts.push('Изменений нет');
      footInfo.textContent = parts.join(' · ');
    }
  }

  function renderSub() {
    if (!sub) return;
    if (!loaded) {
      sub.textContent = 'Выберите шаблон или файл персонажа — координаты окон в процентах экрана.';
      return;
    }
    sub.textContent = `${loaded.name} · экран ${loaded.refWidth}×${loaded.refHeight} (RenderWid/RenderHei из systemsettings.ini)${
      loaded.readOnly ? ' · только для чтения' : ''
    } · окон в файле: ${loaded.entries.length}`;
  }

  function renderStage() {
    if (!stage) return;
    if (!loaded) {
      stage.innerHTML = '';
      stage.style.width = '0px';
      stage.style.height = '0px';
      if (statusEl) statusEl.textContent = 'Файл раскладки не загружен.';
      if (viewMode === 'overview') renderOverview();
      return;
    }
    stage.classList.toggle('le-grid-on', showGrid);
    stage.classList.toggle('le-clean-boxes', cleanBoxes);
    stage.style.backgroundImage = bgUrl ? `url("${bgUrl}")` : '';
    stage.innerHTML = '';
    const refW = loaded.refWidth || 1920;
    const refH = loaded.refHeight || 1080;
    let count = 0;
    const singles = [];
    for (const [name, entry] of entries) {
      if (GROUP_KEYS.has(name) || !visible.has(name)) continue;
      const info = sizeOf(name);
      const size = info || { w: 140, h: 40, box: null };
      const rect = size.box || { x: 0, y: 0, w: size.w, h: size.h };
      singles.push({ name, entry, info, size, rect, area: rect.w * rect.h });
    }
    // Крупные окна рисуем раньше, маленькие — поверх, чтобы сообщения/подсказки не прятались под ними.
    singles.sort((a, b) => b.area - a.area || a.name.localeCompare(b.name));
    for (const { name, entry, info, size, rect } of singles) {
      count++;
      const box = document.createElement('div');
      box.className = `le-box${info ? '' : ' le-box-unknown'}${name === selectedName ? ' selected' : ''}${
        name === 'Win_Bag' ? ' le-linked-box' : ''
      }`;
      box.dataset.name = name;
      box.style.left = `${entry.x + (rect.x / refW) * 100}%`;
      box.style.top = `${displayTopPct(name, entry.y, refH) + (rect.y / refH) * 100}%`;
      box.style.width = `${(rect.w / refW) * 100}%`;
      box.style.height = `${(rect.h / refH) * 100}%`;
      box.title =
        name === 'Win_Bag'
          ? `${titleOf(name)} (${name}) · двигается вместе с блоком «Инвентарь / экипировка»`
          : `${titleOf(name)} (${name}) · ${size.w}×${size.h}`;
      const label = document.createElement('span');
      label.className = 'le-box-label';
      label.textContent = name === 'Win_Bag' ? `${titleOf(name)} · с инвентарём` : titleOf(name);
      const pkey = previewKeyFor(name);
      if (WINDOW_PREVIEWS.has(pkey)) {
        const preview = document.createElement('img');
        preview.className = 'le-box-preview';
        preview.src = `/assets/layout-previews/${encodeURIComponent(pkey)}.png`;
        preview.alt = '';
        preview.draggable = false;
        box.appendChild(preview);
      }
      box.appendChild(label);
      if (name === 'Win_Bag') attachBagDrag(box, name);
      else attachDrag(box, name);
      stage.appendChild(box);
    }
    for (const group of UI_GROUPS) {
      if (!visible.has(group.id)) continue;
      const bounds = groupBounds(group);
      if (!bounds) continue;
      count++;
      const box = document.createElement('div');
      box.className = `le-box le-group-box${selectedGroup === group.id ? ' selected' : ''}`;
      box.dataset.group = group.id;
      box.style.left = `${bounds.minX}%`;
      box.style.top = `${bounds.minY}%`;
      box.style.width = `${bounds.width}%`;
      box.style.height = `${bounds.height}%`;
      const orient = group.orientations ? groupOrientation(group, orientOf(group)) : null;
      const variant = groupVariant(group);
      const shape = group.id === 'group:minimap' ? MAP_SHAPES[mapShape] : null;
      const styleItem = groupStyleItem(group);
      const stageLabel = orient
        ? `${group.label} · ${orient.label}`
        : variant
          ? `${group.label} · ${variant.label}`
          : shape
            ? `${group.label} · ${shape.label}`
            : styleItem
              ? `${group.label} · ${styleItem.label}`
              : group.label;
      box.title = `${stageLabel} · перетаскивайте блок целиком`;
      for (const part of bounds.parts) {
        const partEl = document.createElement('div');
        partEl.className = 'le-group-part';
        partEl.dataset.part = part.key;
        partEl.style.left = `${((part.xPct - bounds.minX) / bounds.width) * 100}%`;
        partEl.style.top = `${((part.yPct - bounds.minY) / bounds.height) * 100}%`;
        partEl.style.width = `${(part.wPct / bounds.width) * 100}%`;
        partEl.style.height = `${(part.hPct / bounds.height) * 100}%`;
        partEl.title = `${titleOf(part.key)} (${part.key})`;
        const partPreview = previewKeyFor(part.key);
        if (WINDOW_PREVIEWS.has(partPreview)) {
          const preview = document.createElement('img');
          preview.className = `le-part-preview${part.key === 'Win_Map' ? ' le-part-preview-map' : ''}`;
          preview.src = `/assets/layout-previews/${encodeURIComponent(partPreview)}.png`;
          preview.alt = '';
          preview.draggable = false;
          partEl.appendChild(preview);
        }
        box.appendChild(partEl);
      }
      // Кнопка «свернуть» у мини-карты прижата к правому верхнему углу карты и лежит поверх неё.
      for (const key of groupOverlayKeys(group)) {
        const entry = entries.get(key);
        if (!entry) continue;
        const info = sizeOf(key) || { w: 140, h: 40, box: null };
        const rect = info.box || { x: 0, y: 0, w: info.w, h: info.h };
        const wPct = (rect.w / refW) * 100;
        const hPct = (rect.h / refH) * 100;
        const partEl = document.createElement('div');
        partEl.className = 'le-group-part le-group-overlay';
        partEl.dataset.part = key;
        partEl.style.right = '0';
        partEl.style.top = '0';
        partEl.style.width = `${(wPct / bounds.width) * 100}%`;
        partEl.style.height = `${(hPct / bounds.height) * 100}%`;
        partEl.title = `${titleOf(key)} (${key}) · поверх карты, двигается вместе с блоком`;
        const partPreview = previewKeyFor(key);
        if (WINDOW_PREVIEWS.has(partPreview)) {
          const preview = document.createElement('img');
          preview.className = 'le-part-preview';
          preview.src = `/assets/layout-previews/${encodeURIComponent(partPreview)}.png`;
          preview.alt = '';
          preview.draggable = false;
          partEl.appendChild(preview);
        }
        box.appendChild(partEl);
      }
      const label = document.createElement('span');
      label.className = 'le-box-label le-group-label';
      label.textContent = stageLabel;
      box.appendChild(label);
      attachGroupDrag(box, group, bounds);
      stage.appendChild(box);
    }
    if (!count) {
      const empty = document.createElement('div');
      empty.className = 'le-stage-empty';
      empty.textContent = 'Отметьте окна в списке слева или найдите нужное по имени.';
      stage.appendChild(empty);
    }
    requestAnimationFrame(fitStage);
    if (viewMode === 'overview') renderOverview();
  }

  function previewFigure(key, overlayKeys = []) {
    const title = titleOf(key);
    const pkey = previewKeyFor(key);
    if (WINDOW_PREVIEWS.has(pkey)) {
      const overlays = overlayKeys.filter(k => WINDOW_PREVIEWS.has(previewKeyFor(k)));
      if (!overlays.length) {
        return `<figure class="le-ov-figure"><img src="/assets/layout-previews/${encodeURIComponent(pkey)}.png" alt="" /><figcaption>${escapeHtml(
          title
        )} <span>(${escapeHtml(key)})</span></figcaption></figure>`;
      }
      const baseInfo = sizeOf(key);
      const overlayHtml = overlays
        .map(k => {
          const ovInfo = sizeOf(k);
          const widthStyle = baseInfo && ovInfo ? ` style="width:${((ovInfo.w / baseInfo.w) * 100).toFixed(2)}%"` : '';
          return `<img class="le-ov-overlay" src="/assets/layout-previews/${encodeURIComponent(
            previewKeyFor(k)
          )}.png" alt="" title="${escapeHtml(titleOf(k))}"${widthStyle} />`;
        })
        .join('');
      const keysLabel = [key, ...overlays].map(escapeHtml).join(' · ');
      return `<figure class="le-ov-figure le-ov-figure-overlay"><div class="le-ov-shot"><img src="/assets/layout-previews/${encodeURIComponent(
        pkey
      )}.png" alt="" />${overlayHtml}</div><figcaption>${escapeHtml(title)} <span>(${keysLabel})</span></figcaption></figure>`;
    }
    return `<div class="le-ov-placeholder">${escapeHtml(title)}<small>${escapeHtml(key)} · превью нет</small></div>`;
  }

  function renderOverview() {
    if (!overviewEl) return;
    if (!loaded) {
      overviewEl.innerHTML = '<p class="le-list-empty muted">Файл раскладки не загружен.</p>';
      return;
    }
    const cards = [];
    for (const item of visible) {
      const group = UI_GROUPS.find(g => g.id === item);
      if (group) {
        const orient = group.orientations ? groupOrientation(group, orientOf(group)) : null;
        const scoreVariant = groupVariant(group);
        const shape = group.id === 'group:minimap' ? MAP_SHAPES[mapShape] : null;
        const styleItem = groupStyleItem(group);
        const overlays = groupOverlayKeys(group);
        const keys = groupActiveVisualKeys(group);
        const previewKeys = (
          group.variants ? [...new Set(Object.values(group.variants).flatMap(v => v.visualKeys || v.keys))] : keys
        ).filter(k => !overlays.includes(k));
        const withPreview = previewKeys.filter(k => WINDOW_PREVIEWS.has(previewKeyFor(k)));
        const shown = withPreview.length ? withPreview : previewKeys.slice(0, 4);
        const extra = previewKeys.length - shown.length;
        const bounds = groupBounds(group);
        const coord = bounds ? `x=${bounds.minX.toFixed(2)}% y=${bounds.minY.toFixed(2)}%` : '';
        const variant = orient
          ? orient.label
          : scoreVariant
            ? scoreVariant.label
            : shape
              ? shape.label
              : styleItem
                ? styleItem.label
                : '';
        const countLabel = overlays.length
          ? `${previewKeys.length} окно + кнопка «свернуть»`
          : group.styles
            ? '1 иконка'
            : `${keys.length} окон`;
        const meta = `${group.id} · ${countLabel}${variant ? ` · ${variant}` : ''}${coord ? ` · ${coord}` : ''}`;
        const controls =
          group.id === 'group:minimap'
            ? `<div class="le-ov-controls">${mapShapeControls()}</div>`
            : group.styles
              ? `<div class="le-ov-controls">${castStyleControls()}</div>`
              : group.variants
                ? `<div class="le-ov-controls">${arenaScoreControls()}</div>`
                : '';
        cards.push(`<article class="le-ov-card le-ov-card-group" data-name="${escapeHtml(group.id)}">
          <div class="le-ov-head">${escapeHtml(group.label)}</div>
          <div class="le-ov-meta">${escapeHtml(meta)}</div>
          ${controls}
          <div class="le-ov-body">${shown.map((key, i) => previewFigure(key, i === 0 ? overlays : [])).join('')}${
            extra > 0 ? `<div class="le-ov-placeholder">+ ещё ${extra} окон в блоке</div>` : ''
          }</div>
        </article>`);
        continue;
      }
      const entry = entries.get(item);
      if (!entry && !WINDOW_PREVIEWS.has(item)) continue;
      const info = sizeOf(item);
      const sizeText = info ? `${info.w}×${info.h}` : 'размер ?';
      const coord = entry ? `x=${entry.x.toFixed(2)}% · y=${entry.y.toFixed(2)}%` : 'нет в .ini (будет добавлено)';
      const title = titleOf(item);
      cards.push(`<article class="le-ov-card" data-name="${escapeHtml(item)}">
        <div class="le-ov-head">${escapeHtml(title)}</div>
        <div class="le-ov-meta">${escapeHtml(item)} · ${sizeText} · ${coord}</div>
        <div class="le-ov-body">${previewFigure(item)}</div>
      </article>`);
    }
    overviewEl.innerHTML = cards.length
      ? cards.join('')
      : '<p class="le-list-empty muted">Отметьте окна в списке слева — здесь появятся их карточки.</p>';
  }

  function applyViewMode() {
    const overview = viewMode === 'overview';
    if (stageWrap) stageWrap.hidden = overview;
    if (overviewEl) overviewEl.hidden = !overview;
    if (viewToggleBtn) {
      viewToggleBtn.classList.toggle('primary', overview);
      viewToggleBtn.classList.toggle('ghost', !overview);
      viewToggleBtn.textContent = overview ? '🗺 Раскладка' : '👁 Обзор окон';
    }
    if (overview) {
      renderOverview();
    } else {
      requestAnimationFrame(fitStage);
    }
  }

  function attachGroupDrag(box, group, bounds) {
    box.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      selectedName = null;
      selectedGroup = group.id;
      for (const el of stage.querySelectorAll('.le-box.selected')) el.classList.remove('selected');
      box.classList.add('selected', 'dragging');
      box.setPointerCapture?.(e.pointerId);
      renderStatus();
      const stageRect = stage.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const refW = loaded?.refWidth || 1920;
      const refH = loaded?.refHeight || 1080;
      const members = groupMoveKeys(group)
        .map(k => entries.get(k))
        .filter(Boolean)
        .map(entry => ({ entry, baseX: entry.x, baseY: entry.y }));
      if (!members.length) return;
      let minX = bounds.minX;
      let maxX = bounds.maxX;
      let minY = bounds.minY;
      let maxY = bounds.maxY;
      for (const key of group.linkedKeys || []) {
        const entry = entries.get(key);
        if (!entry) continue;
        const info = sizeOf(key) || { w: 140, h: 40, box: null };
        const rect = info.box || { x: 0, y: 0, w: info.w, h: info.h };
        const xPct = entry.x + (rect.x / refW) * 100;
        const yPct = entry.y + (rect.y / refH) * 100;
        minX = Math.min(minX, xPct);
        maxX = Math.max(maxX, xPct + (rect.w / refW) * 100);
        minY = Math.min(minY, yPct);
        maxY = Math.max(maxY, yPct + (rect.h / refH) * 100);
      }
      const move = ev => {
        const rawDx = ((ev.clientX - startX) / Math.max(1, stageRect.width)) * 100;
        const rawDy = ((ev.clientY - startY) / Math.max(1, stageRect.height)) * 100;
        const dx = Math.min(100 - maxX, Math.max(-minX, rawDx));
        const dy = Math.min(100 - maxY, Math.max(-minY, rawDy));
        for (const m of members) {
          m.entry.x = roundCoord(m.baseX + dx);
          m.entry.y = roundCoord(m.baseY + dy);
        }
        box.style.left = `${bounds.minX + dx}%`;
        box.style.top = `${bounds.minY + dy}%`;
        for (const key of group.linkedKeys || []) {
          const entry = entries.get(key);
          const linkedEl = /** @type {HTMLElement | null} */ (stage.querySelector(`.le-box[data-name="${key}"]`));
          if (!entry || !linkedEl) continue;
          const info = sizeOf(key) || { w: 140, h: 40, box: null };
          const rect = info.box || { x: 0, y: 0, w: info.w, h: info.h };
          linkedEl.style.left = `${entry.x + (rect.x / refW) * 100}%`;
          linkedEl.style.top = `${entry.y + (rect.y / refH) * 100}%`;
        }
        renderStatus();
        updateDirty();
      };
      const up = ev => {
        box.classList.remove('dragging');
        box.releasePointerCapture?.(ev.pointerId);
        box.removeEventListener('pointermove', move);
        box.removeEventListener('pointerup', up);
        box.removeEventListener('pointercancel', up);
        renderStage();
        updateDirty();
      };
      box.addEventListener('pointermove', move);
      box.addEventListener('pointerup', up);
      box.addEventListener('pointercancel', up);
    });
  }

  function attachBagDrag(box, name) {
    box.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const entry = entries.get(name);
      if (!entry || !loaded) return;
      const group = inventoryGroup();
      const bounds = group ? groupBounds(group) : null;
      if (!group || !bounds) return;
      const refW = loaded.refWidth || 1920;
      const refH = loaded.refHeight || 1080;
      const bagInfo = sizeOf(name) || { w: 140, h: 40, box: null };
      const bagRect = bagInfo.box || { x: 0, y: 0, w: bagInfo.w, h: bagInfo.h };
      const bagOffX = (bagRect.x / refW) * 100;
      const bagOffY = (bagRect.y / refH) * 100;
      let minX = Math.min(bounds.minX, entry.x + bagOffX);
      let maxX = Math.max(bounds.maxX, entry.x + bagOffX + (bagRect.w / refW) * 100);
      let minY = Math.min(bounds.minY, entry.y + bagOffY);
      let maxY = Math.max(bounds.maxY, entry.y + bagOffY + (bagRect.h / refH) * 100);
      const members = groupMoveKeys(group)
        .map(k => entries.get(k))
        .filter(Boolean)
        .map(en => ({ entry: en, baseX: en.x, baseY: en.y }));
      e.preventDefault();
      selectedName = name;
      selectedGroup = null;
      for (const el of stage.querySelectorAll('.le-box.selected')) el.classList.remove('selected');
      box.classList.add('selected', 'dragging');
      box.setPointerCapture?.(e.pointerId);
      renderStatus();
      const stageRect = stage.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const move = ev => {
        const rawDx = ((ev.clientX - startX) / Math.max(1, stageRect.width)) * 100;
        const rawDy = ((ev.clientY - startY) / Math.max(1, stageRect.height)) * 100;
        const dx = Math.min(100 - maxX, Math.max(-minX, rawDx));
        const dy = Math.min(100 - maxY, Math.max(-minY, rawDy));
        for (const m of members) {
          m.entry.x = roundCoord(m.baseX + dx);
          m.entry.y = roundCoord(m.baseY + dy);
        }
        box.style.left = `${entry.x + bagOffX}%`;
        box.style.top = `${entry.y + bagOffY}%`;
        const mainBox = /** @type {HTMLElement | null} */ (stage.querySelector(`.le-box[data-group="${group.id}"]`));
        if (mainBox) {
          mainBox.style.left = `${bounds.minX + dx}%`;
          mainBox.style.top = `${bounds.minY + dy}%`;
        }
        renderStatus();
        updateDirty();
      };
      const up = ev => {
        box.classList.remove('dragging');
        box.releasePointerCapture?.(ev.pointerId);
        box.removeEventListener('pointermove', move);
        box.removeEventListener('pointerup', up);
        box.removeEventListener('pointercancel', up);
        renderStage();
        updateDirty();
      };
      box.addEventListener('pointermove', move);
      box.addEventListener('pointerup', up);
      box.addEventListener('pointercancel', up);
    });
  }

  function attachDrag(box, name) {
    box.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const entry = entries.get(name);
      if (!entry) return;
      const info = sizeOf(name) || { w: 140, h: 40, box: null };
      const rect = info.box || { x: 0, y: 0, w: info.w, h: info.h };
      const refW = loaded?.refWidth || 1920;
      const refH = loaded?.refHeight || 1080;
      const offX = (rect.x / refW) * 100;
      const offY = (rect.y / refH) * 100;
      e.preventDefault();
      selectedName = name;
      selectedGroup = null;
      for (const el of stage.querySelectorAll('.le-box.selected')) el.classList.remove('selected');
      box.classList.add('selected', 'dragging');
      box.setPointerCapture?.(e.pointerId);
      renderStatus();
      const stageRect = stage.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const baseX = entry.x;
      const baseY = entry.y;
      const move = ev => {
        const dxPct = ((ev.clientX - startX) / Math.max(1, stageRect.width)) * 100;
        const dyPct = ((ev.clientY - startY) / Math.max(1, stageRect.height)) * 100;
        entry.x = roundCoord(baseX + dxPct);
        entry.y = roundCoord(baseY + dyPct);
        box.style.left = `${entry.x + offX}%`;
        box.style.top = `${displayTopPct(name, entry.y, refH) + offY}%`;
        renderStatus();
        updateDirty();
      };
      const up = ev => {
        box.classList.remove('dragging');
        box.releasePointerCapture?.(ev.pointerId);
        box.removeEventListener('pointermove', move);
        box.removeEventListener('pointerup', up);
        box.removeEventListener('pointercancel', up);
        renderStage();
        updateDirty();
      };
      box.addEventListener('pointermove', move);
      box.addEventListener('pointerup', up);
      box.addEventListener('pointercancel', up);
    });
  }

  function fitStage() {
    if (!stage || !stageWrap) return;
    if (!loaded) {
      renderStage();
      return;
    }
    const rect = stageWrap.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    const cs = getComputedStyle(stageWrap);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const fit = computeStageFit(
      Math.max(1, rect.width - padX),
      Math.max(1, rect.height - padY),
      loaded.refWidth,
      loaded.refHeight
    );
    stage.style.width = `${Math.floor(fit.width)}px`;
    stage.style.height = `${Math.floor(fit.height)}px`;
  }

  function renderStatus() {
    if (!statusEl) return;
    if (!loaded) {
      statusEl.textContent = '';
      return;
    }
    const refW = loaded.refWidth || 1920;
    const refH = loaded.refHeight || 1080;
    if (selectedGroup) {
      const group = UI_GROUPS.find(g => g.id === selectedGroup);
      const bounds = group ? groupBounds(group) : null;
      if (group && bounds) {
        const keys = groupMoveKeys(group).filter(k => entries.has(k));
        const orient = group.orientations ? groupOrientation(group, orientOf(group)) : null;
        const styleItem = groupStyleItem(group);
        const keysText = styleItem
          ? `стиль: ${styleItem.label} · полос в файле: ${keys.length}`
          : `окон в блоке: ${keys.length}`;
        statusEl.textContent = `${group.label}${orient ? ` · ${orient.label}` : ''} · ${keysText} · левый верх блока: x=${bounds.minX.toFixed(2)}% (${percentToPx(bounds.minX, refW).toFixed(0)} px), y=${bounds.minY.toFixed(2)}% (${percentToPx(bounds.minY, refH).toFixed(0)} px) · перетаскивайте блок целиком`;
      } else {
        statusEl.textContent = 'Блок не выбран.';
      }
      return;
    }
    if (selectedName && entries.has(selectedName)) {
      const e = entries.get(selectedName);
      const size = sizeOf(selectedName);
      const chatNote =
        selectedName === 'Win_Chat'
          ? ` · состояние чата: ${CHAT_STATES[chatState].label} (${CHAT_STATES[chatState].h} px), низ закреплён · в .ini y=${e.y.toFixed(3)}%`
          : '';
      statusEl.textContent = `${titleOf(selectedName)} (${selectedName}) · x=${e.x.toFixed(3)}% (${percentToPx(e.x, refW).toFixed(0)} px) · y=${displayTopPct(selectedName, e.y, refH).toFixed(3)}% (${percentToPx(displayTopPct(selectedName, e.y, refH), refH).toFixed(0)} px)${
        size ? ` · размер ${size.w}×${size.h}` : ' · размер неизвестен (служебный элемент)'
      }${chatNote}`;
    } else {
      statusEl.textContent = `Экран ${refW}×${refH} · видимых окон: ${[...visible].filter(n => entries.has(n)).length} · перетаскивайте окна мышью по фону.`;
    }
  }

  function setGroupOrientation(groupId, orient) {
    const group = UI_GROUPS.find(g => g.id === groupId);
    if (!group?.orientations || !group.orientations[orient]) return;
    if (orientOf(group) === orient) return;
    orientations = { ...orientations, [groupId]: orient };
    storeOrientations(orientations);
    renderList();
    renderStage();
    renderStatus();
  }

  function setChatState(next) {
    if (!Object.prototype.hasOwnProperty.call(CHAT_STATES, next) || chatState === next) return;
    chatState = next;
    storeChatState(chatState);
    renderList();
    renderStage();
    renderStatus();
  }

  function setMapShape(next) {
    if (!Object.prototype.hasOwnProperty.call(MAP_SHAPES, next) || mapShape === next) return;
    mapShape = next;
    storeMapShape(mapShape);
    renderList();
    renderStage();
    renderStatus();
  }

  function setCastStyle(next) {
    if (!Object.prototype.hasOwnProperty.call(CAST_STYLES, next) || castStyle === next) return;
    castStyle = next;
    storeCastStyle(castStyle);
    // Все три полосы относятся к одному месту: при смене стиля выравниваем их по общей точке.
    const group = UI_GROUPS.find(g => g.id === 'group:cast');
    if (group) {
      const anchor = group.keys.map(key => entries.get(key)).find(Boolean);
      if (anchor) {
        for (const key of group.keys) {
          const entry = entries.get(key);
          if (!entry) continue;
          entry.x = anchor.x;
          entry.y = anchor.y;
        }
      }
    }
    renderList();
    renderStage();
    renderStatus();
    updateDirty();
  }

  function setArenaScoreView(next) {
    if (!Object.prototype.hasOwnProperty.call(ARENA_SCORE_VIEWS, next) || arenaScoreView === next) return;
    const group = UI_GROUPS.find(g => g.id === 'group:arena-score');
    const anchor = group
      ? groupActiveKeys(group)
          .map(key => entries.get(key))
          .find(Boolean)
      : null;
    arenaScoreView = next;
    // Раскрытая таблица остаётся на том же месте, где была свёрнутая панель.
    if (group && anchor) {
      for (const key of group.keys) {
        const entry = entries.get(key);
        if (!entry) continue;
        entry.x = anchor.x;
        entry.y = anchor.y;
      }
    }
    storeArenaScoreView(arenaScoreView);
    renderList();
    renderStage();
    renderStatus();
    updateDirty();
  }

  function mapShapeControls() {
    return `<div class="le-map-shapes" role="group" aria-label="Форма мини-карты">${Object.entries(MAP_SHAPES)
      .map(
        ([id, item]) =>
          `<button type="button" class="le-choice-btn${mapShape === id ? ' active' : ''}" data-le-map-shape="${escapeHtml(
            id
          )}" aria-pressed="${mapShape === id ? 'true' : 'false'}">${escapeHtml(item.label)}</button>`
      )
      .join('')}</div>`;
  }

  function castStyleControls() {
    const active = Object.prototype.hasOwnProperty.call(CAST_STYLES, castStyle) ? castStyle : 'cast';
    return `<div class="le-map-shapes le-cast-styles" role="group" aria-label="Стиль полосы каста / применения">${Object.entries(
      CAST_STYLES
    )
      .map(
        ([id, item]) =>
          `<button type="button" class="le-choice-btn${active === id ? ' active' : ''}" data-le-cast-style="${escapeHtml(
            id
          )}" aria-pressed="${active === id ? 'true' : 'false'}" title="${escapeHtml(
            item.title || item.label
          )}">${escapeHtml(item.label)}</button>`
      )
      .join('')}</div>`;
  }

  function arenaScoreControls() {
    return `<div class="le-map-shapes le-arena-views" role="group" aria-label="Состояние блока счёта арены">${Object.entries(
      ARENA_SCORE_VIEWS
    )
      .map(
        ([id, item]) =>
          `<button type="button" class="le-choice-btn${arenaScoreView === id ? ' active' : ''}" data-le-arena-view="${escapeHtml(
            id
          )}" aria-pressed="${arenaScoreView === id ? 'true' : 'false'}" title="${escapeHtml(
            item.label
          )}">${escapeHtml(item.label)}</button>`
      )
      .join('')}</div>`;
  }

  function alignControls(group) {
    if (!group.align) return '';
    const orient = orientOf(group);
    const spec = group.align[orient];
    if (!spec) return '';
    return `<div class="le-align"><button type="button" class="le-choice-btn" data-le-align-group="${escapeHtml(
      group.id
    )}" title="${escapeHtml(spec.title || '')}">${escapeHtml(spec.label)}</button></div>`;
  }

  /** Прижать блок к краю экрана: горизонтальную панель — вправо, вертикальную — вниз. */
  function alignGroupToEdge(groupId) {
    const group = UI_GROUPS.find(g => g.id === groupId);
    if (!group?.align || !loaded) return;
    const spec = group.align[orientOf(group)];
    if (!spec) return;
    const bounds = groupBounds(group);
    if (!bounds) return;
    let dx = 0;
    let dy = 0;
    if (spec.edge === 'right') {
      dx = 100 - bounds.maxX;
      if (bounds.minX + dx < 0) dx = -bounds.minX;
    } else if (spec.edge === 'bottom') {
      dy = 100 - bounds.maxY;
      if (bounds.minY + dy < 0) dy = -bounds.minY;
    }
    if (Math.abs(dx) < 1e-7 && Math.abs(dy) < 1e-7) {
      toast('Блок уже прижат к краю.', 'info');
      return;
    }
    for (const key of groupMoveKeys(group)) {
      const entry = entries.get(key);
      if (!entry) continue;
      entry.x = roundCoord(entry.x + dx);
      entry.y = roundCoord(entry.y + dy);
    }
    renderStage();
    renderStatus();
    updateDirty();
    toast(spec.edge === 'right' ? 'Блок прижат к правому краю.' : 'Блок прижат к низу.', 'success');
  }

  function orientationControls(group) {
    const current = orientOf(group);
    return `<div class="le-orient" role="group" aria-label="Ориентация блока ${escapeHtml(group.label)}">${Object.entries(
      group.orientations
    )
      .map(
        ([id, o]) =>
          `<button type="button" class="le-choice-btn${current === id ? ' active' : ''}" data-le-orient-group="${escapeHtml(
            group.id
          )}" data-le-orient="${id}" title="${escapeHtml(o.label)}">${id === 'H' ? 'Гор.' : 'Верт.'}</button>`
      )
      .join('')}</div>`;
  }

  function chatStateControls() {
    return `<div class="le-chat-states" role="group" aria-label="Состояние чата">${Object.entries(CHAT_STATES)
      .map(
        ([id, st]) =>
          `<button type="button" class="le-choice-btn${chatState === id ? ' active' : ''}" data-le-chat-state="${id}" title="${escapeHtml(
            st.label
          )} · высота ${st.h} px">${escapeHtml(st.label)}</button>`
      )
      .join('')}</div>`;
  }

  function renderListTabs() {
    if (!listTabs) return;
    const labels = {
      core: 'Основные',
      all: `Все окна (${catalogNames().length})`,
      service: `Служебные .ini (${serviceNames().length})`
    };
    for (const btn of listTabs.querySelectorAll('[data-list-tab]')) {
      const tab = btn.getAttribute('data-list-tab') || '';
      btn.classList.toggle('active', tab === listTab);
      btn.textContent = labels[tab] || tab;
    }
  }

  function renderList() {
    if (!listEl) return;
    renderListTabs();
    const query = (searchInput?.value || '').trim().toLowerCase();
    let names = [];
    if (listTab === 'core') {
      const seen = new Set();
      const addName = n => {
        if (seen.has(n) || GROUP_KEYS.has(n)) return;
        const group = UI_GROUPS.find(g => g.id === n);
        if (group) {
          if (
            group.keys.some(k => Object.prototype.hasOwnProperty.call(sizes, k) || originals.has(k) || entries.has(k))
          ) {
            seen.add(n);
            names.push(n);
          }
          return;
        }
        if (Object.prototype.hasOwnProperty.call(sizes, n) || originals.has(n) || entries.has(n)) {
          seen.add(n);
          names.push(n);
        }
      };
      for (const n of DEFAULT_VISIBLE) addName(n);
      for (const group of UI_GROUPS) addName(group.id);
      for (const n of Object.keys(WINDOW_LABELS)) addName(n);
    } else if (listTab === 'all') {
      names = catalogNames().sort((a, b) => titleOf(a).localeCompare(titleOf(b), 'ru') || a.localeCompare(b));
    } else {
      names = serviceNames();
    }
    const labelForList = n => {
      const group = UI_GROUPS.find(g => g.id === n);
      return group ? group.label : titleOf(n);
    };
    if (query) {
      names = names.filter(n => {
        const title = labelForList(n).toLowerCase();
        const file = String(sizes[n]?.file || '').toLowerCase();
        const group = UI_GROUPS.find(g => g.id === n);
        const members = group ? group.keys.join(' ').toLowerCase() : '';
        return (
          n.toLowerCase().includes(query) || title.includes(query) || file.includes(query) || members.includes(query)
        );
      });
    }
    const total = names.length;
    const shown = names.slice(0, listLimit);
    listedControls = shown.map(n => {
      const group = UI_GROUPS.find(g => g.id === n);
      return group ? group.id : groupOf(n)?.id || n;
    });
    if (checkAllBtn) checkAllBtn.disabled = !listedControls.length;
    if (uncheckAllBtn) uncheckAllBtn.disabled = !listedControls.length;
    if (listInfo) {
      if (!loaded) listInfo.textContent = 'Файл не загружен.';
      else if (listTab === 'core') {
        listInfo.textContent =
          'Основные окна и составные блоки (группа, инвентарь, панели умений, питомец, уведомления «!», мини-карта в правом верхнем углу — одна иконка, кнопка «свернуть» поверх её правого верхнего угла, каст/применение способности — одна полоса на выбор стиля, нижняя панель, настройки, цель, задания, окно смерти, амулет, джинн). У блоков с гор./верт. вариантом переключайте ориентацию кнопками «Гор.» / «Верт.», у мини-карты — форму «Квадратная / Круглая», у полосы каста — стиль «Подготовка / Накопление / Применение». Размеры окон не меняются; у чата 3 состояния: маленький / средний / большой.';
      } else if (listTab === 'all') {
        listInfo.textContent = `Окон в каталоге интерфейса: ${catalogNames().length}. Показано ${shown.length} из ${total}. Окна с пометкой «нет в .ini» можно добавить — ключи допишутся при сохранении.`;
      } else {
        listInfo.textContent = `Служебных/старых ключей .ini: ${total}. Внутренние элементы и устаревшие окна — обычно их двигать не нужно.`;
      }
    }
    if (!shown.length) {
      listedControls = [];
      if (checkAllBtn) checkAllBtn.disabled = true;
      if (uncheckAllBtn) uncheckAllBtn.disabled = true;
      listEl.innerHTML = `<p class="le-list-empty muted">${query ? 'Ничего не найдено.' : 'Нет окон.'}</p>`;
      return;
    }
    const rows = shown
      .map(n => {
        const group = UI_GROUPS.find(g => g.id === n);
        if (group) {
          const checked = visible.has(group.id);
          const overlaySet = groupOverlayKeys(group);
          const nKeys = group.keys.filter(
            k => Object.prototype.hasOwnProperty.call(sizes, k) || originals.has(k) || entries.has(k)
          ).length;
          const overlayCount = overlaySet.filter(k => group.keys.includes(k)).length;
          const styleCount = group.styles ? Object.keys(group.styles).length : 0;
          const countBadge = overlayCount
            ? `${Math.max(0, nKeys - overlayCount)} окно + «свернуть»`
            : styleCount
              ? `1 иконка · ${styleCount} стиля`
              : `${nKeys} окон`;
          return `<div class="le-row le-row-group${checked ? ' on' : ''}" data-name="${escapeHtml(group.id)}">
            <label class="le-row-label-wrap">
              <input type="checkbox" data-le-toggle="${escapeHtml(group.id)}" ${checked ? 'checked' : ''} />
              <span class="le-row-main">
                <span class="le-row-name">${escapeHtml(group.label)}<span class="le-row-badge">${escapeHtml(countBadge)}</span>${
                  group.orientations ? '<span class="le-row-badge">гор./верт.</span>' : ''
                }</span>
                <span class="le-row-key">${escapeHtml(group.id)} · двигается одним блоком</span>
              </span>
            </label>
            ${
              group.orientations
                ? `${orientationControls(group)}${alignControls(group)}`
                : group.id === 'group:minimap'
                  ? mapShapeControls()
                  : group.styles
                    ? castStyleControls()
                    : group.variants
                      ? arenaScoreControls()
                      : ''
            }
          </div>`;
        }
        const owner = groupOf(n);
        const control = owner ? owner.id : n;
        const info = sizeOf(n);
        const checked = visible.has(control);
        const absent = !originals.has(n);
        const badge =
          (absent
            ? `<span class="le-row-badge${entries.has(n) ? ' add' : ''}">${entries.has(n) ? 'будет добавлено' : 'нет в .ini'}</span>`
            : '') +
          (owner ? '<span class="le-row-badge">в блоке</span>' : '') +
          (n === 'Win_Bag' ? '<span class="le-row-badge">с инвентарём</span>' : '') +
          (n === 'Win_QuickAction' ? '<span class="le-row-badge">ПКМ по иконке цели</span>' : '');
        const sizeText = info ? `${info.w}×${info.h}` : 'размер ?';
        if (n === 'Win_Chat') {
          return `<div class="le-row le-row-chat${checked ? ' on' : ''}" data-name="${escapeHtml(n)}">
            <label class="le-row-label-wrap">
              <input type="checkbox" data-le-toggle="${escapeHtml(control)}" ${checked ? 'checked' : ''} />
              <span class="le-row-main">
                <span class="le-row-name">${escapeHtml(titleOf(n))}${badge}</span>
                <span class="le-row-key">${escapeHtml(n)} · ${sizeText} · состояний: ${Object.keys(CHAT_STATES).length}</span>
              </span>
            </label>
            ${chatStateControls()}
          </div>`;
        }
        return `<label class="le-row${checked ? ' on' : ''}" data-name="${escapeHtml(n)}">
          <input type="checkbox" data-le-toggle="${escapeHtml(control)}" ${checked ? 'checked' : ''} />
          <span class="le-row-main">
            <span class="le-row-name">${escapeHtml(titleOf(n))}${badge}</span>
            <span class="le-row-key">${escapeHtml(n)} · ${sizeText}</span>
          </span>
        </label>`;
      })
      .join('');
    const more =
      total > shown.length
        ? `<button type="button" class="btn ghost small le-more" data-le-more>Показать ещё ${Math.min(160, total - shown.length)}</button>`
        : '';
    listEl.innerHTML = rows + more;
  }

  /** Отметить/снять все окна, показанные в текущем списке (с учётом вкладки и поиска). */
  function setListedChecked(checked) {
    const controls = [...new Set(listedControls)];
    if (!controls.length) return;
    for (const control of controls) {
      const group = UI_GROUPS.find(g => g.id === control);
      if (group) {
        if (checked) {
          visible.add(group.id);
          seedGroupEntries(group);
        } else {
          visible.delete(group.id);
          for (const key of group.keys) {
            if (entries.has(key) && !originals.has(key)) entries.delete(key);
          }
          if (selectedGroup === group.id) selectedGroup = null;
        }
        continue;
      }
      if (checked) {
        visible.add(control);
        ensureEntry(control);
      } else {
        visible.delete(control);
        const entry = entries.get(control);
        if (entry && !originals.has(control)) {
          entries.delete(control);
          if (selectedName === control) selectedName = null;
        }
      }
    }
    if (!checked && selectedName && !visible.has(selectedName)) selectedName = null;
    storeVisible(visible);
    renderList();
    renderStage();
    renderStatus();
    updateDirty();
  }

  function renderModeButtons() {
    modeAllBtn?.classList.toggle('primary', mode === 'all');
    modeAllBtn?.classList.toggle('ghost', mode !== 'all');
    modeFolderBtn?.classList.toggle('primary', mode === 'folder');
    modeFolderBtn?.classList.toggle('ghost', mode !== 'folder');
    modeSingleBtn?.classList.toggle('primary', mode === 'single');
    modeSingleBtn?.classList.toggle('ghost', mode !== 'single');
  }

  function renderTargetbar() {
    if (!targetbar) return;
    const { dir, template } = layoutPaths();
    if (mode === 'all') {
      targetbar.innerHTML = `
        <div class="le-target-row">
          <span class="le-target-label">Файл-образец:</span>
          <span class="le-target-name" title="${escapeHtml(template || '')}">${escapeHtml(template ? baseName(template) : 'не выбран')}</span>
          <button type="button" class="btn secondary small" id="le-pick-template">Выбрать файл-образец…</button>
          <label class="le-check" title="После сохранения скопировать шаблон поверх всех остальных .ini и поставить «только для чтения»">
            <input type="checkbox" id="le-apply-all" ${applyAll ? 'checked' : ''} /> Применить ко всем .ini
          </label>
        </div>
        <div class="le-target-note muted">Редактируется шаблон; при применении он копируется на остальные .ini в папке Layout и защищается от перезаписи игрой. Изменения подхватятся при следующем входе в игру (перезаходе персонажа).</div>`;
    } else if (mode === 'folder') {
      const opts = targets
        .map(t => {
          const ro = t.readOnly ? ' · только для чтения' : '';
          return `<option value="${escapeHtml(t.name)}" ${t.name === targetName ? 'selected' : ''}>${escapeHtml(
            t.name
          )}${ro}</option>`;
        })
        .join('');
      targetbar.innerHTML = `
        <div class="le-target-row">
          <span class="le-target-label">Файл-основа:</span>
          <select class="input le-target-select" id="le-folder-source" ${targets.length ? '' : 'disabled'}>
            ${opts || '<option value="">В папке нет .ini</option>'}
          </select>
          <label class="le-check" title="После сохранения поставить «только для чтения» на все .ini в папке">
            <input type="checkbox" id="le-protect-folder" ${folderProtect ? 'checked' : ''} /> Защитить все файлы («только для чтения»)
          </label>
        </div>
        <div class="le-target-note muted">Изменения сохраняются во все <code>.ini</code> папки Layout (файлов: ${
          targets.length
        }), остальные ключи каждого файла сохраняются. Прежние версии — в резервной копии «Документы\\Твиноферма\\layout_backups». ${
          dir ? `Папка: ${escapeHtml(dir)}` : 'Папка не выбрана.'
        }</div>`;
      const sel = /** @type {HTMLSelectElement | null} */ (targetbar.querySelector('#le-folder-source'));
      sel?.addEventListener('change', async () => {
        if (!(await confirmDiscardIfDirty())) {
          if (sel) sel.value = targetName;
          return;
        }
        targetName = sel?.value || '';
        await loadCurrent();
      });
      const prot = /** @type {HTMLInputElement | null} */ (targetbar.querySelector('#le-protect-folder'));
      prot?.addEventListener('change', () => {
        folderProtect = !!prot.checked;
      });
      return;
    } else {
      const opts = targets
        .map(t => {
          const name = t.name;
          const ro = t.readOnly ? ' · только для чтения' : '';
          return `<option value="${escapeHtml(name)}" ${name === targetName ? 'selected' : ''}>${escapeHtml(name)}${ro}</option>`;
        })
        .join('');
      targetbar.innerHTML = `
        <div class="le-target-row">
          <span class="le-target-label">Файл персонажа:</span>
          <select class="input le-target-select" id="le-single-target" ${targets.length ? '' : 'disabled'}>
            ${opts || '<option value="">В папке нет .ini</option>'}
          </select>
          <label class="le-check" title="После сохранения поставить на этот файл «только для чтения», чтобы игра не перезаписала его при выходе">
            <input type="checkbox" id="le-protect-single" ${protectSingle ? 'checked' : ''} /> Защитить от перезаписи игрой («только для чтения»)
          </label>
        </div>
        <div class="le-target-note muted">Меняется только выбранный .ini; остальные файлы не трогаются. Изменения подхватятся при следующем входе в игру (перезаходе персонажа). Папка: ${escapeHtml(dir || 'не выбрана')}</div>`;
      const sel = /** @type {HTMLSelectElement | null} */ (targetbar.querySelector('#le-single-target'));
      sel?.addEventListener('change', async () => {
        if (!(await confirmDiscardIfDirty())) {
          if (sel) sel.value = targetName;
          return;
        }
        targetName = sel?.value || '';
        await loadCurrent();
      });
      const prot = /** @type {HTMLInputElement | null} */ (targetbar.querySelector('#le-protect-single'));
      prot?.addEventListener('change', () => {
        protectSingle = !!prot.checked;
      });
    }
    const pickBtn = targetbar.querySelector('#le-pick-template');
    pickBtn?.addEventListener('click', pickTemplate);
    const applyCheck = /** @type {HTMLInputElement | null} */ (targetbar.querySelector('#le-apply-all'));
    applyCheck?.addEventListener('change', () => {
      applyAll = !!applyCheck.checked;
      renderFoot();
    });
  }

  async function pickTemplate() {
    const { dir } = layoutPaths();
    try {
      const picked = await invoke('layout_pick_file', { initial: dir || null });
      if (!picked) return;
      if (!state.settings.launcher) state.settings.launcher = {};
      state.settings.launcher.layoutTemplate = picked;
      const input = document.getElementById('layout-template');
      if (input instanceof HTMLInputElement) input.value = picked;
      await persist();
      onChange();
      renderTargetbar();
      await loadCurrent();
    } catch (e) {
      toast(String(e?.message || e), 'error');
    }
  }

  async function refreshTargets() {
    const { dir } = layoutPaths();
    if (!dir) {
      targets = [];
      targetName = '';
      return;
    }
    try {
      const report = await invoke('layout_scan', { dir, template: null });
      targets = Array.isArray(report?.targets) ? report.targets : [];
      if (!targets.some(t => t.name === targetName)) targetName = targets[0]?.name || '';
    } catch (e) {
      targets = [];
      targetName = '';
      toast(String(e?.message || e), 'error');
    }
  }

  function currentPath() {
    const { dir, template } = layoutPaths();
    if (mode === 'all') return template || '';
    return targetName ? joinPath(dir, targetName) : '';
  }

  async function loadCurrent() {
    selectedName = null;
    selectedGroup = null;
    lastMessage = '';
    const path = currentPath();
    if (!path) {
      loaded = null;
      entries = new Map();
      originals = new Map();
      dirty = false;
      renderSub();
      renderStage();
      renderList();
      renderStatus();
      renderFoot();
      return;
    }
    try {
      const { systemSettings } = layoutPaths();
      const res = await invoke('layout_read', { path, systemSettings: systemSettings || null });
      loaded = res;
      const entriesAfterLoad = res.entries || [];
      entries = new Map(entriesAfterLoad.map(e => [e.name, { name: e.name, x: Number(e.x), y: Number(e.y) }]));
      originals = new Map(entriesAfterLoad.map(e => [e.name, { x: Number(e.x), y: Number(e.y) }]));
      seedInventoryVariants();
      seedVisibleEntries();
      seedVisibleGroups();
      dirty = normalizeStackGroups();
      renderSub();
      renderStage();
      renderList();
      renderStatus();
      renderFoot();
    } catch (e) {
      loaded = null;
      entries = new Map();
      originals = new Map();
      dirty = false;
      renderSub();
      renderStage();
      renderList();
      renderStatus();
      renderFoot();
      toast(String(e?.message || e), 'error');
    }
  }

  async function confirmDiscardIfDirty() {
    if (!dirty) return true;
    return ask({
      title: 'Несохранённые изменения',
      text: 'В раскладке есть несохранённые изменения. Продолжить без сохранения?',
      okText: 'Продолжить',
      cancelText: 'Отмена',
      danger: true
    });
  }

  async function setMode(next) {
    if (next === mode) return;
    if (!(await confirmDiscardIfDirty())) return;
    mode = next;
    renderModeButtons();
    if (mode !== 'all') await refreshTargets();
    renderTargetbar();
    await loadCurrent();
  }

  async function save() {
    if (!loaded || saveBusy) return;
    const changes = diffEntries(entries, originals);
    const { dir, template } = layoutPaths();
    if (mode === 'all') {
      if (!template) {
        toast('Сначала выберите файл-образец.', 'warning');
        return;
      }
      if (!changes.length && !applyAll) {
        toast('Изменений нет.', 'info');
        return;
      }
      const ok = await ask({
        title: applyAll ? 'Сохранить шаблон и применить?' : 'Сохранить шаблон?',
        text: applyAll
          ? `${changes.length ? `Изменения (${changes.length} окон) будут записаны в шаблон «${baseName(template)}», затем ` : ''}шаблон будет скопирован поверх остальных .ini в папке «${dir}». На файлы встанет «только для чтения», прежние версии сохранятся в резервной копии. systemsettings.ini не меняется.`
          : `${changes.length} окон будет записано в шаблон «${baseName(template)}». Остальные файлы .ini не изменятся.`,
        okText: applyAll ? 'Сохранить и применить' : 'Сохранить',
        danger: applyAll
      });
      if (!ok) return;
      saveBusy = true;
      renderFoot();
      try {
        let backup = '';
        if (changes.length) {
          const report = await invoke('layout_write', {
            path: template,
            changes,
            protect: false
          });
          backup = report?.backup ? ` Резервная копия шаблона: ${report.backup}` : '';
          commitChanges(changes);
        }
        let applied = '';
        if (applyAll) {
          const report = await invoke('layout_apply', { dir, template });
          const r = report?.replaced?.length || 0;
          const u = report?.unchanged?.length || 0;
          const f = report?.failed?.length || 0;
          applied = ` Применено: заменено ${r}, без изменений ${u}${f ? `, ошибок ${f}` : ''}.`;
          if (report?.backupDir) applied += ` Копия прежних файлов: ${report.backupDir}`;
        }
        lastMessage = `Сохранено: ${changes.length} окон.${backup}${applied}`;
        dirty = false;
        onChange();
        renderSub();
        renderList();
        renderStage();
        renderStatus();
        renderFoot();
        toast(applyAll ? 'Шаблон сохранён и применён.' : 'Шаблон сохранён.', 'success', 5000);
      } catch (e) {
        toast(String(e?.message || e), 'error');
      } finally {
        saveBusy = false;
        renderFoot();
      }
      return;
    }

    if (mode === 'folder') {
      if (!dir) {
        toast('Укажите папку Layout.', 'warning');
        return;
      }
      if (!targets.length) {
        toast('В папке Layout нет файлов .ini.', 'warning');
        return;
      }
      if (!changes.length) {
        toast('Изменений нет.', 'info');
        return;
      }
      const ok = await ask({
        title: 'Сохранить во все файлы папки?',
        text: `Изменения (${changes.length} окон) будут записаны в ${targets.length} файл(ов) .ini в папке «${dir}».${
          folderProtect ? ' На файлы встанет «только для чтения».' : ''
        } Остальные ключи каждого файла сохранятся. Прежние версии — в резервной копии.`,
        okText: `Сохранить в ${targets.length} файл(ов)`,
        danger: true
      });
      if (!ok) return;
      saveBusy = true;
      renderFoot();
      try {
        const applied = [];
        const failed = [];
        for (const t of targets) {
          try {
            const report = await invoke('layout_write', {
              path: joinPath(dir, t.name),
              changes,
              protect: folderProtect
            });
            applied.push({ name: t.name, changed: report?.changed ?? changes.length });
          } catch (err) {
            failed.push(`${t.name} — ${String(err?.message || err)}`);
          }
        }
        if (applied.length && !failed.length) {
          commitChanges(changes);
          dirty = false;
          if (loaded) loaded.readOnly = !!folderProtect;
        } else if (!failed.length && loaded) {
          loaded.readOnly = !!folderProtect;
        }
        lastMessage = `Сохранено в ${applied.length} из ${targets.length} файлов: ${changes.length} окон.${
          failed.length ? ` Ошибки: ${failed.slice(0, 3).join('; ')}` : ''
        }`;
        onChange();
        await refreshTargets();
        renderTargetbar();
        renderSub();
        renderList();
        renderStage();
        renderStatus();
        renderFoot();
        if (failed.length) toast(`Сохранено не во все файлы: ошибок ${failed.length}. ${failed[0]}`, 'warning', 6000);
        else toast(`Раскладка сохранена в ${applied.length} файл(ов).`, 'success', 5000);
      } catch (e) {
        toast(String(e?.message || e), 'error');
      } finally {
        saveBusy = false;
        renderFoot();
      }
      return;
    }

    const path = currentPath();
    if (!path) {
      toast('Выберите файл персонажа.', 'warning');
      return;
    }
    if (!changes.length) {
      toast('Изменений нет.', 'info');
      return;
    }
    const ok = await ask({
      title: 'Сохранить файл персонажа?',
      text: `Изменения (${changes.length} окон) будут записаны в «${targetName}».${
        protectSingle ? ' Файл будет защищён «только для чтения», чтобы игра не перезаписала его при выходе.' : ''
      } Прежняя версия сохранится в резервной копии. Остальные .ini не меняются.`,
      okText: 'Сохранить',
      danger: false
    });
    if (!ok) return;
    saveBusy = true;
    renderFoot();
    try {
      const report = await invoke('layout_write', {
        path,
        changes,
        protect: protectSingle
      });
      commitChanges(changes);
      if (loaded) loaded.readOnly = !!report?.read_only;
      lastMessage = `Сохранено в ${targetName}: ${report?.changed ?? changes.length} ключей.${
        report?.backup ? ` Резервная копия: ${report.backup}` : ''
      }`;
      dirty = false;
      onChange();
      await refreshTargets();
      renderTargetbar();
      renderSub();
      renderList();
      renderStage();
      renderStatus();
      renderFoot();
      toast('Файл раскладки сохранён.', 'success', 5000);
    } catch (e) {
      toast(String(e?.message || e), 'error');
    } finally {
      saveBusy = false;
      renderFoot();
    }
  }

  function resetChanges() {
    for (const [name, e] of [...entries]) {
      const orig = originals.get(name);
      if (!orig) {
        entries.delete(name);
        if (selectedName === name) selectedName = null;
      } else {
        e.x = orig.x;
        e.y = orig.y;
      }
    }
    selectedGroup = null;
    lastMessage = '';
    dirty = false;
    renderList();
    renderStage();
    renderStatus();
    renderFoot();
  }

  function cleanup() {
    resizeObserver?.disconnect();
    resizeObserver = null;
    document.removeEventListener('keydown', onKeydown);
    window.removeEventListener('resize', fitStage);
    releaseBgObjectUrl();
    bgUrl = '';
    unregister();
    overlay.remove();
  }

  async function requestClose() {
    if (saveBusy) return;
    if (!(await confirmDiscardIfDirty())) return;
    cleanup();
  }

  const onKeydown = e => {
    if (e.key === 'Escape' && isTopModal(overlay)) {
      e.preventDefault();
      requestClose();
    }
  };
  document.addEventListener('keydown', onKeydown);
  window.addEventListener('resize', fitStage);
  const unregister = registerModal(overlay, () => {
    cleanup();
  });
  if (typeof ResizeObserver !== 'undefined' && stageWrap) {
    resizeObserver = new ResizeObserver(() => fitStage());
    resizeObserver.observe(stageWrap);
  }

  // События элементов
  closeBtn?.addEventListener('click', requestClose);
  modeAllBtn?.addEventListener('click', () => setMode('all'));
  modeFolderBtn?.addEventListener('click', () => setMode('folder'));
  modeSingleBtn?.addEventListener('click', () => setMode('single'));
  saveBtn?.addEventListener('click', save);
  resetBtn?.addEventListener('click', resetChanges);
  gridCheck?.addEventListener('change', () => {
    showGrid = !!gridCheck.checked;
    renderStage();
  });
  cleanBoxesCheck?.addEventListener('change', () => {
    cleanBoxes = !!cleanBoxesCheck.checked;
    renderStage();
  });
  viewToggleBtn?.addEventListener('click', () => {
    viewMode = viewMode === 'overview' ? 'layout' : 'overview';
    applyViewMode();
  });
  bgBtn?.addEventListener('click', () => bgInput?.click());
  bgInput?.addEventListener('change', () => {
    const file = bgInput.files?.[0];
    if (!file) return;
    setBg(URL.createObjectURL(file), file.name);
    renderStage();
  });
  bgDefaultBtn?.addEventListener('click', () => {
    setBg(DEFAULT_BG_URL, DEFAULT_BG_NAME);
    renderStage();
  });
  bgClear?.addEventListener('click', () => {
    setBg('', '');
    renderStage();
  });
  listTabs?.addEventListener('click', e => {
    const btn = /** @type {HTMLElement | null} */ (e.target)?.closest?.('[data-list-tab]');
    if (!btn) return;
    listTab = btn.getAttribute('data-list-tab') || 'core';
    listLimit = 160;
    renderList();
  });
  searchInput?.addEventListener('input', () => {
    listLimit = 160;
    renderList();
  });
  listEl?.addEventListener('click', e => {
    const target = /** @type {HTMLElement | null} */ (e.target);
    const moreBtn = /** @type {HTMLElement | null} */ (target?.closest?.('[data-le-more]'));
    if (moreBtn) {
      listLimit += 160;
      renderList();
      return;
    }
    const orientBtn = /** @type {HTMLElement | null} */ (target?.closest?.('[data-le-orient]'));
    if (orientBtn) {
      e.preventDefault();
      e.stopPropagation();
      const groupId = orientBtn.getAttribute('data-le-orient-group') || '';
      const orient = orientBtn.getAttribute('data-le-orient') || '';
      if (groupId) setGroupOrientation(groupId, orient);
      return;
    }
    const chatBtn = /** @type {HTMLElement | null} */ (target?.closest?.('[data-le-chat-state]'));
    if (chatBtn) {
      e.preventDefault();
      e.stopPropagation();
      setChatState(chatBtn.getAttribute('data-le-chat-state') || '');
      return;
    }
    const alignBtn = /** @type {HTMLElement | null} */ (target?.closest?.('[data-le-align-group]'));
    if (alignBtn) {
      e.preventDefault();
      e.stopPropagation();
      alignGroupToEdge(alignBtn.getAttribute('data-le-align-group') || '');
      return;
    }
    const shapeBtn = /** @type {HTMLElement | null} */ (target?.closest?.('[data-le-map-shape]'));
    if (shapeBtn) {
      e.preventDefault();
      e.stopPropagation();
      setMapShape(shapeBtn.getAttribute('data-le-map-shape') || '');
      return;
    }
    const castStyleBtn = /** @type {HTMLElement | null} */ (target?.closest?.('[data-le-cast-style]'));
    if (castStyleBtn) {
      e.preventDefault();
      e.stopPropagation();
      setCastStyle(castStyleBtn.getAttribute('data-le-cast-style') || '');
      return;
    }
    const arenaViewBtn = /** @type {HTMLElement | null} */ (target?.closest?.('[data-le-arena-view]'));
    if (arenaViewBtn) {
      e.preventDefault();
      e.stopPropagation();
      setArenaScoreView(arenaViewBtn.getAttribute('data-le-arena-view') || '');
    }
  });
  overviewEl?.addEventListener('click', e => {
    const target = /** @type {HTMLElement | null} */ (e.target);
    const shapeBtn = /** @type {HTMLElement | null} */ (target?.closest?.('[data-le-map-shape]'));
    if (shapeBtn) {
      e.preventDefault();
      e.stopPropagation();
      setMapShape(shapeBtn.getAttribute('data-le-map-shape') || '');
      return;
    }
    const castStyleBtn = /** @type {HTMLElement | null} */ (target?.closest?.('[data-le-cast-style]'));
    if (castStyleBtn) {
      e.preventDefault();
      e.stopPropagation();
      setCastStyle(castStyleBtn.getAttribute('data-le-cast-style') || '');
      return;
    }
    const arenaViewBtn = /** @type {HTMLElement | null} */ (target?.closest?.('[data-le-arena-view]'));
    if (!arenaViewBtn) return;
    e.preventDefault();
    e.stopPropagation();
    setArenaScoreView(arenaViewBtn.getAttribute('data-le-arena-view') || '');
  });
  checkAllBtn?.addEventListener('click', () => setListedChecked(true));
  uncheckAllBtn?.addEventListener('click', () => setListedChecked(false));
  listEl?.addEventListener('change', e => {
    const input = /** @type {HTMLInputElement | null} */ (e.target);
    if (!input || !input.matches('[data-le-toggle]')) return;
    const control = input.getAttribute('data-le-toggle') || '';
    if (!control) return;
    const group = UI_GROUPS.find(g => g.id === control);
    if (group) {
      if (input.checked) {
        visible.add(group.id);
        seedGroupEntries(group);
        selectedGroup = group.id;
        selectedName = null;
      } else {
        visible.delete(group.id);
        for (const key of group.keys) {
          if (entries.has(key) && !originals.has(key)) entries.delete(key);
        }
        if (selectedGroup === group.id) selectedGroup = null;
      }
      storeVisible(visible);
      renderList();
      renderStage();
      renderStatus();
      updateDirty();
      return;
    }
    if (input.checked) {
      visible.add(control);
      ensureEntry(control);
      selectedName = control;
      selectedGroup = null;
    } else {
      visible.delete(control);
      const entry = entries.get(control);
      if (entry && !originals.has(control)) {
        entries.delete(control);
        if (selectedName === control) selectedName = null;
      }
    }
    storeVisible(visible);
    renderList();
    renderStage();
    renderStatus();
    updateDirty();
  });
  updateBgControls();
  renderModeButtons();
  if (mode === 'single') await refreshTargets();
  renderTargetbar();
  renderSub();
  renderStage();
  renderList();
  renderStatus();
  renderFoot();
  await loadCurrent();
  requestAnimationFrame(fitStage);

  return {
    overlay,
    close: requestClose,
    reload: loadCurrent
  };
}
