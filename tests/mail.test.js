// Почта персонажа: нормализация сводки Warden и отображение в карточке.
import { describe, expect, it } from 'vitest';
import {
  formatMailTime,
  mailBadgeHtml,
  mailPanelHtml,
  mailStateKey,
  mailStatus,
  normalizeMailState
} from '../js/modules/characters/mail.js';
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
    const normalized = normalizeMailState(mail({ hasMail: undefined, has_mail: true }));
    expect(normalized.hasMail).toBe(true);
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

  it('на маленькой карточке показывает «Письма: N» и отдельно состояние заполненного ящика', () => {
    expect(mailStatus(mail({ count: 3 }))).toMatchObject({ kind: 'new', label: 'Письма: 3' });
    expect(mailStatus(mail({ count: 40, full: true }))).toMatchObject({ kind: 'full', label: 'Письма: 40' });
    expect(mailStatus(mail({ count: null, hasMail: true }))).toMatchObject({ kind: 'new', label: 'Есть письма' });
    expect(mailStatus(mail({ count: 0, hasMail: false, mails: [] }))).toMatchObject({
      kind: 'empty',
      label: 'Писем: 0'
    });

    const badge = mailBadgeHtml(mail({ count: 3 }));
    expect(badge).toContain('data-mail-toggle');
    expect(badge).toContain('Письма: 3');
    expect(badge).toContain('is-new');
    expect(mailBadgeHtml(mail({ count: 40, full: true }))).toContain('is-full');
  });

  it('в раскрытой панели показывает количество, темы, отправителей, время, текст, вложения и действия', () => {
    const html = mailPanelHtml(mail(), 'char-a', new Set(['char-a:0:1796498464']));
    expect(html).toContain('Писем: 2');
    expect(html).toContain('Активка');
    expect(html).toContain('Овервайты');
    expect(html).toContain('Crаg_Hack');
    expect(html).toContain('05.12.2026');
    expect(html).toContain('Текст письма');
    expect(html).toContain('#42765 × 25');
    expect(html).toContain('Текст письма не записан: в записи не было GETMAIL (4205)');
    expect(html).toContain('Удалено');
    expect(html).toContain('Старое письмо');
    expect(html).toContain('Сохранено');
    expect(html).toContain('open');
  });

  it('если почту не открывали, честно пишет, что количество и список пока неизвестны', () => {
    const html = mailPanelHtml(
      normalizeMailState({ known: true, count: null, hasMail: true, full: true, mails: [], events: [] }),
      'a'
    );
    expect(html).toContain('Количество пока неизвестно');
    expect(html).toContain('Ящик заполнен');
    expect(html).toContain('Список писем появится');
  });

  it('время письма выводится по Москве', () => {
    expect(formatMailTime(1_796_498_464)).toBe('05.12.2026 22:21');
    expect(formatMailTime(0)).toBe('—');
  });

  it('HTML экранирует тему, отправителя и текст письма', () => {
    const html = mailPanelHtml(
      mail({
        mails: [
          {
            index: 0,
            subject: '<b>Тема</b>',
            sender: '<img src=x>',
            time: 1_796_498_464,
            opened: true,
            body: '<script>alert(1)</script>',
            attachments: []
          }
        ]
      }),
      'a'
    );
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<b>Тема</b>');
    expect(html).toContain('&lt;b&gt;Тема&lt;/b&gt;');
  });
});
