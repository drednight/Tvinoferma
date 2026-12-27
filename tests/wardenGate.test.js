// Warden закрыт по умолчанию: страница, настройки, кнопки и IPC недоступны,
// пока пользователь сам не включит Warden в настройках.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));

import { state } from '../js/core/state.js';
import { refreshWardenSettingsPanel } from '../js/modules/warden/settingsPanel.js';
import { openWardenPage, renderWardenPage } from '../js/modules/warden/page.js';
import * as client from '../js/modules/warden/client.js';

beforeEach(() => {
  mocks.invoke.mockReset();
  state.settings.warden = {
    enabled: false,
    showInMenu: true,
    autoCapture: false,
    syncPasses: true,
    syncStats: true,
    syncSky: true,
    syncNick: false
  };
  document.body.innerHTML = `
    <div data-warden-options hidden>
      <input type="checkbox" data-setting="warden.autoCapture" data-warden-option />
      <input type="checkbox" data-setting="warden.syncPasses" data-warden-option />
    </div>
    <button type="button" id="warden-open-page" hidden></button>
    <button type="button" id="warden-open-folder" hidden></button>
    <p id="warden-settings-status"></p>`;
});

describe('Warden закрыт до включения пользователем', () => {
  it('клиент Warden не отправляет IPC-команды, пока функция выключена', async () => {
    await expect(client.wardenStatus()).rejects.toThrow('warden_disabled');
    await expect(client.wardenCaptureStart()).rejects.toThrow('warden_disabled');
    expect(mocks.invoke).not.toHaveBeenCalled();

    state.settings.warden.enabled = true;
    mocks.invoke.mockResolvedValueOnce({ enabled: true });
    await expect(client.wardenStatus()).resolves.toEqual({ enabled: true });
    expect(mocks.invoke).toHaveBeenCalledWith('warden_status', {});
  });

  it('страница Warden не открывается и показывает заглушку, пока не включена', () => {
    expect(openWardenPage()).toBe(false);
    const root = document.getElementById('warden-root') || document.body.appendChild(document.createElement('div'));
    const page = renderWardenPage(root);
    expect(page.textContent).toContain('Warden выключен');
    expect(root.querySelector('[data-w-capture-start]')).toBeNull();
  });

  it('после включения страница показывает запись, кнопки остановки и обновлённую сводку', async () => {
    state.settings.warden.enabled = true;
    mocks.invoke.mockImplementation(async command => {
      if (command === 'warden_status') {
        return {
          enabled: true,
          root: 'C:\\Users\\Test\\Documents\\Твиноферма',
          rootExists: true,
          admin: true
        };
      }
      if (command === 'warden_capture_status') {
        return {
          running: true,
          admin: true,
          recording: '25-12-2026/запись 14-00',
          pcap: 'запись.pcap',
          keys: 'ключи.txt',
          packets: 10,
          bytes: 2048,
          skipped: 0,
          seconds: 5,
          keysCount: 1,
          decodedPackets: 3
        };
      }
      if (command === 'warden_summary') {
        return {
          recording: '25-12-2026/запись 14-00',
          characters: [
            {
              character_id: 1,
              character: 'Тестовый',
              pid: null,
              has_inventory: true,
              weapon: 1,
              relic: 2,
              armor: 3,
              gold: 0,
              silver: 1479222424,
              realm: { level: 15, exp: 100 },
              stats: {
                level: 100,
                hp: 99126,
                stats_sets: {
                  pa: { pa: 700, hp: 99126 },
                  pz: { pz: 650, hp: 99126 }
                }
              }
            }
          ]
        };
      }
      return null;
    });
    const root = document.body.appendChild(document.createElement('div'));
    renderWardenPage(root);
    await vi.waitFor(() => expect(root.querySelector('[data-w-capture-stop]')).not.toBeNull());
    expect(root.textContent).toContain('Запись трафика');
    expect(root.textContent).toContain('5.0 с (0 ч 00 мин)');
    expect(root.textContent).toContain('Остановить');
    expect(root.textContent).toContain('Новый сегмент');
    expect(root.textContent).toContain('Тестовый');
    expect(root.textContent).toContain('1\u00a0479\u00a0222\u00a0424');
  });

  it('кнопки записи видны сразу, даже если сводка ещё читается', async () => {
    state.settings.warden.enabled = true;
    mocks.invoke.mockImplementation(command => {
      if (command === 'warden_status')
        return Promise.resolve({ enabled: true, root: null, rootExists: false, admin: true });
      if (command === 'warden_capture_status') {
        return Promise.resolve({
          running: true,
          admin: true,
          recording: '25-12-2026/запись 14-00',
          pcap: 'запись.pcap',
          keys: 'ключи.txt',
          packets: 10,
          bytes: 2048,
          skipped: 0,
          seconds: 3725,
          keysCount: 1,
          decodedPackets: 3
        });
      }
      if (command === 'warden_summary') return new Promise(() => {});
      return Promise.resolve(null);
    });
    const root = document.body.appendChild(document.createElement('div'));
    renderWardenPage(root);
    await vi.waitFor(() => expect(root.querySelector('[data-w-capture-stop]')?.disabled).toBe(false));
    expect(root.textContent).toContain('3725.0 с (1 ч 02 мин)');
    expect(root.textContent).toContain('Остановить');
    expect(root.textContent).toContain('Новый сегмент');
  });

  it('в настройках при выключенном Warden скрыты опции и кнопки открытия страницы/папки', async () => {
    await refreshWardenSettingsPanel();
    expect(document.querySelector('[data-warden-options]').hidden).toBe(true);
    expect(document.getElementById('warden-open-page').hidden).toBe(true);
    expect(document.getElementById('warden-open-folder').hidden).toBe(true);
    expect(document.getElementById('warden-open-page').disabled).toBe(true);
    for (const input of document.querySelectorAll('[data-warden-option]')) expect(input.disabled).toBe(true);
    expect(document.getElementById('warden-settings-status').textContent).toContain('Warden выключен');

    state.settings.warden.enabled = true;
    await refreshWardenSettingsPanel();
    expect(document.querySelector('[data-warden-options]').hidden).toBe(false);
    expect(document.getElementById('warden-open-page').hidden).toBe(false);
    expect(document.getElementById('warden-open-folder').hidden).toBe(false);
    expect(document.getElementById('warden-open-page').disabled).toBe(false);
    for (const input of document.querySelectorAll('[data-warden-option]')) expect(input.disabled).toBe(false);
    expect(document.getElementById('warden-settings-status').textContent).toContain('Warden включён');
  });
});
