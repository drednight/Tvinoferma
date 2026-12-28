import { describe, it, expect, beforeEach } from 'vitest';
import {
  fillClassFilter,
  fillPartyFilter,
  fillSkyFilter,
  filterCharacters,
  sortCharactersByMoney,
  sortCharactersBySky,
  NO_SKY,
  SKY_SORT_ASC,
  SKY_SORT_DESC
} from '../js/modules/characters/filters.js';

const ch = (nick, over = {}) => ({ id: nick, nick, class: '', partyIds: [], tags: [], isLoggedIn: false, ...over });
const values = select => [...select.options].map(o => o.value);

describe('фильтр по классам (issue #2)', () => {
  let select;
  beforeEach(() => {
    document.body.innerHTML = '<select id="c"></select>';
    select = document.getElementById('c');
  });

  it('новый класс сразу появляется в списке вариантов', () => {
    const chars = [ch('A', { class: 'Маг' })];
    fillClassFilter(select, chars);
    expect(values(select)).toEqual(['', 'Маг']);
    chars.push(ch('B', { class: 'Воин' }));
    fillClassFilter(select, chars);
    expect(values(select)).toEqual(['', 'Воин', 'Маг']);
  });

  it('выбранный фильтр сохраняется, пока класс ещё есть', () => {
    const chars = [ch('A', { class: 'Маг' }), ch('B', { class: 'Воин' })];
    fillClassFilter(select, chars);
    select.value = 'Маг';
    chars.push(ch('C', { class: 'Лучник' }));
    expect(fillClassFilter(select, chars)).toBe('Маг');
    expect(select.value).toBe('Маг');
  });

  it('если выбранного класса больше нет, фильтр сбрасывается на «Все классы»', () => {
    const chars = [ch('A', { class: 'Маг' }), ch('B', { class: 'Воин' })];
    fillClassFilter(select, chars);
    select.value = 'Воин';
    chars.pop();
    expect(fillClassFilter(select, chars)).toBe('');
    expect(select.value).toBe('');
  });

  it('при добавлении персонажа под активный фильтр он виден сразу, не подходящий не виден', () => {
    const chars = [ch('A', { class: 'Маг' })];
    fillClassFilter(select, chars);
    select.value = 'Маг';
    chars.push(ch('B', { class: 'Маг' }), ch('C', { class: 'Воин' }));
    const cls = fillClassFilter(select, chars);
    expect(filterCharacters(chars, { cls }).map(c => c.nick)).toEqual(['A', 'B']);
  });

  it('экранирует названия в options', () => {
    fillClassFilter(select, [ch('A', { class: 'Маг "X" <b>' })]);
    expect(select.options[1].value).toBe('Маг "X" <b>');
  });

  it('DOM не пересобирается, если список вариантов не менялся', () => {
    const chars = [ch('A', { class: 'Маг' })];
    fillClassFilter(select, chars);
    const firstOption = select.options[1];
    fillClassFilter(select, chars);
    expect(select.options[1]).toBe(firstOption);
  });
});

describe('фильтр по пати', () => {
  it('«Без пати» всегда на месте, новые пати появляются, удалённая сбрасывает фильтр', () => {
    document.body.innerHTML = '<select id="p"></select>';
    const select = document.getElementById('p');
    const parties = [{ id: 'p1', name: 'Основа', order: 1 }];
    fillPartyFilter(select, parties);
    expect(values(select)).toEqual(['', '__none__', 'p1']);
    expect(select.options[2].textContent).toBe('Основа');
    select.value = 'p1';
    parties.push({ id: 'p2', name: 'Крипочки', order: 2 });
    expect(fillPartyFilter(select, parties)).toBe('p1');
    parties.shift();
    expect(fillPartyFilter(select, parties)).toBe('');
    expect(values(select)).toEqual(['', '__none__', 'p2']);
  });
});

describe('filterCharacters', () => {
  const chars = [
    ch('Alpha', { class: 'Маг', partyIds: ['P1'], tags: ['фарм'], isLoggedIn: true }),
    ch('Beta', { class: 'Воин', partyIds: [], tags: [] }),
    ch('Gamma', { class: 'Маг', partyIds: ['P2', 'P1'], tags: ['Фарм'] })
  ];
  const nicks = f => filterCharacters(chars, f).map(c => c.nick);
  it('без фильтров — все', () => expect(nicks({})).toEqual(['Alpha', 'Beta', 'Gamma']));
  it('класс', () => expect(nicks({ cls: 'Маг' })).toEqual(['Alpha', 'Gamma']));
  it('пати: персонаж входит в выбранную пати; «Без пати»', () => {
    expect(nicks({ party: 'P2' })).toEqual(['Gamma']);
    expect(nicks({ party: 'P1' })).toEqual(['Alpha', 'Gamma']); // Gamma состоит в двух пати
    expect(nicks({ party: '__none__' })).toEqual(['Beta']);
  });
  it('тег без учёта регистра и «Без тегов»', () => {
    expect(nicks({ tag: 'фарм' })).toEqual(['Alpha', 'Gamma']);
    expect(nicks({ tag: '__none__' })).toEqual(['Beta']);
  });
  it('статус входа', () => {
    expect(nicks({ auth: 'online' })).toEqual(['Alpha']);
    expect(nicks({ auth: 'offline' })).toEqual(['Beta', 'Gamma']);
  });
  it('поиск по нику и #тегу', () => {
    expect(nicks({ search: 'bet' })).toEqual(['Beta']);
    expect(nicks({ search: '#фарм' })).toEqual(['Alpha', 'Gamma']);
  });
  it('комбинация фильтров', () => expect(nicks({ cls: 'Маг', party: 'P2' })).toEqual(['Gamma']));
});

describe('фильтр и сортировка по уровню неба', () => {
  const chars = [
    ch('A', { sky: { name: 'Тайное небо', level: 1 } }),
    ch('B', { sky: { name: 'Небо ясности', level: 5 } }),
    ch('C', { sky: { name: 'Небо предела', level: 10 } }),
    ch('E', { sky: { name: 'Небо Величия', level: 1 } }),
    ch('D', { sky: { name: null, level: null } })
  ];
  const nicks = sky => filterCharacters(chars, { sky }).map(c => c.nick);
  const sorted = mode => sortCharactersBySky(chars, mode).map(c => c.nick);

  it('в одном списке есть «Все», сортировки и пороги «небо и выше»', () => {
    document.body.innerHTML = '<select id="sky"></select>';
    const select = document.getElementById('sky');
    expect(fillSkyFilter(select)).toBe('');
    const options = [...select.options];
    expect(options.map(o => o.value)).toEqual([
      '',
      SKY_SORT_DESC,
      SKY_SORT_ASC,
      'min:91',
      'min:81',
      'min:71',
      'min:61',
      'min:51',
      'min:41',
      'min:31',
      'min:21',
      'min:11',
      'min:1',
      NO_SKY
    ]);
    expect(options.find(o => o.value === 'min:91').textContent).toContain('Выше Неба Величия');
    expect(options.find(o => o.value === 'min:81').textContent).toContain('Небо Величия и выше');
  });

  it('сортирует от самого большого уровня неба к маленькому и обратно', () => {
    expect(sorted(SKY_SORT_DESC)).toEqual(['C', 'E', 'B', 'A', 'D']);
    expect(sorted(SKY_SORT_ASC)).toEqual(['A', 'B', 'E', 'C', 'D']);
    expect(sorted('')).toEqual(['A', 'B', 'C', 'E', 'D']);
  });

  it('фильтрует по порогу: например, выше Неба Величия или от Неба Величия и выше', () => {
    expect(nicks('min:91')).toEqual(['C']);
    expect(nicks('min:81')).toEqual(['C', 'E']);
    expect(nicks('min:41')).toEqual(['B', 'C', 'E']);
    expect(nicks(NO_SKY)).toEqual(['D']);
    expect(nicks('')).toEqual(['A', 'B', 'C', 'E', 'D']);
  });
});

describe('сортировка по золоту и серебру', () => {
  const moneyChars = [
    { id: 'a', nick: 'Альфа', gameGold: 100, gameSilver: 50 },
    { id: 'b', nick: 'Бета', gameGold: 900, gameSilver: 10 },
    { id: 'c', nick: 'Гамма', gameGold: 100, gameSilver: 700 }
  ];
  const ids = mode => sortCharactersByMoney(moneyChars, mode).map(c => c.id);

  it('пустой режим «Все» оставляет всех в прежнем порядке', () => {
    expect(ids('')).toEqual(['a', 'b', 'c']);
    expect(ids('unknown')).toEqual(['a', 'b', 'c']);
  });

  it('золото: от большего к меньшему и от меньшего к большему, при равенстве — по нику', () => {
    expect(ids('gold-desc')).toEqual(['b', 'a', 'c']);
    expect(ids('gold-asc')).toEqual(['a', 'c', 'b']);
  });

  it('серебро: от большего к меньшему и от меньшего к большему', () => {
    expect(ids('silver-desc')).toEqual(['c', 'a', 'b']);
    expect(ids('silver-asc')).toEqual(['b', 'a', 'c']);
  });

  it('пустые значения считаются нулём и исходный массив не меняется', () => {
    const chars = [
      { id: 'x', nick: 'Х' },
      { id: 'y', nick: 'Я', gameGold: 5 }
    ];
    expect(sortCharactersByMoney(chars, 'gold-desc').map(c => c.id)).toEqual(['y', 'x']);
    expect(chars.map(c => c.id)).toEqual(['x', 'y']);
  });
});
