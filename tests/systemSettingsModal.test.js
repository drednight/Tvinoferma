// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { state } from '../js/core/state.js';
import {
  openSystemSettings,
  SYSTEM_SETTING_HELP,
  SYSTEM_SETTING_LIMITS,
  SYSTEM_SETTING_PRESETS,
  settingHelpText,
  settingLimitText
} from '../js/modules/launcher/systemSettingsModal.js';

const tick = () => new Promise(r => setTimeout(r, 0));

function sampleEntries(width = '2560', height = '1400', level = '2') {
  return [
    { section: 'Info', key: 'card', value: 'NVIDIA GeForce RTX 3080 Ti' },
    { section: 'Video', key: 'Level', value: level },
    { section: 'Video', key: 'RenderWid', value: width },
    { section: 'Video', key: 'RenderHei', value: height },
    { section: 'Video', key: 'FullScreen', value: '0' },
    { section: 'Video', key: 'Shadow', value: '1' },
    { section: 'Video', key: 'TexDetail', value: '0' },
    { section: 'Audio', key: 'SoundVol', value: '50' },
    { section: 'UI', key: 'Theme', value: '0' },
    { section: 'Optimize', key: '0ModeSetting', value: '3' },
    { section: 'Optimize', key: '0Distance', value: '58' },
    { section: 'Optimize', key: '0EffectLevel', value: '3' },
    { section: 'Optimize', key: '1ModeSetting', value: '0' },
    { section: 'Optimize', key: 'MemMode', value: '0' }
  ];
}

function baseInvoke(entriesRef, calls = [], userPresets = []) {
  const invoke = vi.fn(async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'systemsettings_snapshot') return 'C:\\Docs\\layout_backups\\systemsettings.ini';
    if (cmd === 'systemsettings_read') {
      return {
        path: args.path,
        name: 'systemsettings.ini',
        entries: entriesRef.entries,
        readOnly: entriesRef.readOnly === true ? true : false
      };
    }
    if (cmd === 'systemsettings_write') {
      for (const u of args.updates) {
        const target = entriesRef.entries.find(e => e.section === u.section && e.key === u.key);
        if (target) target.value = u.value;
      }
      entriesRef.readOnly = true;
      return {
        path: args.path,
        changed: args.updates.length,
        backup: 'C:\\Users\\Dred\\Documents\\Твиноферма\\layout_backups\\123\\systemsettings.ini',
        readOnly: true
      };
    }
    if (cmd === 'systemsettings_presets_list') return userPresets.map(p => ({ ...p }));
    if (cmd === 'systemsettings_preset_save') {
      const saved = { name: args.name, fileName: `${args.name}.ini`, entries: args.entries };
      const idx = userPresets.findIndex(p => p.name.toLowerCase() === args.name.toLowerCase());
      if (idx >= 0) userPresets[idx] = saved;
      else userPresets.push(saved);
      return saved;
    }
    if (cmd === 'systemsettings_preset_delete') {
      const idx = userPresets.findIndex(p => p.fileName === args.fileName);
      if (idx >= 0) userPresets.splice(idx, 1);
      return null;
    }
    throw new Error(`unexpected ${cmd}`);
  });
  return invoke;
}

describe('System settings: окно настроек systemsettings.ini', () => {
  beforeEach(() => {
    document.body.innerHTML =
      '<div id="modal-root"></div><div id="toast-root"></div><details id="settings-layout"><input id="layout-systemsettings" /></details>';
    localStorage.clear();
    state.settings.launcher.layoutSystemSettings = 'D:\\element\\userdata\\systemsettings.ini';
  });

  it('разметка и команды окна зарегистрированы', () => {
    const html = readFileSync('index.html', 'utf8');
    expect(html).toContain('id="layout-systemsettings-open-btn"');
    const lib = readFileSync('src-tauri/src/lib.rs', 'utf8');
    const rust = readFileSync('src-tauri/src/commands/layout.rs', 'utf8');
    const js = readFileSync('js/modules/launcher/layoutSync.js', 'utf8');
    for (const cmd of [
      'systemsettings_read',
      'systemsettings_write',
      'systemsettings_snapshot',
      'systemsettings_presets_list',
      'systemsettings_preset_save',
      'systemsettings_preset_delete'
    ]) {
      expect(rust).toContain(`pub async fn ${cmd}(`);
      expect(lib).toContain(`commands::layout::${cmd}`);
    }
    expect(js).toContain('systemSettingsModal.js');
    expect(js).toContain('layout-systemsettings-open-btn');
  });

  it('читает файл, меняет выбранное поле и сохраняет только изменение', async () => {
    const entriesRef = { entries: sampleEntries(), readOnly: false };
    const calls = [];
    const invoke = baseInvoke(entriesRef, calls);
    const confirm = vi.fn().mockResolvedValue(true);
    const onChange = vi.fn();
    const ov = openSystemSettings({ invoke, confirm, onChange });
    expect(ov).toBeTruthy();
    await tick();
    await tick();

    expect(document.querySelector('.tf-overlay')).not.toBeNull();
    expect(document.querySelector('.tf-dialog-title')?.textContent).toContain('systemsettings.ini');
    expect(calls.some(([cmd]) => cmd === 'systemsettings_snapshot')).toBe(true);
    const widthInput = document.querySelector('[data-ss-key="RenderWid"]');
    expect(widthInput?.value).toBe('2560');
    expect(document.querySelector('[data-ss-key="RenderHei"]')?.value).toBe('1400');
    expect(document.querySelector('select[data-ss-key="FullScreen"]')?.value).toBe('0');
    // Нерабочие/служебные поля Theme и VersionNumber скрыты из настроек.
    expect(document.querySelector('[data-ss-key="Theme"]')).toBeNull();
    expect(document.querySelector('[data-ss-key="VersionNumber"]')).toBeNull();
    // У каждого поля есть иконка «?» с описанием; при наведении показывается подсказка.
    const fieldsCount = document.querySelectorAll('[data-ss-key]').length;
    const helpIcons = [...document.querySelectorAll('.ss-help')];
    expect(helpIcons).toHaveLength(fieldsCount);
    expect(helpIcons.every(el => (el.dataset.tip || '').length > 20)).toBe(true);
    const widthHelp = document
      .querySelector('[data-ss-key="RenderWid"]')
      ?.closest('.ss-field')
      ?.querySelector('.ss-help');
    expect(widthHelp?.dataset.tip).toContain('Ширина кадра');
    const tip = document.querySelector('.ss-tooltip');
    expect(tip.hidden).toBe(true);
    widthHelp.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(tip.hidden).toBe(false);
    expect(tip.textContent).toContain('Ширина кадра');
    widthHelp.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    expect(tip.hidden).toBe(true);
    // Ограничения игры указаны под полями и на самих контролах.
    expect(document.querySelector('[data-ss-key="Level"]')?.getAttribute('max')).toBe('4');
    expect(document.querySelector('[data-ss-key="SoundVol"]')?.getAttribute('max')).toBe('100');
    expect(document.querySelector('[data-ss-key="RenderWid"]')?.getAttribute('min')).toBe('320');
    expect(document.body.textContent).toContain('Допустимо: от 0 до 4');
    expect(document.body.textContent).toContain('Допустимо: от 0 до 100');
    expect(settingLimitText('FullScreen')).toBe('Допустимо: от 0 до 1');
    expect(SYSTEM_SETTING_LIMITS.Level).toMatchObject({ min: 0, max: 4 });
    expect(SYSTEM_SETTING_LIMITS.SoundVol).toMatchObject({ min: 0, max: 100 });
    // Секция Info показывается только как справка, не полями ввода.
    expect(document.querySelector('[data-ss-key="card"]')).toBeNull();
    expect(document.body.textContent).toContain('NVIDIA GeForce RTX 3080 Ti');

    widthInput.value = '1920';
    document.querySelector('#ss-save').click();
    await tick();
    await tick();
    await tick();

    const write = calls.find(([cmd]) => cmd === 'systemsettings_write');
    expect(write).toBeTruthy();
    expect(write[1].path).toBe('D:\\element\\userdata\\systemsettings.ini');
    expect(write[1].updates).toEqual([{ section: 'Video', key: 'RenderWid', value: '1920' }]);
    expect(confirm.mock.calls[0][0].text).toContain('layout_backups');
    expect(confirm.mock.calls[0][0].text).toContain('только для чтения');
    expect(onChange).toHaveBeenCalled();
    expect(document.body.textContent).toContain('Сохранено полей: 1');
    expect(document.body.textContent).toContain('только для чтения');
    expect(document.body.textContent).toContain('systemsettings.ini');
    expect(document.querySelector('[data-ss-key="RenderWid"]')?.value).toBe('1920');
  });

  it('встроенные пресеты подставляют значения и проверяются на диапазоны', async () => {
    const entriesRef = { entries: sampleEntries('2560', '1400', '4'), readOnly: false };
    const invoke = baseInvoke(entriesRef);
    openSystemSettings({ invoke, confirm: vi.fn().mockResolvedValue(true) });
    await tick();
    await tick();

    expect(SYSTEM_SETTING_PRESETS.map(p => p.id)).toEqual(expect.arrayContaining(['twins', 'light', 'medium', 'max']));
    for (const preset of SYSTEM_SETTING_PRESETS) {
      for (const [key, value] of Object.entries(preset.values)) {
        const limit = SYSTEM_SETTING_LIMITS[key];
        expect(limit, `${preset.id}:${key}`).toBeTruthy();
        const num = Number(value);
        expect(Number.isInteger(num), `${preset.id}:${key}`).toBe(true);
        if (limit.min != null) expect(num, `${preset.id}:${key}`).toBeGreaterThanOrEqual(limit.min);
        if (limit.max != null) expect(num, `${preset.id}:${key}`).toBeLessThanOrEqual(limit.max);
      }
    }

    document.querySelector('[data-ss-builtin-preset="twins"]').click();
    expect(document.querySelector('[data-ss-key="Level"]')?.value).toBe('0');
    expect(document.querySelector('[data-ss-key="TexDetail"]')?.value).toBe('2');
    expect(document.querySelector('[data-ss-key="Shadow"]')?.value).toBe('0');
    expect(document.querySelector('[data-ss-key="0ModeSetting"]')?.value).toBe('1');
    expect(document.querySelector('[data-ss-key="0Distance"]')?.value).toBe('30');
    expect(
      document.querySelector('[data-ss-key="Level"]')?.closest('.ss-field')?.classList.contains('ss-field-dirty')
    ).toBe(true);
    expect(document.body.textContent).toContain('Пресет «Слабый ПК / твины» подставлен');
    expect(document.querySelector('#ss-dirty')?.textContent).toContain('Не сохранено');

    document.querySelector('[data-ss-builtin-preset="max"]').click();
    expect(document.querySelector('[data-ss-key="Level"]')?.value).toBe('4');
    expect(document.querySelector('[data-ss-key="0ModeSetting"]')?.value).toBe('5');
  });

  it('сохраняет свои пресеты в папку и применяет/удаляет их', async () => {
    const entriesRef = { entries: sampleEntries('2560', '1400', '2'), readOnly: false };
    const calls = [];
    const userPresets = [];
    const invoke = baseInvoke(entriesRef, calls, userPresets);
    const confirm = vi.fn().mockResolvedValue(true);
    openSystemSettings({ invoke, confirm });
    await tick();
    await tick();

    expect(document.body.textContent).toContain('Документы\\Твиноферма\\systemsettings');
    expect(document.body.textContent).toContain('Своих пресетов пока нет');

    const level = document.querySelector('[data-ss-key="Level"]');
    level.value = '1';
    level.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#ss-preset-name').value = 'Мой лёгкий';
    document.querySelector('#ss-preset-save').click();
    await tick();
    await tick();
    await tick();

    const saveCall = calls.find(([cmd]) => cmd === 'systemsettings_preset_save');
    expect(saveCall).toBeTruthy();
    expect(saveCall[1].name).toBe('Мой лёгкий');
    expect(saveCall[1].entries).toEqual(expect.arrayContaining([{ section: 'Video', key: 'Level', value: '1' }]));
    expect(saveCall[1].entries.some(e => e.key === 'Theme')).toBe(false);
    expect(document.body.textContent).toContain('Мой лёгкий.ini');
    expect(document.body.textContent).toContain('Пресет «Мой лёгкий» сохранён');

    // Применяем свой пресет: Level станет 1, затем меняем на 3 и применяем снова.
    level.value = '3';
    level.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-ss-user-preset="Мой лёгкий.ini"]').click();
    expect(document.querySelector('[data-ss-key="Level"]')?.value).toBe('1');
    expect(document.body.textContent).toContain('Пресет «Мой лёгкий» подставлен');

    document.querySelector('[data-ss-user-delete="Мой лёгкий.ini"]').click();
    await tick();
    await tick();
    await tick();
    expect(calls.some(([cmd]) => cmd === 'systemsettings_preset_delete')).toBe(true);
    expect(document.body.textContent).toContain('Своих пресетов пока нет');
  });

  it('не сохраняет неверное разрешение и значения вне диапазонов', async () => {
    const entriesRef = { entries: sampleEntries(), readOnly: false };
    const invoke = baseInvoke(entriesRef);
    openSystemSettings({ invoke, confirm: vi.fn().mockResolvedValue(true) });
    await tick();
    await tick();
    const width = document.querySelector('[data-ss-key="RenderWid"]');
    width.value = '100';
    document.querySelector('#ss-save').click();
    await tick();
    expect(document.getElementById('toast-root').textContent).toContain('минимум 320');
    expect(invoke.mock.calls.some(([cmd]) => cmd === 'systemsettings_write')).toBe(false);

    // Выход за диапазон игровых шкал (0–4, 0–100) тоже блокируется.
    width.value = '2560';
    const level = document.querySelector('[data-ss-key="Level"]');
    level.value = '5';
    document.querySelector('#ss-save').click();
    await tick();
    expect(document.getElementById('toast-root').textContent).toContain('максимум 4');
    expect(invoke.mock.calls.some(([cmd]) => cmd === 'systemsettings_write')).toBe(false);
    level.value = '4';
    const sound = document.querySelector('[data-ss-key="SoundVol"]');
    sound.value = '101';
    document.querySelector('#ss-save').click();
    await tick();
    expect(document.getElementById('toast-root').textContent).toContain('максимум 100');
    expect(invoke.mock.calls.some(([cmd]) => cmd === 'systemsettings_write')).toBe(false);
  });

  it('описания есть для всех полей systemsettings.ini', () => {
    const keys = [
      'Level',
      'Sight',
      'Sight-1',
      'Sight224',
      'WaterEffect',
      'SimpleTerrain',
      'TreeDetail',
      'GrassDetail',
      'CloudDetail',
      'Shadow',
      'MipMapBias',
      'FullGlow',
      'SpaceWarp',
      'SunFlare',
      'AdvancedWaterUD',
      'RenderWid',
      'RenderHei',
      'TexDetail',
      'SoundQuality',
      'FullScreen',
      'WideScreen',
      'ScaleUI',
      'VerticalSync',
      'Gamma',
      'HighPoly',
      'SoundVol',
      'MusicVol',
      'NpcVoiceVol',
      'Theme',
      'SkipSelectTransmitMap',
      'MemMode',
      'VersionNumber'
    ];
    for (const key of keys) {
      expect(SYSTEM_SETTING_HELP[key], key).toBeTruthy();
      expect(SYSTEM_SETTING_HELP[key].length, key).toBeGreaterThan(25);
    }
    for (let slot = 0; slot <= 1; slot++) {
      for (const suffix of [
        'ModeSetting',
        'IsDistanceLimit',
        'Distance',
        'PeopleLimit',
        'MateLimit',
        'EnemyLimit',
        'IsEffectExcludeHost',
        'IsEffectShowSimplify',
        'EffectShowType',
        'IsEffectLevelSimplify',
        'EffectLevel',
        'IsEffectsDistence',
        'EffectsDistence',
        'EnableFootIK'
      ]) {
        const key = `${slot}${suffix}`;
        expect(SYSTEM_SETTING_HELP[key], key).toBeTruthy();
        expect(SYSTEM_SETTING_HELP[key].length, key).toBeGreaterThan(25);
      }
    }
    expect(settingHelpText('НеизвестныйКлюч')).toContain('systemsettings.ini');
  });

  it('не открывает окно без указанного systemsettings.ini', async () => {
    state.settings.launcher.layoutSystemSettings = '';
    const invoke = vi.fn();
    expect(openSystemSettings({ invoke })).toBeNull();
    expect(document.querySelector('.tf-overlay')).toBeNull();
    expect(document.getElementById('toast-root').textContent).toContain('systemsettings.ini');
    expect(document.activeElement?.id).toBe('layout-systemsettings');
    expect(invoke).not.toHaveBeenCalled();
  });
});
