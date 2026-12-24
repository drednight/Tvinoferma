// Активация скрытой страницы Warden через «Пробный запуск» промокода.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { DEFAULT_SETTINGS } from '../js/core/constants.js';
import { normalizeState } from '../js/core/state.js';
import { SECTIONS, visibleSections } from '../js/core/sections.js';

const promo = readFileSync('js/modules/automation/promo.js', 'utf8');
const tools = readFileSync('js/modules/tools/index.js', 'utf8');
const html = readFileSync('index.html', 'utf8');
const page = readFileSync('js/modules/warden/page.js', 'utf8');

describe('Warden: скрытая активация через пробный промокод', () => {
  it('по умолчанию страница Warden выключена и сохраняется после нормализации', () => {
    expect(DEFAULT_SETTINGS.warden).toEqual({
      enabled: false,
      autoCapture: false,
      syncPasses: true,
      syncStats: true,
      syncSky: true,
      syncNick: false
    });
    expect(normalizeState({}).settings.warden).toEqual({
      enabled: false,
      autoCapture: false,
      syncPasses: true,
      syncStats: true,
      syncSky: true,
      syncNick: false
    });
    expect(normalizeState({ settings: { warden: { enabled: true } } }).settings.warden).toEqual({
      enabled: true,
      autoCapture: false,
      syncPasses: true,
      syncStats: true,
      syncSky: true,
      syncNick: false
    });
    expect(
      normalizeState({ settings: { warden: { enabled: true, autoCapture: true, syncNick: true } } }).settings.warden
    ).toEqual({
      enabled: true,
      autoCapture: true,
      syncPasses: true,
      syncStats: true,
      syncSky: true,
      syncNick: true
    });
    expect(
      normalizeState({
        settings: { warden: { enabled: false, autoCapture: true, syncPasses: false, syncStats: false } }
      }).settings.warden
    ).toEqual({
      enabled: false,
      autoCapture: false,
      syncPasses: false,
      syncStats: false,
      syncSky: true,
      syncNick: false
    });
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

  it('Warden — раздел левого меню сразу под «Инструментами», скрытый до активации', () => {
    const ids = SECTIONS.map(s => s.id);
    expect(ids.indexOf('warden')).toBe(ids.indexOf('tools') + 1);
    expect(visibleSections(DEFAULT_SETTINGS).map(s => s.id)).not.toContain('warden');
    expect(visibleSections({ warden: { enabled: true } }).map(s => s.id)).toContain('warden');
    expect(html).toMatch(/class="tab"[^>]*data-tab="warden"[^>]*hidden/);
    expect(html).toMatch(/<section class="page" data-section="warden">[\s\S]{0,120}id="warden-root"/);
    expect(page).toMatch(/export function renderWardenPage/);
  });

  it('при ошибке захвата показывает причину и предлагает перезапуск от администратора', () => {
    expect(page).toMatch(/data-w-relaunch-admin/);
    expect(page).toMatch(/warden_capture_open_failed/);
    expect(page).toMatch(/toast\(message, 'error'\)/);
  });

  it('на странице есть галочки обновления проходок, характеристик, неба и смены ника по игре', () => {
    expect(page).toMatch(/data-w-sync-passes/);
    expect(page).toMatch(/data-w-sync-stats/);
    expect(page).toMatch(/data-w-sync-sky/);
    expect(page).toMatch(/data-w-sync-nick/);
    expect(page).toMatch(/setWardenSyncOptions/);
    expect(page).toMatch(/syncWardenNow/);
  });

  it('сводку Warden можно сбросить до новой записи', () => {
    expect(page).toMatch(/data-w-summary-reset/);
    expect(page).toMatch(/wardenSummaryReset/);
    expect(page).toMatch(/clearWardenSummary/);
  });
});
