import { describe, it, expect } from 'vitest';
import {
  normalizeGameMoneyHistory,
  applyGameMoney,
  formatGameMoney,
  formatGameMoneyDelta
} from '../js/core/gameMoney.js';
import { normalizeCharacter } from '../js/core/state.js';

describe('внутриигровые золото и серебро', () => {
  it('форматирует суммы и изменения', () => {
    expect(formatGameMoney(1479222424)).toBe('1\u00a0479\u00a0222\u00a0424');
    expect(formatGameMoneyDelta(26000)).toBe('+26\u00a0000');
    expect(formatGameMoneyDelta(-26000)).toBe('−26\u00a0000');
    expect(formatGameMoneyDelta(0)).toBe('0');
  });

  it('первое наблюдение записывает баланс, повтор без изменений не плодит записи', () => {
    const char = { gameGold: 0, gameSilver: 0, gameMoneyUpdatedAt: null, gameMoneyHistory: [] };
    const first = applyGameMoney(char, { gold: 5, silver: 1478000423 }, { now: '2026-12-27T15:55:00.000Z' });
    expect(first.changed).toBe(true);
    expect(char.gameGold).toBe(5);
    expect(char.gameSilver).toBe(1478000423);
    expect(char.gameMoneyUpdatedAt).toBe('2026-12-27T15:55:00.000Z');
    expect(char.gameMoneyHistory).toHaveLength(1);
    expect(char.gameMoneyHistory[0]).toMatchObject({
      deltaGold: 5,
      deltaSilver: 1478000423,
      gold: 5,
      silver: 1478000423
    });
    const same = applyGameMoney(char, { gold: 5, silver: 1478000423 }, { now: '2026-12-27T16:00:00.000Z' });
    expect(same.changed).toBe(false);
    expect(char.gameMoneyHistory).toHaveLength(1);
  });

  it('изменение суммы добавляет запись с разницей и держит новые сверху', () => {
    const char = { gameGold: 0, gameSilver: 0, gameMoneyUpdatedAt: null, gameMoneyHistory: [] };
    applyGameMoney(char, { gold: 0, silver: 1478000423 }, { now: '2026-12-27T16:00:00.000Z' });
    applyGameMoney(char, { gold: 2, silver: 1477954423 }, { now: '2026-12-27T16:30:00.000Z' });
    expect(char.gameMoneyHistory).toHaveLength(2);
    expect(char.gameMoneyHistory[0]).toMatchObject({ deltaGold: 2, deltaSilver: -46000, gold: 2, silver: 1477954423 });
    expect(char.gameMoneyHistory[1].silver).toBe(1478000423);
  });

  it('нормализация персонажа сохраняет баланс и историю', () => {
    const normalized = normalizeCharacter({
      id: 'c1',
      nick: 'Тест',
      gameGold: 15,
      gameSilver: 100,
      gameMoneyUpdatedAt: '2026-12-27T16:00:00.000Z',
      gameMoneyHistory: [{ deltaGold: 1, deltaSilver: 2, gold: 15, silver: 100, date: '2026-12-27T16:00:00.000Z' }]
    });
    expect(normalized.gameGold).toBe(15);
    expect(normalized.gameSilver).toBe(100);
    expect(normalized.gameMoneyUpdatedAt).toBe('2026-12-27T16:00:00.000Z');
    expect(normalized.gameMoneyHistory).toHaveLength(1);
    expect(normalizeGameMoneyHistory([{ deltaGold: 0, deltaSilver: 0 }])).toEqual([]);
  });
});
