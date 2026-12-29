// js/modules/automation/caravanCore.js
// 🧰 Сундук караванщика: чистая логика (без интерфейса и без вызовов в Rust): строки результата, статусы, тексты и сводка.
// Команда: open_caravan_chests (src-tauri/src/automation/caravan.rs). Правила: docs/COMPLIANCE.md.

import { errorText } from '../../core/errorCodes.js';

/**
 * Статусы результата по персонажу (приходят из Rust, плюс два служебных — `cancelled` и `not_run`).
 * level: ok — всё открыто; info — делать было нечего / пробный запуск; warn — стоит посмотреть; error — не получилось.
 */
const STATUS = {
  success: { icon: '✅', label: 'Открыто', level: 'ok' },
  partial: { icon: '⚠️', label: 'Открыто не всё', level: 'warn' },
  nothing: { icon: '➖', label: 'Сундуков нет', level: 'info' },
  dry_run: { icon: '👁', label: 'Сундуки найдены', level: 'info' },
  not_logged_in: { icon: '🔴', label: 'Нет входа на сайт', level: 'error' },
  challenge: { icon: '🛡', label: 'Проверка безопасности', level: 'warn' },
  unknown: { icon: '❓', label: 'Результат не проверен', level: 'warn' },
  error: { icon: '❌', label: 'Ошибка', level: 'error' },
  cancelled: { icon: '⏹', label: 'Остановлено', level: 'info' },
  not_run: { icon: '⏭', label: 'Не выполнялось', level: 'info' }
};

export const statusInfo = status => STATUS[status] || STATUS.error;

/** Состояния отдельных сундуков в отчёте Rust. */
const CHEST_STATE = {
  found: '📦 найден',
  opened: '✅ открыт',
  not_opened: '⚠ остался в инвентаре',
  sent: '❓ нажато, итог не проверен',
  gone: '➖ уже недоступен',
  error: '❌ не открыт'
};
export const chestStateLabel = state => CHEST_STATE[state] || String(state || '');

/** Тексты ошибок для сундука: у общих кодов формулировки про «Активировать» и «передачу» тут не подходят. */
const OWN_ERROR_TEXT = {
  button_not_found: 'в сундуке нет кнопки отправки (возможно, сайт изменил вёрстку)',
  selection_changed: 'отметки в сундуке изменились, ничего не нажато',
  no_items: 'в сундуке нет предметов',
  scan_required: 'Сначала проверьте сайт: для открытия нужен подтверждённый аккаунт инвентаря.',
  inventory_limit: 'Найдено больше 500 сундуков. Автоматическое открытие не запущено.',
  account_changed: 'Аккаунт сайта изменился после подсчёта. Проверьте сайт заново.',
  form_not_found: 'на странице сундука нет формы (возможно, сайт изменил вёрстку)',
  choice_required: 'не выбрана награда для сундука с выбором',
  bad_choice: 'для сундука с выбором нужно выбрать ровно одну награду',
  reward_not_found: 'выбранной награды нет среди предметов сундука (сайт изменил набор)',
  reward_ambiguous: 'выбранная награда совпала с несколькими предметами сундука'
};
export const caravanErrorText = code => OWN_ERROR_TEXT[code] || errorText(code);

/** Ошибки, после которых имеет смысл подождать и повторить (пока ничего не нажато). */
export const TRANSIENT_ERRORS = new Set(['timeout', 'pending', 'page_not_found', 'form_not_found', 'click_failed']);
export const isTransient = code => !!code && (TRANSIENT_ERRORS.has(code) || String(code).startsWith('exception_'));

/** Строка результата без обращения к сайту (остановлено, не запускалось). */
export const plainRow = (char, status, detail = null, extra = {}) => ({
  charId: char.id,
  nick: char.nick,
  status,
  error: null,
  detail,
  dryRun: false,
  clicked: false,
  found: 0,
  other: 0,
  opened: 0,
  truncated: 0,
  chests: [],
  ...extra
});

const num = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);

/**
 * Строка результата из ответа команды. Любой ответ не того вида превращается в ошибку `bad_response`,
 * исключение или отсутствие ответа — в ошибку с текстом исключения.
 */
export function rowFromPayload(char, payload, error) {
  if (error || !payload || typeof payload !== 'object') {
    return plainRow(char, 'error', null, { error: String(error?.message || error || 'no_response') });
  }
  const status =
    STATUS[payload.status] && !['cancelled', 'not_run'].includes(payload.status) ? payload.status : 'error';
  const chests = Array.isArray(payload.chests)
    ? payload.chests.map(c => {
        const rewardImages =
          c?.rewardImages && typeof c.rewardImages === 'object' && !Array.isArray(c.rewardImages)
            ? Object.fromEntries(
                Object.entries(c.rewardImages)
                  .filter(
                    ([key, value]) =>
                      typeof key === 'string' &&
                      key.length > 0 &&
                      key.length <= 200 &&
                      typeof value === 'string' &&
                      value.length > 0 &&
                      value.length <= 1000
                  )
                  .map(([key, value]) => [key, value])
              )
            : {};
        return {
          cartId: String(c?.cartId ?? ''),
          name: String(c?.name ?? ''),
          until: String(c?.until ?? ''),
          mode: c?.mode === 'one' ? 'one' : 'all',
          rewards: Array.isArray(c?.rewards) ? c.rewards.map(String).filter(Boolean) : [],
          rewardImages,
          image: String(c?.image ?? ''),
          state: String(c?.state ?? 'found'),
          error: c?.error ? String(c.error) : null,
          items: Array.isArray(c?.items) ? c.items.map(String) : []
        };
      })
    : [];
  return {
    charId: char.id,
    nick: char.nick,
    status,
    error: payload.error
      ? String(payload.error)
      : status === 'error' && payload.status !== 'error'
        ? 'bad_response'
        : null,
    detail: null,
    dryRun: !!payload.dryRun,
    ...(typeof payload.accountKey === 'string' && /^[a-f0-9]{64}$/.test(payload.accountKey)
      ? { accountKey: payload.accountKey }
      : {}),
    clicked: !!payload.clicked,
    found: num(payload.found),
    other: num(payload.other),
    opened: num(payload.opened),
    truncated: num(payload.truncated),
    chests
  };
}

/**
 * Можно ли повторить САМИМ (без участия пользователя): ничего не нажато, а причина временная —
 * сайт не успел ответить или показал «Проверку безопасности». «Нет входа» не повторяется.
 */
export function canAutoRetry(row, isTransientError = isTransient) {
  if (!row || row.clicked || row.dryRun) return false;
  if (row.status === 'challenge') return true;
  return row.status === 'error' && isTransientError(row.error);
}

/** Повторяем только известные ошибки и частичный результат с перечитанным инвентарём. */
export const isRerunnable = row =>
  !!row &&
  !row.dryRun &&
  !row.uncertain &&
  !row.chests?.some(chest => chest.state === 'sent') &&
  ((row.status === 'partial' &&
    row.clicked &&
    Array.isArray(row.chests) &&
    row.chests.some(chest => ['opened', 'not_opened'].includes(chest.state)) &&
    row.chests.every(
      chest => chest.cartId && ['opened', 'not_opened', 'found', 'gone', 'error'].includes(chest.state)
    )) ||
    (!row.clicked && ['error', 'challenge', 'not_logged_in', 'cancelled', 'not_run'].includes(row.status)));

/** Короткая подпись результата для таблицы. */
export function rowLabel(row) {
  const info = statusInfo(row.status);
  switch (row.status) {
    case 'success':
      return `Открыто сундуков: ${row.opened}`;
    case 'partial':
      return `Открыто ${row.opened} из ${row.found}`;
    case 'dry_run':
      return `Сундуков: ${row.found}`;
    case 'unknown':
      return row.uncertain
        ? 'Неизвестно, было ли нажатие — проверьте инвентарь'
        : `Нажато, но список не перечитан (сундуков: ${row.found})`;
    case 'error':
      return row.error ? `Ошибка: ${caravanErrorText(row.error)}` : info.label;
    default:
      return info.label;
  }
}

/** Подробности под подписью: чужие сундуки, лишние сверх лимита, пояснение к статусу. */
export function rowNotes(row) {
  const notes = [];
  if (row.detail) notes.push(row.detail);
  if (row.other) notes.push(`Пропущено сундуков без номера: ${row.other}`);
  if (row.truncated) notes.push(`Сверх лимита за запуск: ${row.truncated} — запустите ещё раз`);
  if (row.status === 'unknown')
    notes.push('Проверьте инвентарь на сайте; автоматически эти сундуки повторно не открываются вслепую');
  if (row.status === 'challenge')
    notes.push('Сайт показал «Проверку безопасности»: пройдите её в окне персонажа и повторите');
  return notes;
}

/** Строка про один сундук для подробного списка и журнала. */
export function chestLine(c) {
  const name = c.name ? ` «${c.name}»` : '';
  const parts = [`${chestStateLabel(c.state)}${name} №${c.cartId}`];
  if (c.until) parts.push(`до ${c.until}`);
  if (c.items?.length) parts.push(`предметов: ${c.items.length}`);
  if (c.error) parts.push(caravanErrorText(c.error));
  return parts.join(' · ');
}

/* ------------------------------------------------------------------ */
/*  Сундуки: карточки с содержимым и выбор наград по списку желаний    */
/* ------------------------------------------------------------------ */

/** Ключ для объединения одинаковых сундуков в карточку. */
export const chestTypeKey = chest =>
  JSON.stringify([
    String(chest?.name || '').trim(),
    chest?.mode === 'one' ? 'one' : 'all',
    Array.isArray(chest?.rewards) ? chest.rewards.map(String) : []
  ]);

/** Уникальные карточки сундуков из результатов проверки: что есть и что внутри. */
export function collectChestCards(rows) {
  const map = new Map();
  for (const row of rows || []) {
    for (const chest of row?.chests || []) {
      if (!chest || !chest.name) continue;
      const key = chestTypeKey(chest);
      if (!map.has(key)) {
        map.set(key, {
          key,
          name: chest.name,
          image: chest.image || '',
          mode: chest.mode === 'one' ? 'one' : 'all',
          rewards: Array.isArray(chest.rewards) ? [...chest.rewards] : [],
          rewardImages: {},
          untils: [],
          count: 0
        });
      }
      const card = map.get(key);
      card.count++;
      if (chest.until && !card.untils.includes(chest.until)) card.untils.push(chest.until);
      if (!card.image && chest.image) card.image = chest.image;
      for (const [reward, image] of Object.entries(chest.rewardImages || {})) {
        if (!card.rewardImages[reward]) card.rewardImages[reward] = image;
      }
    }
  }
  return [...map.values()];
}

/** Разобрать строку награды «Название x 20» на название и количество. */
export function parseRewardText(text) {
  const raw = String(text ?? '').trim();
  const m = raw.match(/^(.*?)(?:\s*[xх×]\s*(\d+))?$/i);
  const name = String(m?.[1] || raw).trim();
  const qty = m?.[2] ? Math.max(1, Number(m[2])) : 1;
  return { name, qty, label: raw };
}

/** Все уникальные награды из сундуков с выбором (для списка «что хотим получить»). */
export function collectChoiceRewards(cards) {
  const out = [];
  const seen = new Set();
  for (const card of cards || []) {
    if (card?.mode !== 'one') continue;
    for (const reward of card.rewards || []) {
      if (reward && !seen.has(reward)) {
        seen.add(reward);
        out.push(reward);
      }
    }
  }
  return out;
}

export const normalizeWishlist = list => [
  ...new Set((Array.isArray(list) ? list : []).map(v => String(v ?? '').trim()).filter(Boolean))
];

/** Список желаний персонажа: особый для персонажа/пати, иначе основной. */
export function resolveWishlist(rules, charId, partyIds = [], chestKey = null) {
  // У каждого сундука может быть свой основной выбор и свои исключения.
  // Если для сундука настроек ещё нет, работает прежний общий выбор.
  const config = chestKey && rules?.chests && Object.hasOwn(rules.chests, chestKey) ? rules.chests[chestKey] : rules;
  const parties = new Set((partyIds || []).map(String));
  const matched = (config?.overrides || []).filter(
    item =>
      item &&
      ((item.scope === 'character' && String(item.targetId) === String(charId)) ||
        (item.scope === 'party' && parties.has(String(item.targetId))))
  );
  if (matched.length > 1) {
    const lists = matched.map(item => normalizeWishlist(item.rewards));
    const first = JSON.stringify(lists[0]);
    if (!lists.every(list => JSON.stringify(list) === first)) return { rewards: [], conflict: true, source: null };
    return { rewards: lists[0], conflict: false, source: 'override' };
  }
  if (matched.length === 1)
    return { rewards: normalizeWishlist(matched[0].rewards), conflict: false, source: 'override' };
  return { rewards: normalizeWishlist(config?.default), conflict: false, source: 'default' };
}

/** Первая доступная награда из списка желаний (порядок = приоритет). */
export function pickChestReward(rewards, wishlist) {
  const available = new Set((Array.isArray(rewards) ? rewards : []).map(String));
  for (const want of wishlist || []) if (available.has(String(want))) return String(want);
  return null;
}

/**
 * Выбор награды на аккаунт: все персонажи одного аккаунта должны прийти к одной
 * награде из содержимого сундука; иначе конфликт/награда не выбрана.
 */
export function resolveAccountChoice(rules, chestRewards, members, chestKey = null) {
  const list = Array.isArray(members) ? members : [];
  const results = list.map(member => {
    const profile = resolveWishlist(rules, member?.id, member?.partyIds || [], chestKey);
    return {
      charId: String(member?.id ?? ''),
      nick: String(member?.nick ?? ''),
      ...profile,
      reward: profile.conflict ? null : pickChestReward(chestRewards, profile.rewards)
    };
  });
  const profileConflict = results.some(r => r.conflict);
  const chosen = [...new Set(results.map(r => r.reward).filter(Boolean))];
  const conflict = profileConflict || chosen.length > 1;
  return {
    reward: !conflict && chosen.length === 1 ? chosen[0] : null,
    conflict,
    missing: !conflict && chosen.length === 0,
    results
  };
}

/** Сводка по набору строк. */
export function summarize(rows) {
  const count = pred => rows.filter(pred).length;
  const sum = key => rows.reduce((n, r) => n + (r[key] || 0), 0);
  return {
    total: rows.length,
    success: count(r => r.status === 'success'),
    partial: count(r => r.status === 'partial'),
    nothing: count(r => r.status === 'nothing'),
    dry: count(r => r.status === 'dry_run'),
    noLogin: count(r => r.status === 'not_logged_in'),
    challenge: count(r => r.status === 'challenge'),
    unknown: count(r => r.status === 'unknown'),
    failed: count(r => r.status === 'error'),
    notRun: count(r => r.status === 'cancelled' || r.status === 'not_run'),
    found: sum('found'),
    opened: sum('opened'),
    rerun: count(isRerunnable)
  };
}

/** Итог одной строкой для журнала задач и подзаголовка окна. */
export function summaryText(rows, { dry = false, stopped = false } = {}) {
  const s = summarize(rows);
  const head = stopped ? 'Остановлено. ' : '';
  if (dry) {
    return `${head}Пробный запуск: сундуков ${s.found} у ${s.dry} из ${s.total} перс.${s.nothing ? `; пусто у ${s.nothing}` : ''}${s.noLogin ? `; без входа: ${s.noLogin}` : ''}${s.failed + s.challenge ? `; проблем: ${s.failed + s.challenge}` : ''}. Ничего не открыто`;
  }
  const bits = [`Открыто сундуков: ${s.opened}`];
  if (s.nothing) bits.push(`без сундуков: ${s.nothing} перс.`);
  if (s.partial) bits.push(`открыто не всё: ${s.partial}`);
  if (s.noLogin) bits.push(`без входа: ${s.noLogin}`);
  if (s.challenge) bits.push(`проверка безопасности: ${s.challenge}`);
  if (s.unknown) bits.push(`не проверено: ${s.unknown}`);
  if (s.failed) bits.push(`ошибок: ${s.failed}`);
  if (s.notRun) bits.push(`не выполнено: ${s.notRun}`);
  return `${head}${bits.join('; ')}`;
}

/** Уровень итоговой записи в журнале задач: `done`, если всё прошло гладко, иначе `warn`. */
export const taskLevel = rows => {
  const s = summarize(rows);
  return s.partial || s.noLogin || s.challenge || s.unknown || s.failed || s.notRun ? 'warn' : 'done';
};
