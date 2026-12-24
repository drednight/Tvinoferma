// js/modules/warden/client.js
// Клиент встроенного Warden Твинофермы: захват, сводка ников/проходок/Арены
// и отправка записи на сервер приёма. Owner-экспорт и список записей убраны.

import { WARDEN_ENABLED } from './features.js';

async function call(command, args = {}) {
  if (!WARDEN_ENABLED) throw new Error('warden_disabled');
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(command, args);
}

export const wardenStatus = () => call('warden_status');
export const wardenCaptureDevices = () => call('warden_capture_devices');
export const wardenCaptureStart = ({ ips = [], name = null } = {}) => call('warden_capture_start', { ips, name });
export const wardenAutoCaptureBegin = () => call('warden_auto_capture_begin');
export const wardenAutoCaptureEnd = () => call('warden_auto_capture_end');
export const wardenCaptureStatus = () => call('warden_capture_status');
export const wardenCaptureStop = () => call('warden_capture_stop');
export const wardenSummary = name => call('warden_summary', { name: name || null });
export const wardenSummaryReset = () => call('warden_summary_reset');
export const wardenUploadConfigGet = () => call('warden_upload_config_get');
export const wardenUploadConfigSet = ({ url = '', autoSend = true } = {}) =>
  call('warden_upload_config_set', { url, autoSend });
export const wardenUploadSend = name => call('warden_upload_send', { name: name || null });
export const wardenUploadStatus = () => call('warden_upload_status');
