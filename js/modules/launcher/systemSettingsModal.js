// @ts-check
// js/modules/launcher/systemSettingsModal.js
// Отдельное окно настроек systemsettings.ini игры (Настройки → Layout игры).
// Меняет только выбранные поля, сохраняя остальные строки и переводы строк;
// перед записью Rust делает резервную копию в «Документы\Твиноферма\layout_backups».

import { toast, confirmModal } from '../../core/ui.js';
import { escapeHtml } from '../../core/utils.js';
import { openOverlay } from '../marathons/overlay.js';
import { layoutPaths } from './layoutSync.js';

async function tauriInvoke(cmd, args) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(cmd, args);
}

const SECTION_TITLES = {
  Video: 'Видео и экран',
  Audio: 'Звук',
  UI: 'Интерфейс',
  Optimize: 'Оптимизация (расширенно)'
};
const SECTION_ORDER = ['Video', 'Audio', 'UI', 'Optimize'];
const READ_ONLY_SECTIONS = new Set(['Info']);
const SECTION_PRIORITY = ['RenderWid', 'RenderHei', 'FullScreen', 'Level', 'TexDetail'];
/** Поля, которые в текущем клиенте не работают как пользовательские настройки. */
const HIDDEN_SETTING_KEYS = new Set(['Theme', 'VersionNumber']);

/** Подписи известных полей systemsettings.ini. */
export const SYSTEM_SETTING_LABELS = {
  RenderWid: 'Ширина экрана (RenderWid)',
  RenderHei: 'Высота экрана (RenderHei)',
  FullScreen: 'Полноэкранный режим',
  WideScreen: 'Широкоэкранный режим',
  ScaleUI: 'Масштаб интерфейса',
  VerticalSync: 'Вертикальная синхронизация',
  Gamma: 'Гамма',
  Level: 'Уровень графики',
  Sight: 'Дальность обзора',
  'Sight-1': 'Дальность обзора (доп.)',
  Sight224: 'Дальность обзора 224',
  WaterEffect: 'Эффекты воды',
  SimpleTerrain: 'Упрощённый рельеф',
  TreeDetail: 'Детализация деревьев',
  GrassDetail: 'Трава',
  CloudDetail: 'Облака',
  Shadow: 'Тени',
  MipMapBias: 'Сглаживание MipMap',
  FullGlow: 'Свечение',
  SpaceWarp: 'Искажение пространства',
  SunFlare: 'Блики солнца',
  AdvancedWaterUD: 'Продвинутая вода',
  TexDetail: 'Детализация текстур',
  SoundQuality: 'Качество звука',
  HighPoly: 'Высокополигональные модели',
  SoundVol: 'Громкость звуков',
  MusicVol: 'Громкость музыки',
  NpcVoiceVol: 'Громкость голосов NPC',
  Theme: 'Стиль интерфейса (Theme)',
  SkipSelectTransmitMap: 'Пропускать выбор карты',
  '0ModeSetting': 'Режим моделей (слот 0)',
  '1ModeSetting': 'Режим моделей (слот 1)',
  '0IsDistanceLimit': 'Ограничить дальность (0)',
  '1IsDistanceLimit': 'Ограничить дальность (1)',
  '0Distance': 'Дальность моделей (0)',
  '1Distance': 'Дальность моделей (1)',
  '0PeopleLimit': 'Лимит персонажей (0)',
  '1PeopleLimit': 'Лимит персонажей (1)',
  '0MateLimit': 'Лимит союзников (0)',
  '1MateLimit': 'Лимит союзников (1)',
  '0EnemyLimit': 'Лимит врагов (0)',
  '1EnemyLimit': 'Лимит врагов (1)',
  '0IsEffectExcludeHost': 'Свои эффекты всегда (0)',
  '1IsEffectExcludeHost': 'Свои эффекты всегда (1)',
  '0IsEffectShowSimplify': 'Упрощать эффекты (0)',
  '1IsEffectShowSimplify': 'Упрощать эффекты (1)',
  '0EffectShowType': 'Тип эффектов (0)',
  '1EffectShowType': 'Тип эффектов (1)',
  '0IsEffectLevelSimplify': 'Ограничить качество (0)',
  '1IsEffectLevelSimplify': 'Ограничить качество (1)',
  '0EffectLevel': 'Качество эффектов (0)',
  '1EffectLevel': 'Качество эффектов (1)',
  '0IsEffectsDistence': 'Ограничить дальность (0)',
  '1IsEffectsDistence': 'Ограничить дальность (1)',
  '0EffectsDistence': 'Дальность эффектов (0)',
  '1EffectsDistence': 'Дальность эффектов (1)',
  '0EnableFootIK': 'FootIK — стопы (0)',
  '1EnableFootIK': 'FootIK — стопы (1)',
  MemMode: 'Режим памяти',
  VersionNumber: 'Версия настроек'
};

/**
 * Допустимые диапазоны по шкалам интерфейса игры
 * (`setting_system.xml` и `optimize_mem.xml`): TotalLevels ползунка = максимум.
 * Поля без записи здесь не ограничиваем.
 * @type {Record<string, { min?: number, max?: number, integer?: boolean }>}
 */
export const SYSTEM_SETTING_LIMITS = {
  RenderWid: { min: 320, integer: true },
  RenderHei: { min: 240, integer: true },
  Level: { min: 0, max: 4, integer: true },
  Sight: { min: 0, max: 4, integer: true },
  'Sight-1': { min: 0, max: 4, integer: true },
  Sight224: { min: 0, max: 4, integer: true },
  WaterEffect: { min: 0, max: 2, integer: true },
  SimpleTerrain: { min: 0, max: 1, integer: true },
  TreeDetail: { min: 0, max: 4, integer: true },
  GrassDetail: { min: 0, max: 4, integer: true },
  CloudDetail: { min: 0, max: 4, integer: true },
  Shadow: { min: 0, max: 1, integer: true },
  MipMapBias: { min: 0, max: 1, integer: true },
  FullGlow: { min: 0, max: 1, integer: true },
  SpaceWarp: { min: 0, max: 1, integer: true },
  SunFlare: { min: 0, max: 1, integer: true },
  AdvancedWaterUD: { min: 0, max: 1, integer: true },
  TexDetail: { min: 0, max: 2, integer: true },
  SoundQuality: { min: 0, max: 2, integer: true },
  FullScreen: { min: 0, max: 1, integer: true },
  WideScreen: { min: 0, max: 1, integer: true },
  ScaleUI: { min: 0, max: 1, integer: true },
  VerticalSync: { min: 0, max: 1, integer: true },
  Gamma: { min: 0, max: 100, integer: true },
  HighPoly: { min: 0, max: 1, integer: true },
  SoundVol: { min: 0, max: 100, integer: true },
  MusicVol: { min: 0, max: 100, integer: true },
  NpcVoiceVol: { min: 0, max: 100, integer: true },
  SkipSelectTransmitMap: { min: 0, max: 1, integer: true },
  '0ModeSetting': { min: 0, max: 5, integer: true },
  '1ModeSetting': { min: 0, max: 5, integer: true },
  '0IsDistanceLimit': { min: 0, max: 1, integer: true },
  '1IsDistanceLimit': { min: 0, max: 1, integer: true },
  '0Distance': { min: 0, max: 100, integer: true },
  '1Distance': { min: 0, max: 100, integer: true },
  '0PeopleLimit': { min: 0, max: 1, integer: true },
  '1PeopleLimit': { min: 0, max: 1, integer: true },
  '0MateLimit': { min: 0, max: 100, integer: true },
  '1MateLimit': { min: 0, max: 100, integer: true },
  '0EnemyLimit': { min: 0, max: 100, integer: true },
  '1EnemyLimit': { min: 0, max: 100, integer: true },
  '0IsEffectExcludeHost': { min: 0, max: 1, integer: true },
  '1IsEffectExcludeHost': { min: 0, max: 1, integer: true },
  '0IsEffectShowSimplify': { min: 0, max: 1, integer: true },
  '1IsEffectShowSimplify': { min: 0, max: 1, integer: true },
  '0EffectShowType': { min: 0, max: 3, integer: true },
  '1EffectShowType': { min: 0, max: 3, integer: true },
  '0IsEffectLevelSimplify': { min: 0, max: 1, integer: true },
  '1IsEffectLevelSimplify': { min: 0, max: 1, integer: true },
  '0EffectLevel': { min: 0, max: 3, integer: true },
  '1EffectLevel': { min: 0, max: 3, integer: true },
  '0IsEffectsDistence': { min: 0, max: 1, integer: true },
  '1IsEffectsDistence': { min: 0, max: 1, integer: true },
  '0EffectsDistence': { min: 0, max: 100, integer: true },
  '1EffectsDistence': { min: 0, max: 100, integer: true },
  '0EnableFootIK': { min: 0, max: 1, integer: true },
  '1EnableFootIK': { min: 0, max: 1, integer: true }
};

/** Поля 0/1 с понятными подписями вариантов. */
export const SYSTEM_SETTING_TOGGLES = {
  FullScreen: ['Оконный режим (0)', 'Полный экран (1)'],
  WideScreen: ['4:3 (0)', 'Широкий экран (1)'],
  VerticalSync: ['Выключено (0)', 'Включено (1)']
};

function optimizePresetValues(
  mode,
  {
    distanceLimit,
    distance,
    peopleLimit,
    mateLimit,
    enemyLimit,
    excludeHost,
    showSimplify,
    effectShowType,
    effectLevelSimplify,
    effectLevel,
    effectsDistenceLimit,
    effectsDistence,
    footIK
  }
) {
  const values = {};
  for (const slot of ['0', '1']) {
    Object.assign(values, {
      [`${slot}ModeSetting`]: mode,
      [`${slot}IsDistanceLimit`]: distanceLimit,
      [`${slot}Distance`]: distance,
      [`${slot}PeopleLimit`]: peopleLimit,
      [`${slot}MateLimit`]: mateLimit,
      [`${slot}EnemyLimit`]: enemyLimit,
      [`${slot}IsEffectExcludeHost`]: excludeHost,
      [`${slot}IsEffectShowSimplify`]: showSimplify,
      [`${slot}EffectShowType`]: effectShowType,
      [`${slot}IsEffectLevelSimplify`]: effectLevelSimplify,
      [`${slot}EffectLevel`]: effectLevel,
      [`${slot}IsEffectsDistence`]: effectsDistenceLimit,
      [`${slot}EffectsDistence`]: effectsDistence,
      [`${slot}EnableFootIK`]: footIK
    });
  }
  return values;
}

/**
 * Встроенные пресеты. Основаны на штатных пресетах качества игры (Level 0/1/2/4),
 * дополненных разумными лимитами Optimize. Разрешение, режим окна, масштаб UI,
 * громкость и V-Sync пресеты не меняют.
 */
export const SYSTEM_SETTING_PRESETS = [
  {
    id: 'twins',
    icon: '🪶',
    title: 'Слабый ПК / твины',
    description: 'Минимум графики и жёсткая оптимизация — для нескольких клиентов и слабых ПК.',
    values: {
      Level: 0,
      Sight: 0,
      WaterEffect: 0,
      SimpleTerrain: 1,
      TreeDetail: 0,
      GrassDetail: 0,
      CloudDetail: 0,
      Shadow: 0,
      MipMapBias: 0,
      FullGlow: 0,
      SpaceWarp: 0,
      SunFlare: 0,
      AdvancedWaterUD: 0,
      TexDetail: 2,
      SoundQuality: 2,
      HighPoly: 0,
      ...optimizePresetValues(1, {
        distanceLimit: 1,
        distance: 30,
        peopleLimit: 1,
        mateLimit: 20,
        enemyLimit: 20,
        excludeHost: 0,
        showSimplify: 1,
        effectShowType: 1,
        effectLevelSimplify: 1,
        effectLevel: 1,
        effectsDistenceLimit: 1,
        effectsDistence: 30,
        footIK: 0
      })
    }
  },
  {
    id: 'light',
    icon: '🍃',
    title: 'Лёгкие',
    description: 'Низкая графика с небольшим запасом качества для слабого ПК.',
    values: {
      Level: 1,
      Sight: 1,
      WaterEffect: 1,
      SimpleTerrain: 0,
      TreeDetail: 1,
      GrassDetail: 1,
      CloudDetail: 1,
      Shadow: 1,
      MipMapBias: 1,
      FullGlow: 0,
      SpaceWarp: 0,
      SunFlare: 0,
      AdvancedWaterUD: 0,
      TexDetail: 2,
      SoundQuality: 1,
      HighPoly: 0,
      ...optimizePresetValues(2, {
        distanceLimit: 1,
        distance: 50,
        peopleLimit: 1,
        mateLimit: 50,
        enemyLimit: 50,
        excludeHost: 1,
        showSimplify: 1,
        effectShowType: 2,
        effectLevelSimplify: 1,
        effectLevel: 2,
        effectsDistenceLimit: 1,
        effectsDistence: 50,
        footIK: 1
      })
    }
  },
  {
    id: 'medium',
    icon: '⚖️',
    title: 'Средние',
    description: 'Сбалансированная графика: тени, эффекты и нормальные лимиты без жёсткой экономии.',
    values: {
      Level: 2,
      Sight: 2,
      WaterEffect: 1,
      SimpleTerrain: 0,
      TreeDetail: 2,
      GrassDetail: 2,
      CloudDetail: 2,
      Shadow: 1,
      MipMapBias: 1,
      FullGlow: 1,
      SpaceWarp: 1,
      SunFlare: 1,
      AdvancedWaterUD: 1,
      TexDetail: 1,
      SoundQuality: 1,
      HighPoly: 0,
      ...optimizePresetValues(3, {
        distanceLimit: 0,
        distance: 70,
        peopleLimit: 0,
        mateLimit: 100,
        enemyLimit: 100,
        excludeHost: 1,
        showSimplify: 0,
        effectShowType: 3,
        effectLevelSimplify: 0,
        effectLevel: 3,
        effectsDistenceLimit: 0,
        effectsDistence: 100,
        footIK: 1
      })
    }
  },
  {
    id: 'max',
    icon: '💎',
    title: 'Максимальные',
    description: 'Максимальная детализация, все эффекты, высокое качество текстур и моделей.',
    values: {
      Level: 4,
      Sight: 4,
      WaterEffect: 2,
      SimpleTerrain: 0,
      TreeDetail: 4,
      GrassDetail: 4,
      CloudDetail: 4,
      Shadow: 1,
      MipMapBias: 1,
      FullGlow: 1,
      SpaceWarp: 1,
      SunFlare: 1,
      AdvancedWaterUD: 1,
      TexDetail: 0,
      SoundQuality: 0,
      HighPoly: 1,
      ...optimizePresetValues(5, {
        distanceLimit: 0,
        distance: 100,
        peopleLimit: 0,
        mateLimit: 100,
        enemyLimit: 100,
        excludeHost: 1,
        showSimplify: 0,
        effectShowType: 3,
        effectLevelSimplify: 0,
        effectLevel: 3,
        effectsDistenceLimit: 0,
        effectsDistence: 100,
        footIK: 1
      })
    }
  }
];

const SECTION_ICONS = {
  Video: '🖥️',
  Audio: '🔊',
  UI: '🪟',
  Optimize: '⚙️'
};

/**
 * Подсказка «?»: что делает поле и на что влияет.
 * @type {Record<string, string>}
 */
export const SYSTEM_SETTING_HELP = {
  RenderWid:
    'Ширина кадра игры в пикселях (RenderWid). От неё зависят координаты окон Layout и нагрузка на видеокарту. Меняйте вместе с высотой, затем перезапустите игру.',
  RenderHei:
    'Высота кадра игры в пикселях (RenderHei). Вместе с шириной задаёт разрешение и координаты окон Layout. Большее разрешение нагружает видеокарту.',
  FullScreen:
    'Полноэкранный режим: 0 — игра в окне, 1 — на весь экран. В полноэкранном режиме могут меняться размеры и позиции окон; для нескольких клиентов обычно удобнее оконный режим.',
  WideScreen:
    'Широкоэкранный режим для мониторов 16:9/16:10 (0 — 4:3, 1 — широкий экран). Влияет на обзор и расположение элементов интерфейса.',
  ScaleUI:
    'Адаптивное масштабирование интерфейса для мониторов высокой плотности (особенно 4K). Включайте на 4K, иначе элементы могут быть мелкими; на обычных экранах оставляйте выключенным.',
  VerticalSync:
    'Вертикальная синхронизация: синхронизирует кадры с частотой монитора. Убирает разрывы картинки, но повышает задержку ввода и может ограничивать FPS.',
  Gamma:
    'Яркость/гамма изображения (0–100). Повышает видимость в тёмных местах, но делает картинку светлее и менее контрастной. На производительность почти не влияет.',
  Level:
    'Общий уровень качества графики (0–4). Чем выше, тем больше деталей и эффектов; сильно влияет на нагрузку видеокарты и FPS.',
  Sight:
    'Дальность прорисовки/обзора (0–4). Выше — видно дальше окружение и модели, но растёт нагрузка на систему и расход памяти.',
  'Sight-1':
    'Дополнительная дальность обзора (0–4), используемая клиентом как альтернативное значение. Влияет на дальность видимости и нагрузку на систему.',
  Sight224:
    'Вариант дальности обзора (0–4), связанный с разрешением/версией клиента. Выше — больше видимая дальность и нагрузка на систему.',
  WaterEffect: 'Качество отражений и эффектов воды (0–2). Выше — красивее вода, но больше нагрузка на видеокарту.',
  SimpleTerrain:
    'Упрощённый рельеф: 0 — обычная местность, 1 — упрощённая. Упрощение снижает детализацию рельефа и может повысить FPS.',
  TreeDetail: 'Детализация деревьев (0–4). Выше — больше листвы и деталей; заметно нагружает видеокарту и процессор.',
  GrassDetail: 'Детализация травы (0–4). Выше — гуще трава и больше нагрузки; 0 отключает или сильно упрощает траву.',
  CloudDetail: 'Детализация облаков (0–4). Выше — объемнее и плавнее облака, но чуть выше нагрузка на систему.',
  Shadow: 'Тени: 0 — выключены, 1 — включены. Добавляют реалистичность, но заметно снижают FPS на слабых видеокартах.',
  MipMapBias:
    'Чёткость текстур и сглаживание MipMap (0/1). Влияет на размытость текстур вдали, их четкость и производительность.',
  FullGlow:
    'Динамическое свечение объектов (0/1). Добавляет световые эффекты; включение повышает нагрузку на видеокарту.',
  SpaceWarp:
    'Искажение пространства/эффекты линз (0/1). Включает дополнительные экранные эффекты; немного нагружает видеокарту.',
  SunFlare: 'Солнечные блики (0/1). Добавляет блики от солнца; на производительность влияет минимально.',
  AdvancedWaterUD: 'Продвинутые эффекты воды (0/1). Делает воду красивее, но увеличивает нагрузку на видеокарту.',
  TexDetail: 'Детализация текстур (0–2). Выше — четче текстуры, требуется больше видеопамяти и времени на загрузку.',
  SoundQuality:
    'Качество звука и частота дискретизации (0–2). Выше — качественнее звук, но немного выше нагрузка на процессор и аудиоустройство.',
  HighPoly:
    'Высокополигональные модели персонажей (0/1). Включает более детальные модели; повышает нагрузку на видеокарту и процессор.',
  SoundVol: 'Громкость звуковых эффектов (0–100). 0 — полностью выключить эффекты. На производительность не влияет.',
  MusicVol: 'Громкость музыки (0–100). 0 — отключить музыку. На производительность не влияет.',
  NpcVoiceVol: 'Громкость голосов NPC/озвучки (0–100). 0 — отключить озвучку. На производительность не влияет.',
  Theme:
    'Устаревший числовой индекс стиля интерфейса игры. В текущем клиенте отдельной смены темы в настройках нет, в файле по умолчанию стоит 0. На геймплей, разрешение и FPS не влияет — обычно это поле можно не трогать.',
  SkipSelectTransmitMap:
    'Пропускать выбор карты при переходе (0/1). Ускоряет переходы, но экран выбора карты показываться не будет.',
  '0ModeSetting':
    'Режим отображения моделей и эффектов для основного профиля (0–5). Меняет, какие модели и эффекты показываются: выше детализация — красивее, ниже — выше FPS.',
  '1ModeSetting':
    'Режим отображения моделей и эффектов для второго/быстрого профиля (0–5). Влияет на видимость моделей, эффектов и FPS при переключении режима.',
  '0IsDistanceLimit':
    'Ограничивать дальность отображения персонажей (0 — нет, 1 — да). Включение снижает нагрузку, скрывая далёких персонажей.',
  '1IsDistanceLimit':
    'Ограничивать дальность отображения персонажей во втором профиле (0/1). Снижает нагрузку в скоплениях игроков.',
  '0Distance':
    'Дальность отображения моделей персонажей (0–100). Меньше — выше FPS, но персонажи исчезают ближе; больше — виднее окружение, но выше нагрузка.',
  '1Distance': 'Дальность отображения моделей во втором профиле (0–100). Меньше — быстрее и меньше видно персонажей.',
  '0PeopleLimit':
    'Ограничивать количество одновременно отображаемых персонажей (0/1). Включает лимиты союзников и врагов; снижает нагрузку в толпе.',
  '1PeopleLimit':
    'Ограничивать количество отображаемых персонажей во втором профиле (0/1). Влияет на нагрузку в массовых скоплениях.',
  '0MateLimit':
    'Максимум одновременно отображаемых союзников (0–100). Меньше — выше FPS в толпе; больше — видно больше игроков.',
  '1MateLimit':
    'Максимум одновременно отображаемых союзников во втором профиле (0–100). Влияет на нагрузку и видимость игроков.',
  '0EnemyLimit': 'Максимум одновременно отображаемых врагов (0–100). Снижение уменьшает нагрузку в массовых боях.',
  '1EnemyLimit':
    'Максимум одновременно отображаемых врагов во втором профиле (0–100). Снижение помогает сохранить FPS в бою.',
  '0IsEffectExcludeHost':
    'Не ограничивать эффекты вашего персонажа (0/1). При включении ваши эффекты видны всегда, даже если чужие упрощены; немного повышает нагрузку.',
  '1IsEffectExcludeHost':
    'Не ограничивать эффекты вашего персонажа во втором профиле (0/1). Сохраняет ваши эффекты при общей оптимизации.',
  '0IsEffectShowSimplify':
    'Упрощать отображение эффектов (0/1). Включение убирает часть эффектов и повышает FPS, но картинка становится беднее.',
  '1IsEffectShowSimplify':
    'Упрощать отображение эффектов во втором профиле (0/1). Повышает FPS ценой части визуальных эффектов.',
  '0EffectShowType':
    'Степень ограничения типов эффектов (0–3). Меняет, какие эффекты показываются в бою: сильнее ограничение — выше FPS и меньше эффектов.',
  '1EffectShowType': 'Степень ограничения типов эффектов во втором профиле (0–3). Влияет на заметность умений и FPS.',
  '0IsEffectLevelSimplify': 'Ограничивать качество эффектов (0/1). Включает упрощение эффектов и повышает FPS.',
  '1IsEffectLevelSimplify':
    'Ограничивать качество эффектов во втором профиле (0/1). Снижает нагрузку от сложных эффектов.',
  '0EffectLevel': 'Качество отображаемых эффектов (0–3). Выше — эффекты детальнее и тяжелее; ниже — проще и быстрее.',
  '1EffectLevel': 'Качество отображаемых эффектов во втором профиле (0–3). Влияет на красоту эффектов и FPS.',
  '0IsEffectsDistence':
    'Ограничивать дальность отображения эффектов (0/1). Включение скрывает далёкие эффекты и повышает FPS.',
  '1IsEffectsDistence':
    'Ограничивать дальность отображения эффектов во втором профиле (0/1). Снижает нагрузку в массовых сценах.',
  '0EffectsDistence':
    'Дальность отображения эффектов (0–100). Меньше — выше FPS, но эффекты пропадают раньше; больше — зрелищнее и тяжелее.',
  '1EffectsDistence':
    'Дальность отображения эффектов во втором профиле (0–100). Меньше — быстрее, но эффекты видны на меньшем расстоянии.',
  '0EnableFootIK':
    'Адаптация положения стоп персонажа к поверхности (0/1). Включение делает постановку ног реалистичнее, немного нагружая анимацию.',
  '1EnableFootIK':
    'Адаптация положения стоп во втором профиле (0/1). Делает анимацию естественнее, немного нагружает систему.',
  MemMode:
    'Режим оптимизации памяти клиента. Меняет схему загрузки и использования ресурсов; на разных ПК влияет на стабильность и FPS.',
  VersionNumber:
    'Служебный номер версии настроек systemsettings.ini. Обычно менять не нужно: клиент использует его для совместимости.'
};

/** Описание поля для иконки «?» (с запасным текстом для неизвестных ключей). */
export function settingHelpText(key) {
  return (
    SYSTEM_SETTING_HELP[key] ||
    `Параметр «${key}» из файла systemsettings.ini. Меняйте только если понимаете его назначение: неверное значение может повлиять на запуск или стабильность игры.`
  );
}

/** Текст ограничения для подписи под полем. */
export function settingLimitText(key) {
  const limit = SYSTEM_SETTING_LIMITS[key];
  if (!limit) return '';
  if (limit.min != null && limit.max != null) return `Допустимо: от ${limit.min} до ${limit.max}`;
  if (limit.min != null) return `Допустимо: от ${limit.min}`;
  if (limit.max != null) return `Допустимо: до ${limit.max}`;
  return '';
}

function focusSystemSettingsField() {
  try {
    const details = document.getElementById('settings-layout');
    if (details instanceof HTMLDetailsElement) details.open = true;
    const field = document.getElementById('layout-systemsettings');
    if (field instanceof HTMLElement) {
      field.scrollIntoView?.({ block: 'center' });
      field.focus?.();
    }
  } catch {
    /* настройки могут быть не в DOM */
  }
}

function fieldControl(entry) {
  const section = escapeHtml(entry.section);
  const key = escapeHtml(entry.key);
  const limit = SYSTEM_SETTING_LIMITS[entry.key];
  const customToggle = SYSTEM_SETTING_TOGGLES[entry.key];
  const autoToggle = limit && limit.min === 0 && limit.max === 1 ? ['Выключено (0)', 'Включено (1)'] : null;
  const toggle = customToggle || autoToggle;
  if (toggle && (entry.value === '0' || entry.value === '1')) {
    return `<select class="input" data-ss-section="${section}" data-ss-key="${key}">${toggle
      .map(
        (label, i) =>
          `<option value="${i}"${entry.value === String(i) ? ' selected' : ''}>${escapeHtml(label)}</option>`
      )
      .join('')}</select>`;
  }
  const numeric = /^-?\d+(?:\.\d+)?$/.test(entry.value);
  const type = numeric || limit ? 'number' : 'text';
  const min = limit?.min != null ? ` min="${limit.min}"` : '';
  const max = limit?.max != null ? ` max="${limit.max}"` : '';
  const step = limit?.integer ? ' step="1"' : numeric ? ' step="any"' : '';
  return `<input class="input" type="${type}"${min}${max}${step} data-ss-section="${section}" data-ss-key="${key}" value="${escapeHtml(
    entry.value
  )}" />`;
}

function sectionEntries(entries, section) {
  const rank = key => {
    const i = SECTION_PRIORITY.indexOf(key);
    return i === -1 ? SECTION_PRIORITY.length : i;
  };
  return entries
    .map((entry, index) => ({ entry, index }))
    .filter(x => x.entry.section === section)
    .sort((a, b) => rank(a.entry.key) - rank(b.entry.key) || a.index - b.index)
    .map(x => x.entry);
}

/**
 * Открыть отдельное окно настроек systemsettings.ini.
 * @param {{ invoke?: Function, confirm?: Function, onChange?: () => void }} [deps]
 */
export function openSystemSettings(deps = {}) {
  const invoke = deps.invoke || tauriInvoke;
  const ask = deps.confirm || confirmModal;
  const onChange = deps.onChange || (() => {});

  const { systemSettings } = layoutPaths();
  if (!systemSettings) {
    toast('Сначала укажите файл systemsettings.ini игры в разделе «Настройки → Layout игры».', 'warning', 6000);
    focusSystemSettingsField();
    return null;
  }

  const ov = openOverlay({ title: '⚙ Настройки systemsettings.ini', wide: true });
  ov.el.querySelector('.tf-dialog')?.classList.add('ss-dialog');

  const tooltip = document.createElement('div');
  tooltip.className = 'ss-tooltip';
  tooltip.hidden = true;
  ov.el.appendChild(tooltip);
  const hideTooltip = () => {
    tooltip.hidden = true;
  };
  const showTooltip = target => {
    const icon = target instanceof Element ? target.closest('.ss-help') : null;
    if (!(icon instanceof HTMLElement)) return;
    const text = icon.dataset.tip || '';
    if (!text) return;
    tooltip.textContent = text;
    tooltip.hidden = false;
    const rect = icon.getBoundingClientRect();
    const tipRect = tooltip.getBoundingClientRect();
    const margin = 8;
    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - tipRect.width - margin));
    let top = rect.top - tipRect.height - 8;
    if (top < margin) top = rect.bottom + 8;
    tooltip.style.left = `${Math.round(left)}px`;
    tooltip.style.top = `${Math.round(top)}px`;
  };
  ov.body.addEventListener('mouseover', e => showTooltip(e.target));
  ov.body.addEventListener('mouseout', e => {
    if (e.target instanceof Element && e.target.closest('.ss-help')) hideTooltip();
  });
  ov.body.addEventListener('focusin', e => showTooltip(e.target));
  ov.body.addEventListener('focusout', e => {
    if (e.target instanceof Element && e.target.closest('.ss-help')) hideTooltip();
  });
  ov.el.addEventListener('mouseleave', hideTooltip);

  /** @type {any} */
  let loaded = null;
  /** @type {Map<string, string>} */
  let originalValues = new Map();
  /** @type {Array<{ name: string, fileName: string, entries: Array<{ section: string, key: string, value: string }> }>} */
  let userPresets = [];
  let presetsLoaded = false;
  let presetsError = '';
  let presetNameDraft = '';
  let lastMessage = '';
  let saving = false;

  const mapKeyFor = (section, key) => `${String(section).toLowerCase()}\u0000${String(key).toLowerCase()}`;

  const setStatus = text => {
    lastMessage = text;
    const el = ov.body.querySelector('#ss-status');
    if (el) el.textContent = text;
  };

  const validateControlValue = (key, value) => {
    if (!value) throw new Error(`Пустое значение: ${key}`);
    const limit = SYSTEM_SETTING_LIMITS[key];
    if (!limit) return;
    const label = SYSTEM_SETTING_LABELS[key] || key;
    if (limit.integer && !/^-?\d+$/.test(value)) {
      throw new Error(`${label} (${key}): нужно целое число.`);
    }
    const num = Number(value);
    if (!Number.isFinite(num)) throw new Error(`${label} (${key}): нужно число.`);
    if (limit.min != null && num < limit.min) {
      throw new Error(`${label} (${key}): минимум ${limit.min}.`);
    }
    if (limit.max != null && num > limit.max) {
      throw new Error(`${label} (${key}): максимум ${limit.max}.`);
    }
  };

  const controls = () =>
    [...ov.body.querySelectorAll('[data-ss-key]')].filter(
      el => el instanceof HTMLInputElement || el instanceof HTMLSelectElement
    );

  const markDirty = () => {
    if (!loaded) return;
    let count = 0;
    for (const el of controls()) {
      const section = el.dataset.ssSection || '';
      const key = el.dataset.ssKey || '';
      const old = originalValues.get(mapKeyFor(section, key));
      const dirty = old !== el.value.trim();
      el.closest('.ss-field')?.classList.toggle('ss-field-dirty', dirty);
      if (dirty) count++;
    }
    const dirtyEl = ov.body.querySelector('#ss-dirty');
    if (dirtyEl) {
      dirtyEl.textContent = count ? `Не сохранено изменённых полей: ${count}` : 'Изменений нет';
      dirtyEl.classList.toggle('has-changes', count > 0);
    }
  };

  const renderSub = () => {
    if (!loaded) {
      ov.sub.textContent = systemSettings;
      return;
    }
    ov.sub.innerHTML = `<span class="ss-sub-path">${escapeHtml(loaded.path)}</span> · <span>${
      loaded.readOnly ? 'только для чтения' : 'доступен для записи'
    }</span>`;
  };

  const renderUserList = () => {
    const list = ov.body.querySelector('#ss-user-list');
    if (!list) return;
    if (!presetsLoaded) {
      list.innerHTML = '<p class="muted ss-preset-empty">Загрузка пресетов…</p>';
      return;
    }
    if (presetsError) {
      list.innerHTML = `<p class="ss-preset-empty ss-error">Не удалось прочитать папку пресетов: ${escapeHtml(
        presetsError
      )}</p>`;
      return;
    }
    if (!userPresets.length) {
      list.innerHTML =
        '<p class="muted ss-preset-empty">Своих пресетов пока нет. Настройте поля и сохраните их как пресет — файл появится в папке «Документы\\Твиноферма\\systemsettings».</p>';
      return;
    }
    list.innerHTML = userPresets
      .map(
        preset => `<div class="ss-user-preset">
          <div class="ss-user-preset-main">
            <b>${escapeHtml(preset.name)}</b>
            <small class="muted">${escapeHtml(preset.fileName)} · полей: ${(preset.entries || []).length}</small>
          </div>
          <div class="ss-user-preset-actions">
            <button type="button" class="btn secondary small" data-ss-user-preset="${escapeHtml(
              preset.fileName
            )}">Применить</button>
            <button type="button" class="btn ghost small danger" data-ss-user-delete="${escapeHtml(
              preset.fileName
            )}" title="Удалить пресет из папки">✕</button>
          </div>
        </div>`
      )
      .join('');
  };

  const render = () => {
    if (!loaded) return;
    renderSub();
    const entries = (loaded.entries || []).filter(e => !HIDDEN_SETTING_KEYS.has(e.key));
    const sections = [];
    for (const entry of entries) {
      if (READ_ONLY_SECTIONS.has(entry.section)) continue;
      if (!sections.includes(entry.section)) sections.push(entry.section);
    }
    sections.sort((a, b) => {
      const ia = SECTION_ORDER.indexOf(a);
      const ib = SECTION_ORDER.indexOf(b);
      return (ia === -1 ? SECTION_ORDER.length : ia) - (ib === -1 ? SECTION_ORDER.length : ib);
    });
    const info = entries.filter(e => e.section === 'Info');
    const infoText = info.map(e => `${e.key}: ${e.value}`).join(' · ');

    const builtinHtml = SYSTEM_SETTING_PRESETS.map(
      preset => `<button type="button" class="ss-preset-card" data-ss-builtin-preset="${escapeHtml(
        preset.id
      )}" title="${escapeHtml(preset.description)}">
        <span class="ss-preset-icon" aria-hidden="true">${preset.icon}</span>
        <span class="ss-preset-name">${escapeHtml(preset.title)}</span>
        <span class="ss-preset-desc">${escapeHtml(preset.description)}</span>
      </button>`
    ).join('');

    const sectionsHtml = sections
      .map(section => {
        const list = sectionEntries(entries, section);
        const title = SECTION_TITLES[section] || section;
        const icon = SECTION_ICONS[section] || '•';
        const open = section === 'Video' || section === 'Audio' || section === 'UI';
        return `<details class="ss-section" data-ss-section="${escapeHtml(section)}"${open ? ' open' : ''}>
          <summary><span class="ss-section-title">${icon} ${escapeHtml(title)}</span><span class="muted">${escapeHtml(
            section
          )} · полей: ${list.length}</span></summary>
          <div class="ss-grid">${list
            .map(entry => {
              const limitText = settingLimitText(entry.key);
              const helpText = settingHelpText(entry.key);
              return `<label class="ss-field">
                <span class="ss-label"><span class="ss-label-text">${escapeHtml(
                  SYSTEM_SETTING_LABELS[entry.key] || entry.key
                )}</span><code>${escapeHtml(entry.key)}</code><span class="ss-help" tabindex="0" role="note" aria-label="${escapeHtml(
                  helpText
                )}" data-tip="${escapeHtml(helpText)}">?</span></span>
                <span class="ss-control">${fieldControl(entry)}</span>
                <small class="ss-range">${limitText ? escapeHtml(limitText) : ''}</small>
              </label>`;
            })
            .join('')}</div>
        </details>`;
      })
      .join('');

    ov.body.innerHTML = `<div class="ss-wrap">
      <p class="muted ss-hint">Настройки клиента из <code>systemsettings.ini</code>. Под полями указаны допустимые диапазоны игры, а иконка «?» объясняет каждый параметр. Текущий файл копируется в <code>Документы\\Твиноферма\\layout_backups\\systemsettings.ini</code>, а перед каждой записью сохраняется резервная копия. После сохранения файл становится «только для чтения».</p>
      ${
        infoText
          ? `<p class="muted ss-info" title="Информация о видеоадаптере из файла">${escapeHtml(infoText)}</p>`
          : ''
      }
      <section class="ss-presets">
        <div class="ss-presets-head">
          <h4>Пресеты настроек</h4>
          <span class="muted">Пресет подставляет значения в поля — проверьте их и нажмите «Сохранить». Разрешение, режим окна, громкость и V-Sync не меняются.</span>
        </div>
        <div class="ss-preset-grid">${builtinHtml}</div>
        <div class="ss-user-presets">
          <div class="ss-user-presets-head">
            <h5>Мои пресеты</h5>
            <span class="muted"><code>Документы\\Твиноферма\\systemsettings</code></span>
          </div>
          <div class="ss-user-list" id="ss-user-list"></div>
          <div class="ss-preset-save-row">
            <input class="input" id="ss-preset-name" type="text" maxlength="80" placeholder="Название своего пресета" value="${escapeHtml(
              presetNameDraft
            )}" />
            <button class="btn secondary" type="button" id="ss-preset-save">💾 Сохранить поля как пресет</button>
          </div>
        </div>
      </section>
      <div class="ss-sections">${sectionsHtml || '<p class="muted">В файле нет подходящих настроек.</p>'}</div>
      <div class="ss-bottom">
        <span class="ss-dirty" id="ss-dirty"></span>
        <p class="ss-status" id="ss-status" role="status">${escapeHtml(lastMessage)}</p>
      </div>
    </div>`;
    renderUserList();
    ov.foot.innerHTML = `<button type="button" class="btn ghost" id="ss-reset">↺ Сбросить изменения</button>
      <button type="button" class="btn" id="ss-close">Закрыть</button>
      <button type="button" class="btn primary" id="ss-save"${sections.length ? '' : ' disabled'}>💾 Сохранить</button>`;
    ov.foot.querySelector('#ss-close')?.addEventListener('click', () => ov.close());
    ov.foot.querySelector('#ss-save')?.addEventListener('click', () => {
      void save();
    });
    ov.foot.querySelector('#ss-reset')?.addEventListener('click', () => {
      void load('Несохранённые изменения сброшены.');
    });
    markDirty();
  };

  const collectUpdates = () => {
    if (!loaded) return [];
    const updates = [];
    for (const el of controls()) {
      const section = el.dataset.ssSection || '';
      const key = el.dataset.ssKey || '';
      const value = el.value.trim();
      const mapKey = mapKeyFor(section, key);
      if (originalValues.get(mapKey) === value) continue;
      validateControlValue(key, value);
      updates.push({ section, key, value });
    }
    return updates;
  };

  const collectAllEntries = () => {
    const out = [];
    for (const el of controls()) {
      const section = el.dataset.ssSection || '';
      const key = el.dataset.ssKey || '';
      const value = el.value.trim();
      validateControlValue(key, value);
      out.push({ section, key, value });
    }
    return out;
  };

  const applyValues = (values, label) => {
    if (!loaded) return;
    const normalized = new Map(
      Object.entries(values || {}).map(([key, value]) => [String(key).toLowerCase(), String(value)])
    );
    let changed = 0;
    for (const el of controls()) {
      const key = el.dataset.ssKey || '';
      if (!normalized.has(key.toLowerCase())) continue;
      const next = normalized.get(key.toLowerCase());
      if (el.value !== next) {
        el.value = next;
        changed++;
      }
    }
    markDirty();
    setStatus(
      changed
        ? `Пресет «${label}» подставлен в поля (изменено: ${changed}). Нажмите «Сохранить», чтобы записать файл.`
        : `Пресет «${label}» уже совпадает с текущими полями.`
    );
  };

  const loadUserPresets = async () => {
    try {
      const list = await invoke('systemsettings_presets_list');
      userPresets = Array.isArray(list) ? list : [];
      presetsError = '';
    } catch (e) {
      userPresets = [];
      presetsError = String(e?.message || e);
    } finally {
      presetsLoaded = true;
      renderUserList();
    }
  };

  const save = async () => {
    if (!loaded || saving) return;
    let updates;
    try {
      updates = collectUpdates();
    } catch (e) {
      toast(String(e?.message || e), 'warning');
      return;
    }
    if (!updates.length) {
      toast('Изменений нет.', 'info');
      return;
    }
    const ok = await ask({
      title: 'Сохранить systemsettings.ini?',
      text: `Будет изменено полей: ${updates.length}. Прежний файл сохранится в резервной копии «Документы\\Твиноферма\\layout_backups». После сохранения файл станет «только для чтения», чтобы игра его не перезаписала. Изменения применятся при следующем запуске игры; открытые окна игры перезапустите вручную.`,
      okText: 'Сохранить',
      cancelText: 'Отмена',
      danger: false
    });
    if (!ok) return;
    saving = true;
    const saveBtn = /** @type {HTMLButtonElement | null} */ (ov.foot.querySelector('#ss-save'));
    if (saveBtn) saveBtn.disabled = true;
    try {
      const report = await invoke('systemsettings_write', { path: loaded.path, updates });
      const backup = report?.backup ? ` Резервная копия: ${report.backup}` : '';
      const msg =
        report?.changed > 0
          ? `Сохранено полей: ${report.changed}. Файл защищён «только для чтения».${backup}`
          : 'Значения уже совпадали — файл не изменён.';
      await load(msg);
      toast(msg, report?.changed > 0 ? 'success' : 'info', 5000);
      if (report?.changed > 0) onChange();
    } catch (e) {
      toast(String(e?.message || e), 'error');
      if (saveBtn) saveBtn.disabled = false;
    } finally {
      saving = false;
    }
  };

  const saveUserPreset = async () => {
    if (!loaded || saving) return;
    const input = /** @type {HTMLInputElement | null} */ (ov.body.querySelector('#ss-preset-name'));
    const name = String(input?.value || '').trim();
    if (!name) {
      toast('Введите название пресета.', 'warning');
      input?.focus();
      return;
    }
    let entries;
    try {
      entries = collectAllEntries();
    } catch (e) {
      toast(String(e?.message || e), 'warning');
      return;
    }
    const existing = userPresets.find(p => p.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      const ok = await ask({
        title: 'Пресет уже есть',
        text: `Пресет «${existing.name}» уже существует. Заменить его текущими полями?`,
        okText: 'Заменить',
        cancelText: 'Отмена',
        danger: true
      });
      if (!ok) return;
    }
    try {
      const saved = await invoke('systemsettings_preset_save', { name, entries });
      if (input) input.value = '';
      presetNameDraft = '';
      await loadUserPresets();
      const msg = `Пресет «${saved?.name || name}» сохранён в «Документы\\Твиноферма\\systemsettings».`;
      setStatus(msg);
      toast(msg, 'success', 4500);
    } catch (e) {
      toast(String(e?.message || e), 'error');
    }
  };

  const deleteUserPreset = async fileName => {
    const preset = userPresets.find(p => p.fileName === fileName);
    const ok = await ask({
      title: 'Удалить пресет?',
      text: `Удалить пользовательский пресет «${preset?.name || fileName}» из папки «Документы\\Твиноферма\\systemsettings»?`,
      okText: 'Удалить',
      cancelText: 'Отмена',
      danger: true
    });
    if (!ok) return;
    try {
      await invoke('systemsettings_preset_delete', { fileName });
      await loadUserPresets();
      const msg = `Пресет «${preset?.name || fileName}» удалён.`;
      setStatus(msg);
      toast(msg, 'info', 3500);
    } catch (e) {
      toast(String(e?.message || e), 'error');
    }
  };

  ov.body.addEventListener('click', e => {
    const target = e.target instanceof Element ? e.target : null;
    const builtin = /** @type {HTMLElement | null} */ (target?.closest?.('[data-ss-builtin-preset]'));
    if (builtin) {
      const preset = SYSTEM_SETTING_PRESETS.find(p => p.id === builtin.dataset.ssBuiltinPreset);
      if (preset) applyValues(preset.values, preset.title);
      return;
    }
    const userBtn = /** @type {HTMLElement | null} */ (target?.closest?.('[data-ss-user-preset]'));
    if (userBtn) {
      const preset = userPresets.find(p => p.fileName === userBtn.dataset.ssUserPreset);
      if (preset) {
        const values = {};
        for (const entry of preset.entries || []) values[entry.key] = entry.value;
        applyValues(values, preset.name);
      }
      return;
    }
    const delBtn = /** @type {HTMLElement | null} */ (target?.closest?.('[data-ss-user-delete]'));
    if (delBtn) {
      void deleteUserPreset(delBtn.dataset.ssUserDelete || '');
      return;
    }
    if (target?.closest?.('#ss-preset-save')) {
      void saveUserPreset();
    }
  });

  ov.body.addEventListener('input', e => {
    const target = e.target;
    if (target instanceof HTMLInputElement && target.id === 'ss-preset-name') {
      presetNameDraft = target.value;
    }
    markDirty();
  });
  ov.body.addEventListener('change', () => markDirty());

  const load = async message => {
    try {
      const res = await invoke('systemsettings_read', { path: systemSettings });
      loaded = res;
      originalValues = new Map((res?.entries || []).map(e => [mapKeyFor(e.section, e.key), String(e.value)]));
      lastMessage = message || '';
      render();
    } catch (e) {
      loaded = null;
      renderSub();
      ov.body.innerHTML = `<p class="ss-error">Не удалось прочитать <code>systemsettings.ini</code>: ${escapeHtml(
        String(e?.message || e)
      )}</p>`;
      ov.foot.innerHTML = `<button type="button" class="btn" id="ss-close">Закрыть</button>`;
      ov.foot.querySelector('#ss-close')?.addEventListener('click', () => ov.close());
      toast(String(e?.message || e), 'error');
    }
  };

  // Сохраняем копию текущих настроек в layout_backups и читаем пользовательские пресеты.
  try {
    Promise.resolve(invoke('systemsettings_snapshot', { path: systemSettings })).catch(() => {});
  } catch {
    /* копирование не должно мешать открытию окна */
  }
  void loadUserPresets();
  ov.body.innerHTML = '<p class="muted">Загрузка systemsettings.ini…</p>';
  void load();
  return ov;
}
