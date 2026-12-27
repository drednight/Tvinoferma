import { describe, it, expect } from 'vitest';
import {
  createLayoutPreset,
  normalizeLayoutPreset,
  normalizeLayoutPresets,
  presetChanges,
  characterLayoutIds
} from '../js/modules/launcher/layoutPresetModel.js';
import { normalizeCharacter } from '../js/core/state/character.js';

describe('Пресеты раскладки: модель', () => {
  it('снимок из entries и изменения для layout_write', () => {
    const p = createLayoutPreset(
      '  Основной   PvP ',
      [
        { name: 'Win_Chat', x: 0, y: 68.285713 },
        { name: 'Win_Chat', x: 99, y: 99 },
        { name: 'Win_Main', x: 87.734375, y: 96.428574 }
      ],
      'C:\\Layout\\1.ini'
    );
    expect(p.name).toBe('Основной PvP');
    expect(p.entries).toEqual([
      ['Win_Chat', 0, 68.285713],
      ['Win_Main', 87.734375, 96.428574]
    ]);
    expect(presetChanges(p)).toEqual([
      { name: 'Win_Chat', x: 0, y: 68.285713 },
      { name: 'Win_Main', x: 87.734375, y: 96.428574 }
    ]);
  });

  it('нормализация отбрасывает мусор, дубли id и ограничивает список', () => {
    expect(normalizeLayoutPreset(null)).toBeNull();
    expect(normalizeLayoutPreset({ name: '', entries: [['A', 1, 2]] })).toBeNull();
    const bad = normalizeLayoutPreset({
      id: 'bad id!',
      name: 'X',
      entries: [
        ['A', 1, NaN],
        ['B', 2, 3]
      ]
    });
    expect(bad.id).toMatch(/^p-/);
    expect(bad.entries).toEqual([['B', 2, 3]]);
    const list = normalizeLayoutPresets([
      { id: 'p1', name: 'One', entries: [['A', 1, 2]] },
      { id: 'p1', name: 'Two', entries: [['B', 3, 4]] },
      'noise'
    ]);
    expect(list).toHaveLength(2);
    expect(new Set(list.map(x => x.id)).size).toBe(2);
  });

  it('ID персонажей для заранее созданных layout: только числовые и без дублей', () => {
    const { ids, skipped } = characterLayoutIds([
      { nick: 'A', gameCharacterId: 2069946672 },
      { nick: 'A2', gameCharacterId: '2069946672' },
      { nick: 'B', gameCharacterId: '1194512' },
      { nick: 'C', gameCharacterId: '' },
      { nick: 'D', gameCharacterId: 'abc' }
    ]);
    expect(ids).toEqual(['2069946672', '1194512']);
    expect(skipped).toEqual(['C', 'D']);
    // Поле сохраняется при нормализации карточки персонажа
    expect(normalizeCharacter({ nick: 'X', gameCharacterId: 2069946672 }).gameCharacterId).toBe(2069946672);
    expect(normalizeCharacter({ nick: 'Y' }).gameCharacterId).toBeNull();
  });
});
