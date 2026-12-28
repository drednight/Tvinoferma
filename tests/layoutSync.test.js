// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  layoutSummaryText,
  layoutApplyText,
  baseName,
  layoutPaths,
  bindLayoutPanel
} from '../js/modules/launcher/layoutSync.js';
import { state } from '../js/core/state.js';
import { normalizeState } from '../js/core/state.js';

const html = readFileSync('index.html', 'utf8');

describe('Layout: тексты', () => {
  it('имя файла из пути Windows и обычного', () => {
    expect(baseName('C:\\Games\\layout\\2069946672.ini')).toBe('2069946672.ini');
    expect(baseName('/a/b/c.ini')).toBe('c.ini');
    expect(baseName('')).toBe('');
  });

  it('сводка по папке', () => {
    expect(layoutSummaryText({ targets: [], templateInDir: true })).toMatch(/менять нечего/);
    const t = layoutSummaryText(
      {
        targets: [
          { name: 'a.ini', readOnly: true },
          { name: 'b.ini', readOnly: false }
        ],
        templateInDir: true
      },
      'D:\\x\\1.ini'
    );
    expect(t).toContain('2 файла');
    expect(t).toContain('уже: 1');
    expect(t).toContain('1.ini');
  });

  it('итог применения', () => {
    expect(layoutApplyText({ replaced: ['a', 'b'], unchanged: ['c'], failed: [], backupDir: 'X' })).toBe(
      'Готово: заменено: 2, уже совпадали: 1. Прежние файлы сохранены в копии: X'
    );
    expect(
      layoutApplyText({ replaced: [], unchanged: [], failed: [{ name: 'a.ini', error: 'нет доступа' }] })
    ).toContain('a.ini — нет доступа');
    expect(layoutApplyText({ replaced: [], unchanged: [], failed: [] })).toBe('Менять было нечего.');
  });

  it('настройки пустые по умолчанию, пути обрезаются', () => {
    const s = normalizeState({
      characters: [],
      settings: { launcher: { layoutDir: '  C:\\L  ', layoutSystemSettings: '  C:\\S.ini  ' } }
    }).settings;
    expect(s.launcher.layoutTemplate).toBe('');
    expect(s.launcher.layoutSystemSettings).toBe('C:\\S.ini');
    expect(layoutPaths(s)).toEqual({ dir: 'C:\\L', template: '', systemSettings: 'C:\\S.ini' });
  });
});

describe('Layout: разметка и команды', () => {
  it('панель есть в разделе «Приложение», id уникальны', () => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    for (const id of [
      'layout-dir',
      'layout-systemsettings',
      'layout-template',
      'layout-dir-btn',
      'layout-autodetect-btn',
      'layout-dir-view',
      'layout-systemsettings-btn',
      'layout-systemsettings-open-btn',
      'layout-template-btn',
      'layout-presets-btn',
      'layout-create-missing-btn',
      'layout-apply-btn',
      'layout-unlock-btn'
    ]) {
      expect(doc.querySelector(`#settings-app #settings-layout #${id}`), id).not.toBeNull();
    }
    expect(doc.querySelector('[data-setting="launcher.layoutDir"]')).not.toBeNull();
    expect(doc.querySelector('[data-setting="launcher.layoutSystemSettings"]')).not.toBeNull();
    expect(doc.querySelector('[data-setting="launcher.layoutTemplate"]')).not.toBeNull();
  });

  it('команды интерфейса есть в Rust и зарегистрированы', () => {
    const lib = readFileSync('src-tauri/src/lib.rs', 'utf8');
    const rust = readFileSync('src-tauri/src/commands/layout.rs', 'utf8');
    const js = readFileSync('js/modules/launcher/layoutSync.js', 'utf8');
    for (const cmd of [
      'layout_pick_folder',
      'layout_pick_file',
      'layout_pick_systemsettings',
      'layout_probe_dir',
      'layout_detect_paths',
      'layout_scan',
      'layout_apply',
      'layout_create_missing',
      'layout_unlock'
    ]) {
      expect(rust).toContain(`pub async fn ${cmd}(`);
      expect(lib).toContain(`commands::layout::${cmd}`);
      expect(js).toContain(`'${cmd}'`);
    }
  });
});

describe('Layout: кнопка «Применить»', () => {
  function mount() {
    document.body.innerHTML = `<div id="toast-root"></div>
      <input id="layout-dir" /><input id="layout-template" /><p id="layout-summary"></p><p id="layout-result"></p>
      <button id="layout-dir-btn"></button><button id="layout-template-btn"></button>
      <button id="layout-apply-btn"></button><button id="layout-unlock-btn"></button>`;
    state.settings.launcher.layoutDir = 'D:\\Layout';
    state.settings.launcher.layoutTemplate = 'D:\\Layout\\1.ini';
  }
  const tick = () => new Promise(r => setTimeout(r, 0));

  it('при запущенной игре применяет сразу, а не отказывает', async () => {
    mount();
    const calls = [];
    const invoke = async cmd => {
      calls.push(cmd);
      if (cmd === 'layout_scan') return { targets: [{ name: 'a.ini', readOnly: false }], templateInDir: true };
      if (cmd === 'layout_apply') return { replaced: ['a.ini'], unchanged: [], failed: [], backupDir: 'B' };
      return null;
    };
    const confirm = vi.fn().mockResolvedValue(true);
    bindLayoutPanel({ invoke, confirm });
    await tick();
    document.getElementById('layout-apply-btn').click();
    await tick();
    await tick();
    expect(calls).toContain('layout_apply');
    expect(document.getElementById('layout-result').textContent).toContain('заменено: 1');
    // Требования закрыть игру больше нет, и проигрывать его текстом тоже незачем:
    // удерживает раскладку пометка «только для чтения», о ней и сказано
    expect(document.getElementById('toast-root').textContent).not.toMatch(/закройте окна игры/i);
    expect(confirm.mock.calls[0][0].text).not.toMatch(/закройте окна игры/i);
    expect(confirm.mock.calls[0][0].text).toContain('только для чтения');
    expect(confirm.mock.calls[0][0].text).toContain('не перезапишет');
  });

  it('создаёт недостающие layout только для персонажей с числовым ID', async () => {
    document.body.innerHTML = `<div id="toast-root"></div>
      <input id="layout-dir" /><input id="layout-template" /><p id="layout-summary"></p><p id="layout-result"></p>
      <button id="layout-dir-btn"></button><button id="layout-template-btn"></button>
      <button id="layout-create-missing-btn"></button>`;
    state.settings.launcher.layoutDir = 'D:\\Layout';
    state.settings.launcher.layoutTemplate = 'D:\\Layout\\base.ini';
    const prevChars = state.characters;
    state.characters = [
      { nick: 'A', gameCharacterId: 2069946672 },
      { nick: 'B', gameCharacterId: 1194512 },
      { nick: 'C', gameCharacterId: null },
      { nick: 'D', gameCharacterId: 'not-a-number' }
    ];
    let createArgs = null;
    const invoke = async (cmd, args) => {
      if (cmd === 'layout_scan') return { targets: [], templateInDir: true };
      if (cmd === 'layout_create_missing') {
        createArgs = args;
        return { created: ['2069946672.ini'], existed: ['1194512.ini'], failed: [] };
      }
      return null;
    };
    try {
      bindLayoutPanel({ invoke, confirm: vi.fn().mockResolvedValue(true) });
      await tick();
      await tick();
      document.getElementById('layout-create-missing-btn').click();
      await tick();
      await tick();
      expect(createArgs?.ids).toEqual(['2069946672', '1194512']);
      expect(createArgs?.protect).toBe(true);
      expect(document.getElementById('layout-result').textContent).toContain('создано 1');
      expect(document.getElementById('layout-result').textContent).toContain('без ID: 2');
    } finally {
      state.characters = prevChars;
    }
  });

  it('автоматически создаёт недостающие layout по ID персонажей при запуске панели', async () => {
    mount();
    const prevChars = state.characters;
    state.characters = [
      { nick: 'A', gameCharacterId: 2069946672 },
      { nick: 'B', gameCharacterId: '154942192' },
      { nick: 'C', gameCharacterId: null }
    ];
    const calls = [];
    const invoke = async (cmd, args) => {
      if (cmd === 'layout_scan') return { targets: [], templateInDir: true };
      if (cmd === 'layout_create_missing') {
        calls.push(args);
        return { created: ['154942192.ini'], existed: ['2069946672.ini'], failed: [] };
      }
      return null;
    };
    try {
      bindLayoutPanel({ invoke, confirm: vi.fn().mockResolvedValue(true) });
      await tick();
      await tick();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        dir: 'D:\\Layout',
        template: 'D:\\Layout\\1.ini',
        ids: ['2069946672', '154942192'],
        protect: true
      });
      expect(document.getElementById('layout-result').textContent).toContain('Созданы layout по ID персонажей: 1');
      expect(document.getElementById('layout-result').textContent).toContain('154942192.ini');
    } finally {
      state.characters = prevChars;
    }
  });

  it('создаёт layout при сохранении персонажа и не повторяет запрос без изменений', async () => {
    mount();
    const prevChars = state.characters;
    state.characters = [{ nick: 'A', gameCharacterId: 1001 }];
    const calls = [];
    const invoke = async (cmd, args) => {
      if (cmd === 'layout_scan') return { targets: [], templateInDir: true };
      if (cmd === 'layout_create_missing') {
        calls.push(args);
        return {
          created: args.ids.includes('2002') ? ['2002.ini'] : [],
          existed: args.ids.includes('2002') ? ['1001.ini'] : ['1001.ini'],
          failed: []
        };
      }
      return null;
    };
    try {
      bindLayoutPanel({ invoke, confirm: vi.fn().mockResolvedValue(true) });
      await tick();
      await tick();
      expect(calls).toHaveLength(1);
      expect(calls[0].ids).toEqual(['1001']);

      // То же состояние сохраняется ещё раз — лишнего IPC нет.
      window.dispatchEvent(new CustomEvent('tf-persisted'));
      await tick();
      await tick();
      expect(calls).toHaveLength(1);

      // Добавили персонажа с новым ID — файл создаётся без перезапуска.
      state.characters.push({ nick: 'B', gameCharacterId: 2002 });
      window.dispatchEvent(new CustomEvent('tf-persisted'));
      await tick();
      await tick();
      expect(calls).toHaveLength(2);
      expect(calls[1].ids).toEqual(['1001', '2002']);
      expect(document.getElementById('layout-result').textContent).toContain('2002.ini');
    } finally {
      state.characters = prevChars;
    }
  });

  it('без подтверждения не применяет, с подтверждением — применяет', async () => {
    mount();
    const calls = [];
    const invoke = async cmd => {
      calls.push(cmd);
      if (cmd === 'layout_scan') return { targets: [{ name: 'a.ini', readOnly: false }], templateInDir: true };
      if (cmd === 'layout_apply') return { replaced: ['a.ini'], unchanged: [], failed: [], backupDir: 'B' };
      return null;
    };
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    bindLayoutPanel({ invoke, confirm });
    await tick();
    document.getElementById('layout-apply-btn').click();
    await tick();
    await tick();
    expect(calls).not.toContain('layout_apply');
    document.getElementById('layout-apply-btn').click();
    await tick();
    await tick();
    expect(calls).toContain('layout_apply');
    expect(document.getElementById('layout-result').textContent).toContain('заменено: 1');
    expect(confirm.mock.calls[0][0].text).toContain('systemsettings.ini');
  });
});

describe('Layout: выбор папки через проводник и автопоиск', () => {
  const tick = () => new Promise(r => setTimeout(r, 0));
  function mount() {
    document.body.innerHTML = `<div id="toast-root"></div>
      <div id="layout-folder-pick"><code id="layout-dir-view"></code></div>
      <input id="layout-dir" /><input id="layout-template" /><input id="layout-systemsettings" />
      <p id="layout-summary"></p><p id="layout-result"></p>
      <button id="layout-dir-btn"></button><button id="layout-autodetect-btn"></button>
      <button id="layout-template-btn"></button>`;
    state.settings.launcher.layoutDir = '';
    state.settings.launcher.layoutTemplate = '';
    state.settings.launcher.layoutSystemSettings = '';
  }

  it('автопоиск подставляет папку Layout, systemsettings и файл-образец', async () => {
    mount();
    const calls = [];
    const invoke = async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'layout_detect_paths')
        return { layoutDir: 'Y:\\PW\\Perfect World\\element\\userdata\\Layout', systemSettings: '', source: 'process' };
      if (cmd === 'layout_probe_dir')
        return {
          iniCount: 2,
          systemSettings: 'Y:\\PW\\Perfect World\\element\\userdata\\systemsettings.ini',
          template: 'Y:\\PW\\Perfect World\\element\\userdata\\Layout\\2069946672.ini'
        };
      if (cmd === 'layout_scan') return { targets: [], templateInDir: true };
      return null;
    };
    bindLayoutPanel({ invoke, confirm: vi.fn().mockResolvedValue(true) });
    await tick();
    document.getElementById('layout-autodetect-btn').click();
    await tick();
    await tick();
    await tick();
    expect(calls.some(([cmd]) => cmd === 'layout_detect_paths')).toBe(true);
    expect(state.settings.launcher.layoutDir).toBe('Y:\\PW\\Perfect World\\element\\userdata\\Layout');
    expect(state.settings.launcher.layoutSystemSettings).toBe(
      'Y:\\PW\\Perfect World\\element\\userdata\\systemsettings.ini'
    );
    expect(state.settings.launcher.layoutTemplate).toBe(
      'Y:\\PW\\Perfect World\\element\\userdata\\Layout\\2069946672.ini'
    );
    expect(document.getElementById('layout-dir-view').textContent).toContain('Layout');
  });

  it('проводник получает начальную папку и применяет выбор', async () => {
    mount();
    state.settings.launcher.layoutDir = 'D:\\PW\\Layout';
    let pickArgs = null;
    const invoke = async (cmd, args) => {
      if (cmd === 'layout_pick_folder') {
        pickArgs = args;
        return 'D:\\PW2\\Layout';
      }
      if (cmd === 'layout_probe_dir') return { iniCount: 1, systemSettings: null, template: null };
      if (cmd === 'layout_scan') return { targets: [], templateInDir: false };
      return null;
    };
    bindLayoutPanel({ invoke, confirm: vi.fn().mockResolvedValue(true) });
    await tick();
    document.getElementById('layout-dir-btn').click();
    await tick();
    await tick();
    await tick();
    expect(pickArgs?.initial).toBe('D:\\PW\\Layout');
    expect(state.settings.launcher.layoutDir).toBe('D:\\PW2\\Layout');
    expect(document.getElementById('layout-dir').value).toBe('D:\\PW2\\Layout');
  });
});
