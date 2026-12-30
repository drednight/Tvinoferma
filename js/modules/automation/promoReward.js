// Match only a trailing quantity, never category suffixes such as «(доспех)».
import { localItemIcon } from './localItemIcons.js';
import { gameItemIconHtml } from './gameItemIcons.js';
import { cachedItemIcon } from './itemIconCache.js';
import { siteItemImage, siteItemIconHtml } from './siteItemIcon.js';
import { escapeHtml } from '../../core/utils.js';

export function promoRewardName(text) {
  return String(text ?? '')
    .trim()
    .replace(/\s*\(\s*\d[\d\s.,]*\s*(?:шт\.?|штук[аи]?|ед\.?)\s*\)\s*$/iu, '')
    .replace(/\s*[×xх]\s*\d[\d\s.,]*(?:\s*(?:шт\.?|штук[аи]?|ед\.?))?\s*$/iu, '')
    .trim();
}
export function promoRewardHtml(text, bound = false, itemName = text, image = '') {
  const local = localItemIcon(itemName);
  const game = local ? '' : gameItemIconHtml(itemName);
  const site = local || game ? '' : siteItemImage(image) || siteItemImage(cachedItemIcon(itemName));
  const icon = local
    ? `<img class="promo-reward-icon" src="${escapeHtml(local)}" width="18" height="18" alt="" aria-hidden="true" decoding="async">`
    : game || (site ? siteItemIconHtml(site, itemName) : '');
  return `<li class="promo-reward-row${icon ? ' promo-reward-row--icon' : ''}">${icon}<span>${escapeHtml(text)}${bound ? ' <span class="promo-muted">(привязанный)</span>' : ''}</span></li>`;
}
