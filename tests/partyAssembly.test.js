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
    expect(names).toHaveLength(6);
    expect(new Set(names).size).toBe(6);
    for (const name of names) expect(name).toContain('Пати:');
    expect(PARTY_POINT_NAMES.social).toContain('Социальные действия');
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

import { normalizeGameMacros } from '../js/modules/gameMacros/model.js';
import { enabledNickGroupNicks, buildAssemblyInvites, nickKey } from '../js/modules/gameMacros/partyPlan.js';

describe('сохранённые группы ников и горячие клавиши пати', () => {
  it('нормализует общие группы: убирает повторы, пустые группы и лишние пробелы', () => {
    const cfg = normalizeGameMacros({
      nickGroups: [
        { id: 'g1', name: ' Друзья ', enabled: true, nicks: [' Ник1 ', 'Ник1', '', 'Ник2'] },
        { id: 'g2', name: 'Пустая', nicks: ['  ', ''] },
        { id: 'g1', name: 'Дубль id', nicks: 'Ник3, Ник3' }
      ]
    });
    expect(cfg.nickGroups).toHaveLength(2);
    expect(cfg.nickGroups[0]).toMatchObject({ name: 'Друзья', enabled: true, nicks: ['Ник1', 'Ник2'] });
    expect(cfg.nickGroups[1].nicks).toEqual(['Ник3']);
    expect(new Set(cfg.nickGroups.map(group => group.id)).size).toBe(2);
  });

  it('хранит горячие клавиши по пати и переносит старую одиночную настройку', () => {
    const cfg = normalizeGameMacros({
      partyHotkey: 'ctrl+shift+f9',
      partyHotkeyPartyId: 'p1',
      partyHotkeys: { p2: 'CTRL+ALT+F8', p3: 'плохая+клавиша' },
      partyOpenKeys: { p1: 't', p2: 'CTRL+E', p3: 'плохая+клавиша' }
    });
    expect(cfg.partyHotkeys).toEqual({ p1: 'CTRL+SHIFT+F9', p2: 'CTRL+ALT+F8' });
    expect(cfg.partyOpenKeys).toEqual({ p1: 'T', p2: 'CTRL+E' });
    expect(cfg.partyHotkey).toBeUndefined();
  });

  it('включённые группы дают уникальные ники без учёта регистра, выключенные не участвуют', () => {
    const nicks = enabledNickGroupNicks({
      nickGroups: [
        { id: 'g1', name: 'A', enabled: true, nicks: ['Ник1', 'ник1'] },
        { id: 'g2', name: 'B', enabled: false, nicks: ['Скрытый'] },
        { id: 'g3', name: 'C', enabled: true, nicks: ['Ник2'] }
      ]
    });
    expect(nicks).toEqual(['Ник1', 'Ник2']);
    expect(nickKey('  Мешок ')).toBe(nickKey('мешок'));
  });

  it('строит приглашения: свои с подтверждением, внешние отдельно, ПЛ и повторы исключены', () => {
    const plan = partyAssemblyPlan(state, 'p1', config);
    const invites = buildAssemblyInvites(plan, ['Дред', 'Сокол', 'Внешний', 'внешний', 'Коля']);
    expect(invites.own.map(item => item.nick)).toEqual(['Сокол', 'Коля']);
    expect(invites.external).toEqual([{ kind: 'external', charId: '', nick: 'Внешний' }]);
  });
});
