import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseNewsHtml } from '../js/modules/marathons/newsParser.js';
import { checkPageLinks } from '../js/modules/marathons/checkPageParser.js';

// Реальная страница pwonline.ru/news.php?article=9179 (MHT → HTML, вырезка с зимним марафоном 2026/2027).
const html = readFileSync('tests/fixtures/news-winter-2027.html', 'utf8');
const meta = {
  title: 'Встречаем Новый год вместе!',
  publishedAt: '28.12.2026',
  newsUrl: 'https://pwonline.ru/news.php?article=9179'
};
const parsed = parseNewsHtml(html, meta);

describe('новость 9179: зимний марафон 2026/2027', () => {
  it('находит обе таблицы заданий нового формата «Этап | Задание | Древние монеты»', () => {
    expect(parsed.activity).toBe(false);
    expect(parsed.quests).toHaveLength(7);
    expect(parsed.debug.join('\n')).toContain('Таблиц заданий: 2');
    // Таблица графика перевода подарков не должна считаться таблицей заданий.
    expect(parsed.quests.some(q => /Фенрир|График/.test(q.title))).toBe(false);
  });

  it('разделяет основной марафон и отдельный марафон на «Нереиде»', () => {
    expect(parsed.stages).toEqual([
      {
        name: 'Основной марафон',
        key: 'основной',
        startDate: '2026-12-28',
        endDate: '2027-01-19',
        guessed: false,
        bonus: null
      },
      {
        name: 'Марафон на «Нереиде»',
        key: 'нереида',
        startDate: '2026-12-28',
        endDate: '2027-01-19',
        guessed: false,
        bonus: null
      }
    ]);
  });

  it('разбирает названия, цели, монеты и описания из новых ячеек с <br>', () => {
    const main = parsed.quests.filter(q => q.stageKey === 'основной');
    expect(main.map(q => q.title)).toEqual([
      'Испытание забвения',
      'Испытание снов',
      'Испытание доблести',
      'Испытание воспоминаний',
      'Испытание огня',
      'Покоритель подземелий'
    ]);
    expect(main.map(q => [q.goal, q.rewards[0].rewardCoins])).toEqual([
      [5, 40],
      [5, 20],
      [5, 20],
      [5, 15],
      [5, 50],
      [20, 60]
    ]);
    expect(main[0].description).toBe(
      'Терраса снов, легендарный режим\nПройдите подземелье и получите Сундук(и) Шао Цина (III) 5 раз.'
    );
    expect(main[0].rewards).toEqual([{ threshold: 5, rewardCoins: 40, rewardText: 'Монеты' }]);
  });

  it('находит задание и 70 монет на «Нереиде»', () => {
    const nereida = parsed.quests.filter(q => q.stageKey === 'нереида');
    expect(nereida).toHaveLength(1);
    expect(nereida[0]).toMatchObject({
      title: 'Покоритель подземелий',
      goal: 18,
      goalFound: true,
      rewards: [{ threshold: 18, rewardCoins: 70, rewardText: 'Монеты' }]
    });
    expect(nereida[0].description).toContain('★★ или ★★★\nи получить за него сундук(и) 18 раз.');
    expect(nereida[0].description).toContain('\nСписок подземелий: Павильон Полнолуния');
  });

  it('видит обе страницы отметок и не подставляет одну вместо другой', () => {
    expect(checkPageLinks(html, meta.newsUrl)).toEqual([
      'https://pwonline.ru/supermarathon2.php',
      'https://pwonline.ru/supermarathon.php'
    ]);
    expect(parsed.sourceUrl).toBeNull();
    expect(parsed.debug.join('\n')).toContain('Страниц отметок несколько');
  });
});
