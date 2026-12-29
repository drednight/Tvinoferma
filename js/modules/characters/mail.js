// js/modules/characters/mail.js
// Почта персонажа из сводки Warden: нормализация состояния и только уведомление
// на карточке — «Есть почта» или «Почта заполнена». Подробности (количество,
// заголовки, тексты, вложения) сервер присылает лишь при открытии почты и чтении
// каждого письма, поэтому в интерфейсе они не показываются.
// Модуль без DOM и Tauri: возвращает HTML-строки, поэтому проверяется тестами.

import { escapeHtml } from '../../core/utils.js';

const MAX_MAILS = 200;
const MAX_EVENTS = 200;
const MAX_BODY_CHARS = 20_000;

function text(value, max = 500) {
  return String(value ?? '').slice(0, max);
}

function nonNegativeInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

function normalizeAttachment(input) {
  if (!input || typeof input !== 'object') return null;
  const itemId = nonNegativeInt(input.itemId ?? input.item_id);
  const count = nonNegativeInt(input.count);
  if (!itemId || !count) return null;
  return { itemId, count };
}

function normalizeLetter(input) {
  if (!input || typeof input !== 'object') return null;
  const rawBody = input.body;
  const body = typeof rawBody === 'string' ? rawBody.slice(0, MAX_BODY_CHARS) : null;
  const attachments = (Array.isArray(input.attachments) ? input.attachments : [])
    .slice(0, 50)
    .map(normalizeAttachment)
    .filter(Boolean);
  return {
    index: nonNegativeInt(input.index),
    subject: text(input.subject, 500),
    sender: text(input.sender, 200),
    time: nonNegativeInt(input.time),
    opened: input.opened === true || body != null || attachments.length > 0,
    body,
    attachments
  };
}

function normalizeEvent(input) {
  if (!input || typeof input !== 'object') return null;
  const action = input.action === 'preserved' ? 'preserved' : 'deleted';
  return {
    action,
    index: nonNegativeInt(input.index),
    subject: text(input.subject, 500),
    sender: text(input.sender, 200),
    time: nonNegativeInt(input.time)
  };
}

/**
 * Привести почтовое состояние из Rust/state.json к единому виду.
 * Неизвестное/пустое значение — `null`, чтобы старые карточки не получали пустой блок.
 * @param {any} input
 */
export function normalizeMailState(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const rawCount = input.count;
  const count =
    rawCount === null || rawCount === undefined || rawCount === '' || !Number.isFinite(Number(rawCount))
      ? null
      : Math.max(0, Math.trunc(Number(rawCount)));
  return {
    known: input.known !== false,
    count,
    hasMail: input.hasMail === true || input.has_mail === true,
    full: input.full === true,
    snapshotStale: input.snapshotStale === true || input.snapshot_stale === true,
    mails: (Array.isArray(input.mails) ? input.mails : []).slice(0, MAX_MAILS).map(normalizeLetter).filter(Boolean),
    events: (Array.isArray(input.events) ? input.events : []).slice(0, MAX_EVENTS).map(normalizeEvent).filter(Boolean)
  };
}

/** Строка для сравнения: не перерисовывать карточки, если почта не изменилась. */
export function mailStateKey(mail) {
  return JSON.stringify(mail ?? null);
}

/** Уведомление для карточки: только «есть почта» или «ящик заполнен». */
export function mailStatus(mail) {
  if (!mail || mail.known === false) return null;
  const count = Number.isInteger(mail.count) ? mail.count : null;
  const hasMail =
    mail.hasMail === true || (count != null && count > 0) || (Array.isArray(mail.mails) && mail.mails.length > 0);
  if (mail.full) {
    return {
      kind: 'full',
      label: 'Почта заполнена',
      title: 'Почтовый ящик заполнен: письма могут не доходить'
    };
  }
  if (hasMail) {
    return {
      kind: 'new',
      label: 'Есть почта',
      title: 'Есть почта'
    };
  }
  return null;
}

/** Иконка-уведомление на карточке: без раскрытия и без количества писем. */
export function mailBadgeHtml(mail) {
  const status = mailStatus(mail);
  if (!status) return '';
  const icon = status.kind === 'full' ? 'assets/icons/mail/mail-full.webp' : 'assets/icons/mail/mail-new.webp';
  return `<span class="card-mail-badge is-${status.kind}" data-mail-badge title="${escapeHtml(status.title)}">
    <img class="card-mail-ico" src="${icon}" width="22" height="22" alt="" aria-hidden="true">
    <span class="card-mail-label">${escapeHtml(status.label)}</span>
  </span>`;
}
