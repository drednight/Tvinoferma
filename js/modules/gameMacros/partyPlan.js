// js/modules/gameMacros/partyPlan.js
// Чистый расчёт состава для «Собрать пати»: кто ПЛ, кого приглашать и в каком порядке.
//
// Ники берутся из карточек персонажей. ПЛ исключается из приглашений: его окно —
// ведущее, и приглашать самого себя не нужно. Архивированные персонажи не участвуют.

import { charactersInPartyOrdered } from '../parties/membership.js';

/** Названия точек, которые предлагает калибровка «Собрать пати». */
export const PARTY_POINT_NAMES = {
  party: 'Пати: кнопка открытия',
  nick: 'Пати: поле ника',
  invite: 'Пати: отправить приглашение',
  notify: 'Пати: иконка !',
  accept: 'Пати: кнопка «Да»'
};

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
