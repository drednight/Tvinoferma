import { classIconHtml, stripeCls } from './characterPicker.js';
import { groupAccounts } from './shopCore.js';
import { layoutScriptWorkspace } from './scriptWorkspace.js';
// js/modules/automation/caravan.js
// 🧰 Сундук караванщика: диалог «персонажи → проверка инвентарей → итоги».
// Что делает кнопка «Проверить инвентари» для каждого выбранного персонажа: заходит на сайт Perfect World, открывает
// инвентарь (promo_items.php), находит «Сундуки караванщика», в каждом отмечает все предметы и нажимает «Перевести».
// Rust-команда: open_caravan_chests (src-tauri/src/automation/caravan.rs). Раннер: caravanRunner.js, логика: caravanCore.js.
// Правила: docs/COMPLIANCE.md.

import { state } from '../../core/state.js';
import { toast, confirmModal } from '../../core/ui.js';
import { escapeHtml } from '../../core/utils.js';
import { startTask } from '../../core/taskLog.js';
import { openOverlay } from '../marathons/overlay.js';
import { partiesOf } from '../parties/membership.js';
import {
  statusInfo,
  rowLabel,
  rowNotes,
  chestLine,
  summarize,
  summaryText,
  taskLevel,
  isRerunnable,
  chestTypeKey,
  collectChestCards,
  collectChoiceRewards,
  parseRewardText,
  normalizeWishlist,
  resolveAccountChoice
} from './caravanCore.js';
import { siteItemIconHtml } from './siteItemIcon.js';
import { runCaravanBatch } from './caravanRunner.js';
import { chipsHtml, noteHtml, progressHtml, sectionHtml, setProgress } from './scriptUi.js';
import { makeScriptReport } from './scriptReport.js';
import { openScriptStatistics } from './scriptReportView.js';

const byNick = (a, b) => String(a.nick).localeCompare(String(b.nick), 'ru');
const RULES_KEY = 'tf_chest_wishlist_v3';
const LEGACY_RULES_KEY = 'tf_chest_wishlist_v2';

function normalizeOverrideList(list) {
  return Array.isArray(list)
    ? list
        .filter(item => item && ['character', 'party'].includes(item.scope) && typeof item.targetId === 'string')
        .map((item, index) => ({
          id: String(item.id || `wish-legacy-${index + 1}`),
          scope: item.scope,
          targetId: String(item.targetId),
          rewards: normalizeWishlist(item.rewards)
        }))
    : [];
}

function normalizeChestRules(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!key || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    out[key] = {
      default: normalizeWishlist(value.default),
      overrides: normalizeOverrideList(value.overrides)
    };
  }
  return out;
}

function loadRules() {
  try {
    let raw = JSON.parse(window.localStorage?.getItem(RULES_KEY) || 'null');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      raw = JSON.parse(window.localStorage?.getItem(LEGACY_RULES_KEY) || '{}');
    }
    return {
      default: normalizeWishlist(raw?.default),
      overrides: normalizeOverrideList(raw?.overrides),
      chests: normalizeChestRules(raw?.chests)
    };
  } catch {
    return { default: [], overrides: [], chests: {} };
  }
}
function saveRules(rules) {
  try {
    window.localStorage?.setItem(RULES_KEY, JSON.stringify(rules));
  } catch {
    /* квота/браузерный режим: правила останутся на время окна */
  }
}

const cellHtml = row => {
  if (!row) return '<span class="promo-muted">⏳ в очереди</span>';
  const info = statusInfo(row.status);
  const notes = rowNotes(row);
  const chests = row.chests?.length
    ? `<details class="promo-reward"><summary>Сундуки: ${row.chests.length}</summary><ul>${row.chests.map(c => `<li>${escapeHtml(chestLine(c))}</li>`).join('')}</ul></details>`
    : '';
  return `<span class="caravan-res-${info.level}">${info.icon} ${escapeHtml(rowLabel(row))}</span>${notes
    .map(n => `<div class="promo-muted">${escapeHtml(n)}</div>`)
    .join('')}${chests}`;
};

/**
 * Открывает диалог «Сундук караванщика».
 * @param {{ ids?: string[] }} [opts] ids — персонажи, выбранные заранее (например, из режима «Выбрать»)
 */
export function openCaravanDialog({ ids = [] } = {}) {
  if (!state.characters.length) {
    toast('Сначала добавьте персонажей', 'info');
    return null;
  }
  const selected = new Set(
    (ids.length ? ids : state.characters.filter(c => c.isLoggedIn === true).map(c => c.id)).filter(id =>
      state.characters.some(c => c.id === id)
    )
  );
  let search = '';
  let running = null; // { cancelled } пока идёт запуск
  let openAll = true;
  const limits = {};
  const knownAccounts = new Map();
  let lastRows = []; // результаты последнего запуска
  let lastChars = [];
  let lastDry = false;
  let lastReports = []; // включает прошлые попытки текущего повтора
  let currentCards = []; // карточки всех найденных сундуков из последней проверки
  let currentRewards = []; // уникальные награды из сундуков с выбором
  let rulesState = null; // разобранный выбор и конфликты для текущей проверки
  let rules = loadRules();
  let wishSeq =
    rules.overrides.length + Object.values(rules.chests).reduce((sum, chest) => sum + chest.overrides.length, 0) + 1;

  const dlg = openOverlay({
    title: '🧰 Сундуки и награды',
    wide: true,
    onClose: () => {
      if (running) {
        running.stop?.();
        running.cancelled = true;
      }
    }
  });
  dlg.foot.classList.add('sd-foot');
  const alive = () => dlg.el.isConnected;

  /* ---------------------------- форма ---------------------------- */

  function visibleChars() {
    const q = search.trim().toLowerCase();
    return [...state.characters].sort(byNick).filter(c => {
      if (!q) return true;
      const hay = [c.nick, c.className, ...(c.tags || []), ...partiesOf(c, state.parties).map(p => p.name)]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }

  function listHtml() {
    const list = visibleChars();
    if (!list.length) return '<div class="promo-empty empty-state">Никого не найдено</div>';
    return list
      .map(c => {
        const parties = partiesOf(c, state.parties)
          .map(p => p.name)
          .join(', ');
        return `<label class="promo-item ${stripeCls(c)}"><input type="checkbox" data-id="${escapeHtml(c.id)}" ${selected.has(c.id) ? 'checked' : ''}>
        ${classIconHtml(c)}<b>${escapeHtml(c.nick)}</b><span class="promo-muted promo-item-tags">${escapeHtml(parties)}</span></label>`;
      })
      .join('');
  }

  const selectedChars = () => state.characters.filter(c => selected.has(c.id)).sort(byNick);

  function updateCount() {
    const el = dlg.body.querySelector('#caravan-count');
    if (el) el.textContent = `Выбрано: ${selected.size} из ${state.characters.length}`;
    dlg.foot.querySelectorAll('[data-act="start"],[data-act="dry"]').forEach(b => {
      b.disabled = b.dataset.act === 'start' || !selected.size;
    });
  }

  function renderForm() {
    dlg.sub.textContent =
      'Сначала «Проверить сайт» — только подсчёт сундуков. Затем выберите количество и отдельно подтвердите открытие.';
    dlg.body.innerHTML = `
      ${noteHtml({
        icon: '🧰',
        title: 'Что сделает это окно',
        text:
          'Для каждого выбранного персонажа приложение зайдёт на сайт, откроет инвентарь, найдёт сундуки-контейнеры ' +
          'и откроет их. Где написано «вы получите» — заберёт все награды, где нужно выбрать одну — возьмёт первую ' +
          'подходящую из списка желаний. Это только открытие сундуков на сайте: в игру награды передаются отдельно ' +
          'в окне «Передача предметов». Открываются сундуки только у отмеченных персонажей — чтобы кого-то пропустить, снимите его галочку. ' +
          'Персонажи одного аккаунта делят один инвентарь — достаточно выбрать одного из них.'
      })}
      ${sectionHtml('Персонажи', {
        aside: `<span class="sd-count" id="caravan-count"></span>`,
        body: `
        <div class="promo-quick">
          <input class="input" id="caravan-search" aria-label="Поиск персонажа" placeholder="Поиск: ник, пати, тег" value="${escapeHtml(search)}">
          <button class="btn ghost small" data-q="all">☑ Выбрать всех</button>
          <button class="btn ghost small" data-q="logged" title="Отметить всех, у кого по данным приложения есть вход">🟢 Все с входом</button>
          <button class="btn ghost small" data-q="none">Снять выбор</button>
        </div>
        <div class="promo-list" id="caravan-list">${listHtml()}</div>`
      })}
      `;
    dlg.foot.innerHTML = `
      <span class="sd-foot-spacer"></span>
      <button class="btn ghost" data-act="close">✕ Закрыть</button>
      <button class="btn primary" data-act="dry" title="Откроет инвентарь и покажет сундуки и награды, но ничего не откроет и не нажмёт">🔍 Проверить сайт</button>
      <button class="btn secondary" data-act="start" title="Откроет инвентарь и сундуки по выбранным правилам">📦 Открыть сундуки</button>`;
    updateCount();
    dlg.foot.querySelector('[data-act=start]').disabled = true;

    layoutScriptWorkspace(
      dlg,
      {
        selected: selected,
        preview(ids) {
          const rows = new Map(lastRows.map(row => [row.charId, row]));
          const chars = state.characters.filter(char => ids.has(char.id)).sort(byNick);
          if (!chars.length) return '<p class="muted">Выберите персонажей слева.</p>';
          return `<p class="promo-muted">Количество — по последней проверке сайта в этом окне. До проверки оно неизвестно; у персонажей одного аккаунта инвентарь общий.</p><div data-caravan-progress></div><div class="promo-scroll"><table class="promo-table caravan-plan-table"><thead><tr><th>Персонаж</th><th>Сундуки</th><th>Состояние</th><th data-caravan-quantity-head hidden>Перевести / открыть, шт.</th></tr></thead><tbody>${chars
            .map(char => {
              const row = rows.get(char.id);
              const count =
                row && ['dry_run', 'nothing', 'success', 'partial'].includes(row.status)
                  ? Math.max(0, Number(row.found || 0) - Number(row.opened || 0))
                  : null;
              return `<tr class="${stripeCls(char)}"><td><b>${classIconHtml(char)} ${escapeHtml(char.nick)}</b></td><td data-chest-count="${escapeHtml(char.id)}">${count === null ? 'Не проверено — нажмите «Проверить сайт»' : `<b>${count}</b> шт.`}</td><td data-cell="${escapeHtml(char.id)}">${row ? cellHtml(row) : 'Не проверено'}</td><td data-caravan-quantity="${escapeHtml(char.id)}" hidden></td></tr>`;
            })
            .join('')}</tbody></table></div>`;
        },
        apply(ids) {
          selected.clear();
          ids.forEach(id => selected.add(id));
          renderForm();
        }
      },
      { initialMode: ids.length ? 'manual' : 'logged' }
    );
  }

  function quickSelect(kind) {
    if (kind === 'none') selected.clear();
    if (kind === 'all') state.characters.forEach(c => selected.add(c.id));
    if (kind === 'logged') state.characters.filter(c => c.isLoggedIn === true).forEach(c => selected.add(c.id));
    dlg.body.querySelector('#caravan-list').innerHTML = listHtml();
    updateCount();
  }

  /* ------------------- сундуки и выбор наград --------------------- */

  function accountMap(chars) {
    const map = {};
    for (const row of lastRows) if (row.accountKey) map[row.charId] = 'chest:' + row.accountKey;
    return map;
  }

  function scannedGroups(chars = lastChars) {
    return groupAccounts(chars, accountMap(chars));
  }

  function chestsForGroup(group) {
    const seen = new Set();
    const out = [];
    for (const member of group.members) {
      const row = lastRows.find(r => r.charId === member.id);
      for (const chest of row?.chests || []) {
        if (!chest.cartId || seen.has(chest.cartId)) continue;
        seen.add(chest.cartId);
        out.push(chest);
      }
    }
    return out;
  }

  function rewardChip(reward, extra = '') {
    const parsed = parseRewardText(reward);
    return `<span class="chest-reward-chip">${siteItemIconHtml('', parsed.name)}<span>${escapeHtml(parsed.name)}${
      parsed.qty > 1 ? ` <b>×${parsed.qty}</b>` : ''
    }</span>${extra}</span>`;
  }

  function inventoryHtml() {
    if (!currentCards.length) return '';
    const groups = scannedGroups();
    const cards = currentCards
      .map(card => {
        const cardGroups = groups.filter(group =>
          chestsForGroup(group).some(chest => chestTypeKey(chest) === card.key)
        );
        const count = cardGroups.reduce(
          (n, group) => n + chestsForGroup(group).filter(chest => chestTypeKey(chest) === card.key).length,
          0
        );
        const nicks = cardGroups.map(group => group.members.map(member => member.nick).join(' / '));
        const until = card.untils?.[0] ? ` · до ${card.untils[0]}` : '';
        const modeNote = card.mode === 'one' ? `выбрать 1 из ${card.rewards.length}` : 'выдаются все награды';
        return `<article class="chest-card">
          <div class="chest-card-head">
            ${siteItemIconHtml(card.image, card.name)}
            <div class="chest-card-title">
              <b>${escapeHtml(card.name)}</b>
              <small class="promo-muted">${escapeHtml(`${modeNote}${count > 1 ? ` · ${count} шт.` : ''}${until}`)}</small>
            </div>
          </div>
          <div class="chest-card-contents">
            <span class="promo-muted">Что внутри:</span>
            ${card.rewards.length ? card.rewards.map(reward => `<span class="chest-card-reward">${rewardChip(reward)}</span>`).join('') : '<span class="promo-muted">сайт не показал список наград</span>'}
          </div>
          <div class="promo-muted chest-card-accounts">Аккаунты: ${escapeHtml(nicks.join(', '))}</div>
        </article>`;
      })
      .join('');
    return `<section class="chest-inventory"><h4>Какие сундуки есть</h4><div class="chest-card-list">${cards}</div></section>`;
  }

  function filterWishlistToCard(list, card) {
    const available = new Set(card?.rewards || []);
    return normalizeWishlist(list).filter(reward => !available.size || available.has(reward));
  }

  /** Настройки сундука: сохранённые для него или прежний общий выбор как запасной вариант. */
  function chestRulesView(card) {
    const stored = rules.chests?.[card.key];
    if (stored) {
      stored.default = normalizeWishlist(stored.default);
      stored.overrides = normalizeOverrideList(stored.overrides);
      return stored;
    }
    return {
      default: filterWishlistToCard(rules.default, card),
      overrides: normalizeOverrideList(rules.overrides)
        .map(item => ({ ...item, rewards: filterWishlistToCard(item.rewards, card) }))
        .filter(item => item.rewards.length)
    };
  }

  function ensureChestRules(card) {
    if (!rules.chests) rules.chests = {};
    if (!rules.chests[card.key]) {
      const view = chestRulesView(card);
      rules.chests[card.key] = {
        default: [...view.default],
        overrides: view.overrides.map(item => ({ ...item, rewards: [...item.rewards] }))
      };
    }
    const cfg = rules.chests[card.key];
    cfg.default = normalizeWishlist(cfg.default);
    cfg.overrides = normalizeOverrideList(cfg.overrides);
    return cfg;
  }

  function choiceCardByKey(key) {
    return currentCards.find(card => card.key === key && card.mode === 'one' && card.rewards.length > 1) || null;
  }

  function wishlistOf(card, kind, overrideId = null) {
    const view = chestRulesView(card);
    if (kind === 'default') return view.default;
    const item = view.overrides.find(entry => entry.id === String(overrideId ?? ''));
    return item ? item.rewards : null;
  }

  function wishlistForEdit(card, kind, overrideId = null) {
    const cfg = ensureChestRules(card);
    if (kind === 'default') return cfg.default;
    const item = cfg.overrides.find(entry => entry.id === String(overrideId ?? ''));
    return item ? item.rewards : null;
  }

  function wishlistEditorHtml(card, kind, overrideId = null) {
    const selected = normalizeWishlist(wishlistOf(card, kind, overrideId) || []);
    const available = new Set(card.rewards);
    const chosen = selected.filter(reward => available.has(reward));
    const dataAttrs = `data-wish-chest="${escapeHtml(card.key)}" data-wish-kind="${kind}"${
      overrideId ? ` data-wish-id="${escapeHtml(overrideId)}"` : ''
    }`;
    const options = card.rewards
      .map(reward => {
        const parsed = parseRewardText(reward);
        const pos = chosen.indexOf(reward);
        const checked = pos !== -1;
        return `<label class="chest-wish-option${checked ? ' is-checked' : ''}">
          <input type="checkbox" data-wish-toggle ${dataAttrs} data-wish-reward="${escapeHtml(reward)}"${checked ? ' checked' : ''}>
          ${siteItemIconHtml('', parsed.name)}
          <span>${escapeHtml(parsed.name)}${parsed.qty > 1 ? ` <b>×${parsed.qty}</b>` : ''}</span>
          ${checked ? `<i class="chest-wish-pos">${pos + 1}</i>` : ''}
        </label>`;
      })
      .join('');
    const order = chosen.length
      ? `<div class="chest-wish-order"><span class="promo-muted">Порядок выбора (первая подходящая):</span>${chosen
          .map((reward, index) => {
            const parsed = parseRewardText(reward);
            return `<span class="chest-wish-chip">${siteItemIconHtml('', parsed.name)}<span>${index + 1}. ${escapeHtml(parsed.name)}</span>
              <button type="button" class="btn ghost small" data-wish-move="up" ${dataAttrs} data-wish-reward="${escapeHtml(reward)}"${index === 0 ? ' disabled' : ''} title="Выше">↑</button>
              <button type="button" class="btn ghost small" data-wish-move="down" ${dataAttrs} data-wish-reward="${escapeHtml(reward)}"${index === chosen.length - 1 ? ' disabled' : ''} title="Ниже">↓</button>
            </span>`;
          })
          .join('')}</div>`
      : '<p class="promo-muted">Пока ничего не выбрано — отметьте хотя бы одну награду.</p>';
    return `<div class="chest-wish-editor"><div class="chest-wish-options">${
      options || '<p class="promo-muted">В этом сундуке нет наград с выбором.</p>'
    }</div>${order}</div>`;
  }

  function overrideProfileHtml(card, item) {
    const parties = state.parties || [];
    const chars = [...state.characters].sort(byNick);
    const scope = item.scope === 'party' ? 'party' : 'character';
    const targets = scope === 'party' ? parties : chars;
    const targetOptions = targets.length
      ? targets
          .map(
            target =>
              `<option value="${escapeHtml(target.id)}"${String(item.targetId) === String(target.id) ? ' selected' : ''}>${escapeHtml(scope === 'party' ? target.name : target.nick)}</option>`
          )
          .join('')
      : '<option value="">— нет —</option>';
    return `<div class="chest-choice-block" data-choice-profile="${escapeHtml(item.id)}">
      <div class="chest-choice-head">
        <b>Исключение</b>
        <select data-choice-field="scope" aria-label="Кому исключение"><option value="character"${scope === 'character' ? ' selected' : ''}>Персонаж</option><option value="party"${scope === 'party' ? ' selected' : ''}>Пати</option></select>
        <select data-choice-field="target" aria-label="Кого">${targetOptions}</select>
        <button type="button" class="btn ghost small" data-choice-remove="${escapeHtml(item.id)}">Убрать</button>
      </div>
      ${wishlistEditorHtml(card, 'override', item.id)}
    </div>`;
  }

  function chestRulesBlockHtml(card) {
    const cfg = chestRulesView(card);
    const overrides = cfg.overrides.map(item => overrideProfileHtml(card, item)).join('');
    const parsed = parseRewardText(card.name);
    return `<div class="chest-choice-block chest-rules-card" data-chest-rules="${escapeHtml(card.key)}">
      <div class="chest-choice-head">
        <b class="chest-rule-type">${siteItemIconHtml(card.image, parsed.name)} ${escapeHtml(card.name)}</b>
        <span class="promo-muted">выбрать 1 из ${card.rewards.length}</span>
      </div>
      <div class="chest-rules-defaults">
        <div class="chest-choice-head"><b>Основной выбор</b><span class="promo-muted">для всех, у кого нет исключения</span></div>
        ${wishlistEditorHtml(card, 'default')}
      </div>
      <div class="chest-rules-exceptions">
        <div class="chest-choice-head"><b>Исключения</b><span class="promo-muted">для пати или персонажа</span></div>
        ${overrides || '<p class="promo-muted">Исключений нет — выберут по основному выбору этого сундука.</p>'}
        <button type="button" class="btn ghost small" data-choice-add data-choice-chest="${escapeHtml(card.key)}">+ Исключение для этого сундука</button>
      </div>
    </div>`;
  }

  /** Разобрать выбор наград для всех просканированных аккаунтов. */
  function evaluateRules() {
    const cards = currentCards.filter(card => card.mode === 'one' && card.rewards.length > 1);
    const groups = scannedGroups();
    const byCard = new Map(cards.map(card => [card.key, []]));
    const choices = new Map();
    const issues = [];
    for (const group of groups) {
      const chests = chestsForGroup(group);
      const nicks = group.members.map(member => member.nick).join(', ');
      for (const card of cards) {
        if (!chests.some(chest => chestTypeKey(chest) === card.key)) continue;
        const res = resolveAccountChoice(
          rules,
          card.rewards,
          group.members.map(member => ({
            id: member.id,
            nick: member.nick,
            partyIds: member.partyIds || []
          })),
          card.key
        );
        byCard.get(card.key).push({ group, card, ...res });
        if (res.conflict) {
          const details = res.results
            .map(r => {
              if (r.conflict) return `${r.nick}: конфликт исключений`;
              return r.reward ? `${r.nick}: ${r.reward}` : `${r.nick}: нет подходящей награды`;
            })
            .join('; ');
          issues.push({
            kind: 'conflict',
            text: `«${card.name}»: у ${nicks} один аккаунт, но разный выбор (${details}) — нужна одна награда на аккаунт`
          });
        } else if (res.missing) {
          issues.push({
            kind: 'missing',
            text: `«${card.name}»: для ${nicks} нет выбранной награды из списка желаний`
          });
        } else if (res.reward) {
          choices.set(`${group.siteKey}|${card.key}`, res.reward);
        }
      }
    }
    return { byCard, groups, choices, issues };
  }

  function rulesSectionHtml() {
    if (!currentCards.length) return '';
    rulesState = evaluateRules();
    const parts = [inventoryHtml()];
    const choiceCards = currentCards.filter(card => card.mode === 'one' && card.rewards.length > 1);
    if (!choiceCards.length) {
      return `${parts[0]}<p class="promo-muted">Сундуков с выбором одной награды нет — все найденные сундуки выдадут награды целиком.</p>`;
    }
    const preview = choiceCards
      .map(card => {
        const entries = rulesState.byCard.get(card.key) || [];
        const byReward = new Map();
        const bad = [];
        for (const entry of entries) {
          const nicks = entry.group.members.map(member => member.nick).join(' / ');
          if (entry.conflict) {
            bad.push(`«${card.name}»: ${nicks} — разный выбор у одного аккаунта`);
            continue;
          }
          if (entry.missing) {
            bad.push(`«${card.name}»: ${nicks} — нет подходящей награды в списке желаний`);
            continue;
          }
          if (!byReward.has(entry.reward)) byReward.set(entry.reward, []);
          byReward.get(entry.reward).push(nicks);
        }
        const lines = [...byReward.entries()]
          .map(
            ([reward, nicks]) =>
              `<li>${rewardChip(reward)} — ${escapeHtml(nicks.join(', '))} <span class="promo-muted">(${nicks.length} акк.)</span></li>`
          )
          .join('');
        return `<div class="chest-rule-preview-type">
          <div class="chest-rule-preview-title">${siteItemIconHtml(card.image, card.name)} ${escapeHtml(card.name)}</div>
          ${lines ? `<ul class="chest-rule-preview-list">${lines}</ul>` : ''}
          ${bad.map(line => `<div class="promo-warn">⚠ ${escapeHtml(line)}</div>`).join('')}
        </div>`;
      })
      .join('');
    parts.push(`<section class="chest-choice-setup">
      <h4>Что выбирать из сундуков</h4>
      <p class="promo-muted">Настройки каждого сундука отдельно: отметьте желаемые награды этого сундука в порядке приоритета и при необходимости добавьте свои исключения для пати или персонажа. Приложение возьмёт первую подходящую награду из списка этого сундука; новые сундуки подхватятся сами.</p>
      ${choiceCards.map(chestRulesBlockHtml).join('')}
      ${
        rulesState.issues.length
          ? `<div class="chest-rule-issues">${rulesState.issues.map(issue => `<div class="promo-warn">⚠ ${escapeHtml(issue.text)}</div>`).join('')}</div>`
          : ''
      }
      <div class="chest-rule-preview"><b>Что получат аккаунты</b>${
        preview || '<p class="promo-muted">Нет сундуков с выбором.</p>'
      }</div>
    </section>`);
    return parts.join('');
  }

  function refreshRulesUI() {
    const host = dlg.body.querySelector('[data-caravan-rules]');
    if (!host) return;
    host.innerHTML = rulesSectionHtml();
  }

  function choicesForGroup(group, state) {
    const out = {};
    for (const chest of chestsForGroup(group)) {
      if (chest.mode !== 'one') continue;
      if (chest.rewards.length === 1) {
        out[chest.cartId] = [chest.rewards[0]];
        continue;
      }
      const reward = state.choices.get(`${group.siteKey}|${chestTypeKey(chest)}`);
      if (reward) out[chest.cartId] = [reward];
    }
    return out;
  }

  /* --------------------------- запуск ---------------------------- */

  async function start(chars, { dry = false, historyReports = [] } = {}) {
    const { scriptSettings } = await import('../sync/syncManager.js');
    const { retries, retryDelayMs } = scriptSettings();
    const { browserSlots } = await import('../sync/queue.js');
    const { invoke } = await import('@tauri-apps/api/core');

    dlg.body.querySelectorAll('[data-caravan-limit],[name=caravan-amount]').forEach(input => {
      input.disabled = true;
    });
    const task = startTask(`🧰 Сундуки и награды${dry ? ' (только подсчёт)' : ''}: ${chars.length} перс.`, {
      total: chars.length,
      cancelable: true
    });
    const signal = { cancelled: false };
    running = signal;
    signal.stop = () => task.stop();
    task.onCancel(() => {
      signal.cancelled = true;
    });
    // Ждём своей очереди: пока идёт другой скрипт, работу не начинаем
    await task.waitTurn();
    task.watch(...chars.map(c => `char:${c.id}`));
    await task.ready?.();
    task.setStep(`${chars.length} перс., по ${browserSlots.max} одновременно, повторов до ${retries}`);

    let choicesByChar = {};
    if (!dry) {
      currentCards = collectChestCards(lastRows);
      currentRewards = collectChoiceRewards(currentCards);
      rulesState = currentRewards.length ? evaluateRules() : null;
      if (rulesState) {
        for (const char of chars) {
          const group = rulesState.groups.find(g => g.members.some(m => m.id === char.id));
          if (group) choicesByChar[char.id] = choicesForGroup(group, rulesState);
        }
      }
    }
    renderRunning(chars, signal, dry);

    let rows;
    const finishedRows = [];
    try {
      rows = await runCaravanBatch({
        chars,
        dryRun: dry,
        limits: openAll ? undefined : limits,
        accountKeys: Object.fromEntries(lastRows.filter(r => r.accountKey).map(r => [r.charId, r.accountKey])),
        choicesByChar,
        signal,
        task,
        invokeFn: invoke,
        retries,
        retryDelayMs,
        onStart: char => {
          if (alive()) setCell(char.id, '<span class="promo-muted">🌐 работаю…</span>');
        },
        onRow: (row, done, all) => {
          finishedRows.push(row);
          task.setScriptReport(makeScriptReport('caravan', finishedRows, { dryRun: dry }));
          if (alive()) updateRunning(row, done, all);
        }
      });
    } finally {
      running = null;
    }

    task.setScriptReport(makeScriptReport('caravan', rows, { dryRun: dry }));
    task.finish(summaryText(rows, { dry, stopped: signal.cancelled }), taskLevel(rows));
    lastReports = [...historyReports, { ...makeScriptReport('caravan', rows, { dryRun: dry }), at: task.startedAt }];
    if (!dry && !openAll) {
      for (const row of rows) limits[row.charId] = Math.max(0, (limits[row.charId] || 0) - row.opened);
    }
    lastRows = dry
      ? rows
      : rows.map(row => ({
          ...row,
          ...(row.accountKey ? {} : { accountKey: lastRows.find(old => old.charId === row.charId)?.accountKey })
        }));
    lastChars = chars;
    lastDry = dry;
    if (dry) {
      openAll = true;
      for (const row of rows) limits[row.charId] = row.found || 0;
    }
    if (alive()) renderResults(signal.cancelled);
  }

  const setCell = (charId, html) => {
    const td = [...dlg.body.querySelectorAll('[data-cell]')].find(el => el.dataset.cell === charId);
    if (td) td.innerHTML = html;
  };

  function renderRunning(chars, signal, dry) {
    dlg.sub.textContent = dry
      ? '👁 Только подсчёт: инвентарь открывается, сундуки считаются, ничего не нажимается.'
      : 'Идёт открытие: персонажи обрабатываются несколько одновременно, сундуки у каждого — по очереди.';
    dlg.body.querySelector('.caravan-plan-outcome')?.remove();
    const side = dlg.body.querySelector('.sp-side');
    if (side) {
      side.inert = true;
      side.classList.add('is-locked');
    }
    const progress = dlg.body.querySelector('[data-caravan-progress]');
    if (progress) progress.innerHTML = progressHtml('caravan-progress', 0, chars.length);
    const active = new Set(chars.map(char => char.id));
    dlg.body.querySelectorAll('[data-cell]').forEach(cell => {
      cell.textContent = active.has(cell.dataset.cell) ? 'В очереди' : 'Не выбран для этого запуска';
    });
    dlg.foot.innerHTML = `<span class="promo-muted sd-foot-spacer">«Стоп» прерывает текущую работу. Уже отправленный запрос мог выполниться; неизвестный результат не повторяется.</span>
      <button class="btn danger" data-act="stop">⏹ Стоп</button>`;
    dlg.foot.querySelector('[data-act="stop"]').onclick = e => {
      signal.stop?.();
      signal.cancelled = true;
      e.currentTarget.disabled = true;
      e.currentTarget.textContent = '⏳ Останавливаю…';
    };

    // Preserve the plan/table and its scroll position; only row cells change.
  }

  function updatePlanRow(row) {
    if (row.accountKey) knownAccounts.set(row.charId, row.accountKey);
    setCell(row.charId, cellHtml(row));
    const known = ['dry_run', 'nothing', 'success', 'partial'].includes(row.status);
    const remaining = known ? Math.max(0, row.found - row.opened) : null;
    for (const cell of dlg.body.querySelectorAll('[data-chest-count]')) {
      const id = cell.dataset.chestCount;
      if (id !== row.charId && (!row.accountKey || knownAccounts.get(id) !== row.accountKey)) continue;
      cell.textContent = remaining === null ? 'Результат не подтверждён' : `${remaining} шт.`;
    }
  }
  function updateRunning(row, done, total) {
    updatePlanRow(row);
    setProgress(dlg.body, 'caravan-progress', done, total);
  }

  /* ------------------------- результаты -------------------------- */

  /** Итог запуска чистыми чипами — только то, что действительно было. */
  const resultChips = (s, dry) =>
    chipsHtml(
      dry
        ? [
            { icon: '👁', label: 'сундуков найти', value: s.found, tone: 'ok' },
            { icon: '➖', label: 'без сундуков', value: s.nothing },
            { icon: '🔴', label: 'нет входа на сайт', value: s.noLogin, tone: 'err' },
            { icon: '❌', label: 'проблем', value: s.failed + s.challenge, tone: 'err' }
          ]
        : [
            { icon: '📦', label: 'открыто сундуков', value: s.opened, tone: 'ok' },
            { icon: '⚠️', label: 'открыто не всё', value: s.partial, tone: 'warn' },
            { icon: '➖', label: 'без сундуков', value: s.nothing },
            { icon: '🔴', label: 'нет входа на сайт', value: s.noLogin, tone: 'err' },
            { icon: '❓', label: 'не проверено', value: s.unknown, tone: 'warn' },
            { icon: '❌', label: 'ошибок', value: s.failed, tone: 'err' },
            { icon: '⏭', label: 'не выполнено', value: s.notRun }
          ]
    );

  function renderResults(stopped) {
    const s = summarize(lastRows);
    dlg.sub.textContent = summaryText(lastRows, { dry: lastDry, stopped });
    const side = dlg.body.querySelector('.sp-side');
    if (side) {
      side.inert = false;
      side.classList.remove('is-locked');
    }
    lastRows.forEach(updatePlanRow);
    dlg.body.querySelector('.caravan-plan-outcome')?.remove();
    if (lastDry) {
      currentCards = collectChestCards(lastRows);
      currentRewards = collectChoiceRewards(currentCards);
    }
    rulesState = lastDry && currentRewards.length ? evaluateRules() : null;
    const outcome = document.createElement('section');
    outcome.className = 'caravan-plan-outcome';
    const hasOpened = !lastDry && lastRows.some(row => Number(row.opened) > 0);
    outcome.innerHTML = `
      ${resultChips(s, lastDry)}
      ${
        lastDry
          ? `<section class="caravan-open-settings"><h4>Сколько сундуков открыть</h4><label><input type="radio" name="caravan-amount" value="all" ${openAll ? 'checked' : ''}> Открыть все найденные</label><label><input type="radio" name="caravan-amount" value="count" ${openAll ? '' : 'checked'}> Указать количество по аккаунтам</label></section>`
          : ''
      }
      ${
        lastDry
          ? '<p class="promo-muted">Ничего не открыто и не нажато. Если сундуки найдены — можно открывать по-настоящему. Это только открытие сундуков на сайте; передача наград в игру — отдельно в «Передаче предметов».</p>'
          : '<p class="promo-muted">Сундуки открыты на сайте. Награды теперь можно передать в игру в окне «Передача предметов».</p>'
      }
      ${lastDry ? '<div class="caravan-rules-host" data-caravan-rules></div>' : ''}
      ${s.unknown ? '<p class="promo-warn">❓ Результат не подтверждён: кнопка могла быть нажата. Проверьте инвентарь на сайте; автоматически такие строки не повторяются.</p>' : ''}
      ${s.partial ? '<p class="promo-warn">⚠ Часть сундуков осталась в инвентаре: «Повторить» откроет только их.</p>' : ''}`;
    dlg.body.querySelector('.sp-main').append(outcome);
    if (lastDry) refreshRulesUI();
    const found = lastDry && s.found > 0;
    const quantityHead = dlg.body.querySelector('[data-caravan-quantity-head]');
    if (quantityHead) quantityHead.hidden = !found;
    const reps = new Map(accountRepresentatives(lastChars).map(c => [c.id, c]));
    const rowsById = new Map(lastRows.map(row => [row.charId, row]));
    dlg.body.querySelectorAll('[data-caravan-quantity]').forEach(cell => {
      cell.hidden = !found;
      const id = cell.dataset.caravanQuantity;
      const row = rowsById.get(id);
      cell.innerHTML =
        reps.has(id) && row?.found > 0
          ? `<input class="input" type="number" min="0" max="${row.found}" step="1" data-caravan-limit="${escapeHtml(id)}" value="${openAll ? row.found : limits[id] || 0}" aria-label="Открыть сундуков: ${escapeHtml(reps.get(id).nick)}"><small>из ${row.found}; все предметы внутри</small>`
          : row?.found > 0
            ? 'Общий инвентарь аккаунта'
            : '—';
    });
    dlg.foot.innerHTML = `
      <button class="btn ghost" data-act="back">← К списку</button>
      <button class="btn secondary" data-act="report">📋 Таблица действий</button>
      <span class="sd-foot-spacer"></span>
      ${
        hasOpened
          ? '<button class="btn primary" data-act="to-transfer">➡ Перейти к передаче предметов</button>'
          : found
            ? '<button class="btn primary" data-act="real">📦 Открыть найденные сундуки</button>'
            : ''
      }
      ${
        lastDry
          ? '<button class="btn secondary" data-act="dry-again">👁 Ещё раз</button>'
          : `<button class="btn secondary" data-act="retry" ${s.rerun ? '' : 'disabled'}>🔁 Повторить${s.rerun ? ` (${s.rerun})` : ''}</button>`
      }
      <button class="btn ${found || hasOpened ? 'ghost' : 'primary'}" data-act="close">Закрыть</button>`;

    layoutScriptWorkspace(dlg);
  }

  /* ------------------------- события ------------------------------ */

  function updateAmount(t) {
    if (running || confirming) return true;
    if (t.name === 'caravan-amount') {
      openAll = t.value === 'all';
      dlg.body.querySelectorAll('[data-caravan-limit]').forEach(n => {
        if (openAll) {
          n.setCustomValidity('');
          n.value = n.max;
          limits[n.dataset.caravanLimit] = Number(n.max);
        }
      });
      return true;
    }
    if (t.matches('[data-caravan-limit]')) {
      openAll = false;
      dlg.body.querySelectorAll('[name=caravan-amount]').forEach(radio => {
        radio.checked = radio.value === 'count';
      });
      const n = Number(t.value),
        max = Number(t.max);
      if (Number.isSafeInteger(n) && n >= 0 && n <= max) {
        limits[t.dataset.caravanLimit] = n;
        t.setCustomValidity('');
      } else t.setCustomValidity('Введите целое число в пределах найденного количества');
      return true;
    }
    return false;
  }
  dlg.body.addEventListener('input', e => {
    if (updateAmount(e.target)) return;
    if (e.target.id === 'caravan-search') {
      search = e.target.value;
      dlg.body.querySelector('#caravan-list').innerHTML = listHtml();
    }
  });
  dlg.body.addEventListener('change', e => {
    const t = e.target;
    if (updateAmount(t)) return;
    if (t.matches('[data-wish-toggle]')) {
      const block = t.closest('[data-chest-rules]');
      const card = choiceCardByKey(block?.dataset.chestRules || '');
      if (!card) return;
      const kind = t.dataset.wishKind === 'override' ? 'override' : 'default';
      const reward = t.dataset.wishReward;
      const list = wishlistForEdit(card, kind, t.dataset.wishId || null);
      if (!list) return;
      if (t.checked) {
        if (!list.includes(reward)) list.push(reward);
      } else {
        const index = list.indexOf(reward);
        if (index !== -1) list.splice(index, 1);
      }
      saveRules(rules);
      refreshRulesUI();
      return;
    }
    if (t.matches('[data-choice-field]')) {
      const chestBlock = t.closest('[data-chest-rules]');
      const card = choiceCardByKey(chestBlock?.dataset.chestRules || '');
      const profileBlock = t.closest('[data-choice-profile]');
      if (!card || !profileBlock) return;
      const cfg = ensureChestRules(card);
      const item = cfg.overrides.find(entry => entry.id === String(profileBlock.dataset.choiceProfile || ''));
      if (!item) return;
      const field = t.dataset.choiceField;
      if (field === 'scope') {
        item.scope = t.value === 'party' ? 'party' : 'character';
        const targets = item.scope === 'party' ? state.parties || [] : [...state.characters].sort(byNick);
        item.targetId = String(targets[0]?.id ?? '');
      } else if (field === 'target') {
        item.targetId = String(t.value ?? '');
      }
      saveRules(rules);
      refreshRulesUI();
      return;
    }
    if (t.matches('[data-id]')) {
      if (t.checked) selected.add(t.dataset.id);
      else selected.delete(t.dataset.id);
      updateCount();
    }
  });
  dlg.body.addEventListener('click', e => {
    const add = e.target.closest('[data-choice-add]');
    if (add) {
      const chestKey = add.dataset.choiceChest || add.closest('[data-chest-rules]')?.dataset.chestRules || '';
      const card = choiceCardByKey(chestKey);
      if (!card) return;
      const chars = [...state.characters].sort(byNick);
      const target = chars.find(c => selected.has(c.id)) || chars[0];
      if (target) {
        const cfg = ensureChestRules(card);
        cfg.overrides.push({
          id: `wish${Date.now().toString(36)}-${wishSeq++}`,
          scope: 'character',
          targetId: String(target.id),
          rewards: []
        });
        saveRules(rules);
        refreshRulesUI();
      }
      return;
    }
    const remove = e.target.closest('[data-choice-remove]');
    if (remove) {
      const chestBlock = remove.closest('[data-chest-rules]');
      const card = choiceCardByKey(chestBlock?.dataset.chestRules || '');
      if (card) {
        const cfg = ensureChestRules(card);
        const id = String(remove.dataset.choiceRemove || '');
        const index = cfg.overrides.findIndex(item => item.id === id);
        if (index !== -1) cfg.overrides.splice(index, 1);
        saveRules(rules);
        refreshRulesUI();
      }
      return;
    }
    const move = e.target.closest('[data-wish-move]');
    if (move) {
      const chestBlock = move.closest('[data-chest-rules]');
      const card = choiceCardByKey(chestBlock?.dataset.chestRules || '');
      if (!card) return;
      const kind = move.dataset.wishKind === 'override' ? 'override' : 'default';
      const list = wishlistForEdit(card, kind, move.dataset.wishId || null);
      const reward = move.dataset.wishReward;
      if (list) {
        const index = list.indexOf(reward);
        const next = move.dataset.wishMove === 'up' ? index - 1 : index + 1;
        if (index !== -1 && next >= 0 && next < list.length) {
          [list[index], list[next]] = [list[next], list[index]];
          saveRules(rules);
          refreshRulesUI();
        }
      }
      return;
    }
    const q = e.target.closest('[data-q]');
    if (q) quickSelect(q.dataset.q);
  });

  function rulesBrief() {
    if (!rulesState || !currentCards.length) return '';
    const parts = [];
    for (const card of currentCards.filter(item => item.mode === 'one' && item.rewards.length > 1)) {
      const rewards = [...new Set((rulesState.byCard.get(card.key) || []).map(entry => entry.reward).filter(Boolean))];
      if (rewards.length) parts.push(`«${card.name}»: ${rewards.join(', ')}`);
    }
    return parts.join('; ');
  }

  /** Подтверждение перед настоящим запуском: сундуки открываются необратимо. */
  let confirming = false;
  const confirmRun = async chars => {
    if (confirming || running) return false;
    confirming = true;
    try {
      const brief = rulesBrief();
      return await confirmModal({
        title: 'Открыть сундуки на сайте?',
        text:
          `Персонажей: ${chars.length}. ${openAll ? 'Открыть все найденные сундуки (до 500 за запуск).' : `Количество: ${chars.map(c => `${c.nick}: ${limits[c.id]}`).join(', ')}.`} ` +
          `${brief ? `Награды: ${brief}. ` : ''}В сундуках будут отмечены выбранные награды и нажато «Перевести» — сундуки откроются на сайте, награды попадут в список передачи. Передача в игру выполняется отдельно в окне «Передача предметов».`,
        okText: `Открыть сундуки (${chars.length})`,
        danger: true
      });
    } finally {
      confirming = false;
    }
  };

  /**
   * Выбирает одного представителя каждого известного аккаунта сайта.
   * Сохранённый статус не запрещает реальную проверку сайта.
   */
  function accountRepresentatives(chars) {
    // Saved status may be stale. The real website, not GameCenter or a dot, decides.
    const map = {};
    for (const row of lastRows) {
      if (row.accountKey) map[row.charId] = 'caravan:' + row.accountKey;
    }
    return groupAccounts(chars, map).map(g => g.members[0]);
  }

  dlg.foot.addEventListener('click', async e => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'close') {
      dlg.close();
      return;
    }
    if (act === 'back') {
      renderForm();
      return;
    }
    if (act === 'report') {
      openScriptStatistics(lastReports, {
        title: '📋 Таблица действий: сундуки',
        note: 'Результаты запуска и его повторов: отдельно показано, какие сундуки открыты и какие остались непроверенными.'
      });
      return;
    }
    if (act === 'dry-again') {
      const again = lastChars;
      if (again?.length) await start(again, { dry: true });
      return;
    }
    if (act === 'real') {
      currentCards = collectChestCards(lastRows);
      currentRewards = collectChoiceRewards(currentCards);
      rulesState = currentRewards.length ? evaluateRules() : null;
      if (rulesState?.issues?.length) {
        toast(rulesState.issues[0].text, 'warning');
        return;
      }
      const found = accountRepresentatives(lastChars).filter(
        c => (lastRows.find(r => r.charId === c.id)?.found || 0) > 0
      );
      if ([...dlg.body.querySelectorAll('[data-caravan-limit]')].some(n => !n.checkValidity())) {
        toast('Проверьте количество сундуков', 'warning');
        return;
      }
      const chosen = found.filter(c => openAll || limits[c.id] > 0);
      const chars = chosen.length ? await accountRepresentatives(chosen) : null;
      if (!chars?.length) {
        toast('Укажите количество хотя бы для одного аккаунта', 'warning');
        return;
      }
      if (chars.some(c => !lastRows.find(row => row.charId === c.id)?.accountKey)) {
        toast('Сайт не сообщил аккаунт инвентаря. Открытие не запущено; проверьте сайт и вход заново.', 'warning');
        return;
      }
      if (!running && (await confirmRun(chars))) await start(chars);
      return;
    }
    if (act === 'to-transfer') {
      const ids = lastChars.map(char => char.id);
      dlg.close();
      const { openTransferDialog } = await import('./transfer.js');
      openTransferDialog({ ids });
      return;
    }
    if (act === 'retry') {
      const rerun = lastChars.filter(
        c => (openAll || limits[c.id] > 0) && isRerunnable(lastRows.find(r => r.charId === c.id))
      );
      const again = rerun.length ? await accountRepresentatives(rerun) : null;
      if (again?.length && (await confirmRun(again))) await start(again, { historyReports: lastReports });
      return;
    }
    if (act === 'start') return;
    if (act === 'dry') {
      const picked = selectedChars();
      if (!picked.length) {
        toast('Выберите хотя бы одного персонажа', 'warning');
        return;
      }
      const chars = picked;
      if (!chars?.length) return;
      if (act === 'dry') {
        await start(chars, { dry: true });
        return;
      }
      if (await confirmRun(chars)) await start(chars);
    }
  });

  renderForm();
  return dlg;
}
