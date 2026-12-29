// Почта персонажа: нормализация сводки Warden и уведомление в карточке.
import { describe, expect, it } from 'vitest';
import { mailBadgeHtml, mailStateKey, mailStatus, normalizeMailState } from '../js/modules/characters/mail.js';
import { normalizeState } from '../js/core/state.js';

const mail = (over = {}) => ({
  known: true,
  count: 2,
  hasMail: true,
  full: false,
  mails: [
    {
      index: 0,
      subject: 'Активка',
      sender: 'Crаg_Hack',
      time: 1_796_498_464,
      opened: true,
      body: 'Текст письма',
      attachments: [{ itemId: 42_765, count: 25 }]
    },
    {
      index: 1,
      subject: 'Овервайты',
      sender: 'Crаg_Hack',
      time: 1_796_551_342,
      opened: false,
      body: null,
      attachments: []
    }
  ],
  events: [
    { action: 'deleted', index: 2, subject: 'Старое письмо', sender: 'GM', time: 1_796_400_000 },
    { action: 'preserved', index: 1, subject: 'Овервайты', sender: 'Crаg_Hack', time: 1_796_551_342 }
  ],
  ...over
});

describe('почта: нормализация и состояние', () => {
  it('приводит сводку из Rust/state.json к стабильному виду и переживает normalizeState', () => {
    const normalized = normalizeMailState(mail({ hasMail: undefined, has_mail: true, snapshot_stale: true }));
    expect(normalized.hasMail).toBe(true);
    expect(normalized.snapshotStale).toBe(true);
    expect(normalized.mails[0]).toMatchObject({
      index: 0,
      subject: 'Активка',
      sender: 'Crаg_Hack',
      opened: true,
      body: 'Текст письма',
      attachments: [{ itemId: 42_765, count: 25 }]
    });
    expect(normalized.events.map(event => event.action)).toEqual(['deleted', 'preserved']);
    expect(normalizeMailState(null)).toBeNull();

    const state = normalizeState({
      schemaVersion: 10,
      characters: [{ id: 'a', nick: 'Тест', mail: normalized }]
    });
    expect(state.characters[0].mail).toEqual(normalized);
    expect(mailStateKey(state.characters[0].mail)).toBe(mailStateKey(normalized));
  });

  it('оставляет только уведомление «Есть почта» или «Почта заполнена», без количества', () => {
    expect(mailStatus(mail({ count: 3 }))).toMatchObject({ kind: 'new', label: 'Есть почта' });
    expect(mailStatus(mail({ count: 40, full: true }))).toMatchObject({ kind: 'full', label: 'Почта заполнена' });
    expect(mailStatus(mail({ count: null, hasMail: true }))).toMatchObject({ kind: 'new', label: 'Есть почта' });
    expect(mailStatus(mail({ count: 0, hasMail: false, mails: [] }))).toBeNull();
    expect(mailStatus(mail({ known: false }))).toBeNull();

    const badge = mailBadgeHtml(mail({ count: 3 }));
    expect(badge).toContain('data-mail-badge');
    expect(badge).toContain('Есть почта');
    expect(badge).toContain('is-new');
    expect(badge).not.toContain('data-mail-toggle');
    expect(badge).not.toContain('Письма: 3');
    expect(badge).not.toContain('card-mail-chevron');
    expect(badge).toContain('assets/icons/mail/mail-new.webp');
    const fullBadge = mailBadgeHtml(mail({ count: 40, full: true }));
    expect(fullBadge).toContain('is-full');
    expect(fullBadge).toContain('Почта заполнена');
    expect(fullBadge).toContain('assets/icons/mail/mail-full.webp');
    expect(mailBadgeHtml(mail({ count: 0, hasMail: false, mails: [] }))).toBe('');
  });
});
