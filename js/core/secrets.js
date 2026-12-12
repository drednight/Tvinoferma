// @ts-check
// Учётные данные персонажей хранятся в хранилище ОС через Rust-команды secrets_*.
// При недоступном vault для старых данных без ссылки на него остаётся прежний
// fallback в state.json. Если файл указывает на vault, такой fallback небезопасен.
// Проверки ниже не создают резервную копию vault и не являются транзакцией между
// state.json и хранилищем ОС: другие процессы пока не используют общую блокировку.

import { state } from './state.js';
import { markVaultUpdated, vaultWriteGuardError } from './vaultWriteGuard.js';

export const CONTACT_FIELDS = ['email', 'password', 'recoveryEmail', 'phone'];
const MAX_CONTACT_JSON = 1024 * 1024;
const UNAVAILABLE = 'Хранилище учётных данных ОС недоступно';
const DAMAGED = 'Запись учётных данных повреждена или имеет неподдерживаемый формат';
const CONFLICT = 'Открытые контакты и данные хранилища ОС различаются';
const UNSAFE_WRITE = 'Хранилище учётных данных изменилось или результат его записи не подтверждён';

const vault = {
  ready: false,
  reading: false,
  checked: false,
  blocked: false, // остановка до перезапуска в этом JS-контексте, не устойчивый карантин
  error: null,
  diagnosticCode: null,
  // charId -> точная строка и её нормализованное содержимое; не выводить в журнал.
  known: new Map(),
  conflictReview: null
};

let invokeImpl = null;
async function invoke(cmd, args) {
  if (!invokeImpl) invokeImpl = (await import('@tauri-apps/api/core')).invoke;
  return invokeImpl(cmd, args);
}

/** Для тестов: подменить транспорт к Rust. */
export function __setInvoke(fn) {
  invokeImpl = fn;
  vault.reading = false;
  vault.ready = false;
  vault.checked = false;
  vault.blocked = false;
  vault.known.clear();
  vault.conflictReview = null;
  vault.error = null;
  vault.diagnosticCode = null;
}

// Private in-memory review; never serialize to state, diagnostics, logs or cloud.
export function vaultConflictReview() {
  return vault.conflictReview ? JSON.parse(JSON.stringify(vault.conflictReview)) : null;
}

export function vaultStatus() {
  return {
    ready: vault.ready,
    checked: vault.checked,
    blocked: vault.blocked,
    error: vault.error,
    diagnosticCode: vault.diagnosticCode,
    count: vault.known.size
  };
}

export function contactsJson(contacts = {}) {
  const clean = {};
  CONTACT_FIELDS.forEach(f => {
    clean[f] = String(contacts?.[f] || '');
  });
  return CONTACT_FIELDS.some(f => clean[f]) ? JSON.stringify(clean) : '';
}

function useVault() {
  return state.settings?.security?.useVault !== false;
}

class VaultDataError extends Error {
  constructor() {
    super(DAMAGED);
  }
}

class VaultConflictError extends VaultDataError {
  constructor() {
    super();
    this.message = CONFLICT;
  }
}

function invalidData() {
  return new VaultDataError();
}

// Формат записи vault — плоский JSON-объект со строковыми известными полями.
// JSON.parse молча отбрасывает повторные имена; отдельный проход отклоняет и
// экранированные повторы. Форматирование, порядок и отсутствующие поля допустимы.
function parseStoredContacts(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_CONTACT_JSON) throw invalidData();
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalidData();
    if (Object.keys(parsed).some(key => !CONTACT_FIELDS.includes(key) || typeof parsed[key] !== 'string')) {
      throw invalidData();
    }
    let index = 0;
    const whitespace = () => {
      while (index < raw.length && ' \t\r\n'.includes(raw[index])) index++;
    };
    const stringToken = () => {
      if (raw[index] !== '"') throw invalidData();
      const start = index++;
      while (index < raw.length) {
        if (raw[index] === '\\') index += 2;
        else if (raw[index++] === '"') return JSON.parse(raw.slice(start, index));
      }
      throw invalidData();
    };
    whitespace();
    if (raw[index++] !== '{') throw invalidData();
    whitespace();
    const seen = new Set();
    if (raw[index] !== '}') {
      while (true) {
        const key = stringToken();
        if (!CONTACT_FIELDS.includes(key) || seen.has(key)) throw invalidData();
        seen.add(key);
        whitespace();
        if (raw[index++] !== ':') throw invalidData();
        whitespace();
        stringToken();
        whitespace();
        if (raw[index] !== ',') break;
        index++;
        whitespace();
      }
    }
    if (raw[index++] !== '}') throw invalidData();
    whitespace();
    if (index !== raw.length) throw invalidData();
    return parsed;
  } catch {
    throw invalidData();
  }
}

// IPC должен вернуть только запрошенные ключи и строковые значения. Отсутствие
// ключа и пустая строка — разные случаи: пустая/повреждённая запись не считается
// намеренным удалением. Значения не включаются в ошибки.
function readRecords(response, requested) {
  try {
    if (!response || typeof response !== 'object' || Array.isArray(response)) throw invalidData();
    const prototype = Object.getPrototypeOf(response);
    if (prototype !== Object.prototype && prototype !== null) throw invalidData();
    const descriptors = Object.getOwnPropertyDescriptors(response);
    const result = new Map();
    for (const key of Reflect.ownKeys(response)) {
      if (typeof key !== 'string') throw invalidData();
      const descriptor = descriptors[key];
      if (
        !requested.has(key) ||
        !descriptor ||
        !descriptor.enumerable ||
        !('value' in descriptor) ||
        typeof descriptor.value !== 'string' ||
        descriptor.value.length > MAX_CONTACT_JSON
      ) {
        throw invalidData();
      }
      result.set(key, descriptor.value);
    }
    return result;
  } catch {
    throw invalidData();
  }
}

function blockVault(message) {
  vault.ready = false;
  vault.blocked = true;
  vault.error = message;
}

/** Не позволяет обойти обнаруженную небезопасную ссылку на vault отключением настройки. */
export function blockUnsafeVaultRead(code = 'vault_reference_invalid') {
  vault.checked = true;
  if (!vault.blocked) {
    blockVault(DAMAGED);
    vault.diagnosticCode = ['vault_marker_invalid', 'vault_identity_mapping_invalid'].includes(code)
      ? code
      : 'vault_reference_invalid';
  }
}

/**
 * Загружает контакты только после проверки ВСЕХ полученных записей. Повреждённую
 * запись, конфликт старого и нового ключа или отсутствие доступного обязательного
 * vault нельзя превращать в пустые контакты с последующей перезаписью.
 * requiresVault берётся из исходного файла ДО нормализации, которая отбрасывает метаданные.
 */
export async function hydrateSecrets(
  characters,
  {
    tauri = true,
    aliases = {},
    requiresVault = false,
    plaintextIds = new Set(),
    startupRetry = false,
    onRetry = null
  } = {}
) {
  vault.checked = true;
  if (vault.blocked || vault.reading) return { migrated: 0, error: vault.error || UNAVAILABLE, blocked: true };
  // Даже при выключенной настройке нужно прочитать vault, если файл ссылается
  // на него: иначе следующее сохранение запишет вместо контактов пустые значения.
  if (!tauri || (!useVault() && !requiresVault)) {
    vault.ready = false;
    if (requiresVault) {
      blockVault(UNAVAILABLE);
      vault.diagnosticCode = 'vault_runtime_unavailable';
      return { migrated: 0, error: vault.error, blocked: true };
    }
    return { migrated: 0 };
  }
  // Startup only: retry transient access failures before validating or applying data.
  // Never retry missing/invalid records, migrations, writes, or conflict resolution.
  const read = async (command, args) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await invoke(command, args);
        if (command === 'secrets_available' && result !== true) throw new Error(UNAVAILABLE);
        return result;
      } catch (error) {
        if (!startupRetry || attempt >= 5) throw error;
        try {
          onRetry?.({
            attempt: attempt + 1,
            maxAttempts: 6,
            command,
            error: String(error?.message || error)
          });
        } catch {
          /* прогресс не должен ломать чтение */
        }
        await new Promise(resolve => setTimeout(resolve, Math.min(15000, 1000 * 2 ** attempt)));
      }
    }
  };
  vault.reading = true;
  let phase = 'vault_probe_unavailable';
  try {
    const available = await read('secrets_available');
    if (available !== true) throw new Error(UNAVAILABLE);
    phase = 'vault_identity_mapping_invalid';
    if (!Array.isArray(characters) || !(plaintextIds instanceof Set)) throw invalidData();
    const ids = new Set();
    const owners = new Map();
    const oldOwners = new Map();
    for (let index = 0; index < characters.length; index++) {
      const character = characters[index];
      if (!character || typeof character.id !== 'string' || !character.id.trim()) throw invalidData();
      const key = character.id.toLowerCase();
      if (owners.has(key)) throw invalidData();
      owners.set(key, index);
      ids.add(character.id);
    }
    const oldIds = new Map();
    const keys = new Set(ids);
    for (let index = 0; index < characters.length; index++) {
      const character = characters[index];
      const old = aliases && Object.hasOwn(aliases, character.id) ? aliases[character.id] : undefined;
      if (old !== undefined && (typeof old !== 'string' || !old.trim())) throw invalidData();
      if (old) {
        const key = old.toLowerCase();
        if (old !== character.id && key === character.id.toLowerCase()) throw invalidData();
        if ((owners.has(key) && owners.get(key) !== index) || (oldOwners.has(key) && oldOwners.get(key) !== index)) {
          throw invalidData();
        }
        oldOwners.set(key, index);
        oldIds.set(character.id, old);
        keys.add(old);
      }
    }
    phase = 'vault_read_failed';
    const response = await read('secrets_get_many', { keys: [...keys] });
    phase = 'vault_records_invalid';
    const records = readRecords(response, keys);
    const parsed = new Map();
    for (const [id, raw] of records) parsed.set(id, parseStoredContacts(raw));

    phase = 'vault_sources_inconsistent';
    // Формируем весь план до изменения персонажей или vault.known.
    const known = new Map();
    const usedSources = new Set();
    const updates = [];
    const conflicts = [];
    let migrated = 0;
    for (const character of characters) {
      const old = oldIds.get(character.id);
      const hasCurrent = records.has(character.id);
      const hasOld = !!old && old !== character.id && records.has(old);
      if (hasCurrent && hasOld && contactsJson(parsed.get(character.id)) !== contactsJson(parsed.get(old))) {
        throw invalidData();
      }
      const source = hasCurrent ? character.id : hasOld ? old : null;
      if (source) {
        if (usedSources.has(source)) throw invalidData();
        // Открытый state мог измениться, пока vault был выключен. Нельзя молча
        // заменить новые значения (включая намеренно пустые) старой записью ОС.
        const local = contactsJson(character.contacts);
        const stored = contactsJson(parsed.get(source));
        if ((plaintextIds.has(character.id) || local) && local !== stored) {
          conflicts.push({ id: character.id, source, file: local, windows: stored });
        }
        usedSources.add(source);
        known.set(source, { raw: records.get(source), normalized: stored });
        updates.push([character, { ...character.contacts, ...parsed.get(source) }]);
        if (source !== character.id) migrated++;
      } else if (contactsJson(character.contacts)) {
        migrated++;
      }
    }
    if (conflicts.length) {
      vault.conflictReview = { conflicts, keys: [...keys], records: Object.fromEntries(records) };
      throw new VaultConflictError();
    }
    vault.conflictReview = null;
    for (const [character, contacts] of updates) character.contacts = contacts;
    vault.known = known;
    vault.ready = true;
    vault.error = null;
    vault.diagnosticCode = null;
    return { migrated };
  } catch (error) {
    if (!(error instanceof VaultConflictError)) vault.conflictReview = null;
    vault.ready = false;
    vault.known.clear();
    vault.diagnosticCode = error instanceof VaultConflictError ? 'vault_contacts_conflict' : phase;
    vault.error =
      error instanceof VaultConflictError ? CONFLICT : error instanceof VaultDataError ? DAMAGED : UNAVAILABLE;
    if (error instanceof VaultDataError || requiresVault) vault.blocked = true;
    // Сообщение ОС/JSON может содержать путь, идентификатор или фрагмент секрета.
    console.warn('[SECRETS] Не удалось безопасно прочитать хранилище ОС.');
    return {
      migrated: 0,
      error: vault.error,
      ...(vault.blocked ? { blocked: true } : {}),
      ...(error instanceof VaultConflictError ? { conflict: true } : {})
    };
  } finally {
    vault.reading = false;
  }
}

/**
 * Готовит снимок к записи: до изменений сверяет затронутые записи vault с тем,
 * что было прочитано, а после изменений перечитывает точные значения. Ошибка
 * записи или проверки может означать частичный успех, поэтому повтор в этом
 * контексте запрещён. Проверка не является межпроцессным CAS или fsync.
 */
export async function prepareForDisk(snapshot) {
  if (vault.blocked || vault.reading) throw vaultWriteGuardError();
  if (!vault.ready || !useVault()) return snapshot;
  if (
    !snapshot ||
    !Array.isArray(snapshot.characters) ||
    (snapshot.archivedCharacters != null && !Array.isArray(snapshot.archivedCharacters))
  ) {
    blockVault(DAMAGED);
    throw vaultWriteGuardError();
  }
  const characters = [...snapshot.characters, ...(snapshot.archivedCharacters || [])];
  const toSet = Object.create(null);
  const ids = new Set();
  const idKeys = new Set();
  const knownKeys = new Map([...vault.known.keys()].map(id => [id.toLowerCase(), id]));
  try {
    for (const character of characters) {
      if (!character || typeof character.id !== 'string' || !character.id.trim()) throw invalidData();
      const key = character.id.toLowerCase();
      if (idKeys.has(key) || (knownKeys.has(key) && knownKeys.get(key) !== character.id)) throw invalidData();
      idKeys.add(key);
      ids.add(character.id);
      const json = contactsJson(character.contacts);
      if ((vault.known.get(character.id)?.normalized || '') !== json) toSet[character.id] = json;
    }
  } catch {
    blockVault(DAMAGED);
    throw vaultWriteGuardError();
  }
  const toDelete = [...vault.known.keys()].filter(id => !ids.has(id));
  const changedIds = [...new Set([...Object.keys(toSet), ...toDelete])];
  // Снимок фиксируется до первого await, не добавляя в файл служебное свидетельство.
  const prepared = {
    ...snapshot,
    secretsInVault: true,
    characters: snapshot.characters.map(c => ({ ...c, contacts: null })),
    archivedCharacters: (snapshot.archivedCharacters || []).map(c => ({ ...c, contacts: null }))
  };
  if (changedIds.length) {
    try {
      const requested = new Set(changedIds);
      const before = readRecords(await invoke('secrets_get_many', { keys: changedIds }), requested);
      for (const id of changedIds) {
        const expected = vault.known.get(id)?.raw ?? null;
        if ((before.has(id) ? before.get(id) : null) !== expected) throw invalidData();
      }
      if (Object.keys(toSet).length) {
        const reply = await invoke('secrets_set_many', { items: toSet });
        if (reply !== null && reply !== undefined) throw invalidData();
      }
      if (toDelete.length) {
        const reply = await invoke('secrets_delete_many', { keys: toDelete });
        if (reply !== null && reply !== undefined) throw invalidData();
      }
      const after = readRecords(await invoke('secrets_get_many', { keys: changedIds }), requested);
      for (const id of changedIds) {
        const expected = Object.hasOwn(toSet, id) && toSet[id] ? toSet[id] : null;
        if ((after.has(id) ? after.get(id) : null) !== expected) throw invalidData();
      }
    } catch {
      blockVault(UNSAFE_WRITE);
      throw vaultWriteGuardError();
    }
    for (const [id, json] of Object.entries(toSet)) {
      if (json) vault.known.set(id, { raw: json, normalized: json });
      else vault.known.delete(id);
    }
    toDelete.forEach(id => vault.known.delete(id));
    markVaultUpdated(prepared);
  }
  return prepared;
}

/** Read-only freshness check before an explicitly requested private export/import.
 * A state backup is not a vault backup. No values or raw failures are returned.
 */
export async function verifyContactsSource(snapshot) {
  if (vault.blocked) return false;
  if (snapshot.settings?.security?.useVault === false) return true;
  if (!vault.checked || !vault.ready) return false;
  try {
    const characters = [...snapshot.characters, ...snapshot.archivedCharacters];
    const keys = new Set(characters.map(char => char.id));
    if (keys.size !== characters.length) return false;
    const response = await invoke('secrets_get_many', { keys: [...keys] });
    const records = readRecords(response, keys);
    for (const char of characters) {
      if ((records.get(char.id) ?? null) !== (vault.known.get(char.id)?.raw ?? null)) {
        blockVault(CONFLICT);
        return false;
      }
      // A legitimate unsaved edit is not a vault conflict; let normal saving persist it.
      if (contactsJson(char.contacts) !== (vault.known.get(char.id)?.normalized || '')) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Protected copies for duplicate merging use new random keys. They are deliberately
// not part of vault.known: ordinary saves and character deletion must not remove them.
// The token is also embedded in the associated state backup filename for discovery.
const MERGE_TOKEN = /^[0-9a-f]{24}$/;
const mergeKey = (token, suffix) => `duplicate-merge-${token}-${suffix}`;

export async function backupDuplicateContacts(snapshot, ids, token) {
  const fail = () => new Error('Не удалось подтвердить защищённую копию контактов; слияние остановлено');
  if (
    !MERGE_TOKEN.test(token) ||
    !Array.isArray(ids) ||
    ids.length !== 2 ||
    ids.some(id => typeof id !== 'string' || !id.trim()) ||
    ids[0].toLowerCase() === ids[1].toLowerCase() ||
    vault.blocked ||
    !vault.checked ||
    !vault.ready ||
    !useVault() ||
    snapshot.settings?.security?.useVault === false
  )
    throw fail();
  try {
    const characters = [...snapshot.characters, ...snapshot.archivedCharacters];
    if (ids.some(id => characters.filter(c => c.id === id).length !== 1)) throw fail();
    const currentIds = new Set(characters.map(c => c.id));
    if ([...vault.known.keys()].some(id => !currentIds.has(id))) throw fail();
    if (!(await verifyContactsSource(snapshot))) throw fail();
    const keys = [mergeKey(token, '0'), mergeKey(token, '1'), mergeKey(token, 'manifest')];
    const occupied = new Set([...characters.map(c => c.id), ...vault.known.keys()].map(id => id.toLowerCase()));
    if (keys.some(key => occupied.has(key.toLowerCase()))) throw fail();
    const originals = ids.map(id => vault.known.get(id)?.raw ?? null);
    const manifest = JSON.stringify({ version: 1, ids, present: originals.map(value => value !== null) });
    const copies = Object.create(null);
    originals.forEach((value, index) => {
      if (value !== null) copies[keys[index]] = value;
    });
    copies[keys[2]] = manifest;
    const existing = readRecords(await invoke('secrets_get_many', { keys }), new Set(keys));
    if (existing.size) throw fail();
    const response = await invoke('secrets_set_many', { items: copies });
    if (response !== null && response !== undefined) throw fail();
    const check = readRecords(await invoke('secrets_get_many', { keys }), new Set(keys));
    if (
      check.size !== Object.keys(copies).length ||
      Object.entries(copies).some(([key, value]) => check.get(key) !== value)
    )
      throw fail();
    if (!(await verifyContactsSource(snapshot))) throw fail();
  } catch {
    // A failed IPC may have created copies; never overwrite/retry those keys and never expose IPC errors.
    throw fail();
  }
}

/** Read-only recovery review; values are returned only to the local, explicitly opened UI. */
export async function readDuplicateContactBackup(token) {
  if (!MERGE_TOKEN.test(token)) throw new Error('Не удалось прочитать защищённую копию контактов');
  try {
    const keys = [mergeKey(token, '0'), mergeKey(token, '1'), mergeKey(token, 'manifest')];
    const records = readRecords(await invoke('secrets_get_many', { keys }), new Set(keys));
    const manifest = JSON.parse(records.get(keys[2]));
    if (
      !manifest ||
      manifest.version !== 1 ||
      !Array.isArray(manifest.ids) ||
      manifest.ids.length !== 2 ||
      manifest.ids.some(id => typeof id !== 'string' || !id.trim()) ||
      !Array.isArray(manifest.present) ||
      manifest.present.length !== 2 ||
      manifest.present.some(value => typeof value !== 'boolean')
    )
      throw invalidData();
    return manifest.ids.map((id, index) => {
      const raw = records.get(keys[index]);
      if (manifest.present[index] !== (raw !== undefined)) throw invalidData();
      return { id, contacts: raw === undefined ? null : parseStoredContacts(raw) };
    });
  } catch {
    throw new Error('Не удалось прочитать защищённую копию контактов');
  }
}
