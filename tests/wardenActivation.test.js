// Активация скрытой страницы Warden через «Пробный запуск» промокода.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { DEFAULT_SETTINGS } from '../js/core/constants.js';
import { normalizeState } from '../js/core/state.js';

const promo = readFileSync('js/modules/automation/promo.js', 'utf8');
const tools = readFileSync('js/modules/tools/index.js', 'utf8');

describe('Warden: скрытая активация через пробный промокод', () => {
  it('по умолчанию страница Warden выключена и сохраняется после нормализации', () => {
    expect(DEFAULT_SETTINGS.warden).toEqual({ enabled: false });
    expect(normalizeState({}).settings.warden).toEqual({ enabled: false });
    expect(normalizeState({ settings: { warden: { enabled: true } } }).settings.warden).toEqual({ enabled: true });
  });

  it('фраза pw-warden срабатывает только в пробном запуске и открывает страницу', () => {
    expect(promo).toMatch(/'pw-warden'/);
    expect(promo).toMatch(/isWardenPhrase/);
    expect(promo).toMatch(/if \(!dry\)[\s\S]{0,120}Пробный запуск/);
    expect(promo).toMatch(/activateWarden\(\)[\s\S]{0,200}openWardenPage\(\)/);
  });

  it('кнопка Warden в «Инструментах» появляется только при включённом флаге', () => {
    expect(tools).toMatch(/import \{ wardenEnabled \} from '\.\.\/warden\/state\.js'/);
    expect(tools).toMatch(/wardenEnabled\(\)[\s\S]{0,400}open-warden/);
  });
});
