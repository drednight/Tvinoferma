// js/modules/warden/state.js
// Флаг скрытой страницы Warden. По умолчанию выключен; включается только
// служебной фразой «pw-warden» через «Пробный запуск» промокода.

import { state } from '../../core/state.js';
import { persist } from '../../core/storage.js';

function wardenSettings() {
  state.settings = state.settings || {};
  return state.settings.warden || {};
}

export function wardenEnabled() {
  return wardenSettings().enabled === true;
}

export async function setWardenEnabled(enabled) {
  const next = enabled === true;
  state.settings.warden = { ...wardenSettings(), enabled: next };
  await persist();
  return next;
}

export async function activateWarden() {
  return setWardenEnabled(true);
}

export async function toggleWarden() {
  return setWardenEnabled(!wardenEnabled());
}
