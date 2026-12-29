// Справочник иконок предметов из клиента Perfect World 1.7.6:
// нормализованное русское название → кадр атласа game-items.webp.
// Источник: elements.data (имена и пути иконок) + ivtrm из Warden.
import data from './gameItemIcons.json';
import { itemIconNameKey } from './localItemIcons.js';
import { escapeHtml } from '../../core/utils.js';

export const GAME_ITEM_ATLAS_URL = `${import.meta.env.BASE_URL}assets/icons/game-items.webp`;
const TILE = Number(data?.tile) || 32;
const COLUMNS = Number(data?.columns) || 1;
const ROWS = Number(data?.rows) || 1;
const ICONS = data?.icons && typeof data.icons === 'object' ? data.icons : {};
const TOTAL = COLUMNS * ROWS;

/** Номер кадра компактного атласа для названия предмета; null — не найден. */
export function gameItemIconIndex(name) {
  const key = itemIconNameKey(name);
  if (!key || key.length > 160) return null;
  const frame = ICONS[key];
  return Number.isInteger(frame) && frame >= 0 && frame < TOTAL ? frame : null;
}

/** HTML-иконка из игрового атласа; пустая строка — предмета нет в справочнике. */
export function gameItemIconHtml(name) {
  const index = gameItemIconIndex(name);
  if (index === null) return '';
  const col = index % COLUMNS;
  const row = Math.floor(index / COLUMNS);
  return `<span class="site-item-icon game-item-icon" aria-hidden="true" title="${escapeHtml(String(name || ''))}" style="--gi-cols:${COLUMNS};--gi-rows:${ROWS};--gi-col:${col};--gi-row:${row}"></span>`;
}

export function gameItemAtlasMeta() {
  return { tile: TILE, columns: COLUMNS, rows: ROWS, url: GAME_ITEM_ATLAS_URL };
}
