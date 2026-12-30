// Скрипт «Сундука караванщика» (src-tauri/src/scripts/caravan.js) на НАСТОЯЩИХ страницах pwonline.ru:
//   site-promoitems-caravan.html — /promo_items.php: 4 «Сундука караванщика» и 4 «Подарочных мешка» (их не трогаем)
//   site-chest-activate.html     — /promo_items.php?do=activate&cart_id=43915985: 4 предмета, кнопка отправки
// Данные очищены (scripts/sanitize-fixture.mjs): логин заменён, адреса и номера сундуков сохранены.
import { describe, it, expect, beforeEach } from 'vitest';
import { runPageScript, fixture, editDom, buildScript } from './helpers/pageScript.js';

const PREFIX = 'TF_CARAVAN_V1_';
const run = (html, cfg = { mode: 'scan' }, url = '/promo_items.php') => {
  window.history.replaceState(null, '', url);
  window.__TF_CARAVAN = cfg;
  return runPageScript('caravan.js', html, PREFIX);
};
const list = () => fixture('site-promoitems-caravan.html');
const chest = () => fixture('site-chest-activate.html');
const CHEST_URL = '/promo_items.php?do=activate&cart_id=43915985';
const page = (body, title = 'Perfect World') => `<html><head><title>${title}</title></head><body>${body}</body></html>`;

beforeEach(() => {
  window.__TF_CARAVAN = undefined;
  window.__TF_CARAVAN_MARK = undefined;
});

describe('caravan.js: чтение инвентаря (scan, только чтение)', () => {
  it('находит все сундуки: «Подарочные мешки» (выбор одной награды) и «Сундуки караванщика» (все награды)', () => {
    const r = run(list());
    expect(r.error).toBeNull();
    expect(r.data.state).toBe('scan');
    expect(r.data.chests.map(c => c.cartId)).toEqual([
      '43930759',
      '43901589',
      '43901587',
      '43855645',
      '43915985',
      '43921742',
      '43931627',
      '43955414'
    ]);
    expect(r.data.other).toBe(0);
    const bag = r.data.chests[0];
    expect(bag).toMatchObject({ name: 'Подарочный мешок', mode: 'one', until: '20:09 03.04.2027' });
    expect(bag.rewards).toEqual([
      'Томик стихов: Безупречность x 20',
      'Томик стихов: Неуязвимость x 20',
      'Томик стихов: Бесстрашие x 20',
      'Купон «Гнев Джонса»',
      'Купон на поздравление'
    ]);
    const caravan = r.data.chests.find(c => c.cartId === '43915985');
    expect(caravan).toMatchObject({
      name: 'Сундук караванщика',
      mode: 'all',
      until: '15:04 10.10.2026'
    });
    expect(caravan.rewards[0]).toBe('Серебряный камень жребия x 5');
  });

  it('ничего не нажимает и не отмечает', () => {
    run(list());
    expect(document.querySelectorAll('input:checked')).toHaveLength(0);
  });

  it('берёт иконки наград с сайта по названию предмета (и без количества)', () => {
    const html = editDom(list(), doc => {
      const coupon = [...doc.querySelectorAll('img')].find(img => img.getAttribute('alt') === 'Купон «Гнев Джонса»');
      coupon.setAttribute('src', '//cdn.pwonline.ru/img/promo_items/item_545327541.png');
      const cont = doc.querySelector('.img_item_cont');
      const book = doc.createElement('img');
      book.setAttribute('alt', 'Томик стихов: Безупречность');
      book.setAttribute('src', '//cdn.pwonline.ru/img/promo_items/item_1001.png');
      cont.appendChild(book);
    });
    const r = run(html);
    const bag = r.data.chests.find(c => c.cartId === '43930759');
    expect(bag.rewardImages).toMatchObject({
      'Купон «Гнев Джонса»': 'https://cdn.pwonline.ru/img/promo_items/item_545327541.png',
      'Томик стихов: Безупречность x 20': 'https://cdn.pwonline.ru/img/promo_items/item_1001.png'
    });
    expect(bag.rewardImages['Томик стихов: Неуязвимость x 20']).toBeUndefined();
  });

  it('берёт иконку награды по подписи строки сайта, даже без alt/title', () => {
    const html = editDom(list(), doc => {
      const row = [...doc.querySelectorAll('table.promo_items tr')].find(tr =>
        tr.querySelector('.item_input_block label')?.textContent.includes('Купон «Гнев Джонса»')
      );
      const img = row.querySelector('.img_item_cont img');
      img.setAttribute('src', '//cdn.pwonline.ru/img/promo_items/item_545327541.png');
      img.removeAttribute('alt');
      img.removeAttribute('title');
    });
    const r = run(html);
    const bag = r.data.chests.find(c => c.cartId === '43930759');
    expect(bag.rewardImages['Купон «Гнев Джонса»']).toBe('https://cdn.pwonline.ru/img/promo_items/item_545327541.png');
  });

  it('в инвентаре нет сундуков → пустой список, но страница прочитана', () => {
    const html = editDom(list(), doc => {
      doc.querySelectorAll('.chest_input_block').forEach(b => b.remove());
    });
    const r = run(html);
    expect(r.error).toBeNull();
    expect(r.data.chests).toEqual([]);
    expect(r.data.other).toBe(0);
  });

  it('нет входа на сайт → not_logged_in', () => {
    const r = run(page('<p>Вы не авторизованы</p>'));
    expect(r.error).toBe('not_logged_in');
  });

  it('страница без списка предметов → pending (Rust превратит это в page_not_found)', () => {
    const r = run(page('<p>Что-то другое</p>'));
    expect(r.error).toBe('pending');
  });

  it('«Проверка безопасности» → challenge', () => {
    const r = run(page('<h1>Проверка безопасности</h1>', 'Проверка безопасности'));
    expect(r.error).toBe('challenge');
  });

  it('заранее загруженный скрытый виджет SmartCaptcha на обычной странице — не проверка безопасности', () => {
    const html = editDom(list(), doc => {
      const overlay = doc.createElement('div');
      overlay.className = 'SmartCaptcha-Overlay';
      overlay.textContent = 'Подтвердите, что вы не робот';
      doc.body.appendChild(overlay);
    });
    const r = run(html);
    expect(r.error).toBeNull();
    expect(r.data.state).toBe('scan');
    expect(r.data.chests).toHaveLength(8);
  });

  it('видимый оверлей SmartCaptcha с проверкой → challenge', () => {
    const html = editDom(list(), doc => {
      const overlay = doc.createElement('div');
      overlay.className = 'SmartCaptcha-Overlay SmartCaptcha-Overlay_visible';
      overlay.innerHTML = '<p>Подтвердите, что вы не робот</p>';
      doc.body.appendChild(overlay);
    });
    expect(run(html).error).toBe('challenge');
  });
});

describe('caravan.js: отметка предметов сундука (fill)', () => {
  it('отмечает все четыре предмета и сообщает их названия, ничего не отправляя', () => {
    let submitted = false;
    document.addEventListener(
      'submit',
      () => {
        submitted = true;
      },
      { once: true }
    );
    const r = run(chest(), { mode: 'fill', cartId: '43915985' }, CHEST_URL);
    expect(r.error).toBeNull();
    expect(r.data).toMatchObject({ state: 'ready', cartId: '43915985', count: 4 });
    expect(r.data.names[0]).toContain('Самоцвет грез (оружие)');
    expect(document.querySelectorAll('input[name="chest_items[]"]:checked')).toHaveLength(4);
    expect(submitted).toBe(false);
  });

  it('адрес страницы — другой сундук → pending (ждём нужную страницу)', () => {
    const r = run(chest(), { mode: 'fill', cartId: '43921742' }, CHEST_URL);
    expect(r.error).toBe('pending');
    expect(document.querySelectorAll('input[name="chest_items[]"]:checked')).toHaveLength(0);
  });

  it('формы сундука на странице нет (уже открыт) → chest_not_found', () => {
    const html = editDom(chest(), doc => doc.querySelector('form[action*="do=activate"]').remove());
    const r = run(html, { mode: 'fill', cartId: '43915985' }, CHEST_URL);
    expect(r.error).toBe('chest_not_found');
  });

  it('форма от другого сундука не подходит', () => {
    const html = editDom(chest(), doc => {
      const f = doc.querySelector('form[action*="do=activate"]');
      f.setAttribute('action', f.getAttribute('action').replace('43915985', '43921742'));
    });
    expect(run(html, { mode: 'fill', cartId: '43915985' }, CHEST_URL).error).toBe('chest_not_found');
  });

  it('нет предметов → no_items', () => {
    const html = editDom(chest(), doc => doc.querySelectorAll('input[name="chest_items[]"]').forEach(b => b.remove()));
    expect(run(html, { mode: 'fill', cartId: '43915985' }, CHEST_URL).error).toBe('no_items');
  });

  it('нет кнопки отправки → button_not_found', () => {
    const html = editDom(chest(), doc =>
      doc.querySelectorAll('input[type="submit"], .chest_submit_button').forEach(b => b.remove())
    );
    expect(run(html, { mode: 'fill', cartId: '43915985' }, CHEST_URL).error).toBe('button_not_found');
  });

  it('возвращает иконки наград со страницы сундука по их названиям', () => {
    const html = editDom(chest(), doc => {
      doc.querySelectorAll('.img_item_cont img').forEach(img => {
        const alt = img.getAttribute('alt') || '';
        if (alt === 'Серебряный камень жребия') {
          img.setAttribute('src', '//cdn.pwonline.ru/img/promo_items/item_75998.png');
        } else if (alt === 'Самоцвет грез (оружие)') {
          img.setAttribute('src', '//cdn.pwonline.ru/img/promo_items/item_50410.png');
        }
      });
    });
    const r = run(
      html,
      {
        mode: 'fill',
        cartId: '43915985',
        allRewards: ['Серебряный камень жребия x 5', 'Самоцвет грез (оружие)', 'Самоцвет грез (реликвия)']
      },
      CHEST_URL
    );
    expect(r.error).toBeNull();
    expect(r.data.rewardImages).toEqual({
      'Серебряный камень жребия x 5': 'https://cdn.pwonline.ru/img/promo_items/item_75998.png',
      'Самоцвет грез (оружие)': 'https://cdn.pwonline.ru/img/promo_items/item_50410.png'
    });
  });

  it('выбор одной награды: отмечает только совпавший предмет (пробелы у x не важны)', () => {
    const r = run(chest(), { mode: 'fill', cartId: '43915985', rewards: ['Серебряный камень жребия x 5'] }, CHEST_URL);
    expect(r.error).toBeNull();
    expect(r.data).toMatchObject({ state: 'ready', count: 1 });
    expect(r.data.names).toEqual(['Серебряный камень жребия x5']);
    expect(document.querySelectorAll('input[name="chest_items[]"]:checked')).toHaveLength(1);
  });

  it('выбор одной награды радиокнопками (новая вёрстка сайта): отмечает выбранный предмет', () => {
    const html = editDom(chest(), doc => {
      doc.querySelectorAll('input[name="chest_items[]"]').forEach(b => b.setAttribute('type', 'radio'));
    });
    const r = run(html, { mode: 'fill', cartId: '43915985', rewards: ['Серебряный камень жребия x 5'] }, CHEST_URL);
    expect(r.error).toBeNull();
    expect(r.data).toMatchObject({ state: 'ready', count: 1 });
    expect(r.data.names).toEqual(['Серебряный камень жребия x5']);
    expect(document.querySelectorAll('input[name="chest_items[]"]:checked')).toHaveLength(1);
  });

  it('выбранной награды нет в сундуке → reward_not_found, ничего не отмечено', () => {
    const r = run(chest(), { mode: 'fill', cartId: '43915985', rewards: ['Нет такой награды'] }, CHEST_URL);
    expect(r.error).toBe('reward_not_found');
    expect(document.querySelectorAll('input[name="chest_items[]"]:checked')).toHaveLength(0);
  });

  it('нет входа → not_logged_in', () => {
    expect(run(page('<p>Вы не авторизованы</p>'), { mode: 'fill', cartId: '43915985' }, CHEST_URL).error).toBe(
      'not_logged_in'
    );
  });
});

describe('caravan.js: нажатие кнопки (click)', () => {
  const doClick = (cfg, prep = () => {}) => {
    let submits = 0;
    const onSubmit = e => {
      e.preventDefault();
      submits++;
    };
    document.addEventListener('submit', onSubmit, true);
    window.history.replaceState(null, '', CHEST_URL);
    window.__TF_CARAVAN = { mode: 'click', cartId: '43915985', ...cfg };
    const doc = new DOMParser().parseFromString(chest(), 'text/html');
    document.body.innerHTML = doc.body.innerHTML;
    prep();
    window.location.hash = '';
    // runPageScript перезаписывает body, поэтому запускаем скрипт напрямую
    new Function(buildScript('caravan.js'))();
    document.removeEventListener('submit', onSubmit, true);
    const hash = window.location.hash.replace(`#${PREFIX}`, '');
    return { submits, reply: hash ? JSON.parse(decodeURIComponent(hash)) : null };
  };
  const checkAll = () =>
    document.querySelectorAll('input[name="chest_items[]"]').forEach(b => {
      b.checked = true;
    });

  it('все предметы отмечены → форма отправляется один раз, ответа скрипт не пишет', () => {
    const r = doClick({ count: 4 }, checkAll);
    expect(r.submits).toBe(1);
    expect(r.reply).toBeNull();
    expect(window.__TF_CARAVAN_MARK).toBe(true);
  });

  it('отметки изменились (отмечено 3 из 4) → selection_changed, ничего не нажато', () => {
    const r = doClick({ count: 4 }, () => {
      checkAll();
      document.querySelector('input[name="chest_items[]"]').checked = false;
    });
    expect(r.submits).toBe(0);
    expect(r.reply.error).toBe('selection_changed');
    expect(window.__TF_CARAVAN_MARK).toBeUndefined();
  });

  it('при fill было 4 предмета, а теперь отмечено меньше/больше → отказ', () => {
    const r = doClick({ count: 3 }, checkAll);
    expect(r.submits).toBe(0);
    expect(r.reply.error).toBe('selection_changed');
  });

  it('выбрана одна награда: нажимает только если отмечен именно этот предмет', () => {
    const checkOne = () => {
      const boxes = [...document.querySelectorAll('input[name="chest_items[]"]')];
      boxes.find(b => b.value === '75998').checked = true;
    };
    const r = doClick({ count: 1, rewards: ['Серебряный камень жребия x 5'] }, checkOne);
    expect(r.submits).toBe(1);
    expect(r.reply).toBeNull();
    const wrong = doClick({ count: 1, rewards: ['Серебряный камень жребия x 5'] }, checkAll);
    expect(wrong.submits).toBe(0);
    expect(wrong.reply.error).toBe('selection_changed');
  });
});

describe('caravan.js: страница после нажатия (after, только чтение)', () => {
  it('пока стоит метка старой страницы — pending', () => {
    window.__TF_CARAVAN_MARK = true;
    expect(run(chest(), { mode: 'after' }, CHEST_URL).error).toBe('pending');
  });

  it('новая страница описывается заголовком и началом текста', () => {
    const r = run(page('<h1>Передача предметов</h1><p>Готово</p>'), { mode: 'after' }, '/promo_items.php');
    expect(r.error).toBeNull();
    expect(r.data).toMatchObject({ state: 'after', hasForm: false });
    expect(r.data.text).toContain('Готово');
  });
});

describe('caravan.js: служебное', () => {
  it('неизвестный режим → bad_mode', () => {
    expect(run(list(), { mode: 'xyz' }).error).toBe('bad_mode');
  });
});

it.each(['site-promoitems-empty-cart.html', 'site-promoitems-empty.html'])(
  'recognizes the saved empty inventory %s, even without an account element',
  file => {
    const result = run(fixture(file));
    expect(result.error).toBeNull();
    expect(result.data).toMatchObject({ state: 'scan', chests: [], other: 0 });
  }
);
it('an empty heading alone is not evidence of an empty cart', () => {
  const result = run(
    editDom(fixture('site-promoitems-empty-cart.html'), doc => {
      doc.querySelector('#content_body').textContent = 'Сайт временно недоступен';
    })
  );
  expect(result.error).toBe('pending');
});

it('a transfer title without a form or known empty text is not a zero inventory', () => {
  expect(
    run(page('<div id="content_top"><h2>Передача предметов в игру!</h2></div><div id="content_body">Недоступно</div>'))
      .error
  ).toBe('pending');
});
