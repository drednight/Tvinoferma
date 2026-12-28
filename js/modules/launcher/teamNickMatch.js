// js/modules/launcher/teamNickMatch.js
// Сопоставление клика в игровом окне группы с ником персонажа.
//
// В окне группы строки могут переставляться, поэтому запоминать координаты строк нельзя:
// после клика берётся небольшой снимок вокруг курсора, Windows OCR отдаёт строки с долями
// координат, а здесь выбирается строка под курсором и сверяется с никами запущенных окон.
// Модуль без DOM и без Tauri, поэтому покрыт тестами.

/** Латинские/цифровые двойники кириллицы и частые путаницы OCR. */
const CONFUSABLES = new Map([
  ['а', 'a'],
  ['б', 'b'],
  ['в', 'b'],
  ['г', 'r'],
  ['д', 'd'],
  ['е', 'e'],
  ['ё', 'e'],
  ['з', '3'],
  ['и', 'u'],
  ['к', 'k'],
  ['м', 'm'],
  ['н', 'h'],
  ['о', 'o'],
  ['п', 'n'],
  ['р', 'p'],
  ['с', 'c'],
  ['т', 't'],
  ['у', 'y'],
  ['ф', 'f'],
  ['х', 'x'],
  ['ц', 'u'],
  ['ч', '4'],
  ['ш', 'w'],
  ['щ', 'w'],
  ['ъ', 'b'],
  ['ь', 'b'],
  ['ы', 'bl'],
  ['э', 'e'],
  ['ю', 'io'],
  ['я', 'r'],
  ['і', 'i'],
  ['ї', 'i'],
  ['ј', 'j'],
  ['ѕ', 's'],
  ['ԁ', 'd'],
  ['ɡ', 'g']
]);

/**
 * Приводит текст ника/строки OCR к сравнимому виду: нижний регистр, только буквы и цифры,
 * похожие буквы разных алфавитов — к одному символу.
 * @param {string} text
 * @returns {string}
 */
export function normalizeNickText(text) {
  const raw = String(text ?? '')
    .normalize('NFKC')
    .toLowerCase();
  let out = '';
  for (const ch of raw) {
    const mapped = CONFUSABLES.get(ch) ?? ch;
    for (const c of mapped) {
      if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) out += c;
    }
  }
  return out;
}

/**
 * Строки OCR из ответа launcher_ocr_client_nick → кандидаты окон.
 * На одно окно может быть несколько написаний ника: карточка, заголовок окна,
 * реальный ник из Warden по PID или id персонажа. Все они ведут на один PID.
 * @param {Array<any>} rows строки runningWindows()
 * @param {Array<any>} characters персонажи приложения
 * @param {{ byChar?: Map<string, string>, byPid?: Map<string, string> }} [wardenNicks]
 * @returns {Array<{ pid: number, charId: string|null, nick: string, key: string }>}
 */
export function buildNickCandidates(rows, characters = [], wardenNicks = {}) {
  const byId = new Map((characters || []).filter(Boolean).map(c => [String(c.id), c]));
  const out = [];
  const seen = new Set();
  const add = (pidValue, nickValue, charIdValue) => {
    const pid = Number(pidValue);
    const nick = String(nickValue ?? '').trim();
    const key = normalizeNickText(nick);
    if (!Number.isInteger(pid) || pid <= 0 || !key) return;
    const charId = charIdValue ? String(charIdValue) : null;
    const dedupe = `${pid}:${key}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    out.push({ pid, charId, nick, key });
  };
  for (const row of rows || []) {
    if (!row) continue;
    const pid = Number(row.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const charId = row.charId ? String(row.charId) : null;
    const character = charId ? byId.get(charId) : null;
    const realByPid = wardenNicks?.byPid?.get?.(String(pid)) ?? '';
    const realByChar = charId ? (wardenNicks?.byChar?.get?.(charId) ?? '') : '';
    add(pid, row.nick, charId);
    add(pid, character?.nick, charId);
    add(pid, realByPid, charId);
    add(pid, realByChar, charId);
  }
  return out;
}

/**
 * Строка OCR, по которой кликнули. Сначала ищем строки, чей прямоугольник (с небольшим
 * запасом) содержит точку клика; если таких нет — ближайшую в пределах 45 px.
 * @param {Array<{ text: string, x: number, y: number, w: number, h: number }>} lines
 * @param {number} clickX
 * @param {number} clickY
 * @param {{ cropWidth?: number, cropHeight?: number }} [crop]
 */
export function pickClickLine(lines, clickX, clickY, crop = {}) {
  if (!Number.isFinite(clickX) || !Number.isFinite(clickY)) return null;
  // Доли координат даны относительно области снимка вокруг клика (см. launcher.rs).
  const cropW = Number(crop.cropWidth) || 320;
  const cropH = Number(crop.cropHeight) || 72;
  const padX = 0.015;
  const padY = 0.04;
  let best = null;
  for (const line of lines || []) {
    if (!line || typeof line.text !== 'string' || !line.text.trim()) continue;
    const x = Number(line.x);
    const y = Number(line.y);
    const w = Number(line.w);
    const h = Number(line.h);
    if (![x, y, w, h].every(Number.isFinite)) continue;
    const dx = Math.max(0, x - padX - clickX, clickX - (x + w + padX));
    const dy = Math.max(0, y - padY - clickY, clickY - (y + h + padY));
    const distPx = Math.hypot(dx * cropW, dy * cropH);
    if (distPx > 45) continue;
    const area = Math.max(w * cropW, 1) * Math.max(h * cropH, 1);
    if (!best || distPx < best.distPx - 0.001 || (Math.abs(distPx - best.distPx) <= 0.001 && area < best.area)) {
      best = { line, distPx, area };
    }
  }
  return best?.line || null;
}

/** Расстояние Левенштейна с ранним выходом, если оно уже больше limit. */
function editDistanceWithin(a, b, limit) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  const prev = new Array(b.length + 1);
  const cur = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > limit) return limit + 1;
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j];
  }
  return prev[b.length];
}

function lineTokens(text) {
  return String(text || '')
    .trim()
    .split(/\s+/)
    .map(raw => ({ raw, key: normalizeNickText(raw) }))
    .filter(token => token.key);
}

/** Допустимый «шум» рядом с ником в строке: цифры уровня или короткие значки. */
function contextAllows(tokens, index) {
  return tokens.every((token, i) => i === index || /^\d+$/.test(token.key) || token.key.length <= 2);
}

function matchCost(key, tokens, joined) {
  // Вся строка после удаления значков/пробелов совпала с ником — самый надёжный случай.
  if (joined === key) return 0;
  let best = Infinity;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i].key;
    if (!contextAllows(tokens, i)) continue;
    if (token === key) return Math.min(best, 1);
    // OCR мог приклеить к нику уровень/значок без пробела: «Nick100».
    if (key.length >= 4 && token.length > key.length && token.length - key.length <= 3 && token.includes(key)) {
      best = Math.min(best, 2);
    }
    // Мелкие ошибки распознавания: 1–3 символа в зависимости от длины ника.
    const maxDist = key.length < 4 ? 0 : Math.min(3, Math.max(1, Math.floor(key.length / 4)));
    const limit = Math.min(maxDist, Math.floor(key.length * 0.3));
    if (limit > 0 && Math.abs(token.length - key.length) <= limit) {
      const dist = editDistanceWithin(key, token, limit);
      if (dist <= limit) best = Math.min(best, dist + 2);
    }
  }
  return best;
}

/**
 * По ответу OCR и списку кандидатов решает, на какое окно переключиться.
 * Если строка под курсором одинаково хорошо подходит двум разным окнам — не переключаем
 * (лучше ничего не сделать, чем уйти не в то окно).
 * @param {{ lines?: Array<any>, clickX?: number, clickY?: number }} result
 * @param {Array<{ pid: number, charId?: string|null, nick: string, key?: string }>} candidates
 * @returns {{ pid: number, charId: string|null, nick: string, key: string, cost: number, lineText: string } | null}
 */
export function resolveTeamNickClick(result, candidates = []) {
  const clickX = Number(result?.clickX);
  const clickY = Number(result?.clickY);
  const lines = Array.isArray(result?.lines) ? result.lines : [];
  if (!Number.isFinite(clickX) || !Number.isFinite(clickY) || !lines.length || !candidates.length) return null;
  const line = pickClickLine(lines, clickX, clickY, {
    cropWidth: Number(result?.cropWidth),
    cropHeight: Number(result?.cropHeight)
  });
  if (!line) return null;
  const tokens = lineTokens(line.text);
  if (!tokens.length) return null;
  const joined = normalizeNickText(line.text);
  const byPid = new Map();
  for (const candidate of candidates) {
    const pid = Number(candidate?.pid);
    const key = candidate?.key || normalizeNickText(candidate?.nick);
    if (!Number.isInteger(pid) || pid <= 0 || !key) continue;
    const cost = matchCost(key, tokens, joined);
    if (!Number.isFinite(cost)) continue;
    const prev = byPid.get(pid);
    if (!prev || cost < prev.cost) {
      byPid.set(pid, {
        pid,
        charId: candidate.charId ? String(candidate.charId) : null,
        nick: String(candidate.nick || ''),
        key,
        cost
      });
    }
  }
  if (!byPid.size) return null;
  const ranked = [...byPid.values()].sort((a, b) => a.cost - b.cost);
  const best = ranked[0];
  if (ranked.length > 1 && ranked[1].cost <= best.cost) return null;
  return { ...best, lineText: String(line.text || '') };
}
