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
