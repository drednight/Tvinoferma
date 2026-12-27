import { describe, it, expect } from 'vitest';
import { buildGameTeam, teamHasMember, teamMemberLabels } from '../js/core/gameTeam.js';

describe('состав группы из Warden', () => {
  it('сопоставляет участников с персонажами приложения по игровому ID', () => {
    const characters = [
      { id: 'a', nick: 'Дред', gameCharacterId: 10 },
      { id: 'b', nick: 'Сокол', gameCharacterId: 20 }
    ];
    const team = buildGameTeam(
      {
        leader_id: 10,
        members: [
          { id: 20, order: 1 },
          { id: 10, order: 0 },
          { id: 99, order: 2 }
        ]
      },
      characters,
      '2026-12-28T10:00:00.000Z'
    );
    expect(team.members.map(member => member.id)).toEqual([10, 20, 99]);
    expect(team.members.map(member => member.nick)).toEqual(['Дред', 'Сокол', '#99']);
    expect(teamHasMember(team, { id: 20 })).toBe(true);
    expect(teamHasMember(team, { id: 99 })).toBe(true);
    expect(teamHasMember(team, { id: 77 })).toBe(false);
    expect(teamHasMember({ members: [{ id: 5, nick: 'мешок' }] }, { nick: 'Мешок' })).toBe(true);
    expect(teamMemberLabels(team)).toEqual(['★ Дред', 'Сокол', '#99']);
    expect(buildGameTeam({ leaderId: 1, members: [] }, characters)).toMatchObject({ members: [] });
  });
});
