// @ts-check
// js/modules/launcher/layoutPresets.js
// Модальное окно «Пресеты раскладок» в разделе Настройки → Layout игры:
// сохранить текущую раскладку как именованный пресет, переименовать/удалить,
// применить к файлу-образцу или сразу ко всем .ini в папке Layout.

import { state } from '../../core/state.js';
import { persist } from '../../core/storage.js';
import { toast, confirmModal } from '../../core/ui.js';
import { escapeHtml } from '../../core/utils.js';
import { openOverlay } from '../marathons/overlay.js';
import { layoutPaths, baseName } from './layoutSync.js';
import { createLayoutPreset, layoutPresetMeta, normalizeLayoutPresets, presetChanges } from './layoutPresetModel.js';

async function tauriInvoke(cmd, args) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(cmd, args);
}

function joinPath(dir, name) {
  const base = String(dir || '').replace(/[\\/]+$/, '');
  return base ? `${base}\\${name}` : name;
}

function presets() {
  if (!state.settings.launcher) state.settings.launcher = {};
  if (!Array.isArray(state.settings.launcher.layoutPresets)) state.settings.launcher.layoutPresets = [];
  return state.settings.launcher.layoutPresets;
}

function sourcePath(kind, name, dir, template) {
  if (kind === 'template') return template || '';
  return name ? joinPath(dir, name) : '';
}

/**
 * Открыть модальное окно пресетов.
 * @param {{ invoke?: Function, confirm?: Function, onChange?: () => void }} [deps]
 */
export function openLayoutPresets(deps = {}) {
  const invoke = deps.invoke || tauriInvoke;
  const ask = deps.confirm || confirmModal;
  const onChange = deps.onChange || (() => {});
  const ov = openOverlay({ title: '💾 Пресеты раскладок', wide: true });
  let sources = [];
  let busy = false;

  const renderShell = () => {
    ov.body.innerHTML = `
      <div class="lp-wrap">
        <p class="muted lp-intro">Пресет хранит координаты окон сохранённой раскладки. Его можно применить к файлу-образцу или сразу ко всем <code>.ini</code> в папке Layout — прежние файлы сохранятся в резервной копии, <code>systemsettings.ini</code> не меняется.</p>
        <section class="lp-save">
          <h4>Сохранить новый пресет</h4>
          <div class="lp-row">
            <label class="lp-field">Название
              <input class="input" type="text" id="lp-new-name" maxlength="80" placeholder="Например: Основной PvP" />
            </label>
            <label class="lp-field">Источник
              <select class="input" id="lp-new-source"></select>
            </label>
            <button type="button" class="btn primary" id="lp-save">💾 Сохранить пресет</button>
          </div>
          <p class="muted lp-status" id="lp-source-status"></p>
        </section>
        <section class="lp-list-section">
          <h4>Сохранённые пресеты <span class="muted" id="lp-count"></span></h4>
          <div id="lp-list" class="lp-list"></div>
        </section>
      </div>`;
    ov.foot.innerHTML = `<button type="button" class="btn" id="lp-close">Закрыть</button>`;
    ov.foot.querySelector('#lp-close')?.addEventListener('click', () => ov.close());
  };

  const fillSources = () => {
    const select = /** @type {HTMLSelectElement | null} */ (ov.body.querySelector('#lp-new-source'));
    const status = ov.body.querySelector('#lp-source-status');
    if (!select) return;
    select.innerHTML = sources.length
      ? sources
          .map(
            s =>
              `<option value="${escapeHtml(s.kind === 'template' ? 'template' : `file:${s.name}`)}">${escapeHtml(
                s.label
              )}</option>`
          )
          .join('')
      : '<option value="">Нет доступных .ini</option>';
    select.disabled = !sources.length;
    if (status) {
      status.textContent = sources.length
        ? `Доступно источников: ${sources.length}.`
        : 'Укажите папку Layout или файл-образец в настройках.';
    }
    const save = /** @type {HTMLButtonElement | null} */ (ov.body.querySelector('#lp-save'));
    if (save) save.disabled = !sources.length;
  };

  const renderList = () => {
    const list = ov.body.querySelector('#lp-list');
    const count = ov.body.querySelector('#lp-count');
    if (!list) return;
    const items = presets();
    if (count) count.textContent = items.length ? `(${items.length})` : '';
    if (!items.length) {
      list.innerHTML = '<p class="muted lp-empty">Пресетов пока нет. Сохраните текущую раскладку выше.</p>';
      return;
    }
    list.innerHTML = items
      .map(
        p => `<article class="lp-item" data-preset-id="${escapeHtml(p.id)}">
          <div class="lp-item-main">
            <input class="input lp-name-input" type="text" maxlength="80" value="${escapeHtml(p.name)}" aria-label="Название пресета" />
            <small class="muted">${escapeHtml(layoutPresetMeta(p))}</small>
          </div>
          <div class="lp-item-actions">
            <button type="button" class="btn ghost small" data-lp-action="rename">Сохранить имя</button>
            <button type="button" class="btn secondary small" data-lp-action="apply-template" title="Записать координаты пресета в файл-образец">В шаблон</button>
            <button type="button" class="btn primary small" data-lp-action="apply-all" title="Записать в шаблон и скопировать во все .ini папки">Во все .ini…</button>
            <button type="button" class="btn ghost small" data-lp-action="delete">Удалить</button>
          </div>
        </article>`
      )
      .join('');
  };

  const loadSources = async () => {
    const { dir, template } = layoutPaths();
    sources = [];
    if (template) {
      sources.push({ kind: 'template', label: `Файл-образец — ${baseName(template)}` });
    }
    if (dir) {
      try {
        const report = await invoke('layout_scan', { dir, template: template || null });
        for (const t of report?.targets || []) {
          if (!t?.name) continue;
          sources.push({ kind: 'file', name: t.name, label: `${t.name}${t.readOnly ? ' (только чтение)' : ''}` });
        }
      } catch (e) {
        toast(String(e?.message || e), 'error');
      }
    }
    fillSources();
  };

  const savePreset = async () => {
    if (busy) return;
    const nameInput = /** @type {HTMLInputElement | null} */ (ov.body.querySelector('#lp-new-name'));
    const sourceSelect = /** @type {HTMLSelectElement | null} */ (ov.body.querySelector('#lp-new-source'));
    const name = String(nameInput?.value || '').trim();
    const value = sourceSelect?.value || '';
    const { dir, template, systemSettings } = layoutPaths();
    if (!name) {
      toast('Введите название пресета.', 'warning');
      nameInput?.focus();
      return;
    }
    if (!sources.length || !value) {
      toast('Нет файла-источника: укажите папку Layout или файл-образец.', 'warning');
      return;
    }
    const kind = value === 'template' ? 'template' : 'file';
    const fileName = kind === 'file' ? value.slice('file:'.length) : '';
    const path = sourcePath(kind, fileName, dir, template);
    if (!path) {
      toast('Не удалось определить путь источника.', 'warning');
      return;
    }
    busy = true;
    try {
      const read = await invoke('layout_read', { path, systemSettings: systemSettings || null });
      const preset = createLayoutPreset(name, read?.entries || [], baseName(path));
      if (!preset) {
        toast('В файле нет подходящих координат окон.', 'warning');
        return;
      }
      if (presets().some(p => p.name.toLowerCase() === preset.name.toLowerCase())) {
        const ok = await ask({
          title: 'Пресет уже есть',
          text: `Пресет «${preset.name}» уже существует. Заменить его новым снимком?`,
          okText: 'Заменить',
          danger: true
        });
        if (!ok) return;
        state.settings.launcher.layoutPresets = presets().filter(
          p => p.name.toLowerCase() !== preset.name.toLowerCase()
        );
      }
      presets().unshift(preset);
      state.settings.launcher.layoutPresets = normalizeLayoutPresets(presets());
      await persist();
      if (nameInput) nameInput.value = '';
      renderList();
      toast(`Пресет «${preset.name}» сохранён.`, 'success');
    } catch (e) {
      toast(String(e?.message || e), 'error');
    } finally {
      busy = false;
    }
  };

  const applyPreset = async (preset, all) => {
    if (busy) return;
    const { dir, template } = layoutPaths();
    if (!template) {
      toast('Сначала выберите файл-образец в настройках Layout.', 'warning');
      return;
    }
    if (all && !dir) {
      toast('Сначала укажите папку Layout.', 'warning');
      return;
    }
    const ok = await ask({
      title: all ? 'Применить пресет ко всем файлам?' : 'Применить пресет к шаблону?',
      text: all
        ? `Пресет «${preset.name}» (${preset.entries.length} окон) будет записан в файл-образец «${baseName(template)}», затем скопирован поверх всех .ini в папке «${dir}». На файлы встанет «только для чтения». Прежние версии сохранятся в резервной копии.`
        : `Пресет «${preset.name}» (${preset.entries.length} окон) будет записан в файл-образец «${baseName(template)}». Остальные файлы не изменятся. Прежняя версия шаблона сохранится в резервной копии.`,
      okText: all ? 'Применить ко всем' : 'Применить',
      danger: all
    });
    if (!ok) return;
    busy = true;
    try {
      const changes = presetChanges(preset);
      await invoke('layout_write', { path: template, changes, protect: false });
      if (all) {
        const report = await invoke('layout_apply', { dir, template });
        const r = report?.replaced?.length || 0;
        const u = report?.unchanged?.length || 0;
        const f = report?.failed?.length || 0;
        toast(
          `Пресет применён: заменено ${r}, без изменений ${u}${f ? `, ошибок ${f}` : ''}.`,
          f ? 'warning' : 'success',
          5000
        );
      } else {
        toast(`Пресет «${preset.name}» записан в шаблон.`, 'success');
      }
      onChange();
    } catch (e) {
      toast(String(e?.message || e), 'error');
    } finally {
      busy = false;
    }
  };

  renderShell();
  renderList();
  void loadSources();

  ov.body.addEventListener('click', async e => {
    const target = /** @type {HTMLElement | null} */ (e.target);
    const btn = /** @type {HTMLElement | null} */ (target?.closest?.('[data-lp-action]'));
    if (btn) {
      const item = /** @type {HTMLElement | null} */ (btn.closest('.lp-item'));
      const id = item?.dataset.presetId || '';
      const preset = presets().find(p => p.id === id);
      if (!preset) return;
      const action = btn.dataset.lpAction || '';
      if (action === 'apply-template') {
        await applyPreset(preset, false);
      } else if (action === 'apply-all') {
        await applyPreset(preset, true);
      } else if (action === 'rename') {
        const input = /** @type {HTMLInputElement | null} */ (item.querySelector('.lp-name-input'));
        const name = String(input?.value || '')
          .trim()
          .replace(/\s+/g, ' ')
          .slice(0, 80);
        if (!name) {
          toast('Введите название пресета.', 'warning');
          input?.focus();
          return;
        }
        const duplicate = presets().some(p => p.id !== preset.id && p.name.toLowerCase() === name.toLowerCase());
        if (duplicate) {
          toast('Пресет с таким названием уже есть.', 'warning');
          return;
        }
        preset.name = name;
        await persist();
        renderList();
        toast('Имя пресета сохранено.', 'success');
      } else if (action === 'delete') {
        const ok = await ask({
          title: 'Удалить пресет?',
          text: `Пресет «${preset.name}» будет удалён из списка. Файлы раскладки не меняются.`,
          okText: 'Удалить',
          danger: true
        });
        if (!ok) return;
        state.settings.launcher.layoutPresets = presets().filter(p => p.id !== preset.id);
        await persist();
        renderList();
        toast('Пресет удалён.', 'info');
      }
      return;
    }
    if (/** @type {HTMLElement | null} */ (e.target)?.id === 'lp-save') {
      await savePreset();
    }
  });

  return ov;
}
