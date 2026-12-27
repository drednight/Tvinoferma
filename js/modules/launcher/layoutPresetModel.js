// @ts-check
// js/modules/launcher/layoutPresetModel.js
// Чистые функции пресетов раскладки: нормализация, создание снимка, преобразование
// в изменения для Rust-команды layout_write. Без DOM и без общего состояния.

export const LAYOUT_PRESET_NAME_MAX = 80;
export const LAYOUT_PRESET_LIMIT = 50;
const PRESET_ID_RE = /^[a-z0-9_-]{1,64}$/i;

function makeId() {
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function finite(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Привести один пресет к безопасному виду; вернуть null для мусора. */
export function normalizeLayoutPreset(raw, fallbackId = '') {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, LAYOUT_PRESET_NAME_MAX);
  if (!name) return null;
  const source = String(raw.source ?? '')
    .trim()
    .replace(/\\/g, '/')
    .slice(0, 260);
  const savedAt = typeof raw.savedAt === 'string' && raw.savedAt ? raw.savedAt : new Date().toISOString();
  const rawList = Array.isArray(raw.entries) ? raw.entries : [];
  const seen = new Set();
  /** @type {Array<[string, number, number]>} */
  const entries = [];
  for (const item of rawList) {
    if (!Array.isArray(item) || item.length < 3) continue;
    const entryName = String(item[0] ?? '').trim();
    const x = finite(item[1]);
    const y = finite(item[2]);
    if (!entryName || x === null || y === null || seen.has(entryName)) continue;
    seen.add(entryName);
    entries.push([entryName, x, y]);
  }
  if (!entries.length) return null;
  let id = String(raw.id ?? '').trim();
  if (!PRESET_ID_RE.test(id)) id = fallbackId || makeId();
  return { id, name, source, savedAt, entries };
}

/** Нормализовать список пресетов из настроек; убрать дубли id и лишний мусор. */
export function normalizeLayoutPresets(list) {
  if (!Array.isArray(list)) return [];
  const seenIds = new Set();
  const out = [];
  for (const raw of list) {
    let preset = normalizeLayoutPreset(raw);
    if (!preset) continue;
    if (seenIds.has(preset.id)) preset = { ...preset, id: makeId() };
    seenIds.add(preset.id);
    out.push(preset);
    if (out.length >= LAYOUT_PRESET_LIMIT) break;
  }
  return out;
}

/**
 * Снимок раскладки из ответа layout_read (entries: [{ name, x, y }]).
 * @param {string} name
 * @param {Array<{ name: string, x: number, y: number }>} entries
 * @param {string} [source]
 */
export function createLayoutPreset(name, entries, source = '') {
  const clean = String(name ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, LAYOUT_PRESET_NAME_MAX);
  if (!clean) return null;
  const seen = new Set();
  const list = [];
  for (const entry of entries || []) {
    const entryName = String(entry?.name ?? '').trim();
    const x = finite(entry?.x);
    const y = finite(entry?.y);
    if (!entryName || x === null || y === null || seen.has(entryName)) continue;
    seen.add(entryName);
    list.push([entryName, x, y]);
  }
  if (!list.length) return null;
  return normalizeLayoutPreset({
    id: makeId(),
    name: clean,
    source: String(source || ''),
    savedAt: new Date().toISOString(),
    entries: list
  });
}

/** Изменения для layout_write из пресета. */
export function presetChanges(preset) {
  if (!Array.isArray(preset?.entries)) return [];
  return preset.entries.map(([name, x, y]) => ({ name, x: Number(x), y: Number(y) }));
}

/** Короткая подпись пресета для списка. */
export function layoutPresetMeta(preset) {
  const count = Array.isArray(preset?.entries) ? preset.entries.length : 0;
  const source = preset?.source ? ` · ${preset.source}` : '';
  const when = preset?.savedAt ? ` · ${String(preset.savedAt).slice(0, 10)}` : '';
  return `${count} окон${source}${when}`;
}

/** Имена персонажей с числовым gameCharacterId для создания недостающих layout. */
export function characterLayoutIds(characters) {
  const seen = new Set();
  const ids = [];
  const skipped = [];
  for (const c of characters || []) {
    const raw = String(c?.gameCharacterId ?? '').trim();
    if (!raw) {
      skipped.push(String(c?.nick || c?.id || ''));
      continue;
    }
    if (!/^\d{1,20}$/.test(raw)) {
      skipped.push(String(c?.nick || c?.id || raw));
      continue;
    }
    if (seen.has(raw)) continue;
    seen.add(raw);
    ids.push(raw);
  }
  return { ids, skipped };
}
