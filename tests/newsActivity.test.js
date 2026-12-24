// Новый формат новости «марафон активности»: таблица этапов и периодов без таблицы заданий.
import { describe, it, expect } from 'vitest';
import { parseNewsHtml } from '../js/modules/marathons/newsParser.js';

const ACTIVITY_HTML = `
  <h1>Марафон активности на «Капелле»</h1>
  <p>С 00:01 мск 31 августа до 23:59 мск 11 октября 2026 года герои сервера смогут поучаствовать в Марафоне активности.</p>
  <table>
    <tr><th>Этап</th><th>Период</th></tr>
    <tr><td>1</td><td>С 31 августа по 13 сентября</td></tr>
    <tr><td>2</td><td>С 14 сентября по 27 сентября</td></tr>
    <tr><td>3</td><td>С 28 сентября по 11 октября</td></tr>
  </table>
  <p>Во время каждого этапа нужно открывать по десять Ежедневных подарков активности.</p>
`;

describe('новость «марафон активности» без таблицы заданий', () => {
  it('разбирает этапы и сроки, не требуя таблицы заданий', () => {
    const parsed = parseNewsHtml(ACTIVITY_HTML, {
      title: 'Марафон активности на «Капелле»',
      publishedAt: '31.08.2026',
      newsUrl: 'https://pwonline.ru/news.php?article=9101'
    });
    expect(parsed.activity).toBe(true);
    expect(parsed.quests).toEqual([]);
    expect(parsed.stages).toEqual([
      {
        name: 'Этап 1',
        key: 'этап 1',
        startDate: '2026-08-31',
        endDate: '2026-09-13',
        guessed: false,
        bonus: null
      },
      {
        name: 'Этап 2',
        key: 'этап 2',
        startDate: '2026-09-14',
        endDate: '2026-09-27',
        guessed: false,
        bonus: null
      },
      {
        name: 'Этап 3',
        key: 'этап 3',
        startDate: '2026-09-28',
        endDate: '2026-10-11',
        guessed: false,
        bonus: null
      }
    ]);
    expect(parsed.debug.join('\n')).toContain('Формат без таблицы заданий');
  });

  it('если таблицы заданий нет, но есть общие сроки — создаёт один этап', () => {
    const parsed = parseNewsHtml(
      `<h1>Необычный марафон</h1><p>С 1 ноября по 30 ноября 2026 года пройдёт событие.</p>`,
      { title: 'Необычный марафон', publishedAt: '01.11.2026' }
    );
    expect(parsed.activity).toBe(true);
    expect(parsed.stages).toHaveLength(1);
    expect(parsed.stages[0]).toMatchObject({
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      guessed: false
    });
  });
});
