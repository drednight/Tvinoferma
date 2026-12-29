// Warden включается в «Настройки → Данные и безопасность», без промокодов.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { DEFAULT_SETTINGS } from '../js/core/constants.js';
import { normalizeState } from '../js/core/state.js';
import { SECTIONS, visibleSections } from '../js/core/sections.js';

const promo = readFileSync('js/modules/automation/promo.js', 'utf8');
const tools = readFileSync('js/modules/tools/index.js', 'utf8');
const html = readFileSync('index.html', 'utf8');
const page = readFileSync('js/modules/warden/page.js', 'utf8');
const client = readFileSync('js/modules/warden/client.js', 'utf8');
const settingsHtml = readFileSync('index.html', 'utf8');
const settingsPanel = readFileSync('js/modules/warden/settingsPanel.js', 'utf8');
const warden = readFileSync('src-tauri/src/warden.rs', 'utf8');
const wardenPrivate = readFileSync('src-tauri/src/warden_private.rs', 'utf8');
const archive = readFileSync('src-tauri/src/warden_archive.rs', 'utf8');
const lib = readFileSync('src-tauri/src/lib.rs', 'utf8');

describe('Warden: включение и настройки', () => {
  it('по умолчанию страница Warden выключена и сохраняется после нормализации', () => {
    expect(DEFAULT_SETTINGS.warden).toEqual({
      enabled: false,
      showInMenu: true,
      autoCapture: false,
      allInterfaces: false,
      syncPasses: true,
      syncStats: true,
      syncSky: true,
      syncNick: false
    });
    expect(normalizeState({}).settings.warden).toEqual({
      enabled: false,
      showInMenu: true,
      autoCapture: false,
      allInterfaces: false,
      syncPasses: true,
      syncStats: true,
      syncSky: true,
      syncNick: false
    });
    expect(normalizeState({ settings: { warden: { enabled: true } } }).settings.warden).toEqual({
      enabled: true,
      showInMenu: true,
      autoCapture: false,
      allInterfaces: false,
      syncPasses: true,
      syncStats: true,
      syncSky: true,
      syncNick: false
    });
    expect(
      normalizeState({ settings: { warden: { enabled: true, showInMenu: false, autoCapture: true, syncNick: true } } })
        .settings.warden
    ).toEqual({
      enabled: true,
      showInMenu: false,
      autoCapture: true,
      allInterfaces: false,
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
      showInMenu: true,
      autoCapture: false,
      allInterfaces: false,
      syncPasses: false,
      syncStats: false,
      syncSky: true,
      syncNick: false
    });
  });

  it('Warden включается из настроек, а не служебной фразой в промокоде', () => {
    expect(promo).not.toMatch(/pw-warden/);
    expect(promo).not.toMatch(/isWardenPhrase/);
    expect(settingsHtml).toMatch(/data-setting="warden\.enabled"/);
    expect(settingsPanel).toMatch(/openWardenPage/);
  });

  it('кнопка Warden в «Инструментах» появляется только при включённом флаге', () => {
    expect(tools).toMatch(/import \{ wardenEnabled \} from '\.\.\/warden\/state\.js'/);
    expect(tools).toMatch(/wardenEnabled\(\)[\s\S]{0,400}open-warden/);
  });

  it('Warden — раздел левого меню сразу под «Инструментами», скрытый до включения', () => {
    const ids = SECTIONS.map(s => s.id);
    expect(ids.indexOf('warden')).toBe(ids.indexOf('tools') + 1);
    expect(visibleSections(DEFAULT_SETTINGS).map(s => s.id)).not.toContain('warden');
    expect(visibleSections({ warden: { enabled: true } }).map(s => s.id)).toContain('warden');
    expect(visibleSections({ warden: { enabled: true, showInMenu: false } }).map(s => s.id)).not.toContain('warden');
    expect(html).toMatch(/class="tab"[^>]*data-tab="warden"[^>]*hidden/);
    expect(html).toMatch(/<section class="page" data-section="warden">[\s\S]{0,120}id="warden-root"/);
    expect(page).toMatch(/export function renderWardenPage/);
  });

  it('в «Данные и безопасность» есть блок Warden с включением, меню и настройками', () => {
    expect(settingsHtml).toMatch(/id="settings-warden"/);
    expect(settingsHtml).toMatch(/data-setting="warden\.enabled"/);
    expect(settingsHtml).toMatch(/data-setting="warden\.showInMenu"/);
    expect(settingsHtml).toMatch(/data-setting="warden\.autoCapture"/);
    expect(settingsHtml).toMatch(/data-setting="warden\.syncPasses"/);
    expect(settingsHtml).toMatch(/data-setting="warden\.syncStats"/);
    expect(settingsHtml).toMatch(/data-setting="warden\.syncSky"/);
    expect(settingsHtml).toMatch(/data-setting="warden\.syncNick"/);
    expect(settingsHtml).toMatch(/data-setting="warden\.allInterfaces"/);
    expect(DEFAULT_SETTINGS.warden.allInterfaces).toBe(false);
    expect(
      normalizeState({ settings: { warden: { enabled: true, allInterfaces: true } } }).settings.warden.allInterfaces
    ).toBe(true);
    expect(page).toMatch(/data-w-all-interfaces/);
    expect(page).toMatch(/wardenNetworkInfo/);
    expect(client).toMatch(/warden_network_info/);
    expect(client).toMatch(/allInterfaces/);
    expect(warden).toMatch(/warden_network_info/);
    expect(warden).toMatch(/vpn_adapters/);
    expect(page).toMatch(/vpnAdapters/);
    expect(page).toMatch(/VPN\/TAP/);
    expect(wardenPrivate).toMatch(/capture_targets/);
    expect(wardenPrivate).toMatch(/default_route_ip/);
    expect(settingsPanel).toMatch(/refreshWardenSettingsPanel/);
    expect(settingsPanel).toMatch(/wardenOpenRecordings/);
    expect(settingsPanel).toMatch(/openWardenPage/);
  });

  it('на странице Warden есть мини-гид, FAQ и кнопка папки записей', () => {
    expect(page).toMatch(/Мини-гид/);
    expect(page).toMatch(/Вопросы и ответы/);
    expect(page).toMatch(/data-w-open-folder/);
    expect(page).toMatch(/wardenOpenRecordings/);
    expect(client).toMatch(/warden_open_recordings/);
    expect(warden).toMatch(/pub async fn warden_open_recordings/);
  });

  it('Warden не режет разбор Ареной и не показывает IP-адреса', () => {
    expect(page).not.toMatch(/arenaHtml|Боёв Арены/);
    expect(page).not.toMatch(/data-w-device|wardenCaptureDevices/);
    expect(client).not.toMatch(/warden_capture_devices/);
    expect(warden).not.toMatch(/arena::scan_dirs/);
    expect(wardenPrivate).toMatch(/local_ipv4s\(\)/);
    expect(warden).not.toMatch(/pub async fn warden_capture_devices/);
  });

  it('после остановки запись пакуется в ZIP с pcap, ключами и сводкой', () => {
    expect(wardenPrivate).toMatch(/archive_recording/);
    expect(wardenPrivate).toMatch(/write_zip/);
    expect(wardenPrivate).toMatch(/сводка|ARCHIVE_SUMMARY_FILE/);
    expect(archive).toMatch(/pub\(crate\) fn write_zip/);
    expect(archive).toMatch(/pub\(crate\) fn read_entry/);
    expect(warden).toMatch(/ARCHIVE_SUMMARY_FILE/);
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

  it('Warden работает только локально: отправка на сервер приёма отключена и убрана', () => {
    expect(page).not.toMatch(/data-w-upload|Сервер приёма|сервер приёма|wardenUpload/);
    expect(page).toMatch(/только локально/);
    expect(client).not.toMatch(/warden_upload|wardenUpload/);
    expect(warden).not.toMatch(/warden_upload|maybe_auto_upload/);
    expect(wardenPrivate).not.toMatch(/warden_upload|maybe_auto_upload|remember_app/);
    expect(lib).not.toMatch(/warden_upload/);
  });
});
