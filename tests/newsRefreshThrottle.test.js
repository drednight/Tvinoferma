import { beforeEach, describe, expect, it, vi } from 'vitest';

// Новости «Сегодня»: при запуске и фоновых проверках свежий кэш не должен заново читаться с сайта.
// Ручная кнопка «Обновить новости» передаёт maxAgeMs = 0 и по-прежнему читает сразу.
const KEY = 'tf_today_news_v2';
const CACHED_AT = '2026-11-03T13:20:00.000Z';
const HTML = '<a href="/news.php?article=999">Новая публикация</a>';
const NEWS = { status: 200, html: HTML };

async function loadWithCache(updatedAt = CACHED_AT) {
  localStorage.setItem(
    KEY,
    JSON.stringify({
      version: 2,
      articles: [{ url: 'https://pwonline.ru/news.php?article=1', title: 'Старая новость' }],
      updatedAt,
      status: 'ready'
    })
  );
  return import('../js/modules/dashboard/siteFeed.js');
}

const at = ms => () => new Date(Date.parse(CACHED_AT) + ms);

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
});

describe('троттлинг обновления новостей', () => {
  it('свежий кэш в пределах maxAgeMs не читает сайт и возвращает сохранённые новости', async () => {
    const feed = await loadWithCache();
    const invoke = vi.fn(async () => NEWS);
    const snapshot = await feed.refreshSiteFeed({ invokeFn: invoke, now: at(9 * 60000), maxAgeMs: 10 * 60000 });
    expect(invoke).not.toHaveBeenCalled();
    expect(snapshot.articles[0].title).toBe('Старая новость');
    expect(snapshot.updatedAt).toBe(CACHED_AT);
  });

  it('устаревший кэш читается один раз, после успеха новый снова считается свежим', async () => {
    const feed = await loadWithCache();
    const first = vi.fn(async () => NEWS);
    const updated = await feed.refreshSiteFeed({
      invokeFn: first,
      now: at(11 * 60000),
      maxAgeMs: 10 * 60000
    });
    expect(first).toHaveBeenCalledTimes(1);
    expect(updated.articles[0].title).toBe('Новая публикация');

    const second = vi.fn(async () => NEWS);
    await feed.refreshSiteFeed({ invokeFn: second, now: at(15 * 60000), maxAgeMs: 10 * 60000 });
    expect(second).not.toHaveBeenCalled();
  });

  it('без кэша и при ручном обновлении (maxAgeMs = 0) читает сайт сразу', async () => {
    localStorage.clear();
    vi.resetModules();
    const fresh = await import('../js/modules/dashboard/siteFeed.js');
    const first = vi.fn(async () => NEWS);
    await fresh.refreshSiteFeed({ invokeFn: first, now: at(0), maxAgeMs: 10 * 60000 });
    expect(first).toHaveBeenCalledTimes(1);

    const manual = vi.fn(async () => NEWS);
    await fresh.refreshSiteFeed({ invokeFn: manual, now: at(60000) });
    expect(manual).toHaveBeenCalledTimes(1);
  });
});
