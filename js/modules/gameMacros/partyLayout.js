// js/modules/gameMacros/partyLayout.js
// Точки сборки пати из раскладки игры (Layout/<id>.ini) и размеров окон интерфейса.
//
// Layout хранит левый верхний угол окна в процентах от размера клиента.
// Внутренние смещения кнопок взяты из XML интерфейса клиента (interfaces.pck):
// - Win_Main::Btn_Connection — центр (179, 22), открывает меню «Социальные действия»;
// - Win_Main2::Btn_Team — центр (96, 21), открывает окно группы;
// - Win_ArrangeTeam (480×617): поле ника Txt_Name (108, 524, 162×23) → центр (189, 536),
//   кнопка «Пригласить» Btn_Invite (23, 523, 80×24) → центр (63, 535);
// - Tmpl_Msgbox (300×100): кнопка подтверждения Btn_Tmpl (112, 65, 75×24) → центр (150, 77).
// Поле «!» в этой версии клиента не вычисляется: если оно нужно, остаётся ручная точка.

import { PARTY_POINT_NAMES } from './partyPlan.js';

export const PARTY_LAYOUT_CONTROLS = {
  social: { window: 'Win_Main', dx: 179, dy: 22 },
  party: { window: 'Win_Main2', dx: 96, dy: 21 },
  nick: { window: 'Win_ArrangeTeam', dx: 189, dy: 536 },
  invite: { window: 'Win_ArrangeTeam', dx: 63, dy: 535 },
  accept: { window: 'Tmpl_Msgbox', dx: 150, dy: 77 }
};

export function layoutEntry(layout, name) {
  const entries = Array.isArray(layout?.entries) ? layout.entries : [];
  return entries.find(entry => entry?.name === name) || null;
}

/**
 * Точка роли из раскладки под конкретную геометрию окна.
 * Возвращает точку в формате калибровки макросов или null, если окна нет в раскладке.
 */
export function layoutPartyPoint(role, layout, geometry) {
  const control = PARTY_LAYOUT_CONTROLS[role];
  if (!control || !geometry) return null;
  const width = Number(geometry.width);
  const height = Number(geometry.height);
  const dpi = Number(geometry.dpi);
  if (!(width >= 160 && width <= 8000 && height >= 120 && height <= 8000 && dpi >= 48 && dpi <= 768)) return null;
  const entry = layoutEntry(layout, control.window);
  if (!entry || !Number.isFinite(Number(entry.x)) || !Number.isFinite(Number(entry.y))) return null;
  const x = Math.round((Number(entry.x) / 100) * width + control.dx);
  const y = Math.round((Number(entry.y) / 100) * height + control.dy);
  if (x < 0 || y < 0 || x >= width || y >= height) return null;
  return {
    id: `layout:${role}`,
    name: PARTY_POINT_NAMES[role] || role,
    uiScale: 'Layout',
    x,
    y,
    width: Math.trunc(width),
    height: Math.trunc(height),
    dpi: Math.trunc(dpi)
  };
}

/** Нужные окна раскладки для ролей: используется, чтобы заранее понять, хватает ли Layout. */
export function layoutHasRole(layout, role) {
  const control = PARTY_LAYOUT_CONTROLS[role];
  return !!(control && layoutEntry(layout, control.window));
}

/** Путь к Layout/<id>.ini по настройкам запуска и игровому ID персонажа. */
export function layoutFileFor(character, settings) {
  const dir = String(settings?.launcher?.layoutDir || '').trim();
  const id = String(character?.gameCharacterId || '').trim();
  if (!dir || !/^\d+$/.test(id)) return '';
  return `${dir.replace(/[\\/]+$/, '')}\\${id}.ini`;
}
