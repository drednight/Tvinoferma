// Ручная отметка правил сервера блокирует координатные клики только при явном запрете.
import { describe, it, expect, beforeEach } from 'vitest';

let state, rules;

beforeEach(async () => {
  const { vi } = await import('vitest');
  vi.resetModules();
  ({ state } = await import('../js/core/state.js'));
  rules = await import('../js/core/serverRules.js');
});

describe('правила сервера', () => {
  it('по умолчанию не проверены и клики разрешены', () => {
    expect(rules.clickRule()).toBe('unknown');
    expect(rules.coordinateClicksAllowed()).toBe(true);
  });

  it('явный запрет блокирует клики', () => {
    state.settings.serverRules.clicks = 'prohibited';
    expect(rules.coordinateClicksAllowed()).toBe(false);
  });

  it('неизвестное значение считается «не проверено»', () => {
    state.settings.serverRules.clicks = 'что-то';
    expect(rules.clickRule()).toBe('unknown');
    expect(rules.coordinateClicksAllowed()).toBe(true);
  });
});
