// Автопроверка селекторов: не чаще раза в сутки, без повторов на каждом запуске.
import { describe, it, expect } from 'vitest';
import { AUTO_CHECK_INTERVAL_MS, autoCheckDue } from '../js/settings/selectorsPanel.js';

describe('автопроверка селекторов', () => {
  it('проверяет, если отметки ещё нет', () => {
    expect(autoCheckDue(0)).toBe(true);
    expect(autoCheckDue(null)).toBe(true);
    expect(autoCheckDue(undefined)).toBe(true);
  });

  it('не проверяет повторно в тот же день', () => {
    const now = Date.now();
    expect(autoCheckDue(now - 1000, now)).toBe(false);
    expect(autoCheckDue(now - AUTO_CHECK_INTERVAL_MS + 1000, now)).toBe(false);
  });

  it('проверяет после суток и при отметке из будущего', () => {
    const now = Date.now();
    expect(autoCheckDue(now - AUTO_CHECK_INTERVAL_MS, now)).toBe(true);
    expect(autoCheckDue(now - AUTO_CHECK_INTERVAL_MS - 1, now)).toBe(true);
    expect(autoCheckDue(now + 60_000, now)).toBe(true);
  });
});
