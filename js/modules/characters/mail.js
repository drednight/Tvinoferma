// js/modules/characters/mail.js
// Почта персонажа из сводки Warden: нормализация состояния и отображение в карточке.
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
    mails: (Array.isArray(input.mails) ? input.mails : []).slice(0, MAX_MAILS).map(normalizeLetter).filter(Boolean),
    events: (Array.isArray(input.events) ? input.events : []).slice(0, MAX_EVENTS).map(normalizeEvent).filter(Boolean)
  };
}

/** Строка для сравнения: не перерисовывать карточки, если почта не изменилась. */
export function mailStateKey(mail) {
  return JSON.stringify(mail ?? null);
}

/** Время письма (Unix-секунды) → `ДД.ММ.ГГГГ ЧЧ:ММ` по Москве. */
export function formatMailTime(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const d = new Date((Math.trunc(n) + 3 * 3600) * 1000);
  const pad = value => String(value).padStart(2, '0');
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${pad(
    d.getUTCHours()
  )}:${pad(d.getUTCMinutes())}`;
}

/** Краткое состояние для бейджа на карточке. */
export function mailStatus(mail) {
  if (!mail || mail.known === false) return null;
  const count = Number.isInteger(mail.count) ? mail.count : null;
  const hasMail = mail.hasMail === true || (count != null && count > 0) || mail.mails.length > 0;
  if (mail.full) {
    return {
      kind: 'full',
      label: count != null ? `Письма: ${count}` : 'Почта заполнена',
      title:
        count != null ? `Почтовый ящик заполнен: писем ${count}` : 'Почтовый ящик заполнен: письма могут не доходить'
    };
  }
  if (hasMail) {
    return {
      kind: 'new',
      label: count != null ? `Письма: ${count}` : 'Есть письма',
      title: count != null ? `В почтовом ящике писем: ${count}` : 'Есть новая почта'
    };
  }
  if (count === 0) {
    return { kind: 'empty', label: 'Писем: 0', title: 'Почтовый ящик пуст' };
  }
  return { kind: 'new', label: 'Письма', title: 'Есть данные о почте' };
}

/** Бейдж-кнопка почты для строки значков карточки. */
export function mailBadgeHtml(mail, expanded = false) {
  const status = mailStatus(mail);
  if (!status) return '';
  return `<button type="button" class="card-mail-toggle is-${status.kind}${expanded ? ' is-open' : ''}" data-mail-toggle aria-expanded="${expanded ? 'true' : 'false'}" title="${escapeHtml(status.title)}">
    <svg class="card-mail-ico" viewBox="0 0 24 16" width="15" height="10" aria-hidden="true"><rect x="1" y="1.5" width="22" height="13" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M2.5 3.5 12 10l9.5-6.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
    <span class="card-mail-label">${escapeHtml(status.label)}</span>
    <span class="card-mail-chevron" aria-hidden="true">▾</span>
  </button>`;
}

/**
 * Раскрытая панель почты внутри карточки:
 * точное число писем, список (тема/отправитель/время), тексты и вложения после 4205,
 * а также история удалений/сохранений (4209/4211).
 * @param {any} mail
 * @param {string} charId
 * @param {Set<string>} [openLetters] ключи раскрытых писем
 */
export function mailPanelHtml(mail, charId, openLetters = new Set()) {
  if (!mail || mail.known === false) return '';
  const count = Number.isInteger(mail.count) ? mail.count : null;
  const countLabel = count != null ? `Писем: ${count}` : 'Количество пока неизвестно — почта не открывалась в записи';
  const letters = Array.isArray(mail.mails) ? mail.mails : [];
  const events = Array.isArray(mail.events) ? mail.events : [];
  const lettersHtml = letters.length
    ? `<ul class="mail-letter-list">${letters
        .map(letter => {
          const key = `${charId}:${letter.index}:${letter.time}`;
          const subject = letter.subject || '(без темы)';
          const bodyHtml =
            letter.body != null
              ? `<div class="mail-body-text">${escapeHtml(letter.body).replace(/\r\n|\r|\n/g, '<br>')}</div>`
              : letter.opened
                ? '<p class="muted mail-letter-empty">Текст письма пуст.</p>'
                : '<p class="muted mail-letter-empty">Текст письма не записан: в записи не было GETMAIL (4205).</p>';
          const attachmentsHtml = letter.attachments?.length
            ? `<div class="mail-attachments"><span class="muted">Вложения:</span> ${letter.attachments
                .map(
                  attachment =>
                    `<span class="mail-attachment" title="ID предмета ${attachment.itemId}">📦 #${attachment.itemId} × ${attachment.count}</span>`
                )
                .join(' ')}</div>`
            : '';
          return `<li class="mail-letter">
            <details class="mail-letter-details" data-mail-letter="${escapeHtml(key)}"${openLetters.has(key) ? ' open' : ''}>
              <summary class="mail-letter-summary">
                <span class="mail-letter-subject">${escapeHtml(subject)}</span>
                <span class="mail-letter-side">
                  <span class="mail-letter-sender">${escapeHtml(letter.sender || '—')}</span>
                  <span class="mail-letter-time">${escapeHtml(formatMailTime(letter.time))}</span>
                </span>
              </summary>
              <div class="mail-letter-body">${bodyHtml}${attachmentsHtml}</div>
            </details>
          </li>`;
        })
        .join('')}</ul>`
    : `<p class="muted mail-empty">${count === 0 ? 'Почта пуста.' : 'Список писем появится, когда персонаж откроет почту в записи (GETMAILLIST).'}</p>`;
  const eventsHtml = events.length
    ? `<div class="mail-events">
        <div class="mail-events-title">Действия с почтой</div>
        <ul class="mail-event-list">${events
          .map(event => {
            const action = event.action === 'preserved' ? 'Сохранено' : 'Удалено';
            const subject = event.subject || `Письмо #${event.index}`;
            const meta = [event.sender, formatMailTime(event.time)].filter(part => part && part !== '—').join(' · ');
            return `<li class="mail-event is-${event.action}">
              <span class="mail-event-action">${action}</span>
              <span class="mail-event-subject">${escapeHtml(subject)}</span>
              ${meta ? `<span class="muted mail-event-meta">${escapeHtml(meta)}</span>` : ''}
            </li>`;
          })
          .join('')}</ul>
      </div>`
    : '';
  return `<div class="card-mail-panel" data-mail-panel>
    <div class="mail-panel-head">
      <strong class="mail-panel-title">✉ Почта</strong>
      <span class="mail-panel-count">${escapeHtml(countLabel)}</span>
      ${mail.full ? '<span class="mail-full-badge">Ящик заполнен</span>' : ''}
    </div>
    ${lettersHtml}
    ${eventsHtml}
  </div>`;
}
