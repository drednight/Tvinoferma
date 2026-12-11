// Состав для «Собрать пати»: ПЛ не приглашается, ники берутся из карточек, архив не участвует.
import { describe, it, expect } from 'vitest';
import { partyAssemblyPlan, PARTY_POINT_NAMES } from '../js/modules/gameMacros/partyPlan.js';

const state = {
  parties: [
    { id: 'p1', name: 'Основа' },
    { id: 'p2', name: 'Фарм' }
  ],
  characters: [
    { id: 'a', nick: 'Дред', partyIds: ['p1'], mainPartyId: 'p1', partyOrder: { p1: 2 } },
    { id: 'b', nick: 'Сокол', partyIds: ['p1'], mainPartyId: 'p1', partyOrder: { p1: 1 } },
    { id: 'c', nick: 'Коля', partyIds: ['p1'], mainPartyId: 'p1', partyOrder: { p1: 3 } },
    { id: 'd', nick: 'Архивный', partyIds: ['p1'], mainPartyId: 'p1', partyOrder: { p1: 0 } },
    { id: 'e', nick: 'Чужой', partyIds: ['p2'], mainPartyId: 'p2' }
  ],
  archivedCharacters: [{ id: 'd' }]
};

const config = { leaders: { p1: 'a' } };

describe('названия точек', () => {
  it('у каждой роли есть готовое уникальное название', () => {
    const names = Object.values(PARTY_POINT_NAMES);
    expect(names).toHaveLength(5);
    expect(new Set(names).size).toBe(5);
    for (const name of names) expect(name).toContain('Пати:');
  });
});

describe('состав пати', () => {
  it('ПЛ не попадает в приглашения, остальные идут в сохранённом порядке', () => {
    const plan = partyAssemblyPlan(state, 'p1', config);
    expect(plan.party.name).toBe('Основа');
    expect(plan.leader.nick).toBe('Дред');
    expect(plan.invites.map(char => char.nick)).toEqual(['Сокол', 'Коля']);
  });

  it('архивные персонажи и персонажи другой пати не участвуют', () => {
    const plan = partyAssemblyPlan(state, 'p1', config);
    expect(plan.invites.some(char => char.nick === 'Архивный')).toBe(false);
    expect(plan.invites.some(char => char.nick === 'Чужой')).toBe(false);
  });

  it('без ПЛ лидер пустой, но список приглашаемых остаётся', () => {
    const plan = partyAssemblyPlan(state, 'p1', { leaders: {} });
    expect(plan.leader).toBeNull();
    expect(plan.invites.map(char => char.nick)).toEqual(['Сокол', 'Дред', 'Коля']);
  });

  it('неизвестная пати не ломает расчёт', () => {
    const plan = partyAssemblyPlan(state, 'nope', config);
    expect(plan.party).toBeNull();
    expect(plan.invites).toEqual([]);
  });
});
