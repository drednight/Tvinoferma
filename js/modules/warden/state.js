// js/modules/warden/state.js
// Флаг страницы Warden. Включается в «Настройки → Данные и безопасность → Warden».

import { state } from '../../core/state.js';
import { persist } from '../../core/storage.js';

function wardenSettings() {
  state.settings = state.settings || {};
  return state.settings.warden || {};
}

export function wardenEnabled() {
  return wardenSettings().enabled === true;
}

export function wardenShowInMenu() {
  return wardenEnabled() && wardenSettings().showInMenu !== false;
}

export function wardenAutoCapture() {
  return wardenEnabled() && wardenSettings().autoCapture === true;
}

export function wardenAllInterfaces() {
  return wardenSettings().allInterfaces === true;
}

export async function setWardenAllInterfaces(enabled) {
  const next = enabled === true;
  state.settings.warden = { ...wardenSettings(), allInterfaces: next };
  await persist();
  return next;
}

export async function setWardenShowInMenu(enabled) {
  const next = enabled === true;
  state.settings.warden = { ...wardenSettings(), showInMenu: next };
  await persist();
  return next;
}

export async function setWardenEnabled(enabled) {
  const next = enabled === true;
  state.settings.warden = {
    ...wardenSettings(),
    enabled: next,
    // Скрытие Warden выключает и автозапись: при следующем включении она не должна
    // неожиданно начать запись сама.
    autoCapture: next ? wardenSettings().autoCapture === true : false
  };
  await persist();
  return next;
}

export async function setWardenAutoCapture(enabled) {
  const next = wardenEnabled() && enabled === true;
  state.settings.warden = { ...wardenSettings(), autoCapture: next };
  await persist();
  return next;
}

export function wardenSyncOptions() {
  const w = wardenSettings();
  return {
    syncPasses: w.syncPasses !== false,
    syncStats: w.syncStats !== false,
    syncSky: w.syncSky !== false,
    syncNick: w.syncNick === true
  };
}

export async function setWardenSyncOptions(patch = {}) {
  const current = wardenSyncOptions();
  const next = {
    syncPasses: patch.syncPasses === undefined ? current.syncPasses : patch.syncPasses === true,
    syncStats: patch.syncStats === undefined ? current.syncStats : patch.syncStats === true,
    syncSky: patch.syncSky === undefined ? current.syncSky : patch.syncSky === true,
    syncNick: patch.syncNick === undefined ? current.syncNick : patch.syncNick === true
  };
  state.settings.warden = { ...wardenSettings(), ...next };
  await persist();
  return next;
}

export async function activateWarden() {
  return setWardenEnabled(true);
}

export async function toggleWarden() {
  return setWardenEnabled(!wardenEnabled());
}
