// Локальная база иконок предметов: однажды увиденную на сайте картинку
// запоминаем по нормализованному названию предмета и используем в следующих
// окнах/запусках, даже если на текущей странице картинки уже нет.
import { itemIconNameKey } from './localItemIcons.js';

export const ITEM_ICON_CACHE_KEY = 'tf_item_icons_v1';
const MAX_ITEMS = 2000;
const MAX_NAME = 160;
const MAX_URL = 500;

let cache = null;

function load() {
  const map = new Map();
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(ITEM_ICON_CACHE_KEY) || 'null');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map;
    for (const [name, url] of Object.entries(raw).slice(-MAX_ITEMS)) {
      if (typeof name !== 'string' || !name || name.length > MAX_NAME) continue;
      if (typeof url !== 'string' || !url || url.length > MAX_URL) continue;
      map.set(name, url);
    }
  } catch {
    /* повреждённая база не должна ломать окно */
  }
  return map;
}

function items() {
  if (!cache) cache = load();
  return cache;
}

function save(map) {
  try {
    globalThis.localStorage?.setItem(ITEM_ICON_CACHE_KEY, JSON.stringify(Object.fromEntries(map)));
  } catch {
    /* квота/браузерный режим: кэш останется только в памяти */
  }
}

/** Запомнить иконку предмета (URL уже проверен вызывающим кодом). */
export function rememberItemIcon(name, image) {
  const key = itemIconNameKey(name);
  const url = String(image || '').trim();
  if (!key || key.length > MAX_NAME || !url || url.length > MAX_URL) return;
  const map = items();
  if (map.get(key) === url) return;
  map.delete(key);
  map.set(key, url);
  while (map.size > MAX_ITEMS) map.delete(map.keys().next().value);
  save(map);
}

/** Вспомнить иконку предмета по названию; пустая строка — неизвестный предмет. */
export function cachedItemIcon(name) {
  const key = itemIconNameKey(name);
  if (!key || key.length > MAX_NAME) return '';
  return items().get(key) || '';
}

/** Сбросить кэш в памяти и localStorage (для тестов/диагностики). */
export function clearItemIconCache() {
  cache = new Map();
  try {
    globalThis.localStorage?.removeItem(ITEM_ICON_CACHE_KEY);
  } catch {
    /* ignore */
  }
}
