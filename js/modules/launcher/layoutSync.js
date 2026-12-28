// Настройки → Запуск игры → «Layout»: образец раскладки интерфейса копируется поверх остальных .ini
// в папке Layout игры, и на них ставится «только для чтения». Файлы меняет Rust (src-tauri/src/layout_sync.rs).
//
// Позже сюда же можно добавить настройки окна из systemsettings.ini (разрешение, FullScreen и т. п.):
// файл лежит рядом, но Layout его намеренно не трогает.

import { state } from '../../core/state.js';
import { persist } from '../../core/storage.js';
import { toast, confirmModal } from '../../core/ui.js';
import { characterLayoutIds } from './layoutPresetModel.js';

async function tauriInvoke(cmd, args) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(cmd, args);
}

/** Пути из настроек (Настройки → Запуск игры → Layout). */
export function layoutPaths(settings = state.settings) {
  const l = settings?.launcher || {};
  return {
    dir: String(l.layoutDir || '').trim(),
    template: String(l.layoutTemplate || '').trim(),
    systemSettings: String(l.layoutSystemSettings || '').trim()
  };
}

/** Имя файла из полного пути (Windows и обычные слеши). */
export function baseName(path) {
  return (
    String(path || '')
      .split(/[\\/]/)
      .filter(Boolean)
      .pop() || ''
  );
}

function plural(n, one, few, many) {
  const m10 = n % 10,
    m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}

/** @param {{ targets: Array<{ name: string, readOnly: boolean }>, templateInDir: boolean }} report */
export function layoutSummaryText(report, template = '') {
  const n = report?.targets?.length || 0;
  if (!n) return 'В папке нет других файлов .ini: менять нечего.';
  const ro = report.targets.filter(f => f.readOnly).length;
  const files = `${n} ${plural(n, 'файл', 'файла', 'файлов')}`;
  const tail = ro ? ` Из них «только для чтения» уже: ${ro}.` : '';
  const tpl = template ? ` Образец: ${baseName(template)}.` : ' Выберите файл-образец.';
  return `Будет заменено: ${files}.${tail}${tpl}`;
}

/** @param {{ replaced: string[], unchanged: string[], failed: Array<{ name: string, error: string }>, backupDir?: string|null }} report */
export function layoutApplyText(report) {
  const parts = [];
  const r = report?.replaced?.length || 0;
  const u = report?.unchanged?.length || 0;
  const f = report?.failed?.length || 0;
  if (r) parts.push(`заменено: ${r}`);
  if (u) parts.push(`уже совпадали: ${u}`);
  if (f)
    parts.push(
      `с ошибкой: ${f} (${report.failed
        .slice(0, 3)
        .map(x => `${x.name} — ${x.error}`)
        .join('; ')})`
    );
  if (!parts.length) return 'Менять было нечего.';
  const backup = report?.backupDir ? ` Прежние файлы сохранены в копии: ${report.backupDir}` : '';
  return `Готово: ${parts.join(', ')}.${backup}`;
}

const errText = e => String(e?.message || e);

/** Создать недостающие `<gameCharacterId>.ini` для всех персонажей с известным числовым ID. */
export async function createMissingCharacterLayouts(invoke, dir, template, characters = state.characters || []) {
  if (!dir || !template) return { ids: [], skipped: [], report: null };
  const { ids, skipped } = characterLayoutIds(characters);
  if (!ids.length) return { ids, skipped, report: null };
  const report = await invoke('layout_create_missing', { dir, template, ids, protect: true });
  return { ids, skipped, report };
}

/** Один обработчик tf-persisted на приложение: персонажи могли измениться при сохранении/импорте. */
let activePersistedSync = null;
let persistedSyncBound = false;
function bindPersistedSync(fn) {
  activePersistedSync = fn;
  if (persistedSyncBound) return;
  persistedSyncBound = true;
  window.addEventListener('tf-persisted', () => {
    try {
      activePersistedSync?.();
    } catch {
      /* автосоздание layout не должно ломать сохранение состояния */
    }
  });
}

/**
 * Привязывает панель «Layout» в настройках. Поля путей сохраняет общий обработчик настроек (data-setting),
 * здесь — кнопки выбора, просмотр списка и применение.
 * @param {{ invoke?: Function, confirm?: Function }} [deps]
 */
export function bindLayoutPanel(deps = {}) {
  const invoke = deps.invoke || tauriInvoke;
  const ask = deps.confirm || confirmModal;
  const $ = id => document.getElementById(id);
  const dirInput = $('layout-dir');
  const tplInput = $('layout-template');
  const sysInput = $('layout-systemsettings');
  const summary = $('layout-summary');
  const result = $('layout-result');
  if (!dirInput || !tplInput) return null;

  const setPath = async (key, input, value) => {
    state.settings.launcher[key] = value;
    input.value = value;
    await persist();
    await refresh();
  };

  let lastAutoKey = '';
  let autoRun = null;
  let autoRunKey = '';

  const autoKeyFor = (dir, template) => {
    const { ids } = characterLayoutIds(state.characters || []);
    return `${dir}\n${template}\n${ids.join(',')}`;
  };

  const createdLayoutsText = (created, template) => {
    const shown = created.slice(0, 6).join(', ') + (created.length > 6 ? ` и ещё ${created.length - 6}` : '');
    return `Созданы layout по ID персонажей: ${created.length} (${shown}; образец ${baseName(template)}) — «только для чтения».`;
  };

  /**
   * Автоматически создаёт недостающие `<gameCharacterId>.ini` для персонажей с числовым ID.
   * Одинаковый набор (папка + образец + ID) не дёргает Rust повторно на каждое сохранение.
   */
  async function ensureCharacterLayouts({ force = false } = {}) {
    const { dir, template } = layoutPaths();
    if (!dir || !template) return null;
    const key = autoKeyFor(dir, template);
    if (!force && key === lastAutoKey) return null;
    if (autoRun && autoRunKey === key) return autoRun;
    lastAutoKey = key;
    const run = (async () => {
      try {
        const res = await createMissingCharacterLayouts(invoke, dir, template);
        const created = res?.report?.created || [];
        if (created.length && result) result.textContent = createdLayoutsText(created, template);
        return res;
      } catch {
        if (lastAutoKey === key) lastAutoKey = '';
        return null;
      }
    })();
    autoRun = run;
    autoRunKey = key;
    try {
      return await run;
    } finally {
      if (autoRun === run) {
        autoRun = null;
        autoRunKey = '';
      }
    }
  }

  async function refresh({ forceLayouts = true } = {}) {
    if (!summary) return;
    const { dir, template } = layoutPaths();
    if (!dir) {
      summary.textContent = 'Укажите папку Layout.';
      return;
    }
    try {
      const report = await invoke('layout_scan', { dir, template: template || null });
      summary.textContent = layoutSummaryText(report, template);
    } catch (e) {
      summary.textContent = `⚠️ ${errText(e)}`;
    }
    // Персонажам с известным числовым ID сразу создаём недостающие <ID>.ini.
    return ensureCharacterLayouts({ force: forceLayouts });
  }

  async function pick(cmd, key, input, initial) {
    try {
      const path = await invoke(cmd, { initial: initial || null });
      if (path) await setPath(key, input, path);
    } catch (e) {
      toast(errText(e), 'error');
    }
  }

  const syncDirView = () => {
    const view = $('layout-dir-view');
    if (view) view.textContent = dirInput.value.trim() || 'Папка Layout не выбрана';
    const box = $('layout-folder-pick');
    if (box) box.classList.toggle('is-empty', !dirInput.value.trim());
  };
  const dirnameOf = value => {
    const text = String(value || '').trim();
    const at = Math.max(text.lastIndexOf('\\'), text.lastIndexOf('/'));
    return at > 0 ? text.slice(0, at) : '';
  };
  const applyProbe = async (dir, previousDir = '') => {
    let probe;
    try {
      probe = await invoke('layout_probe_dir', { dir });
    } catch {
      probe = null;
    }
    if (!probe) return null;
    const launcher = state.settings.launcher;
    if (probe.systemSettings) {
      launcher.layoutSystemSettings = probe.systemSettings;
      if (sysInput) sysInput.value = probe.systemSettings;
    }
    const oldTemplate = String(launcher.layoutTemplate || '').trim();
    const templateInsideOld = previousDir && oldTemplate.toLowerCase().startsWith(previousDir.toLowerCase());
    if (probe.template && (!oldTemplate || templateInsideOld)) {
      launcher.layoutTemplate = probe.template;
      tplInput.value = probe.template;
    }
    return probe;
  };
  const applyDir = async (path, { detect = false } = {}) => {
    const launcher = state.settings.launcher;
    const previousDir = String(launcher.layoutDir || '').trim();
    launcher.layoutDir = path;
    dirInput.value = path;
    syncDirView();
    await applyProbe(path, previousDir);
    await persist();
    await refresh();
    if (detect) toast(`Папка Layout найдена: ${path}`, 'success');
  };

  // Изменение списка персонажей (создание, правка ID, импорт) сохраняется через persist →
  // сразу создаём новые <ID>.ini, не дожидаясь перезапуска или ручной кнопки.
  bindPersistedSync(() => {
    ensureCharacterLayouts();
  });

  syncDirView();
  dirInput.addEventListener('input', syncDirView);
  $('layout-dir-btn')?.addEventListener('click', async () => {
    const { dir, template, systemSettings } = layoutPaths();
    const initial = dir || dirnameOf(systemSettings) || dirnameOf(template);
    try {
      const path = await invoke('layout_pick_folder', { initial: initial || null });
      if (path) await applyDir(path);
    } catch (e) {
      toast(errText(e), 'error');
    }
  });
  $('layout-autodetect-btn')?.addEventListener('click', async () => {
    try {
      const found = await invoke('layout_detect_paths');
      if (!found?.layoutDir) {
        toast('Запущенная игра не найдена. Запустите клиент игры или выберите папку Layout вручную.', 'warning', 5000);
        return;
      }
      await applyDir(found.layoutDir, { detect: true });
    } catch (e) {
      toast(errText(e), 'error');
    }
  });
  $('layout-template-btn')?.addEventListener('click', () =>
    pick('layout_pick_file', 'layoutTemplate', tplInput, layoutPaths().dir)
  );
  $('layout-systemsettings-btn')?.addEventListener('click', () => {
    if (sysInput) pick('layout_pick_systemsettings', 'layoutSystemSettings', sysInput, layoutPaths().dir);
  });
  dirInput.addEventListener('change', async () => {
    syncDirView();
    const dir = dirInput.value.trim();
    if (dir) {
      await applyProbe(dir, '');
      await persist();
      await refresh();
    }
  });
  tplInput.addEventListener('change', () => refresh());
  sysInput?.addEventListener('change', () => refresh());

  $('layout-editor-btn')?.addEventListener('click', async () => {
    try {
      const mod = await import('./layoutEditor.js');
      await mod.openLayoutEditor({
        onChange: async () => {
          await refresh();
        }
      });
    } catch (e) {
      toast(errText(e), 'error');
    }
  });

  $('layout-presets-btn')?.addEventListener('click', async () => {
    try {
      const mod = await import('./layoutPresets.js');
      mod.openLayoutPresets({
        onChange: async () => {
          await refresh();
        }
      });
    } catch (e) {
      toast(errText(e), 'error');
    }
  });

  $('layout-systemsettings-open-btn')?.addEventListener('click', async () => {
    try {
      const mod = await import('./systemSettingsModal.js');
      mod.openSystemSettings({
        onChange: async () => {
          await refresh();
        }
      });
    } catch (e) {
      toast(errText(e), 'error');
    }
  });

  $('layout-create-missing-btn')?.addEventListener('click', async () => {
    const { dir, template } = layoutPaths();
    if (!dir || !template) {
      toast('Укажите папку Layout и файл-образец.', 'warning');
      return;
    }
    const { ids, skipped } = characterLayoutIds(state.characters || []);
    if (!ids.length) {
      toast('Ни у одного персонажа не заполнен числовой игровой ID (gameCharacterId).', 'warning');
      return;
    }
    try {
      const ok = await ask({
        title: 'Создать недостающие layout?',
        text: `В папке «${dir}» будут созданы файлы вида «<ID>.ini» из файла-образца «${baseName(template)}» для персонажей с игровым ID: ${ids.length}. Уже существующие файлы не изменяются. Файлы получат «только для чтения», чтобы игра их не перезаписала. Персонажи без ID (${skipped.length}) будут пропущены.`,
        okText: 'Создать',
        danger: false
      });
      if (!ok) return;
      const report = await invoke('layout_create_missing', { dir, template, ids, protect: true });
      const created = report?.created?.length || 0;
      const existed = report?.existed?.length || 0;
      const failed = report?.failed || [];
      const text = `Недостающие layout: создано ${created}, уже были ${existed}${
        failed.length
          ? `, ошибок ${failed.length} (${failed
              .slice(0, 3)
              .map(f => `${f.name} — ${f.error}`)
              .join('; ')})`
          : ''
      }. Персонажей без ID: ${skipped.length}.`;
      if (result) result.textContent = text;
      toast(text, failed.length ? 'warning' : 'success', 6000);
      await refresh({ forceLayouts: false });
    } catch (e) {
      toast(errText(e), 'error');
    }
  });

  $('layout-apply-btn')?.addEventListener('click', async () => {
    const { dir, template } = layoutPaths();
    if (!dir || !template) {
      toast('Укажите папку Layout и файл-образец.', 'warning');
      return;
    }
    try {
      const scan = await invoke('layout_scan', { dir, template });
      const n = scan.targets.length;
      if (!n) {
        toast('В папке нет других файлов .ini: менять нечего.', 'info');
        return;
      }
      // Открытые окна игры не мешают: применяем сразу, как нажали. Раньше здесь был отказ от
      // действия («сначала закройте окна»), из-за чего раскладку нельзя было сменить, не
      // закрыв игру. Удерживает результат не это, а пометка «только для чтения», которую
      // ставит `layout_apply`: файл с такой пометкой нельзя ни перезаписать, ни удалить,
      // ни создать заново, поэтому игра не затрёт раскладку своей при выходе.
      const ok = await ask({
        title: 'Заменить layout?',
        text: `Файл «${baseName(template)}» будет скопирован поверх ${n} ${plural(n, 'файла', 'файлов', 'файлов')} в папке «${dir}», и на них встанет «только для чтения» — игра не перезапишет их своей раскладкой. Прежние файлы сохранятся в резервной копии «Документы\\Твиноферма\\layout_backups». Файл systemsettings.ini не меняется.`,
        okText: 'Заменить',
        danger: true
      });
      if (!ok) return;
      const report = await invoke('layout_apply', { dir, template });
      let createdById = 0;
      try {
        const byId = await createMissingCharacterLayouts(invoke, dir, template);
        createdById = byId?.report?.created?.length || 0;
      } catch {
        /* создание по ID не должно отменять уже выполненное применение */
      }
      const text = layoutApplyText(report) + (createdById ? ` Создано layout по ID персонажей: ${createdById}.` : '');
      if (result) result.textContent = text;
      toast(text, report.failed?.length ? 'warning' : 'success', 5000);
      await refresh({ forceLayouts: false });
    } catch (e) {
      toast(errText(e), 'error');
    }
  });

  $('layout-unlock-btn')?.addEventListener('click', async () => {
    const { dir, template } = layoutPaths();
    if (!dir) {
      toast('Укажите папку Layout.', 'warning');
      return;
    }
    try {
      const done = await invoke('layout_unlock', { dir, template: template || null });
      const text = done.length
        ? `«Только для чтения» снято с файлов: ${done.length}.`
        : 'Все файлы и так доступны для записи.';
      if (result) result.textContent = text;
      toast(text, 'info');
      await refresh();
    } catch (e) {
      toast(errText(e), 'error');
    }
  });

  refresh();
  return { refresh };
}
