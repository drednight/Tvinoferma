// js/modules/characters/filters.js
// Фильтры списка персонажей. Варианты выпадающих списков (классы, пати, теги) собираются
// из актуального state.characters при КАЖДОЙ отрисовке, а не один раз при старте (issue #2).

import { escapeHtml } from '../../core/utils.js';
import { normalizeGameMoney } from '../../core/gameMoney.js';
import { SKIES } from '../../core/constants.js';
import { NO_PARTY, isInParty } from '../parties/membership.js';
import { realmLevelFromSky } from './skyProgress.js';

export const NO_SKY = '__none__';
export const SKY_SORT_DESC = 'sky-desc';
export const SKY_SORT_ASC = 'sky-asc';
export const SKY_MIN_PREFIX = 'min:';

const SKY_FILTER_OPTIONS = [
  { value: SKY_SORT_DESC, label: 'Уровень неба: от большего к меньшему' },
  { value: SKY_SORT_ASC, label: 'Уровень неба: от меньшего к большему' },
  ...SKIES.map((name, index) => {
    const from = index * 10 + 1;
    return {
      value: `${SKY_MIN_PREFIX}${from}`,
      label: index === SKIES.length - 1 ? `Выше Неба Величия · ${name} (${from}–100)` : `${name} и выше (${from}–100)`
    };
  }).reverse(),
  { value: NO_SKY, label: 'Без неба' }
];

export const MONEY_SORT_VALUES = ['', 'gold-desc', 'gold-asc', 'silver-desc', 'silver-asc'];
const MONEY_SORTS = {
  'gold-desc': { field: 'gameGold', dir: -1 },
  'gold-asc': { field: 'gameGold', dir: 1 },
  'silver-desc': { field: 'gameSilver', dir: -1 },
  'silver-asc': { field: 'gameSilver', dir: 1 }
};

/**
 * Сортирует персонажей по золоту или серебру из инвентаря.
 * Пустой режим — не менять порядок (вариант «Все»). При равных суммах — по нику.
 * @param {any[]} chars
 * @param {string} mode
 */
export function sortCharactersByMoney(chars, mode = '') {
  const spec = MONEY_SORTS[mode];
  const list = [...(chars || [])];
  if (!spec) return list;
  const amount = c => normalizeGameMoney(spec.field === 'gameGold' ? c?.gameGold : c?.gameSilver);
  return list.sort((a, b) => {
    const diff = (amount(a) - amount(b)) * spec.dir;
    return diff || String(a?.nick || '').localeCompare(String(b?.nick || ''), 'ru');
  });
}

/** Уникальные непустые значения по алфавиту (без учёта регистра букв ru). */
export function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ru'));
}

/**
 * Перестраивает <option> у <select>, сохраняя выбранное значение.
 * Если выбранного значения больше нет (удалили последнего персонажа класса, переименовали пати),
 * фильтр сбрасывается на «Все…». Возвращает итоговое значение.
 * @param {HTMLSelectElement} select
 * @param {{ allLabel: string, fixed?: {value:string,label:string}[], values: string[], prefix?: string }} opts
 */
export function fillFilterSelect(select, { allLabel, fixed = [], values, prefix = '' }) {
  if (!select) return '';
  const current = select.value;
  // values — строки или { value, label } (для пати: значение — id, подпись — название)
  const options = [
    { value: '', label: allLabel },
    ...fixed,
    ...values.map(v =>
      typeof v === 'object' ? { value: v.value, label: prefix + v.label } : { value: v, label: prefix + v }
    )
  ];
  // Не трогаем DOM, если список вариантов не изменился (иначе открытый выпадающий список «моргает»
  // при фоновых обновлениях балансов и входов)
  const html = options.map(o => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`).join('');
  if (select.dataset.optionsHtml !== html) {
    select.innerHTML = html;
    select.dataset.optionsHtml = html;
  }
  const keep = options.some(o => o.value === current);
  select.value = keep ? current : '';
  return select.value;
}

export const fillClassFilter = (select, chars) =>
  fillFilterSelect(select, { allLabel: 'Все классы', values: uniqueSorted(chars.map(c => c.class)) });

/** Варианты — все существующие пати (value = id партии), в порядке партий. */
export const fillPartyFilter = (select, parties) =>
  fillFilterSelect(select, {
    allLabel: 'Все пати',
    fixed: [{ value: NO_PARTY, label: 'Без пати' }],
    values: [...(parties || [])]
      .sort((a, b) => (Number(a.order) || 1e9) - (Number(b.order) || 1e9) || a.name.localeCompare(b.name, 'ru'))
      .map(p => ({ value: p.id, label: p.name }))
  });

/** Варианты фильтра/сортировки по уровню неба. */
export const fillSkyFilter = select =>
  fillFilterSelect(select, { allLabel: 'Все', fixed: SKY_FILTER_OPTIONS, values: [] });

/** Порядок по уровню неба: от большего к меньшему или наоборот; без неба — в конце. */
export function sortCharactersBySky(chars, mode = '') {
  if (mode !== SKY_SORT_DESC && mode !== SKY_SORT_ASC) return [...(chars || [])];
  const dir = mode === SKY_SORT_DESC ? -1 : 1;
  const level = char => realmLevelFromSky(char?.sky);
  return [...(chars || [])].sort((a, b) => {
    const la = level(a);
    const lb = level(b);
    if (!la && !lb) return String(a?.nick || '').localeCompare(String(b?.nick || ''), 'ru');
    if (!la) return 1;
    if (!lb) return -1;
    return (la - lb) * dir || String(a?.nick || '').localeCompare(String(b?.nick || ''), 'ru');
  });
}

/** Применяет фильтры к списку персонажей (поиск, тег, класс, пати, статус входа, небо). */
export function filterCharacters(chars, { search = '', tag = '', cls = '', party = '', auth = '', sky = '' } = {}) {
  const searchTerm = String(search).toLowerCase().trim();
  let out = chars;

  // Поиск по нику (и по тегам: «#тег» или просто слово)
  if (searchTerm) {
    const term = searchTerm.replace(/^#/, '');
    out = out.filter(
      c => c.nick.toLowerCase().includes(searchTerm) || (c.tags || []).some(t => t.toLowerCase().includes(term))
    );
  }

  if (tag === '__none__') {
    out = out.filter(c => !(c.tags || []).length);
  } else if (tag) {
    const tl = tag.toLowerCase();
    out = out.filter(c => (c.tags || []).some(t => t.toLowerCase() === tl));
  }

  if (cls) out = out.filter(c => c.class === cls);

  // party — id партии: «персонаж входит в выбранную партию»
  if (party === NO_PARTY) out = out.filter(c => !(c.partyIds || []).length);
  else if (party) out = out.filter(c => isInParty(c, party));

  if (auth === 'online') out = out.filter(c => c.isLoggedIn === true);
  else if (auth === 'offline') out = out.filter(c => c.isLoggedIn !== true);

  if (sky === NO_SKY) out = out.filter(c => !realmLevelFromSky(c.sky));
  else if (String(sky).startsWith(SKY_MIN_PREFIX)) {
    const min = Number(String(sky).slice(SKY_MIN_PREFIX.length));
    if (Number.isFinite(min) && min > 0) {
      out = out.filter(c => {
        const realm = realmLevelFromSky(c.sky);
        return realm > 0 && realm >= min;
      });
    }
  }

  return out;
}
