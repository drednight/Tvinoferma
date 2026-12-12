// js/core/serverRules.js
// Ручная отметка правил сервера. Это не встроенный каталог: пользователь сам выбирает,
// что написано в правилах его сервера. Запрет блокирует координатные клики и сборку пати.

import { state } from './state.js';

export const CLICK_RULES = {
  unknown: 'не проверены',
  allowed: 'разрешены',
  prohibited: 'запрещены'
};

export function clickRule() {
  const value = String(state.settings?.serverRules?.clicks || 'unknown');
  return Object.hasOwn(CLICK_RULES, value) ? value : 'unknown';
}

export function coordinateClicksAllowed() {
  return clickRule() !== 'prohibited';
}

export function serverRulesLabel() {
  const name = String(state.settings?.serverRules?.name || '').trim();
  return `${name ? `${name}: ` : ''}координатные клики ${CLICK_RULES[clickRule()]}`;
}
