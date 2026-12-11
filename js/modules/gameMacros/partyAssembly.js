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
import { openOverlay } from '../marathons/overlay.js';
import { config, runPartyAssembly, stop } from './runtime.js';
import { partyAssemblyPlan } from './partyPlan.js';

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
    party: /пати|party|групп|group/i,
    nick: /ник|nick|имя|поиск|search/i,
    invite: /приглаш|invite|отправ/i,
    notify: /!|уведом|notify|приглаш/i,
    accept: /да|accept|принять|подтверд/i
  };
  const pattern = patterns[role];
  return points.find(point => pattern.test(point.name))?.id || '';
}

export function openPartyAssemblyDialog(partyId) {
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

  const pointsBlock = points.length
    ? `<div class="pa-points">${ROLES.map(
        role => `<label class="pa-point"><span>${escapeHtml(role.label)}<small>${escapeHtml(role.hint)}</small></span>
          <select class="input" data-role="${role.id}">
            <option value="">Выберите точку</option>
            ${points.map(point => pointOption(point, selected[role.id])).join('')}
          </select></label>`
      ).join('')}</div>`
    : `<div class="pa-warning">Точек пока нет. Откройте «Игровые макросы» → «Координаты для кликов» и задайте пять точек: кнопку пати, поле ника, кнопку приглашения, иконку «!» и кнопку «Да».</div>`;

  ov.body.innerHTML = `
    <div class="pa-dialog">
      <p class="pa-summary">
        ПЛ: <b>${leader ? escapeHtml(leader.nick) : 'не назначен'}</b>.
        Пригласить: <b>${others.length}</b> ${others.length === 1 ? 'участника' : 'участников'}.
      </p>
      ${leader ? '' : '<div class="pa-warning">В настройках пати не назначен ПЛ. Без него сборка невозможна.</div>'}
      ${others.length ? '' : '<div class="pa-warning">В пати нет участников, кроме ПЛ.</div>'}
      <p class="muted">Ники берутся из карточек персонажей; ПЛ не приглашается. Кнопки ищутся по сохранённым точкам — калибровка проверяет размер окна и DPI. Окно пати должно оставаться открытым до конца сборки.</p>
      ${pointsBlock}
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
        <input type="checkbox" data-consent />
        Проверил точки и ники, разрешаю клики и ввод текста в клиент. Понимаю, что игра может отреагировать иначе, а правила сервера могут запрещать автоматизацию.
      </label>
      <p class="pa-status" data-status role="status">Готово к запуску. Аварийная остановка — Ctrl+Alt+Pause.</p>
    </div>`;

  ov.foot.innerHTML = `
    <button type="button" class="btn ghost" data-close>Закрыть</button>
    <button type="button" class="btn danger" data-stop disabled>Остановить</button>
    <button type="button" class="btn primary" data-run ${leader && others.length && points.length ? '' : 'disabled'}>Собрать пати</button>`;
  ov.foot.querySelector('[data-close]').onclick = () => ov.close();

  const q = selector => ov.body.querySelector(selector);
  const status = q('[data-status]');
  const runBtn = ov.foot.querySelector('[data-run]');
  const stopBtn = ov.foot.querySelector('[data-stop]');

  stopBtn.onclick = () => {
    stop();
    status.textContent = 'Остановка запрошена. Уже отправленный ввод отменить нельзя.';
  };

  runBtn.onclick = async () => {
    if (running) return;
    try {
      if (!q('[data-consent]').checked) throw new Error('Подтвердите разрешение на клики и ввод текста.');
      const chosen = Object.fromEntries(
        ROLES.map(role => [role.id, String(q(`[data-role="${role.id}"]`)?.value || '')])
      );
      const missing = ROLES.filter(role => !chosen[role.id]);
      if (missing.length) throw new Error(`Не выбраны точки: ${missing.map(role => role.label).join(', ')}.`);
      const delayMs = Number(q('[data-delay]').value) || 1200;
      const background = q('[data-background]').value === '1';
      running = true;
      runBtn.disabled = true;
      stopBtn.disabled = false;
      ov.body.querySelectorAll('select,input').forEach(el => (el.disabled = true));
      status.textContent = background
        ? 'Сборка идёт. Клики у получателей отправляются в фоне; окно ПЛ остаётся активным.'
        : 'Сборка идёт. Не трогайте мышь и клавиатуру; окна будут переключаться.';
      await runPartyAssembly(party.id, { points: chosen, delayMs, background });
      status.textContent = `Готово: приглашено ${others.length}. Проверьте состав в игре.`;
    } catch (error) {
      status.textContent = error?.message || String(error);
    } finally {
      running = false;
      runBtn.disabled = false;
      stopBtn.disabled = true;
      ov.body.querySelectorAll('select,input').forEach(el => (el.disabled = false));
    }
  };
}
