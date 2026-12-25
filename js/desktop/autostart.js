// js/desktop/autostart.js
// Автозапуск вместе с Windows: переключатели в «Настройки → Трей и фоновые проверки».
// Автозапуск всегда создаётся через Планировщик заданий с наивысшими правами (Rust:
// src-tauri/src/autostart.rs); режим «в трее» хранится в команде запуска.

import { toast, confirmModal } from '../core/ui.js';

async function tauriInvoke(cmd, args) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(cmd, args);
}

const errText = e => String(e?.message || e);

/**
 * Ответ Rust: что сейчас записано в автозагрузке.
 * @typedef {{ supported: boolean, enabled: boolean, minimized: boolean, path: string, current: boolean, broken: boolean, admin: boolean, selfElevated: boolean }} AutostartInfo
 */

/** @param {{ invoke?: Function }} [deps] @returns {Promise<AutostartInfo>} */
export function getAutostart(deps = {}) {
  return (deps.invoke || tauriInvoke)('autostart_status');
}

/** @param {{ invoke?: Function }} [deps] @returns {Promise<AutostartInfo>} */
export function setAutostart(enabled, minimized, admin, deps = {}) {
  return (deps.invoke || tauriInvoke)('autostart_set', { enabled: !!enabled, minimized: !!minimized, admin: !!admin });
}

/**
 * Перезапуск приложения с правами администратора.
 *
 * Зачем, если автозапуск от администратора уже настроен: автозапуск работает, а вот ручной
 * запуск (ярлык, «Пуск») и перезапуск после обновления — обычные. Приложение само повысить
 * права не умеет, и без них оно не может ни подписать, ни закрыть окна игры, запущенные с
 * правами администратора. Раньше это выходило только вручную, каждый раз.
 *
 * @param {boolean} minimized запускать сразу в трей — как при автозапуске
 * @param {{ invoke?: Function }} [deps]
 * @returns {Promise<boolean>} `false`, если приложение уже администратор и перезапуск не нужен
 */
export function relaunchElevated(minimized, deps = {}) {
  return (deps.invoke || tauriInvoke)('launcher_relaunch_elevated', { minimized: !!minimized });
}

/**
 * Пояснение под переключателями: где именно живёт запись автозапуска.
 *
 * Отдельно говорим, где её искать: при запуске от администратора записью Планировщика
 * («Диспетчер задач → Автозагрузка» показывает только записи реестра и папки «Автозагрузка»
 * и потому её не видит), иначе выглядит как «автозагрузка не работает».
 *
 * @param {{ taskName?: string }} [info] состояние автозапуска
 * @param {{ alwaysAdmin?: boolean }} [options] `alwaysAdmin` — автозапуск всегда
 *   работает от администратора через Планировщик заданий.
 */
export function autostartNote(info, options = {}) {
  if (!info?.supported) return 'Автозапуск доступен только в Windows.';
  const alwaysAdmin = !!options.alwaysAdmin;
  const head = alwaysAdmin ? 'Автозапуск всегда работает от администратора. ' : '';
  const now = info.selfElevated ? 'Сейчас Твиноферма запущена от администратора. ' : '';
  if (!info.enabled) return `${head}${now}Выключен.`;
  const how = info.minimized ? 'сразу в трей, без окна' : 'с окном';
  const warning =
    alwaysAdmin && !info.admin
      ? ' Внимание: текущая запись без прав администратора — выключите и включите автозапуск заново или нажмите «Перезапустить от администратора».'
      : '';
  if (!info.current)
    return `${head}${now}Включён (${how}), но запись ведёт на другую копию: ${info.path}. Чтобы привязать к этой копии, выключите и включите снова.${warning}`;
  const taskName = info.taskName || 'Tvinoferma autostart';
  const where = info.admin
    ? `Запись: Планировщик заданий → «${taskName}» (Панель управления → Планировщик заданий). В «Диспетчере задач → Автозагрузка» её не видно — там только записи реестра и папки «Автозагрузка».`
    : 'Запись: «Диспетчер задач → Автозагрузка», имя — Tvinoferma.';
  return `${head}${now}Включён${info.admin ? ' от администратора' : ''}: при входе в Windows Твиноферма запустится ${how}. ${where}${warning}`;
}

/**
 * Если программу переустановили или перенесли и запись автозапуска указывает на несуществующий файл — перезаписываем её.
 * @returns {Promise<AutostartInfo | null>} обновлённое состояние или `null`, если чинить нечего
 */
export async function healAutostart(info, deps = {}, options = {}) {
  if (!info?.supported || !info.enabled) return null;
  const alwaysAdmin = !!options.alwaysAdmin;
  const wantAdmin = alwaysAdmin || info.admin;
  if (info.broken) {
    // Старое задание от администратора без своих прав молча не пересоздаём: это вызвало бы
    // неожиданный запрос UAC. Если приложение уже администратор — можно починить сразу.
    if (info.admin && !info.selfElevated) return null;
    return setAutostart(true, info.minimized, wantAdmin, deps);
  }
  // Старая запись Run без прав: переводим на Планировщик только когда уже есть права,
  // иначе оставляем предупреждение в подсказке (пользователь сам нажмёт перезапуск).
  if (alwaysAdmin && !info.admin) {
    if (!info.selfElevated) return null;
    return setAutostart(true, info.minimized, true, deps);
  }
  return null;
}

/** Подключает переключатели. Вне приложения (в браузере) блок остаётся скрытым. */
export async function bindAutostart(deps = {}) {
  const block = document.getElementById('autostart-block');
  const on = document.getElementById('autostart-enabled');
  const min = document.getElementById('autostart-minimized');
  const adm = document.getElementById('autostart-admin');
  const note = document.getElementById('autostart-note');
  const relaunch = document.getElementById('autostart-relaunch');
  if (!block || !on || !min || !adm) return;
  if (!deps.invoke && !window.__TAURI_INTERNALS__) return;
  const invoke = deps.invoke || tauriInvoke;
  // Автозапуск всегда работает от администратора: Warden и управление окнами игры
  // требуют повышенных прав. Общий тестовый профиль автозапуск не меняет.
  const rawProfile = deps.profile ?? (await invoke('app_build_profile').catch(() => 'stable'));
  const alwaysAdmin = typeof rawProfile === 'string' ? rawProfile !== 'acceptance-shared' : true;
  let currentInfo = null;

  const show = info => {
    currentInfo = info;
    block.hidden = !info.supported;
    on.checked = info.enabled;
    min.checked = info.minimized;
    adm.checked = info.admin || alwaysAdmin;
    min.disabled = !info.enabled;
    // Переключатель администратора закреплён: без прав автозапуск не сможет работать
    // с Warden и окнами игры от администратора.
    adm.disabled = alwaysAdmin || !info.enabled;
    if (note) note.textContent = autostartNote(info, { alwaysAdmin });
    // Кнопка перезапуска нужна ровно тогда, когда прав нет, а пользователь их хочет.
    // Если уже администратор — вопрос снят, и лишний запрос UAC показывать незачем.
    if (relaunch) {
      relaunch.hidden = !info.supported;
      relaunch.disabled = !!info.selfElevated;
      relaunch.textContent = info.selfElevated ? '✓ Уже от администратора' : '🔄 Перезапустить от администратора';
    }
  };

  try {
    let info = await getAutostart(deps);
    info = (await healAutostart(info, deps, { alwaysAdmin })) || info;
    show(info);
  } catch (e) {
    console.warn('[AUTOSTART]', e);
    return;
  }

  const apply = async () => {
    on.disabled = min.disabled = adm.disabled = true;
    if ((alwaysAdmin || adm.checked || currentInfo?.admin) && currentInfo && !currentInfo.selfElevated)
      toast('Windows спросит разрешение на изменение автозапуска от администратора', 'info', 5000);
    try {
      show(await setAutostart(on.checked, min.checked, adm.checked, deps));
    } catch (e) {
      toast(`Автозапуск: ${errText(e)}`, 'error', 6000);
      try {
        show(await getAutostart(deps));
      } catch {
        /* оставляем как есть */
      }
    } finally {
      on.disabled = false;
      min.disabled = !on.checked;
      // Автозапуск всегда работает от администратора: переключатель остаётся
      // закрытым навсегда. Если вернуть ему доступность после записи, человек
      // снимет галочку и следующим запуском получит сборку без прав.
      adm.disabled = alwaysAdmin ? true : !on.checked;
      if (alwaysAdmin) adm.checked = true;
    }
  };
  on.addEventListener('change', apply);
  min.addEventListener('change', apply);
  adm.addEventListener('change', apply);

  relaunch?.addEventListener('click', async () => {
    if (relaunch.disabled) return;
    const ok = await confirmModal({
      title: 'Перезапустить от администратора?',
      text:
        'Windows спросит разрешение. Твиноферма закроется и откроется заново с правами ' +
        'администратора — иначе она не может подписывать и закрывать окна игры, запущенные с правами администратора.',
      okText: 'Перезапустить',
      danger: false
    });
    if (!ok) return;
    relaunch.disabled = true;
    try {
      // Приложение само себя завершит после успешного запуска новой копии — здесь ждать нечего.
      await relaunchElevated(min.checked, deps);
    } catch (e) {
      toast(`Перезапуск от администратора: ${errText(e)}`, 'error', 6000);
      relaunch.disabled = false;
    }
  });
}
