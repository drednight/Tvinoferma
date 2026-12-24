// js/modules/gameMacros/partyAssembly.js
// «Собрать пати»: приглашение участников по откалиброванным точкам интерфейса клиента.
//
// Сценарий:
// - ПЛ открывает окно пати, вводит ник участника из карточки и нажимает приглашение;
// - участник открывает уведомление с «!» и подтверждает приглашение;
// - ПЛ не приглашает сам себя.
//
// Это автоматизация клиента: координаты, ввод текста и клики. Правила сервера могут её
// запрещать; запуск только после подтверждения пользователя и с аварийной остановкой.

import { state } from '../../core/state.js';
import { escapeHtml } from '../../core/utils.js';
import { persist } from '../../core/storage.js';
import { openOverlay } from '../marathons/overlay.js';
import { runningWindows } from '../launcher/runningWindows.js';
import { config, runPartyAssembly, stop, pickPoint, configure, snapshot, inspectPartyAssembly } from './runtime.js';
import { partyAssemblyPlan, PARTY_POINT_NAMES } from './partyPlan.js';
import { openKeyboardPicker } from './keyboardPicker.js';
import { normalizeGameMacros } from './model.js';
import { readPartyAssemblyLog } from './partyAssemblyLog.js';
import { PARTY_ASSEMBLY_ENABLED } from './features.js';

const ROLES = [
  { id: 'party', label: 'Кнопка, открывающая окно пати', hint: 'Та самая кнопка рядом с мини-картой/панелью' },
  { id: 'nick', label: 'Поле ввода ника', hint: 'Куда вводится ник приглашаемого' },
  { id: 'invite', label: 'Кнопка «Отправить приглашение»', hint: 'После ввода ника' },
  {
    id: 'notify',
    label: 'Иконка приглашения «!» у получателя',
    hint: 'Круглая иконка, которая появляется при приглашении'
  },
  { id: 'accept', label: 'Кнопка «Да» в подтверждении', hint: 'Появляется после открытия уведомления' }
];

function pointOption(point, selected) {
  return `<option value="${escapeHtml(point.id)}" ${point.id === selected ? 'selected' : ''}>${escapeHtml(
    point.name
  )} · ${point.width}×${point.height} · DPI ${point.dpi}</option>`;
}

function guessRole(role, points) {
  const patterns = {
    party: /кнопк.*открыт|открыт.*пати|^пати$/i,
    nick: /поле.*ник|ник.*поле|nick|имя|поиск|search/i,
    invite: /приглаш|invite|отправ/i,
    notify: /!|уведом|notify|иконк/i,
    accept: /кнопка.*да|«да»|accept|принять|подтверд/i
  };
  const pattern = patterns[role];
  return points.find(point => pattern.test(point.name))?.id || '';
}

export function openPartyAssemblyDialog(partyId) {
  if (!PARTY_ASSEMBLY_ENABLED) return;
  const party = state.parties.find(item => item.id === partyId);
  if (!party) return;
  const cfg = config();
  const { leader, invites: others } = partyAssemblyPlan(state, party.id, cfg);
  const points = cfg.points || [];
  const selected = Object.fromEntries(ROLES.map(role => [role.id, guessRole(role.id, points)]));
  let running = false;

  const ov = openOverlay({
    title: `Собрать пати: ${party.name}`,
    wide: true,
    onClose: () => {
      // Закрытие окна во время сборки должно остановить ввод, а не оставить его в фоне.
      if (running) stop();
    }
  });

  const calibrationMembers = [leader, ...others].filter(Boolean);
  // Проверка перед запуском по последнему списку окон: кого сейчас нет — будет пропущен.
  const runningIds = new Set(
    runningWindows()
      .filter(row => row.known)
      .map(row => row.charId)
  );
  const missing = others.filter(char => !runningIds.has(char.id));
  const leaderRunning = !!leader && runningIds.has(leader.id);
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

  ov.body.innerHTML = `
    <div class="pa-dialog">
      <p class="pa-summary">
        ПЛ: <b>${leader ? escapeHtml(leader.nick) : 'не назначен'}</b>.
        Пригласить: <b>${others.length}</b> ${others.length === 1 ? 'участника' : 'участников'}.
        Окно ПЛ: <b>${leaderRunning ? 'запущено' : 'не запущено'}</b>.
      </p>
      ${leader && !leaderRunning ? '<div class="pa-warning">Окно ПЛ не найдено среди запущенных. Запустите его и нажмите «Обновить» в «Инструментах → Окна игры».</div>' : ''}
      ${missing.length ? `<div class="pa-warning">Окна не запущены: ${missing.map(char => escapeHtml(char.nick)).join(', ')}. Эти участники будут пропущены.</div>` : ''}
      ${leader ? '' : '<div class="pa-warning">В настройках пати не назначен ПЛ. Без него сборка невозможна.</div>'}
      ${others.length ? '' : '<div class="pa-warning">В пати нет участников, кроме ПЛ.</div>'}
      <p class="muted">Ники берутся из карточек персонажей; ПЛ не приглашается. Кнопки ищутся по сохранённым точкам — калибровка проверяет размер окна и DPI. Окно пати должно оставаться открытым до конца сборки.</p>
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
      <div class="pa-preflight" data-preflight hidden></div>
      <details class="pa-history">
        <summary>История сборок</summary>
        <div data-party-history></div>
      </details>
      <p class="muted">Кнопка «Задать» открывает прицел в игре. Названия уже готовы: «Пати: кнопка открытия», «Пати: поле ника», «Пати: отправить приглашение», «Пати: иконка !», «Пати: кнопка Да».</p>
      <label class="pa-delay">Горячая клавиша сборки:
        <input class="input" data-party-hotkey readonly value="${escapeHtml(cfg.partyHotkey || '')}" placeholder="не задана" />
        <button type="button" class="btn ghost small" data-pick-party-hotkey title="Назначить глобальную горячую клавишу для этой пати">⌨ Записать</button>
        <button type="button" class="btn ghost small" data-clear-party-hotkey>Убрать</button>
      </label>
      <label class="pa-delay">Пауза между шагами, мс:
        <input class="input setting-num" type="number" min="300" max="5000" step="100" value="1200" data-delay />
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
        <input type="checkbox" data-consent />
        Проверил точки и ники, разрешаю клики и ввод текста в клиент. Понимаю, что игра может отреагировать иначе, а правила сервера могут запрещать автоматизацию.
      </label>
      <p class="pa-status" data-status role="status">Готово к запуску. Аварийная остановка — Ctrl+Alt+Pause.</p>
      <div class="pa-retry" data-retry hidden>
        <button type="button" class="btn secondary" data-retry-skipped>Пригласить пропущенных</button>
        <span class="muted" data-retry-note></span>
      </div>
    </div>`;

  ov.foot.innerHTML = `
    <button type="button" class="btn ghost" data-close>Закрыть</button>
    <button type="button" class="btn danger" data-stop disabled>Остановить</button>
    <button type="button" class="btn secondary" data-check>🔎 Проверить</button>
    <button type="button" class="btn primary" data-run ${leader && others.length && points.length ? '' : 'disabled'}>Собрать пати</button>`;
  ov.foot.querySelector('[data-close]').onclick = () => ov.close();

  const q = selector => ov.body.querySelector(selector);
  const status = q('[data-status]');
  const runBtn = ov.foot.querySelector('[data-run]');
  const stopBtn = ov.foot.querySelector('[data-stop]');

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
    } catch (error) {
      status.textContent = error?.message || 'Не удалось задать точку.';
    } finally {
      button.disabled = false;
    }
  });

  stopBtn.onclick = () => {
    stop();
    status.textContent = 'Остановка запрошена. Уже отправленный ввод отменить нельзя.';
  };

  const savePartyHotkey = async token => {
    const chord = typeof token === 'string' ? token.trim().toUpperCase() : '';
    state.settings.gameMacros = normalizeGameMacros({
      ...config(),
      partyHotkey: chord,
      partyHotkeyPartyId: chord ? party.id : ''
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
      status.textContent = `Горячая клавиша сборки: ${chord}. Она открывает это окно для пати «${party.name}».`;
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

  const readPoints = () =>
    Object.fromEntries(ROLES.map(role => [role.id, String(q(`[data-role="${role.id}"]`)?.value || '')]));
  const checkBtn = ov.foot.querySelector('[data-check]');
  const preflight = q('[data-preflight]');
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
                entry.skipped?.length ? `, пропущены ${escapeHtml(entry.skipped.join(', '))}` : ''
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
        ? `Участники: <b>${info.others.length}</b> — ${info.others.map(member => escapeHtml(member.nick)).join(', ')}.`
        : 'Участников с доступными окнами нет.'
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
    runBtn.disabled = info.blocking.length > 0 || running;
  };
  // Любая смена точки делает старую проверку недействительной: она относилась к другому
  // набору координат. Возвращаем кнопку «Собрать» в исходное состояние, чтобы нельзя было
  // запустить сборку по устаревшему «Проверка пройдена».
  ov.body.addEventListener('change', event => {
    if (!(event.target instanceof Element) || !event.target.closest('[data-role]')) return;
    if (preflight) preflight.hidden = true;
    const chosen = readPoints();
    runBtn.disabled = running || !leader || !others.length || ROLES.some(role => !chosen[role.id]);
  });
  checkBtn.onclick = async () => {
    if (running || checkBtn.disabled) return;
    checkBtn.disabled = true;
    if (preflight) preflight.hidden = true;
    status.textContent = 'Проверяем окна и точки…';
    try {
      const info = await inspectPartyAssembly(party.id, { points: readPoints() });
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
        ? `Пропущено ${retryIds.length}: можно запустить их окна и попробовать снова.`
        : '';
  };

  const startRun = async onlyCharIds => {
    if (running) return;
    let runSkipped = [];
    try {
      if (!q('[data-consent]').checked) throw new Error('Подтвердите разрешение на клики и ввод текста.');
      const chosen = readPoints();
      const missing = ROLES.filter(role => !chosen[role.id]);
      if (missing.length) throw new Error(`Не выбраны точки: ${missing.map(role => role.label).join(', ')}.`);
      const delayMs = Number(q('[data-delay]').value) || 1200;
      const background = q('[data-background]').value === '1';
      const reopenParty = q('[data-reopen]').checked;
      running = true;
      runBtn.disabled = true;
      stopBtn.disabled = false;
      if (retryBox) retryBox.hidden = true;
      if (preflight) preflight.hidden = true;
      ov.body.querySelectorAll('select,input').forEach(el => (el.disabled = true));
      status.textContent = background
        ? 'Сборка идёт. Клики у получателей отправляются в фоне; окно ПЛ остаётся активным.'
        : 'Сборка идёт. Не трогайте мышь и клавиатуру; окна будут переключаться.';
      const result = await runPartyAssembly(party.id, {
        points: chosen,
        delayMs,
        background,
        reopenParty,
        ...(onlyCharIds?.length ? { onlyCharIds } : {})
      });
      runSkipped = result?.skipped || [];
      status.textContent = `Готово: приглашено ${result?.invited ?? others.length} за ${(
        (result?.elapsedMs ?? 0) / 1000
      ).toFixed(1)} с.${
        runSkipped.length ? ` Пропущены: ${runSkipped.map(item => item.nick).join(', ')}.` : ''
      } Проверьте состав в игре.`;
    } catch (error) {
      status.textContent = error?.message || String(error);
    } finally {
      running = false;
      runBtn.disabled = false;
      stopBtn.disabled = true;
      ov.body.querySelectorAll('select,input').forEach(el => (el.disabled = false));
      setRetry(runSkipped);
      renderHistory();
    }
  };
  runBtn.onclick = () => void startRun();
  if (retryBtn)
    retryBtn.onclick = () => {
      if (retryIds.length) void startRun([...retryIds]);
    };
}
