// Диагностика Rust не должна печатать данные персонажей и хранилища в релизе.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const files = [
  'src-tauri/src/auth.rs',
  'src-tauri/src/balance.rs',
  'src-tauri/src/cookie_bank.rs',
  'src-tauri/src/marathons.rs',
  'src-tauri/src/notify.rs',
  'src-tauri/src/parsers.rs',
  'src-tauri/src/pool.rs',
  'src-tauri/src/shortcut.rs',
  'src-tauri/src/windows.rs'
];

describe('логирование Rust в релизной сборке', () => {
  it('не печатает диагностику напрямую в консоль', () => {
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(/(?<![a-z_])(?:e?println)!/);
    }
  });

  it('диагностика выводится только через отладочные макросы', () => {
    const lib = readFileSync('src-tauri/src/lib.rs', 'utf8');
    expect(lib).toMatch(/macro_rules! debug_println/);
    expect(lib).toMatch(/macro_rules! debug_eprintln/);
    expect(lib).toMatch(/cfg\(debug_assertions\)/);
    expect(readFileSync('src-tauri/src/balance.rs', 'utf8')).toMatch(/debug_println!\(/);
    expect(readFileSync('src-tauri/src/auth.rs', 'utf8')).toMatch(/debug_println!\(/);
    expect(readFileSync('src-tauri/src/windows.rs', 'utf8')).toMatch(/debug_eprintln!\(/);
  });
});
