// js/modules/gameMacros/partyAssembly.js
// «Собрать пати»: приглашение участников по откалиброванным точкам интерфейса клиента.
//
// Сценарий:
// - ПЛ открывает окно пати, вводит ник участника из карточки и нажимает приглашение;
// - своим персонажам с запущенным окном открывается приглашение («!») и подтверждение («Да»);
// - своим без окна и внешним никам из сохранённых групп отправляется только приглашение;
// - ПЛ не приглашает сам себя; группы ников общие для всех пати.
//
// Это автоматизация клиента: координаты, ввод текста и клики. Правила сервера могут её
// запрещать; запуск только после подтверждения пользователя и с аварийной остановкой.

import { state } from '../../core/state.js';
import { escapeHtml } from '../../core/utils.js';
import { persist } from '../../core/storage.js';
import { openOverlay } from '../marathons/overlay.js';
import { runningWindows, refreshRunningWindows } from '../launcher/runningWindows.js';
import { wardenGameNicknames } from '../warden/liveSync.js';
import { config, runPartyAssembly, stop, pickPoint, configure, snapshot, inspectPartyAssembly } from './runtime.js';
import { partyAssemblyPlan, PARTY_POINT_NAMES, enabledNickGroupNicks } from './partyPlan.js';
import { openKeyboardPicker } from './keyboardPicker.js';
import { chord, normalizeGameMacros, normalizeNickGroups } from './model.js';
import { readPartyAssemblyLog } from './partyAssemblyLog.js';
import { PARTY_ASSEMBLY_ENABLED } from './features.js';

const ROLES = [
  {
    id: 'social',
    label: 'Кнопка «Социальные действия»',
    hint: 'На главной панели — открывает меню с кнопкой группы'
  },
  { id: 'party', label: 'Кнопка, открывающая окно пати', hint: 'В меню «Социальные действия» — «Персонажи и группы»' },
  { id: 'nick', label: 'Поле ввода ника', hint: 'Куда вводится ник приглашаемого' },
  { id: 'invite', label: 'Кнопка «Отправить приглашение»', hint: 'После ввода ника' },
  {
    id: 'notify',
    label: 'Иконка приглашения «!» у получателя',
    hint: 'Круглая иконка, которая появляется при приглашении'
  },
  { id: 'accept', label: 'Кнопка «Да» в подтверждении', hint: 'Появляется после открытия уведомления' }
];
const LEADER_ROLES = ['social', 'party', 'nick', 'invite'];
const MEMBER_ROLES = ['notify', 'accept'];

function pointOption(point, selected) {
  return `<option value="${escapeHtml(point.id)}" ${point.id === selected ? 'selected' : ''}>${escapeHtml(
    point.name
  )} · ${point.width}×${point.height} · DPI ${point.dpi}</option>`;
}

function guessRole(role, points) {
  const patterns = {
    social: /социальн|social/i,
    party: /кнопк.*открыт|открыт.*пати|^пати$/i,
    nick: /поле.*ник|ник.*поле|nick|имя|поиск|search/i,
    invite: /приглаш|invite|отправ/i,
    notify: /!|уведом|notify|иконк/i,
    accept: /кнопка.*да|«да»|accept|принять|подтверд/i
  };
  const pattern = patterns[role];
  return points.find(point => pattern.test(point.name))?.id || '';
}

function knownRunningCharacters(partyIds = null) {
  const wardenNicks = wardenGameNicknames();
  return runningWindows()
    .filter(row => row.known && row.charId && (!partyIds || partyIds.has(String(row.charId))))
    .map(row => {
      const char = (state.characters || []).find(item => String(item.id) === String(row.charId));
      return {
        charId: String(row.charId),
        nick:
          (row.pid != null ? wardenNicks.byPid.get(String(row.pid)) : '') ||
          wardenNicks.byChar.get(String(row.charId)) ||
          char?.nick ||
          row.nick ||
          String(row.charId),
        pid: row.pid
      };
    })
    .filter((row, index, list) => list.findIndex(item => item.charId === row.charId) === index);
}

export function openPartyAssemblyDialog(partyId, options = {}) {
  if (!PARTY_ASSEMBLY_ENABLED) return;
  const party = state.parties.find(item => item.id === partyId);
  if (!party) return;
  const cfg = config();
  const { leader, invites: others } = partyAssemblyPlan(state, party.id, cfg);
  const partyMemberIds = new Set([leader, ...others].filter(Boolean).map(char => String(char.id)));
  const points = cfg.points || [];
  const selected = Object.fromEntries(ROLES.map(role => [role.id, guessRole(role.id, points)]));
  let running = false;

  const ov = openOverlay({
    title: `Собрать всю пати: ${party.name}`,
    wide: true,
    onClose: () => {
      // Закрытие окна во время сборки должно остановить ввод, а не оставить его в фоне.
      if (running) stop();
    }
  });

  const calibrationMembers = [leader, ...others].filter(Boolean);
  // Проверка перед запуском по последнему списку окон: кого сейчас нет — будет приглашён
  // без автоматического подтверждения.
  const runningRows = knownRunningCharacters(partyMemberIds);
  const runningIds = new Set(runningRows.map(row => row.charId));
  const leaderRunning = !!leader && runningIds.has(leader.id);
  const missing = others.filter(char => !runningIds.has(char.id));
  const externalNicks = enabledNickGroupNicks(cfg);
  const pointsBlock = `<div class="pa-points">${ROLES.map(
    role => `<div class="pa-point"><span>${escapeHtml(role.label)}<small>${escapeHtml(role.hint)}</small></span>
          <div class="pa-point-control">
            <select class="input" data-role="${role.id}">
              <option value="">Точка не выбрана</option>
              ${points.map(point => pointOption(point, selected[role.id])).join('')}
            </select>
            <button type="button" class="btn ghost small" data-calibrate="${role.id}"
                    title="Задать эту точку в игре: название подставится автоматически">Задать</button>
          </div></div>`
  ).join('')}</div>`;

  const groupsHtml = (groups, fallbackNicks = []) => {
    const list = groups?.length
      ? groups
      : fallbackNicks.length
        ? [{ id: '', name: 'Новая группа', enabled: true, nicks: fallbackNicks }]
        : [];
    return list
      .map(
        group => `<div class="pa-group-row" data-group-row data-group-id="${escapeHtml(group.id || '')}">
          <label class="pa-group-enabled" title="Участвует в сборке по горячей клавише и кнопке «Собрать всю пати»">
            <input type="checkbox" data-group-enabled ${group.enabled !== false ? 'checked' : ''} />
          </label>
          <input class="input" data-group-name value="${escapeHtml(group.name || '')}" placeholder="Название группы" maxlength="60" />
          <input class="input pa-group-nicks" data-group-nicks value="${escapeHtml((group.nicks || []).join(', '))}" placeholder="Ники через запятую: Ник1, Ник2" />
          <button type="button" class="btn ghost small" data-group-remove title="Удалить группу">✕</button>
        </div>`
      )
      .join('');
  };

  ov.body.innerHTML = `
    <div class="pa-dialog">
      <p class="pa-summary">
        ПЛ: <b>${leader ? escapeHtml(leader.nick) : 'не назначен'}</b>.
        Своих участников: <b>${others.length}</b>.
        Внешних ников из групп: <b>${externalNicks.length}</b>.
        Окно ПЛ: <b>${leaderRunning ? 'запущено' : 'не запущено'}</b>.
      </p>
      <div class="pa-running" data-running-box>
        ${
          leader && leaderRunning
            ? ''
            : `<div class="pa-warning" data-leader-warning>
          ${leader ? 'Окно ПЛ не запущено. Можно выбрать ведущим любое запущенное окно (кто отправляет приглашения).' : 'В настройках пати не назначен ПЛ.'}
          <div class="pa-leader-pick">
            <select class="select" data-leader-override>
              <option value="">Ведущее окно: ${leader ? 'окно ПЛ' : 'не выбрано'}</option>
              ${runningRows
                .map(
                  row =>
                    `<option value="${escapeHtml(row.charId)}">${escapeHtml(row.nick)}${row.pid ? ` · PID ${row.pid}` : ''}</option>`
                )
                .join('')}
            </select>
            <button type="button" class="btn ghost small" data-refresh-windows>Обновить окна</button>
          </div>
          ${
            runningRows.length
              ? `<p class="muted">Запущенные окна: ${runningRows.map(row => escapeHtml(row.nick)).join(', ')}.</p>`
              : '<p class="muted">Запущенных окон этой пати не найдено. Запустите игру и нажмите «Обновить окна».</p>'
          }
        </div>`
        }
      </div>
      ${missing.length ? `<div class="pa-warning">Без запущенного окна: ${missing.map(char => escapeHtml(char.nick)).join(', ')}. Им будет только отправлено приглашение.</div>` : ''}
      ${leader ? '' : '<div class="pa-warning">Без назначенного ПЛ сборка невозможна — назначьте ПЛ в карточке пати.</div>'}
      <p class="muted">Ники своих персонажей берутся из карточек (и синхронизируются Warden). ПЛ не приглашается. Кнопки ищутся по сохранённым точкам — калибровка проверяет размер окна и DPI. Окно пати должно оставаться открытым до конца сборки.</p>
      ${
        calibrationMembers.length
          ? `<label class="pa-delay">Окно для калибровки:
        <select class="select" data-calibrate-char>
          ${calibrationMembers.map(char => `<option value="${escapeHtml(char.id)}">${escapeHtml(char.nick)}${char.id === leader?.id ? ' (ПЛ)' : ''}</option>`).join('')}
        </select>
      </label>`
          : ''
      }
      ${pointsBlock}
      <div class="pa-groups-block">
        <div class="pa-groups-head">
          <b>Сохранённые группы ников</b>
          <small class="muted">Общие для всех пати. Отмеченные группы приглашаются вместе с пати; внешним никам отправляется только приглашение.</small>
        </div>
        <div data-nick-groups>${groupsHtml(cfg.nickGroups, [])}</div>
        <div class="pa-groups-actions">
          <button type="button" class="btn ghost small" data-group-add>＋ Добавить группу</button>
          <button type="button" class="btn secondary small" data-groups-save>Сохранить группы</button>
          <span class="muted" data-groups-status></span>
        </div>
      </div>
      <div class="pa-preflight" data-preflight hidden></div>
      <details class="pa-history">
        <summary>История сборок</summary>
        <div data-party-history></div>
      </details>
      <p class="muted">Основное действие — «Собрать всю пати»: приглашаются свои участники и отмеченные группы ников. Кнопка «Задать» открывает прицел в игре. Названия уже готовы: «Пати: кнопка «Социальные действия»», «Пати: кнопка открытия», «Пати: поле ника», «Пати: отправить приглашение», «Пати: иконка !», «Пати: кнопка „Да“».</p>
      <label class="pa-delay">Горячая клавиша сборки этой пати:
        <input class="input" data-party-hotkey readonly value="${escapeHtml(cfg.partyHotkeys?.[party.id] || '')}" placeholder="не задана" />
        <button type="button" class="btn ghost small" data-pick-party-hotkey title="Назначить глобальную горячую клавишу для этой пати">⌨ Записать</button>
        <button type="button" class="btn ghost small" data-clear-party-hotkey>Убрать</button>
      </label>
      <label class="pa-delay">Клавиша открытия окна пати (необязательно):
        <input class="input" data-party-open-key readonly value="${escapeHtml(cfg.partyOpenKeys?.[party.id] || '')}" placeholder="например T; пусто — по точкам" />
        <button type="button" class="btn ghost small" data-pick-party-open-key title="Выбрать клавишу, которая открывает и закрывает окно пати в игре">⌨ Выбрать</button>
        <button type="button" class="btn ghost small" data-clear-party-open-key>Убрать</button>
      </label>
      <p class="muted">Если клавиша открытия задана, окно пати открывается ею — точки «Социальные действия» и «кнопка открытия» не нужны. В конце сборки окно закрывается этой же клавишей или теми же точками.</p>
      <label class="pa-delay" title="Короткие шаги внутри окна автоматически ускоряются относительно базовой паузы">Базовая пауза между шагами, мс:
        <input class="input setting-num" type="number" min="150" max="5000" step="50" value="500" data-delay />
      </label>
      <label class="pa-consent">
        <input type="checkbox" data-batch checked />
        Сначала пригласить всех, потом подтверждать
      </label>
      <label class="pa-consent" title="После рассылки приглашений отправит клик по «!» сразу всем окнам участников, кроме ПЛ, затем по «Да» — без переключения окон.">
        <input type="checkbox" data-accept-all />
        Принимать приглашения сразу во всех окнах (кроме ПЛ: сначала «!», потом «Да»)
      </label>
      <label class="pa-delay">Задержка перед следующим окном, мс:
        <input class="input setting-num" type="number" min="0" max="1000" step="10" value="120" data-accept-delay />
      </label>
      <label class="pa-delay">Клики у получателей:
        <select class="select" data-background>
          <option value="">С переключением окон (надёжнее)</option>
          <option value="1">В фоне сообщениями (может игнорироваться игрой)</option>
        </select>
      </label>
      <label class="pa-consent">
        <input type="checkbox" data-reopen />
        Окно пати закрывается при смене фокуса — открывать его заново перед каждым приглашением
      </label>
      <label class="pa-consent">
        <input type="checkbox" data-close-party checked />
        В конце закрывать окно пати (этой клавишей или теми же точками)
      </label>
      <p class="pa-status" data-status role="status">${escapeHtml(options.notice || 'Готово к запуску. Сборка начинается сразу по кнопке. Аварийная остановка — Ctrl+Alt+Pause.')}</p>
      <div class="pa-retry" data-retry hidden>
        <button type="button" class="btn secondary" data-retry-skipped>Пригласить пропущенных</button>
        <span class="muted" data-retry-note></span>
      </div>
    </div>`;

  ov.foot.innerHTML = `
    <button type="button" class="btn ghost" data-close>Закрыть</button>
    <button type="button" class="btn danger" data-stop disabled>Остановить</button>
    <button type="button" class="btn secondary" data-check>🔎 Проверить</button>
    <button type="button" class="btn primary" data-run ${leader ? '' : 'disabled'}>Собрать всю пати</button>`;
  ov.foot.querySelector('[data-close]').onclick = () => ov.close();

  const q = selector => ov.body.querySelector(selector);
  const status = q('[data-status]');
  const runBtn = ov.foot.querySelector('[data-run]');
  const batchToggle = q('[data-batch]');
  const acceptAllToggle = q('[data-accept-all]');
  const syncAcceptAll = () => {
    if (!acceptAllToggle) return;
    const enabled = batchToggle?.checked !== false;
    acceptAllToggle.disabled = !enabled;
    if (!enabled) acceptAllToggle.checked = false;
  };
  batchToggle?.addEventListener('change', syncAcceptAll);
  syncAcceptAll();
  const stopBtn = ov.foot.querySelector('[data-stop]');
  const preflight = q('[data-preflight]');
  const groupsBox = q('[data-nick-groups]');
  const groupsStatus = q('[data-groups-status]');
  const leaderSelect = () => q('[data-leader-override]');

  const selectedLeaderId = () => {
    const override = String(leaderSelect()?.value || '');
    if (override) return override;
    return String(leader?.id || '');
  };
  const leaderWindowAvailable = () => {
    const id = selectedLeaderId();
    if (!id) return false;
    return knownRunningCharacters(partyMemberIds).some(row => row.charId === id);
  };
  const syncRunAvailability = () => {
    const chosen = readPoints();
    const leaderOk = leaderWindowAvailable();
    const partyOpenKey = String(q('[data-party-open-key]')?.value || '').trim();
    const leaderRoles = partyOpenKey ? ['nick', 'invite'] : LEADER_ROLES;
    const runningNow = new Set(knownRunningCharacters(partyMemberIds).map(row => row.charId));
    const hasOwnTargets = others.some(
      item => String(item.id) !== String(selectedLeaderId()) && runningNow.has(String(item.id))
    );
    const neededRoles = [...leaderRoles, ...(hasOwnTargets ? MEMBER_ROLES : [])];
    const pointsOk = neededRoles.every(role => !!chosen[role]);
    const groupNicks = readGroups().flatMap(group => (group.enabled ? group.nicks : []));
    const hasTargets = hasOwnTargets || others.length > 0 || groupNicks.length > 0;
    runBtn.disabled = running || !leaderOk || !pointsOk || !hasTargets;
  };

  // Калибровка прямо из окна сборки: название точки уже задано, пользователю остаётся
  // навести прицел в игре. Повторная калибровка того же названия обновляет точку, а не плодит дубль.
  ov.body.addEventListener('click', async event => {
    const button = event.target.closest('[data-calibrate]');
    if (!button) return;
    const role = button.dataset.calibrate;
    const charId = q('[data-calibrate-char]')?.value || leader?.id || others[0]?.id || '';
    if (!charId) {
      status.textContent = 'Нет окна для калибровки: запустите игру хотя бы для одного участника.';
      return;
    }
    button.disabled = true;
    status.textContent = `Калибровка: ${PARTY_POINT_NAMES[role]}. Наведите прицел в игре.`;
    try {
      const point = await pickPoint(charId, PARTY_POINT_NAMES[role], null, party.id);
      // Один и тот же размер окна не должен накапливать дубли: оставляем только что снятую
      // точку, а варианты для других размеров/DPI сохраняются.
      const pointsNow = config().points;
      const duplicates = pointsNow.filter(
        item =>
          item.name === point.name &&
          item.width === point.width &&
          item.height === point.height &&
          item.dpi === point.dpi &&
          item.id !== point.id
      );
      if (duplicates.length) {
        state.settings.gameMacros = {
          ...config(),
          points: pointsNow.filter(item => item.id === point.id || !duplicates.some(dup => dup.id === item.id))
        };
      }
      await persist();
      const select = q(`[data-role="${role}"]`);
      if (select) {
        let option = [...select.options].find(item => item.value === point.id);
        if (!option) {
          option = new Option('', point.id);
          select.add(option);
        }
        option.textContent = `${point.name} · ${point.width}×${point.height} · DPI ${point.dpi}`;
        select.value = point.id;
      }
      status.textContent = `Точка «${point.name}» сохранена (${point.width}×${point.height}, DPI ${point.dpi}).`;
      syncRunAvailability();
    } catch (error) {
      status.textContent = error?.message || 'Не удалось задать точку.';
    } finally {
      button.disabled = false;
    }
  });

  // Обновление списка запущенных окон без закрытия окна сборки.
  const refreshWindowsBox = () => {
    const box = q('[data-running-box]');
    if (!box) return;
    const rowsNow = knownRunningCharacters(partyMemberIds);
    const leaderId = String(leader?.id || '');
    const leaderNow = rowsNow.some(row => row.charId === leaderId);
    const current = leaderSelect()?.value || '';
    box.innerHTML = leaderNow
      ? ''
      : `<div class="pa-warning" data-leader-warning>
          ${leader ? 'Окно ПЛ не запущено. Можно выбрать ведущим любое запущенное окно (кто отправляет приглашения).' : 'В настройках пати не назначен ПЛ.'}
          <div class="pa-leader-pick">
            <select class="select" data-leader-override>
              <option value="">Ведущее окно: ${leader ? 'окно ПЛ' : 'не выбрано'}</option>
              ${rowsNow
                .map(
                  row =>
                    `<option value="${escapeHtml(row.charId)}" ${row.charId === current ? 'selected' : ''}>${escapeHtml(row.nick)}${row.pid ? ` · PID ${row.pid}` : ''}</option>`
                )
                .join('')}
            </select>
            <button type="button" class="btn ghost small" data-refresh-windows>Обновить окна</button>
          </div>
          ${
            rowsNow.length
              ? `<p class="muted">Запущенные окна: ${rowsNow.map(row => escapeHtml(row.nick)).join(', ')}.</p>`
              : '<p class="muted">Запущенных окон этой пати не найдено. Запустите игру и нажмите «Обновить окна».</p>'
          }
        </div>`;
    syncRunAvailability();
  };
  ov.body.addEventListener('click', async event => {
    const refresh = event.target.closest('[data-refresh-windows]');
    if (!refresh) return;
    refresh.disabled = true;
    try {
      await refreshRunningWindows();
    } finally {
      refreshWindowsBox();
    }
  });
  ov.body.addEventListener('change', event => {
    if (event.target instanceof Element && event.target.matches('[data-leader-override]')) {
      if (preflight) preflight.hidden = true;
      syncRunAvailability();
    }
  });

  stopBtn.onclick = () => {
    stop();
    status.textContent = 'Остановка запрошена. Уже отправленный ввод отменить нельзя.';
  };

  const savePartyHotkey = async token => {
    const chord = typeof token === 'string' ? token.trim().toUpperCase() : '';
    const nextHotkeys = { ...config().partyHotkeys };
    if (chord) nextHotkeys[party.id] = chord;
    else delete nextHotkeys[party.id];
    state.settings.gameMacros = normalizeGameMacros({
      ...config(),
      partyHotkeys: nextHotkeys
    });
    await persist();
    try {
      await configure();
    } catch {
      /* конфликт сочетаний виден в журнале макросов */
    }
    const input = q('[data-party-hotkey]');
    if (input) input.value = chord;
    const macros = snapshot();
    if (!chord) {
      status.textContent = 'Горячая клавиша сборки убрана.';
    } else if (!macros.hotkeysEnabled) {
      status.textContent = `Клавиша ${chord} сохранена, но макросы и горячие клавиши выключены в настройках.`;
    } else if (macros.hotkeyFailures.includes(chord)) {
      status.textContent = `Клавиша ${chord} занята другой программой или игрой. Выберите другую.`;
    } else {
      status.textContent = `Горячая клавиша сборки этой пати: ${chord}. По ней пати собирается сразу.`;
    }
  };
  q('[data-pick-party-hotkey]').onclick = () =>
    openKeyboardPicker({
      value: q('[data-party-hotkey]')?.value || '',
      onChoose: token => {
        void savePartyHotkey(token);
      }
    });
  q('[data-clear-party-hotkey]').onclick = () => {
    void savePartyHotkey('');
  };

  const savePartyOpenKey = async token => {
    const key = chord(token);
    const nextKeys = { ...(config().partyOpenKeys || {}) };
    if (key) nextKeys[party.id] = key;
    else delete nextKeys[party.id];
    state.settings.gameMacros = normalizeGameMacros({
      ...config(),
      partyOpenKeys: nextKeys
    });
    await persist();
    const input = q('[data-party-open-key]');
    if (input) input.value = key;
    if (preflight) preflight.hidden = true;
    status.textContent = key
      ? `Клавиша открытия окна пати: ${key}. В конце сборки окно закроется ею же.`
      : 'Клавиша открытия окна пати убрана — окно открывается по точкам.';
    syncRunAvailability();
  };
  q('[data-pick-party-open-key]').onclick = () =>
    openKeyboardPicker({
      value: q('[data-party-open-key]')?.value || '',
      onChoose: token => {
        void savePartyOpenKey(token);
      }
    });
  q('[data-clear-party-open-key]').onclick = () => {
    void savePartyOpenKey('');
  };

  // Группы ников: читаем из DOM, сохраняем глобально в настройках макросов.
  const readGroups = () =>
    normalizeNickGroups(
      [...ov.body.querySelectorAll('[data-group-row]')].map((row, index) => ({
        id: row.dataset.groupId || `group-${Date.now()}-${index}`,
        name: row.querySelector('[data-group-name]')?.value || '',
        enabled: row.querySelector('[data-group-enabled]')?.checked !== false,
        nicks: String(row.querySelector('[data-group-nicks]')?.value || '')
          .split(/[\n,;]+/)
          .map(nick => nick.trim())
          .filter(Boolean)
      }))
    );
  const renderGroups = groups => {
    if (!groupsBox) return;
    groupsBox.innerHTML = groupsHtml(groups, []);
  };
  const saveGroups = async () => {
    const groups = readGroups();
    const previous = state.settings.gameMacros;
    state.settings.gameMacros = normalizeGameMacros({ ...config(), nickGroups: groups });
    try {
      await persist();
    } catch (error) {
      state.settings.gameMacros = previous;
      throw error;
    }
    renderGroups(state.settings.gameMacros.nickGroups);
    if (groupsStatus)
      groupsStatus.textContent = groups.length
        ? `Сохранено групп: ${groups.length}, ников: ${groups.reduce((sum, group) => sum + group.nicks.length, 0)}.`
        : 'Группы ников удалены.';
    syncRunAvailability();
    return groups;
  };
  if (groupsBox) {
    groupsBox.addEventListener('click', event => {
      const remove = event.target.closest('[data-group-remove]');
      if (!remove) return;
      remove.closest('[data-group-row]')?.remove();
      syncRunAvailability();
    });
    groupsBox.addEventListener('input', () => syncRunAvailability());
    groupsBox.addEventListener('change', () => syncRunAvailability());
  }
  const addGroupBtn = q('[data-group-add]');
  if (addGroupBtn)
    addGroupBtn.onclick = () => {
      if (!groupsBox) return;
      const holder = document.createElement('div');
      holder.innerHTML = groupsHtml([{ id: '', name: '', enabled: true, nicks: [] }], []);
      groupsBox.append(holder.firstElementChild);
      groupsBox.querySelector('[data-group-row]:last-child [data-group-name]')?.focus();
      syncRunAvailability();
    };
  const saveGroupsBtn = q('[data-groups-save]');
  if (saveGroupsBtn)
    saveGroupsBtn.onclick = () => {
      void saveGroups()
        .then(() => {
          status.textContent = 'Группы ников сохранены.';
        })
        .catch(error => {
          status.textContent = error?.message || 'Не удалось сохранить группы ников.';
        });
    };

  const readPoints = () =>
    Object.fromEntries(ROLES.map(role => [role.id, String(q(`[data-role="${role.id}"]`)?.value || '')]));
  const checkBtn = ov.foot.querySelector('[data-check]');
  const historyBox = q('[data-party-history]');
  const renderHistory = () => {
    if (!historyBox) return;
    const history = readPartyAssemblyLog().slice(0, 5);
    historyBox.innerHTML = history.length
      ? `<ul>${history
          .map(
            entry =>
              `<li><b>${entry.ok ? 'готово' : 'ошибка'}</b> · ${escapeHtml(
                new Date(entry.at).toLocaleString('ru-RU')
              )} · ${escapeHtml(entry.partyName || '')}: приглашено ${Number(entry.invited) || 0}${
                Number(entry.autoAccepted) ? `, автоприняли ${Number(entry.autoAccepted)}` : ''
              }${
                entry.skipped?.length ? `, без автоподтверждения ${escapeHtml(entry.skipped.join(', '))}` : ''
              }${entry.step ? ` · шаг: ${escapeHtml(entry.step)}` : ''}${entry.error ? ` · ${escapeHtml(entry.error)}` : ''}</li>`
          )
          .join('')}</ul>`
      : '<p class="muted">История пока пуста.</p>';
  };
  renderHistory();
  const renderPreflight = info => {
    if (!preflight) return;
    preflight.hidden = false;
    const rows = [];
    rows.push(`Окно ПЛ: <b>${info.leader ? escapeHtml(info.leader.nick) : 'не найдено'}</b>.`);
    rows.push(
      info.others.length
        ? `Участники с окнами: <b>${info.others.length}</b> — ${info.others.map(member => escapeHtml(member.nick)).join(', ')}.`
        : 'Участников с доступными окнами нет — приглашения уйдут без автоподтверждения.'
    );
    if (info.skipped.length) {
      rows.push(
        `Пропущены: ${info.skipped.map(item => `${escapeHtml(item.nick)} (${escapeHtml(item.reason)})`).join(', ')}.`
      );
    }
    const bad = info.checks.filter(check => !check.ok);
    if (bad.length) {
      rows.push(
        `Точки не подходят: ${bad
          .map(check => `${escapeHtml(check.nick)} · ${escapeHtml(check.role)}: ${escapeHtml(check.error)}`)
          .join('; ')}.`
      );
    } else if (info.checks.length) {
      rows.push(`Точки проверены для ${info.checks.length} окон и ролей.`);
    }
    if (info.blocking.length) {
      rows.push(
        `<span class="pa-preflight-bad">Запуск заблокирован: ${info.blocking.map(escapeHtml).join('; ')}.</span>`
      );
    } else {
      rows.push('<span class="pa-preflight-ok">Проверка пройдена: можно собирать пати.</span>');
    }
    preflight.innerHTML = `<ul>${rows.map(row => `<li>${row}</li>`).join('')}</ul>`;
    syncRunAvailability();
  };
  // Любая смена точки делает старую проверку недействительной: она относилась к другому
  // набору координат. Возвращаем кнопку «Собрать» в исходное состояние, чтобы нельзя было
  // запустить сборку по устаревшему «Проверка пройдена».
  ov.body.addEventListener('change', event => {
    if (!(event.target instanceof Element) || !event.target.closest('[data-role]')) return;
    if (preflight) preflight.hidden = true;
    syncRunAvailability();
  });
  checkBtn.onclick = async () => {
    if (running || checkBtn.disabled) return;
    checkBtn.disabled = true;
    if (preflight) preflight.hidden = true;
    status.textContent = 'Проверяем окна и точки…';
    try {
      const chosen = readPoints();
      const leaderCharId = selectedLeaderId();
      const partyOpenKey = String(q('[data-party-open-key]')?.value || '').trim();
      const info = await inspectPartyAssembly(party.id, {
        points: chosen,
        ...(partyOpenKey ? { partyOpenKey } : {}),
        ...(leaderCharId ? { leaderCharId } : {})
      });
      renderPreflight(info);
      status.textContent = info.blocking.length ? 'Проверка нашла блокирующие причины.' : 'Проверка пройдена.';
    } catch (error) {
      status.textContent = error?.message || String(error);
    } finally {
      checkBtn.disabled = false;
    }
  };

  const retryBox = q('[data-retry]');
  const retryBtn = q('[data-retry-skipped]');
  const retryNote = q('[data-retry-note]');
  let retryIds = [];
  const setRetry = skipped => {
    retryIds = (skipped || []).map(item => String(item?.id || '')).filter(Boolean);
    if (!retryBox) return;
    retryBox.hidden = !retryIds.length || running;
    if (retryNote)
      retryNote.textContent = retryIds.length
        ? `Без автоподтверждения ${retryIds.length}: можно запустить их окна и пригласить снова.`
        : '';
  };

  const startRun = async onlyCharIds => {
    if (running) return;
    let runSkipped = [];
    try {
      const chosen = readPoints();
      const leaderCharId = selectedLeaderId();
      if (!leaderCharId) throw new Error('Не выбрано ведущее окно: назначьте ПЛ или запустите игру.');
      if (!leaderWindowAvailable())
        throw new Error('Ведущее окно не запущено. Запустите игру или выберите запущенное окно в списке.');
      const partyOpenKey = String(q('[data-party-open-key]')?.value || '').trim();
      const leaderRoles = partyOpenKey ? ['nick', 'invite'] : LEADER_ROLES;
      const runningNow = new Set(knownRunningCharacters(partyMemberIds).map(row => row.charId));
      const hasOwnTargets = others.some(item => runningNow.has(String(item.id)) && String(item.id) !== leaderCharId);
      const neededRoles = [...leaderRoles, ...(hasOwnTargets ? MEMBER_ROLES : [])];
      const missingRoles = neededRoles.filter(role => !chosen[role]);
      if (missingRoles.length)
        throw new Error(
          `Не выбраны точки: ${missingRoles.map(role => ROLES.find(item => item.id === role)?.label || role).join(', ')}.`
        );
      // Несохранённые правки групп применяем перед запуском, чтобы приглашённые ники
      // совпадали с тем, что видно в окне.
      await saveGroups();
      const delayMs = Number(q('[data-delay]').value) || 500;
      const acceptDelayValue = String(q('[data-accept-delay]')?.value ?? '').trim();
      const acceptSwitchMs = acceptDelayValue === '' ? NaN : Number(acceptDelayValue);
      const batch = q('[data-batch]')?.checked !== false;
      const acceptAll = batch && q('[data-accept-all]')?.checked === true;
      const background = q('[data-background]').value === '1';
      const reopenParty = q('[data-reopen]').checked;
      const closeParty = q('[data-close-party]')?.checked !== false;
      running = true;
      runBtn.disabled = true;
      stopBtn.disabled = false;
      if (retryBox) retryBox.hidden = true;
      if (preflight) preflight.hidden = true;
      ov.body.querySelectorAll('select,input,button').forEach(el => {
        if (el !== stopBtn) el.disabled = true;
      });
      status.textContent = background
        ? 'Сборка идёт. Клики у получателей отправляются в фоне; окно ПЛ остаётся активным.'
        : 'Сборка идёт. Не трогайте мышь и клавиатуру; окна будут переключаться. Остановить можно здесь или в оверлее.';
      const result = await runPartyAssembly(party.id, {
        points: chosen,
        delayMs,
        ...(Number.isFinite(acceptSwitchMs) ? { acceptSwitchMs } : {}),
        batch,
        acceptAll,
        background,
        reopenParty,
        closeParty,
        ...(partyOpenKey ? { partyOpenKey } : {}),
        leaderCharId,
        ...(onlyCharIds?.length ? { onlyCharIds } : {})
      });
      runSkipped = result?.skipped || [];
      status.textContent = `Готово: приглашено ${result?.invited ?? 0}${
        result?.autoAccepted ? `, автоприняли ${result.autoAccepted}` : ''
      } за ${((result?.elapsedMs ?? 0) / 1000).toFixed(1)} с.${
        runSkipped.length ? ` Без автоподтверждения: ${runSkipped.map(item => item.nick).join(', ')}.` : ''
      } Проверьте состав в игре.`;
    } catch (error) {
      status.textContent = error?.message || String(error);
    } finally {
      running = false;
      stopBtn.disabled = true;
      ov.body.querySelectorAll('select,input,button').forEach(el => (el.disabled = false));
      syncAcceptAll();
      syncRunAvailability();
      setRetry(runSkipped);
      renderHistory();
    }
  };
  runBtn.onclick = () => void startRun();
  if (retryBtn)
    retryBtn.onclick = () => {
      if (retryIds.length) void startRun([...retryIds]);
    };
  syncRunAvailability();
  if (options.focus === 'points') {
    setTimeout(() => q('.pa-points')?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 0);
  }
}
