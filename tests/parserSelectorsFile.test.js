// Обновляемый файл селекторов в корне репозитория: тот же формат, что встроенный.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const remote = JSON.parse(readFileSync('parser-selectors.json', 'utf8'));
const embedded = JSON.parse(readFileSync('src-tauri/src/scripts/selectors.json', 'utf8'));

describe('parser-selectors.json', () => {
  it('имеет версию и три раздела', () => {
    expect(Number.isInteger(remote.version)).toBe(true);
    for (const key of ['selectors', 'texts', 'regex']) expect(typeof remote[key]).toBe('object');
  });

  it('не расходится со встроенной версией по набору ключей', () => {
    for (const key of ['selectors', 'texts', 'regex']) {
      expect(Object.keys(remote[key]).sort()).toEqual(Object.keys(embedded[key]).sort());
    }
  });

  it('все значения — строки или массивы строк', () => {
    for (const section of ['selectors', 'texts', 'regex']) {
      for (const value of Object.values(remote[section])) {
        if (Array.isArray(value)) expect(value.every(item => typeof item === 'string')).toBe(true);
        else expect(typeof value).toBe('string');
      }
    }
  });
});
