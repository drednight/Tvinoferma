import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  STATS_HISTORY_LIMIT,
  rememberStatsBefore,
  previousStat,
  statChange,
  statChangeAt,
  statsComparison,
  statsSnapshot,
  statsDiff,
  statsChangeLog,
  statsHistory,
  meaningfulStatsChange,
  hasStatsSnapshotOnDay
} from '../js/modules/characters/statsHistory.js';
import { normalizeState } from '../js/core/state.js';

// История характеристик: снимок «до изменения» + разница, которую видно в профиле и в форме
const stats = (over = {}) => ({ hp: 100, mp: 50, strength: 10, ...over });
const charWith = (current, history = []) => ({ stats: current, statsHistory: history });

describe('история характеристик', () => {
  it('запоминает значения, которые были до изменения', () => {
    const char = charWith(stats({ hp: 120 }), []);
    rememberStatsBefore(char, stats({ hp: 100 }), '2026-10-01T10:00:00Z');
    expect(char.statsHistory).toHaveLength(1);
    expect(char.statsHistory[0].at).toBe('2026-10-01T10:00:00Z');
    expect(char.statsHistory[0].stats.hp).toBe(100);
    expect(char.statsHistory[0].stats.mp).toBe(50);
  });

  it('если ничего не поменялось — снимка нет (иначе история забивалась бы пустыми записями)', () => {
    const char = charWith(stats());
    rememberStatsBefore(char, stats());
    expect(statsHistory(char)).toEqual([]);
  });

  it('снимков не больше лимита, новые сверху', () => {
    const char = charWith(stats({ hp: 100 + STATS_HISTORY_LIMIT }), []);
    const day = n => `2026-10-${String(n).padStart(2, '0')}T10:00:00Z`;
    for (let i = 1; i <= STATS_HISTORY_LIMIT + 5; i++) {
      rememberStatsBefore(char, stats({ hp: i }), day(i));
    }
    expect(char.statsHistory).toHaveLength(STATS_HISTORY_LIMIT);
    // новейший снимок — самый свежий, он в начале
    expect(char.statsHistory[0].at).toBe(day(STATS_HISTORY_LIMIT + 5));
  });

  it('разница считается от ближайшего снимка, где значение отличается', () => {
    // Меняли два раза: 100 → 80 → 95. Для «сейчас» прошлым было 80, а не 100
    const char = charWith(stats({ hp: 95 }), [
      { at: '2026-10-02T10:00:00Z', stats: stats({ hp: 80 }) },
      { at: '2026-10-01T10:00:00Z', stats: stats({ hp: 100 }) }
    ]);
    expect(statChange(char, 'hp')).toMatchObject({ current: 95, previous: 80, delta: 15 });
    // Неизменённая характеристика разницы не показывает
    expect(statChange(char, 'mp')).toBeNull();
    expect(previousStat(char, 'strength')).toBeNull();
  });

  it('уменьшение значения даёт отрицательную разницу', () => {
    const char = charWith(stats({ hp: 70 }), [{ at: '2026-10-01T10:00:00Z', stats: stats({ hp: 100 }) }]);
    expect(statChange(char, 'hp').delta).toBe(-30);
  });

  it('истории нет — показывать нечего', () => {
    expect(statChange(charWith(stats()), 'hp')).toBeNull();
    expect(statsHistory(charWith(stats()))).toEqual([]);
    // Мусор в state.json не ломает чтение
    expect(statsHistory(charWith(stats(), ['строка', null, { stats: stats({ hp: 1 }) }])).length).toBe(1);
  });

  it('дневной снимок Warden: незначительные колебания не считаются заметным изменением', () => {
    expect(meaningfulStatsChange({ hp: 100000 }, { hp: 100000 })).toBe(false);
    expect(meaningfulStatsChange({ hp: 100000 }, { hp: 100001 })).toBe(false);
    expect(meaningfulStatsChange({ hp: 100000 }, { hp: 102000 })).toBe(false);
    expect(meaningfulStatsChange({ hp: 100000 }, { hp: 103000 })).toBe(true);
    expect(meaningfulStatsChange({ critChance: 79 }, { critChance: 80 })).toBe(false);
    expect(meaningfulStatsChange({ pa: 554, pz: 413 }, { pa: 700, pz: 413 })).toBe(true);
    expect(hasStatsSnapshotOnDay(charWith(stats()), '2026-10-01')).toBe(false);
    // 22:30 UTC — это уже следующие московские сутки (UTC+3).
    expect(
      hasStatsSnapshotOnDay(charWith(stats(), [{ at: '2026-10-01T22:30:00Z', stats: stats() }]), '2026-10-02')
    ).toBe(true);
    expect(
      hasStatsSnapshotOnDay(charWith(stats(), [{ at: '2026-10-01T22:30:00Z', stats: stats() }]), '2026-10-01')
    ).toBe(false);
  });

  it('список изменений собирается по датам: что и на сколько', () => {
    // Два изменения подряд: сначала просели 20 здоровья и выросла сила на 2, потом вернулось 15 здоровья
    const char = charWith(stats({ hp: 95, strength: 12 }), [
      { at: '2026-10-02T10:00:00Z', stats: stats({ hp: 80, strength: 12 }) },
      { at: '2026-10-01T10:00:00Z', stats: stats({ hp: 100, strength: 10 }) }
    ]);
    const log = statsChangeLog(char);
    expect(log[0].at).toBe('2026-10-02T10:00:00Z');
    expect(log[0].changes).toEqual([{ key: 'hp', from: 80, to: 95, delta: 15 }]);
    // Второй снимок: от 100 до 80 = −20 по здоровью, сила выросла на 2
    expect(log[1].changes).toEqual([
      { key: 'hp', from: 100, to: 80, delta: -20 },
      { key: 'strength', from: 10, to: 12, delta: 2 }
    ]);
    expect(statsDiff({ a: 1 }, { a: 1 })).toEqual([]);
    // Характеристика, которой нет в одном из наборов, не считается изменившейся
    expect(statsDiff({ a: 1 }, { b: 2 })).toEqual([]);
  });

  it('сравнение с выбранным снимком: разница с любой датой, а не только с ближайшей', () => {
    const char = charWith(stats({ hp: 150, mp: 50, strength: 20 }), [
      { at: '2026-10-03T10:00:00Z', stats: stats({ hp: 120, mp: 50, strength: 20 }) },
      { at: '2026-10-01T10:00:00Z', stats: stats({ hp: 100, mp: 40, strength: 10 }) }
    ]);
    expect(statsSnapshot(char, 0).at).toBe('2026-10-03T10:00:00Z');
    expect(statsSnapshot(char, 5)).toBeNull();
    expect(statChangeAt(char, 'hp', 1)).toMatchObject({
      current: 150,
      previous: 100,
      delta: 50,
      at: '2026-10-01T10:00:00Z'
    });
    expect(statChangeAt(char, 'mp', 0)).toMatchObject({ previous: 50, delta: 0 });
    expect(statChangeAt(char, 'hp', 9)).toBeNull();
    expect(statsComparison(char, 1)).toEqual({
      at: '2026-10-01T10:00:00Z',
      changes: [
        { key: 'hp', from: 100, to: 150, delta: 50 },
        { key: 'mp', from: 40, to: 50, delta: 10 },
        { key: 'strength', from: 10, to: 20, delta: 10 }
      ]
    });
    expect(statsComparison(char, 99)).toBeNull();
  });

  it('день обновления характеристик Warden хранится локально и не ломается от мусора', () => {
    const s = normalizeState({
      characters: [
        { id: 'c1', wardenStatsDay: '2026-10-03' },
        { id: 'c2', wardenStatsDay: 'мусор' }
      ]
    });
    expect(s.characters[0].wardenStatsDay).toBe('2026-10-03');
    expect(s.characters[1].wardenStatsDay).toBeNull();
  });

  it('история переживает перезапуск: нормализация настроек её сохраняет', () => {
    const s = normalizeState({
      characters: [],
      settings: {},
      archivedCharacters: [
        {
          id: 'c1',
          nick: 'Герой',
          stats: stats({ hp: 95 }),
          statsHistory: [{ at: '2026-10-02T10:00:00Z', stats: stats({ hp: 80 }) }, 'мусор']
        }
      ]
    });
    expect(s.archivedCharacters[0].statsHistory).toHaveLength(1);
    expect(s.archivedCharacters[0].statsHistory[0].stats.hp).toBe(80);
    // Приведённые к числам: в state.json могли прийти строками
    expect(
      normalizeState({
        characters: [],
        archivedCharacters: [{ id: 'c2', statsHistory: [{ at: null, stats: { hp: '95' } }] }]
      }).archivedCharacters[0].statsHistory[0].stats.hp
    ).toBe(95);
    // Старые файлы без истории остаются рабочими
    expect(
      normalizeState({ characters: [], archivedCharacters: [{ id: 'c3', stats: stats() }] }).archivedCharacters[0]
        .statsHistory
    ).toEqual([]);
  });
});

describe('разница в профиле и в форме', () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = '<div id="modal-root"></div>';
  });

  it('в профиле рядом со значением показывается разница: вверх зелёная, вниз красная', async () => {
    vi.doMock('../js/core/storage.js', () => ({ persist: vi.fn(async () => {}) }));
    const { openCharacterProfile } = await import('../js/modules/characters/profileView.js');
    openCharacterProfile({
      id: 'c1',
      nick: 'Ник',
      class: 'Маг',
      level: 10,
      stats: { hp: 120, mp: 40, strength: 10 },
      statsHistory: [{ at: new Date().toISOString(), stats: { hp: 100, mp: 50, strength: 10 } }]
    });
    await new Promise(r => setTimeout(r, 150));

    const row = [...document.querySelectorAll('.pf-stat')].find(r => r.textContent.includes('Здоровье'));
    expect(row.querySelector('.pf-stat-value').textContent).toBe('120');
    const up = row.querySelector('.pf-stat-delta');
    expect(up.textContent).toBe('+20');
    expect(up.classList.contains('is-up')).toBe(true);
    expect(row.getAttribute('title')).toContain('Прошлое значение: 100');

    // Упавшее значение — красным вниз
    const down = [...document.querySelectorAll('.pf-stat')]
      .find(r => r.textContent.includes('Маг. энергия'))
      .querySelector('.pf-stat-delta');
    expect(down.textContent).toBe('−10');
    expect(down.classList.contains('is-down')).toBe(true);

    // Неизменённая характеристика разницы не показывает
    const same = [...document.querySelectorAll('.pf-stat')].find(r => r.textContent.includes('Сила'));
    expect(same.querySelector('.pf-stat-delta')).toBeNull();

    // Панель последних изменений перечисляет, что и на сколько поменялось
    const log = document.querySelector('.pf-changes');
    expect(log.textContent).toContain('Здоровье');
    expect(log.textContent).toContain('+20');
    expect(log.textContent).toContain('−10');
  });

  it('в профиле можно выбрать дату сравнения: таблица и плитки показывают разницу с ней', async () => {
    vi.doMock('../js/core/storage.js', () => ({ persist: vi.fn(async () => {}) }));
    const { openCharacterProfile } = await import('../js/modules/characters/profileView.js');
    openCharacterProfile({
      id: 'c1',
      nick: 'Ник',
      class: 'Маг',
      stats: { hp: 150, mp: 50, strength: 20 },
      statsHistory: [
        { at: new Date().toISOString(), stats: { hp: 120, mp: 50, strength: 20 } },
        { at: '2026-09-01T10:00:00Z', stats: { hp: 100, mp: 50, strength: 20 } }
      ]
    });
    await new Promise(r => setTimeout(r, 150));

    const select = document.getElementById('pf-compare-snapshot');
    expect(select.options).toHaveLength(2);
    // По умолчанию выбран свежий снимок
    expect(document.getElementById('pf-compare-result').textContent).toContain('+30');

    select.value = '1';
    select.dispatchEvent(new Event('change'));
    const result = document.getElementById('pf-compare-result');
    expect(result.textContent).toContain('+50');
    const compareRow = [...result.querySelectorAll('tbody tr')].find(r => r.textContent.includes('Здоровье'));
    expect(compareRow.textContent).toContain('100');
    expect(compareRow.textContent).toContain('150');
    expect(compareRow.querySelector('.is-up')).not.toBeNull();

    // Разница на плитках тоже пересчитывается под выбранную дату
    const hpRow = [...document.querySelectorAll('.pf-stat')].find(r => r.textContent.includes('Здоровье'));
    expect(hpRow.querySelector('.pf-stat-delta').textContent).toBe('+50');
    // Неизменившаяся сила не попадает в таблицу и не показывает разницу
    expect([...result.querySelectorAll('tbody tr')].some(r => r.textContent.includes('Сила'))).toBe(false);
    const strRow = [...document.querySelectorAll('.pf-stat')].find(r => r.textContent.includes('Сила'));
    expect(strRow.querySelector('.pf-stat-delta')).toBeNull();
  });

  it('без истории показывается пояснение, а не пустая панель', async () => {
    const { openCharacterProfile } = await import('../js/modules/characters/profileView.js');
    openCharacterProfile({ id: 'c1', nick: 'Ник', stats: { hp: 10 } });
    await new Promise(r => setTimeout(r, 150));
    expect(document.querySelector('.pf-changes').textContent).toContain('Изменений пока не было');
    expect(document.querySelector('.pf-stat-delta')).toBeNull();
  });

  it('в форме под полем — прошлое значение, а разница пересчитывается при вводе', async () => {
    vi.doMock('../js/core/storage.js', () => ({ persist: vi.fn(async () => {}) }));
    const { openCharacterForm } = await import('../js/modules/characters/formEditor.js');
    openCharacterForm({
      id: 'c1',
      nick: 'Ник',
      contacts: {},
      stats: { hp: 120 },
      statsHistory: [{ at: '2026-10-02T10:00:00Z', stats: { hp: 100 } }]
    });
    const hint = document.querySelector('.cf-prev[data-prev="hp"]');
    expect(hint).not.toBeNull();
    expect(hint.textContent).toContain('было 100');
    await new Promise(r => setTimeout(r, 20)); // разница считается при показе формы
    const input = document.querySelector('input[name="stat-hp"]');
    const delta = hint.querySelector('.cf-prev-delta');
    expect(delta.textContent).toBe('+20');
    expect(delta.classList.contains('is-up')).toBe(true);

    // Пользователь правит поле — разница меняется вместе со значением
    input.value = '90';
    input.dispatchEvent(new Event('input'));
    expect(delta.textContent).toBe('−10');
    expect(delta.classList.contains('is-down')).toBe(true);

    input.value = '100';
    input.dispatchEvent(new Event('input'));
    expect(delta.textContent).toBe(''); // вернулись к прошлому значению — разницы нет
  });
});
