// js/modules/gameMacros/partyPlan.js
// Чистый расчёт состава для «Собрать пати»: кто ПЛ, кого приглашать и в каком порядке.
//
// Ники берутся из карточек персонажей. ПЛ исключается из приглашений: его окно —
// ведущее, и приглашать самого себя не нужно. Архивированные персонажи не участвуют.
// Дополнительно можно приглашать сохранённые группы ников: они не привязаны к пати
// и хранятся в настройках макросов глобально.

import { charactersInPartyOrdered } from '../parties/membership.js';

/** Названия точек, которые предлагает калибровка «Собрать пати». */
export const PARTY_POINT_NAMES = {
  social: 'Пати: кнопка «Социальные действия»',
  party: 'Пати: кнопка открытия',
  nick: 'Пати: поле ника',
  invite: 'Пати: отправить приглашение',
  notify: 'Пати: иконка !',
  accept: 'Пати: кнопка «Да»'
};

/** Нормализованный ключ ника для сравнения без учёта регистра и пробелов по краям. */
export function nickKey(nick) {
  return String(nick || '')
    .trim()
    .toLocaleLowerCase('ru-RU');
}

/**
 * Ники из включённых сохранённых групп. Группы общие для всех пати; выключенная
 * группа не участвует в сборке. Повторы и пустые строки убираются.
 */
export function enabledNickGroupNicks(gameMacros = {}) {
  const out = [];
  const seen = new Set();
  for (const group of Array.isArray(gameMacros?.nickGroups) ? gameMacros.nickGroups : []) {
    if (!group || group.enabled === false) continue;
    for (const raw of Array.isArray(group.nicks) ? group.nicks : []) {
      const nick = String(raw || '').trim();
      const key = nickKey(nick);
      if (!nick || seen.has(key)) continue;
      seen.add(key);
      out.push(nick);
    }
  }
  return out;
}

/**
 * Сохранённые точки ролей из настроек: id точки, название которой совпадает с ролью.
 * Нужны, чтобы сборка по горячей клавише и из оверлея запускалась без окна настройки.
 */
export function savedPartyPointIds(gameMacros = {}) {
  const points = Array.isArray(gameMacros?.points) ? gameMacros.points : [];
  const out = {};
  for (const [role, name] of Object.entries(PARTY_POINT_NAMES)) {
    const found = points.find(point => point?.name === name);
    if (found?.id) out[role] = String(found.id);
  }
  return out;
}

/**
 * Итоговый список приглашений:
 * - свои участники пати (кроме ПЛ) — им при отклике открывается подтверждение;
 * - внешние ники из сохранённых групп — им только отправляется приглашение;
 * - ник ПЛ и повторы не приглашаются; если внешний ник совпадает с ником своего
 *   персонажа пати, он считается своим (с подтверждением).
 *
 * @param {ReturnType<typeof partyAssemblyPlan>} plan
 * @param {string[]} groupNicks
 */
export function buildAssemblyInvites(plan, groupNicks = []) {
  const own = [];
  const ownKeys = new Set();
  for (const char of plan?.invites || []) {
    const nick = String(char.nick || '').trim();
    if (!nick) continue;
    const key = nickKey(nick);
    if (ownKeys.has(key)) continue;
    ownKeys.add(key);
    own.push({ kind: 'own', charId: String(char.id || ''), nick });
  }
  const leaderKey = nickKey(plan?.leader?.nick);
  const seen = new Set(ownKeys);
  if (leaderKey) seen.add(leaderKey);
  const external = [];
  for (const raw of groupNicks) {
    const nick = String(raw || '').trim();
    const key = nickKey(nick);
    if (!nick || seen.has(key)) continue;
    seen.add(key);
    external.push({ kind: 'external', charId: '', nick });
  }
  return { own, external };
}

export function partyAssemblyPlan(state, partyId, gameMacros = {}) {
  const party = (state.parties || []).find(item => item.id === partyId) || null;
  if (!party) return { party: null, leader: null, invites: [], leaderId: '' };
  const leaderId = String(gameMacros?.leaders?.[partyId] || '');
  const archived = new Set((state.archivedCharacters || []).map(char => char.id));
  const members = charactersInPartyOrdered(state.characters || [], partyId).filter(char => !archived.has(char.id));
  const leader = members.find(char => char.id === leaderId) || null;
  const invites = members.filter(char => char.id !== leaderId);
  return { party, leader, invites, leaderId };
}
