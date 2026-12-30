// Клик по нику в игровом окне группы: выбор строки под курсором и сопоставление с окнами.
// Позиции строк не запоминаются, поэтому перестановка участников должна находить новый ник.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  buildNickCandidates,
  normalizeNickText,
  pickClickLine,
  resolveTeamNickClick
} from '../js/modules/launcher/teamNickMatch.js';
import { DEFAULT_SETTINGS } from '../js/core/constants.js';
import { normalizeState } from '../js/core/state.js';

const line = (text, y, x = 0.2, w = 0.25, h = 0.1) => ({ text, x, y, w, h });
const result = (lines, clickX = 0.3, clickY = 0.3) => ({ lines, clickX, clickY });

describe('нормализация ника для OCR', () => {
  it('убирает знаки и пробелы, приводит регистр и двойники алфавитов', () => {
    expect(normalizeNickText('#Ohayo')).toBe('ohayo');
    expect(normalizeNickText('Ракета')).toBe('paketa');
    expect(normalizeNickText('Paкema')).toBe('pakema');
    expect(normalizeNickText('★ Nick_01')).toBe('nick01');
  });
});

describe('кандидаты окон из запущенных окон и Warden', () => {
  it('на один PID добавляет ник карточки, заголовка и реальный ник Warden', () => {
    const rows = [
      { pid: 101, charId: 'a', nick: 'СтараяПодпись', known: true },
      { pid: 102, charId: null, nick: '', known: false }
    ];
    const chars = [{ id: 'a', nick: 'Аа' }];
    const warden = {
      byChar: new Map([['a', 'РеальныйНик']]),
      byPid: new Map([
        ['101', 'РеальныйНик'],
        ['102', 'ЧужойНик']
      ])
    };
    const candidates = buildNickCandidates(rows, chars, warden);
    const pidsOf = nick => [...new Set(candidates.filter(c => c.nick === nick).map(c => c.pid))];
    expect(pidsOf('Аа')).toEqual([101]);
    expect(pidsOf('СтараяПодпись')).toEqual([101]);
    expect(pidsOf('РеальныйНик')).toEqual([101]);
    // Окно без карточки всё равно можно найти по реальному нику из Warden
    expect(pidsOf('ЧужойНик')).toEqual([102]);
  });
});

describe('выбор строки под курсором', () => {
  it('находит строку, в которой был клик, и игнорирует остальные', () => {
    const lines = [line('Первый', 0.1), line('Второй', 0.5)];
    expect(pickClickLine(lines, 0.3, 0.14)?.text).toBe('Первый');
    expect(pickClickLine(lines, 0.3, 0.54)?.text).toBe('Второй');
    expect(pickClickLine(lines, 0.9, 0.9)).toBeNull();
  });
});

describe('сопоставление клика с окном персонажа', () => {
  const candidates = [
    { pid: 101, charId: 'a', nick: 'Первый', key: normalizeNickText('Первый') },
    { pid: 102, charId: 'b', nick: 'Второй', key: normalizeNickText('Второй') }
  ];

  it('клик по строке находит её владельца, а после перестановки строк — нового', () => {
    const before = result([line('Первый', 0.1), line('Второй', 0.5)], 0.3, 0.54);
    expect(resolveTeamNickClick(before, candidates)?.pid).toBe(102);

    // Те же координаты, но участники поменялись местами в окне группы
    const after = result([line('Второй', 0.1), line('Первый', 0.5)], 0.3, 0.54);
    expect(resolveTeamNickClick(after, candidates)?.pid).toBe(101);
  });

  it('понимает реальный ник Warden для того же PID и не путает с подписью окна', () => {
    const rows = [{ pid: 101, charId: 'a', nick: 'Старая', known: true }];
    const warden = { byChar: new Map([['a', 'НовыйНик']]), byPid: new Map([['101', 'НовыйНик']]) };
    const list = buildNickCandidates(rows, [{ id: 'a', nick: 'Карточка' }], warden);
    const match = resolveTeamNickClick(result([line('НовыйНик', 0.1)]), list);
    expect(match?.pid).toBe(101);
    expect(match?.nick).toBe('НовыйНик');
  });

  it('переносит небольшие ошибки OCR и значки/уровень рядом с ником', () => {
    const raket = [{ pid: 7, nick: 'Ракета', key: normalizeNickText('Ракета') }];
    expect(resolveTeamNickClick(result([line('Paкema', 0.1)]), raket)?.pid).toBe(7);
    const nick = [{ pid: 8, nick: 'Nick', key: normalizeNickText('Nick') }];
    expect(resolveTeamNickClick(result([line('★ Nick', 0.1)]), nick)?.pid).toBe(8);
    expect(resolveTeamNickClick(result([line('Nick 100', 0.1)]), nick)?.pid).toBe(8);
    expect(resolveTeamNickClick(result([line('Nick100', 0.1)]), nick)?.pid).toBe(8);
  });

  it('длинная строка чата с ником не переключает окно', () => {
    const nick = [{ pid: 8, nick: 'Nick', key: normalizeNickText('Nick') }];
    expect(resolveTeamNickClick(result([line('Nick привет всем', 0.1)]), nick)).toBeNull();
  });

  it('одинаковый ник у двух окон не переключает ни на одно', () => {
    const dup = [
      { pid: 1, nick: 'Nick', key: 'nick' },
      { pid: 2, nick: 'Nick', key: 'nick' }
    ];
    expect(resolveTeamNickClick(result([line('Nick', 0.1)]), dup)).toBeNull();
  });

  it('клик мимо текста ничего не находит', () => {
    expect(resolveTeamNickClick(result([line('Первый', 0.1)], 0.9, 0.9), candidates)).toBeNull();
  });
});

describe('настройка переключения', () => {
  it('выключена по умолчанию и включается только явным true', () => {
    expect(DEFAULT_SETTINGS.launcher.switchOnTeamNickClick).toBe(false);
    expect(normalizeState({}).settings.launcher.switchOnTeamNickClick).toBe(false);
    expect(
      normalizeState({ settings: { launcher: { switchOnTeamNickClick: true } } }).settings.launcher
        .switchOnTeamNickClick
    ).toBe(true);
  });

  it('спрятана из настроек повтора и не регистрируется в горячих клавишах', () => {
    expect(readFileSync('js/modules/launcher/teamNickClick.js', 'utf8')).toMatch(/const FEATURE_ENABLED = false/);
    expect(readFileSync('js/modules/gameMacros/panel.js', 'utf8')).not.toMatch(/data-repeat-team-panel/);
    expect(readFileSync('js/modules/gameMacros/runtime.js', 'utf8')).not.toMatch(/party-panel-hotkey/);
    expect(readFileSync('docs/FEATURES-STATUS.md', 'utf8')).toContain('Настройки повтора ввода');
  });
});
