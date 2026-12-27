// js/core/gameTeam.js
// Живой состав группы/рейда в игре из записи Warden (команда 639).
// Хранится в карточке персонажа как последний подтверждённый состав.

export function normalizeGameTeam(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const rawMembers = Array.isArray(input.members) ? input.members : [];
  const members = rawMembers
    .slice(0, 64)
    .map((member, index) => {
      const id = Math.max(0, Math.trunc(Number(member?.id) || 0));
      if (!id) return null;
      return {
        id,
        order: Number.isFinite(Number(member?.order)) ? Math.trunc(Number(member.order)) : index,
        nick: String(member?.nick || '')
          .trim()
          .slice(0, 60),
        appCharacterId: member?.appCharacterId ? String(member.appCharacterId).slice(0, 200) : null
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.order - b.order);
  const leaderId = Number(input.leaderId);
  return {
    leaderId: Number.isFinite(leaderId) && leaderId > 0 ? Math.trunc(leaderId) : members[0]?.id || null,
    members,
    updatedAt: input.updatedAt || null
  };
}

/**
 * Собрать состав для карточки персонажа, подставив имена известных персонажей приложения
 * и сохранив ID остальных участников.
 */
export function buildGameTeam(team, characters = [], now = new Date().toISOString()) {
  if (!team || typeof team !== 'object') return null;
  const rawMembers = Array.isArray(team.members) ? team.members : [];
  const byGameId = new Map();
  for (const character of characters || []) {
    const id = Number(character?.gameCharacterId);
    if (Number.isFinite(id) && id > 0 && !byGameId.has(id)) byGameId.set(id, character);
  }
  const members = rawMembers
    .slice(0, 64)
    .map((member, index) => {
      const id = Math.max(0, Math.trunc(Number(member?.id) || 0));
      if (!id) return null;
      const app = byGameId.get(id) || null;
      return {
        id,
        order: Number.isFinite(Number(member?.order)) ? Math.trunc(Number(member.order)) : index,
        nick: app?.nick || String(member?.nick || '').trim() || `#${id}`,
        appCharacterId: app?.id ? String(app.id) : null
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.order - b.order);
  const rawLeader = Number(team.leaderId ?? team.leader_id);
  const leaderId = Number.isFinite(rawLeader) && rawLeader > 0 ? Math.trunc(rawLeader) : members[0]?.id || null;
  return normalizeGameTeam({ leaderId, members, updatedAt: now });
}

/** Есть ли участник с таким ID/ником в подтверждённом составе. */
export function teamHasMember(team, { id, nick, appCharacterId } = {}) {
  if (!team || !Array.isArray(team.members)) return false;
  const wantedId = Number(id);
  const hasId = Number.isFinite(wantedId) && wantedId > 0;
  const key = String(nick || '')
    .trim()
    .toLocaleLowerCase('ru-RU');
  return team.members.some(member => {
    if (hasId && Number(member.id) === wantedId) return true;
    if (appCharacterId && String(member.appCharacterId || '') === String(appCharacterId)) return true;
    if (
      key &&
      String(member.nick || '')
        .trim()
        .toLocaleLowerCase('ru-RU') === key
    )
      return true;
    return false;
  });
}

/** Подписи участников для карточки/страницы Warden. */
export function teamMemberLabels(team) {
  if (!team || !Array.isArray(team.members)) return [];
  return team.members.map(member => {
    const nick = String(member.nick || '').trim() || `#${member.id}`;
    return member.id === team.leaderId ? `★ ${nick}` : nick;
  });
}
