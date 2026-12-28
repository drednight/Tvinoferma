import { describe, it, expect } from 'vitest';
import {
  layoutPartyPoint,
  layoutHasRole,
  layoutFileFor,
  PARTY_LAYOUT_CONTROLS
} from '../js/modules/gameMacros/partyLayout.js';

const layout = {
  entries: [
    { name: 'Win_Main', x: 87.734375, y: 96.428574 },
    { name: 'Win_Main2', x: 89.257813, y: 93.285713 },
    { name: 'Win_ArrangeTeam', x: 80.742188, y: 51.142857 },
    { name: 'Tmpl_Msgbox', x: 44.140625, y: 46.357143 }
  ]
};
const geometry = { width: 2560, height: 1400, dpi: 96 };

describe('точки сборки пати из раскладки игры', () => {
  it('считает координаты всех ролей по процентам Layout и смещениям из XML', () => {
    expect(layoutPartyPoint('social', layout, geometry)).toMatchObject({
      x: 2425,
      y: 1372,
      width: 2560,
      height: 1400,
      dpi: 96
    });
    expect(layoutPartyPoint('party', layout, geometry)).toMatchObject({
      x: 2381,
      y: 1327,
      width: 2560,
      height: 1400,
      dpi: 96
    });
    expect(layoutPartyPoint('nick', layout, geometry)).toMatchObject({ x: 2256, y: 1252 });
    expect(layoutPartyPoint('invite', layout, geometry)).toMatchObject({ x: 2130, y: 1251 });
    expect(layoutPartyPoint('accept', layout, geometry)).toMatchObject({ x: 1280, y: 726 });
    expect(layoutHasRole(layout, 'invite')).toBe(true);
    expect(layoutHasRole(layout, 'social')).toBe(true);
    expect(layoutHasRole(layout, 'notify')).toBe(false);
    expect(PARTY_LAYOUT_CONTROLS.social.window).toBe('Win_Main');
    expect(PARTY_LAYOUT_CONTROLS.accept.window).toBe('Tmpl_Msgbox');
  });

  it('возвращает null, если окна нет в раскладке или координаты вне экрана', () => {
    expect(layoutPartyPoint('nick', { entries: [] }, geometry)).toBeNull();
    expect(layoutPartyPoint('nick', layout, { width: 0, height: 0, dpi: 96 })).toBeNull();
    expect(layoutPartyPoint('notify', layout, geometry)).toBeNull();
    const out = { entries: [{ name: 'Win_ArrangeTeam', x: 99.9, y: 99.9 }] };
    expect(layoutPartyPoint('nick', out, geometry)).toBeNull();
  });

  it('находит файл Layout/<игровой ID>.ini по настройкам запуска', () => {
    const settings = { launcher: { layoutDir: 'Y:\\PW\\Perfect World\\element\\userdata\\Layout\\' } };
    expect(layoutFileFor({ gameCharacterId: 2069946672 }, settings)).toBe(
      'Y:\\PW\\Perfect World\\element\\userdata\\Layout\\2069946672.ini'
    );
    expect(layoutFileFor({ gameCharacterId: null }, settings)).toBe('');
    expect(layoutFileFor({ gameCharacterId: 1 }, { launcher: { layoutDir: '' } })).toBe('');
  });
});
