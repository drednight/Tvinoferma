// js/modules/warden/client.js
// Скрытый клиент Warden. Ни один публичный экран его не импортирует, пока
// WARDEN_ENABLED = false. Команды всё равно защищены на стороне Rust.

import { WARDEN_ENABLED } from './features.js';

async function call(command, args = {}) {
  if (!WARDEN_ENABLED) throw new Error('warden_disabled');
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(command, args);
}

export const wardenStatus = () => call('warden_status');
export const wardenOwnerStatus = () => call('warden_owner_status');
export const wardenOwnerSetup = secret => call('warden_owner_setup', { secret });
export const wardenOwnerUnlock = secret => call('warden_owner_unlock', { secret });
export const wardenOwnerLock = () => call('warden_owner_lock');
export const wardenEncryptionStatus = () => call('warden_encryption_status');
export const wardenEncryptionSetup = () => call('warden_encryption_setup');
export const wardenListRecordings = () => call('warden_list_recordings');
export const wardenReadRecording = name => call('warden_read_recording', { name });
export const wardenExportRecording = ({ name, destination, includeDecoded = false }) =>
  call('warden_export_recording', { name, destination, includeDecoded });
export const wardenCaptureDevices = () => call('warden_capture_devices');
export const wardenCaptureStart = ({ ips = [], name = null } = {}) => call('warden_capture_start', { ips, name });
export const wardenAutoCaptureBegin = () => call('warden_auto_capture_begin');
export const wardenAutoCaptureEnd = () => call('warden_auto_capture_end');
export const wardenCaptureStatus = () => call('warden_capture_status');
export const wardenCaptureStop = () => call('warden_capture_stop');
export const wardenDecodeRecording = name => call('warden_decode_recording', { name });
