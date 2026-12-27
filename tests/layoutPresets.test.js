// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { state } from '../js/core/state.js';
import { openLayoutPresets } from '../js/modules/launcher/layoutPresets.js';

vi.mock('../js/core/storage.js', () => ({ persist: vi.fn(async () => {}) }));

const tick = () => new Promise(r => setTimeout(r, 0));

describe('Layout: модальное окно пресетов', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="modal-root"></div><div id="toast-root"></div>';
    state.settings.launcher.layoutDir = 'D:\\Layout';
    state.settings.launcher.layoutTemplate = 'D:\\Layout\\base.ini';
    state.settings.launcher.layoutPresets = [];
  });

  it('сохраняет снимок шаблона и применяет пресет к шаблону', async () => {
    const calls = [];
    const invoke = vi.fn(async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'layout_scan') return { targets: [{ name: 'other.ini', readOnly: false }], templateInDir: true };
      if (cmd === 'layout_read')
        return {
          path: args.path,
          name: 'base.ini',
          entries: [
            { name: 'Win_Chat', x: 0, y: 68.285713 },
            { name: 'Win_Main', x: 87.734375, y: 96.428574 }
          ],
          refWidth: 2560,
          refHeight: 1400,
          readOnly: false
        };
      if (cmd === 'layout_write')
        return { path: args.path, changed: args.changes.length, backup: 'B', readOnly: false };
      if (cmd === 'layout_apply') return { replaced: ['other.ini'], unchanged: [], failed: [], backupDir: 'B' };
      return null;
    });
    const confirm = vi.fn().mockResolvedValue(true);
    const onChange = vi.fn();
    const ov = openLayoutPresets({ invoke, confirm, onChange });
    await tick();
    await tick();
    const nameInput = document.querySelector('#lp-new-name');
    nameInput.value = 'Основной';
    document.querySelector('#lp-save').click();
    await tick();
    await tick();
    expect(state.settings.launcher.layoutPresets).toHaveLength(1);
    expect(state.settings.launcher.layoutPresets[0].name).toBe('Основной');
    expect(state.settings.launcher.layoutPresets[0].entries).toHaveLength(2);
    expect(document.querySelectorAll('.lp-item')).toHaveLength(1);

    document.querySelector('[data-lp-action="apply-template"]').click();
    await tick();
    await tick();
    const write = calls.find(([cmd]) => cmd === 'layout_write');
    expect(write[1].path).toBe('D:\\Layout\\base.ini');
    expect(write[1].changes).toEqual([
      { name: 'Win_Chat', x: 0, y: 68.285713 },
      { name: 'Win_Main', x: 87.734375, y: 96.428574 }
    ]);
    expect(onChange).toHaveBeenCalled();

    document.querySelector('[data-lp-action="apply-all"]').click();
    await tick();
    await tick();
    expect(calls.some(([cmd]) => cmd === 'layout_apply')).toBe(true);
    expect(confirm.mock.calls.at(-1)[0].text).toContain('всех .ini');
    ov.close();
  });

  it('переименовывает и удаляет пресет', async () => {
    state.settings.launcher.layoutPresets = [
      { id: 'p1', name: 'Старый', source: 'a.ini', savedAt: '2026-12-27T00:00:00.000Z', entries: [['Win_Chat', 0, 50]] }
    ];
    const invoke = vi.fn(async cmd => (cmd === 'layout_scan' ? { targets: [], templateInDir: true } : null));
    const ov = openLayoutPresets({ invoke, confirm: vi.fn().mockResolvedValue(true) });
    await tick();
    const input = document.querySelector('.lp-name-input');
    input.value = 'Новый';
    document.querySelector('[data-lp-action="rename"]').click();
    await tick();
    expect(state.settings.launcher.layoutPresets[0].name).toBe('Новый');
    document.querySelector('[data-lp-action="delete"]').click();
    await tick();
    expect(state.settings.launcher.layoutPresets).toHaveLength(0);
    expect(document.querySelector('.lp-empty')).not.toBeNull();
    ov.close();
  });
});
