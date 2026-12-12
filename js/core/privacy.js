// js/core/privacy.js
// Приватность интерфейса: режим стримера и маскирование личных данных.
//
// Это только отображение. Данные в state.json и хранилище ОС не меняются,
// поэтому выключение режима сразу возвращает настоящие значения.

import { state } from './state.js';

/** Режим стримера включён: контакты скрыты, раскрыть их в интерфейсе нельзя. */
export function streamerMode() {
  return !!state.settings?.privacy?.streamerMode;
}

/** Скрывать ли ники персонажей (имеет смысл только вместе с режимом стримера). */
export function maskNicks() {
  return streamerMode() && !!state.settings?.privacy?.maskNicks;
}

/**
 * Маска значения: первые и последние два символа видны, середина — точки.
 * Короткое значение маскируется целиком, чтобы по длине нельзя было угадать пароль.
 */
export function maskText(text, length = 8) {
  if (!text) return '';
  const str = String(text);
  if (str.length <= 4) return '••••';
  return str.substring(0, 2) + '•'.repeat(Math.min(length, str.length - 4)) + str.substring(str.length - 2);
}

/** Ник для показа: в режиме стримера может быть замаскирован. */
export function displayNick(nick) {
  const raw = String(nick ?? '');
  return maskNicks() ? maskText(raw, 4) : raw;
}
