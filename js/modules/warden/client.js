// js/modules/warden/client.js
// Клиент встроенного Warden Твинофермы: захват и сводка.

import { WARDEN_ENABLED } from './features.js';
import { wardenAllInterfaces, wardenEnabled } from './state.js';

async function call(command, args = {}) {
  if (!WARDEN_ENABLED || !wardenEnabled()) throw new Error('warden_disabled');
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(command, args);
}

export const wardenStatus = () => call('warden_status');
export const wardenCaptureStart = ({ name = null } = {}) =>
  call('warden_capture_start', { name, allInterfaces: wardenAllInterfaces() });
export const wardenOpenRecordings = () => call('warden_open_recordings');
export const wardenNetworkInfo = () => call('warden_network_info');
export const wardenAutoCaptureBegin = () => call('warden_auto_capture_begin', { allInterfaces: wardenAllInterfaces() });
export const wardenAutoCaptureEnd = () => call('warden_auto_capture_end');
export const wardenCaptureStatus = () => call('warden_capture_status');
export const wardenCaptureStop = () => call('warden_capture_stop');
export const wardenCaptureRotate = () => call('warden_capture_rotate');
export const wardenSummary = name => call('warden_summary', { name: name || null });
// Лёгкая проверка состава группы только по хвосту потока лидера (для сборки пати).
export const wardenLiveTeam = pid => call('warden_live_team', { pid });
export const wardenSummaryReset = () => call('warden_summary_reset');
