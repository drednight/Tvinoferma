// Шрифты из игрового клиента в приложении: файлы на месте, подключены и используются
// для ников и текста Warden.
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';

const base = readFileSync('css/core/base.css', 'utf8');
const warden = readFileSync('css/modules/warden.css', 'utf8');

describe('Шрифты из игры', () => {
  it('файлы шрифтов лежат в public/fonts и подключены через @font-face', () => {
    for (const name of ['fzl2jw.ttf', 'fzlbjw.ttf', 'fzxh1jw.ttf']) {
      const path = `public/fonts/${name}`;
      expect(existsSync(path), path).toBe(true);
      expect(statSync(path).size).toBeGreaterThan(1_000_000);
    }
    expect(base).toMatch(/@font-face/);
    expect(base).toMatch(/font-family:\s*'PW Game'/);
    expect(base).toMatch(/url\('\/fonts\/fzl2jw\.ttf'\)\s*format\('truetype'\)/);
    expect(base).toMatch(/url\('\/fonts\/fzxh1jw\.ttf'\)\s*format\('truetype'\)/);
    expect(base).toMatch(/url\('\/fonts\/fzlbjw\.ttf'\)\s*format\('truetype'\)/);
  });

  it('игровой шрифт используется для ников и страницы Warden', () => {
    expect(base).toMatch(/font-family:[^;]*'PW Game'/);
    expect(base).toMatch(/\.char-nick,\s*\.pf-nick\s*\{[^}]*'PW Game'/);
    expect(warden).toMatch(/\.warden-page\s*\{[^}]*font-family:\s*'PW Game'/);
  });
});
