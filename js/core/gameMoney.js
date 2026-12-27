// js/core/gameMoney.js
// Внутриигровые золото (юани) и серебро из инвентаря: формат, история и запись баланса.
// Данные приходят из Warden (команда 82 сервера) и хранятся внутри карточки персонажа.
// Запись в историю добавляется только при изменении суммы; при том же балансе
// обновляется только дата последней проверки.

export function normalizeGameMoney(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export function formatGameMoney(value) {
  return normalizeGameMoney(value).toLocaleString('ru-RU');
}

export function formatGameMoneyDelta(delta) {
  const n = Math.trunc(Number(delta) || 0);
  if (!n) return '0';
  return `${n > 0 ? '+' : '−'}${formatGameMoney(Math.abs(n))}`;
}

export function normalizeGameMoneyHistory(list) {
  if (!Array.isArray(list)) return [];
  const time = h => new Date(h?.date || h?.createdAt).getTime() || 0;
  return list
    .filter(h => h && (Number(h.deltaGold) !== 0 || Number(h.deltaSilver) !== 0))
    .map(h => ({
      ...h,
      deltaGold: Math.trunc(Number(h.deltaGold) || 0),
      deltaSilver: Math.trunc(Number(h.deltaSilver) || 0),
      gold: normalizeGameMoney(h.gold),
      silver: normalizeGameMoney(h.silver)
    }))
    .sort((a, b) => time(b) - time(a));
}

/**
 * Записывает новый баланс золота и серебра в персонажа (мутирует char).
 * Возвращает { changed, deltaGold, deltaSilver }. changed=false, если значения не изменились
 * и персонаж уже отслеживался — тогда лишняя запись не создаётся.
 */
export function applyGameMoney(
  char,
  { gold, silver },
  { note = 'Warden: инвентарь', now = new Date().toISOString() } = {}
) {
  if (!char || gold == null || silver == null) return { changed: false, deltaGold: 0, deltaSilver: 0 };
  const nextGold = normalizeGameMoney(gold);
  const nextSilver = normalizeGameMoney(silver);
  const tracked =
    char.gameMoneyUpdatedAt != null || (Array.isArray(char.gameMoneyHistory) && char.gameMoneyHistory.length > 0);
  const prevGold = tracked ? normalizeGameMoney(char.gameGold) : 0;
  const prevSilver = tracked ? normalizeGameMoney(char.gameSilver) : 0;
  char.gameGold = nextGold;
  char.gameSilver = nextSilver;
  char.gameMoneyUpdatedAt = now;
  if (tracked && prevGold === nextGold && prevSilver === nextSilver) {
    return { changed: false, deltaGold: 0, deltaSilver: 0 };
  }
  const deltaGold = nextGold - prevGold;
  const deltaSilver = nextSilver - prevSilver;
  if (deltaGold !== 0 || deltaSilver !== 0) {
    char.gameMoneyHistory = normalizeGameMoneyHistory([
      {
        id: globalThis.crypto?.randomUUID
          ? globalThis.crypto.randomUUID()
          : `gm-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        date: now,
        deltaGold,
        deltaSilver,
        gold: nextGold,
        silver: nextSilver,
        note
      },
      ...(Array.isArray(char.gameMoneyHistory) ? char.gameMoneyHistory : [])
    ]);
  }
  return { changed: true, deltaGold, deltaSilver };
}
