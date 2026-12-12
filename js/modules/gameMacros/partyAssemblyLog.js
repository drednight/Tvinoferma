// js/modules/gameMacros/partyAssemblyLog.js
// Локальная история сборок пати: что запускали, чем закончилось и сколько заняло.
// Хранится в localStorage через общий logStore: при нехватке места старые записи
// вытесняются, а не теряется новая.

import { pushLog, readLog } from '../../core/logStore.js';

const KEY = 'tf-party-assembly-log-v1';
export const PARTY_ASSEMBLY_LOG_MAX = 30;

export function readPartyAssemblyLog() {
  const value = readLog(KEY, []);
  return Array.isArray(value) ? value : [];
}

export function recordPartyAssemblyRun(entry) {
  return pushLog(
    KEY,
    {
      ...entry,
      at: new Date().toISOString()
    },
    PARTY_ASSEMBLY_LOG_MAX
  );
}
