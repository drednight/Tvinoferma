// Автозапись Warden: тумблер, запуск при старте персонажа/пати и остановка
// через 30 секунд после закрытия всех клиентов игры.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { DEFAULT_SETTINGS } from '../js/core/constants.js';
import { normalizeState } from '../js/core/state.js';

const page = readFileSync('js/modules/warden/page.js', 'utf8');
const client = readFileSync('js/modules/warden/client.js', 'utf8');
const state = readFileSync('js/modules/warden/state.js', 'utf8');
const auto = readFileSync('js/modules/warden/autoCapture.js', 'utf8');
const partyLaunch = readFileSync('js/modules/launcher/partyLaunch.js', 'utf8');
const warden = readFileSync('src-tauri/src/warden.rs', 'utf8');
const wardenPrivate = readFileSync('src-tauri/src/warden_private.rs', 'utf8');
const launcher = readFileSync('src-tauri/src/launcher.rs', 'utf8');
const lib = readFileSync('src-tauri/src/lib.rs', 'utf8');

describe('Warden: автозапись при запуске персонажа или пати', () => {
  it('тумблер выключен по умолчанию и сохраняется', () => {
    expect(DEFAULT_SETTINGS.warden.autoCapture).toBe(false);
    expect(normalizeState({}).settings.warden.autoCapture).toBe(false);
    expect(
      normalizeState({ settings: { warden: { enabled: true, autoCapture: true } } }).settings.warden.autoCapture
    ).toBe(true);
    expect(page).toMatch(/data-w-auto-capture/);
    expect(page).toMatch(/setWardenAutoCapture/);
    expect(state).toMatch(/export async function setWardenAutoCapture/);
    expect(state).toMatch(/export function wardenAutoCapture/);
  });

  it('запуск персонажа и пати отмечается в Rust до старта и закрывается в finally', () => {
    expect(partyLaunch).toMatch(/startWardenAutoCapture\(/);
    expect(partyLaunch).toMatch(/beginAutoCapture\(\)/);
    expect(partyLaunch).toMatch(/finally \{[\s\S]{0,240}endAutoCapture\(\)/);
    expect(partyLaunch).toMatch(/автозапись при запуске выключена/);
    expect(partyLaunch).toMatch(/автоматическая запись трафика запущена/);
    expect(auto).toMatch(/wardenAutoCaptureBegin\(\)/);
    expect(auto).toMatch(/wardenAutoCaptureEnd\(\)/);
    expect(auto).toMatch(/autoCaptureLastError/);
    expect(page).toMatch(/Ключи ещё не получены/);
    expect(client).toMatch(/warden_auto_capture_begin/);
    expect(client).toMatch(/warden_auto_capture_end/);
  });

  it('Rust отслеживает клиентов игры и останавливает запись через 30 секунд', () => {
    expect(warden).toMatch(/pub async fn warden_auto_capture_begin/);
    expect(warden).toMatch(/pub fn warden_auto_capture_end/);
    expect(wardenPrivate).toMatch(/Duration::from_secs\(30\)/);
    expect(wardenPrivate).toMatch(/running_client_pids/);
    expect(wardenPrivate).toMatch(/struct AutoCaptureTracker/);
    expect(launcher).toMatch(/pub\(crate\) fn running_client_pids/);
    expect(lib).toMatch(/warden::warden_auto_capture_begin/);
    expect(lib).toMatch(/warden::warden_auto_capture_end/);
  });
});
