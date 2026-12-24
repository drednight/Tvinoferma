// Языковые файлы игрового клиента (русская локализация) лежат в приложении.
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, statSync } from 'node:fs';

const RU = 'public/game/ru';

const FILES = [
  'configs.pck',
  'elements.data',
  'fonts.pck',
  'gshop.data',
  'gshop1.data',
  'gshop2.data',
  'gshop3.data',
  'gshop4.data',
  'interfaces.pck',
  'tasks.data'
];

function filesIn(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesIn(path));
    else out.push(path);
  }
  return out;
}

describe('Языковые файлы игры', () => {
  it('русская локализация лежит в public/game/ru', () => {
    for (const name of FILES) {
      const path = `${RU}/${name}`;
      expect(existsSync(path), path).toBe(true);
      expect(statSync(path).size, path).toBeGreaterThan(0);
    }
    expect(statSync(`${RU}/elements.data`).size).toBeGreaterThan(5_000_000);
    expect(statSync(`${RU}/tasks.data`).size).toBeGreaterThan(5_000_000);
    expect(statSync(`${RU}/configs.pck`).size).toBeGreaterThan(5_000_000);
  });

  it('карты локализации и precinct.clt на месте', () => {
    expect(existsSync(`${RU}/maps/world/precinct.clt`)).toBe(true);
    expect(filesIn(`${RU}/maps`).filter(path => path.endsWith('.clt')).length).toBeGreaterThan(100);
  });
});
