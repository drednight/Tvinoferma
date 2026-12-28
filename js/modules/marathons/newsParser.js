import { checkPageLinks } from './checkPageParser.js';
// js/modules/marathons/newsParser.js
// Разбор новости pwonline.ru о марафоне (news.php?article=…):
// этапы (спойлеры «Летний марафон: июнь» и т.п.), сроки, задания с целями «10/15/20 раз»,
// награды «25/35/40 монет», бонус «за 4 испытания — Летний ларец», ссылка на страницу отметок.

const MONTH_GEN = {
  января: 1,
  февраля: 2,
  марта: 3,
  апреля: 4,
  мая: 5,
  июня: 6,
  июля: 7,
  августа: 8,
  сентября: 9,
  октября: 10,
  ноября: 11,
  декабря: 12
};
const MONTH_NOM = [
  'январь',
  'февраль',
  'март',
  'апрель',
  'май',
  'июнь',
  'июль',
  'август',
  'сентябрь',
  'октябрь',
  'ноябрь',
  'декабрь'
];
const NUM_WORDS = {
  одного: 1,
  одно: 1,
  двух: 2,
  два: 2,
  трех: 3,
  трёх: 3,
  три: 3,
  четырех: 4,
  четырёх: 4,
  четыре: 4,
  пяти: 5,
  пять: 5,
  шести: 6,
  шесть: 6,
  семи: 7,
  семь: 7,
  всех: 0
};

const G = Object.keys(MONTH_GEN).join('|');
const T = '(?:\\d{1,2}[:.]\\d{2}\\s*(?:мск|msk)?\\s*)?';
const RE_RANGE = new RegExp(
  '(?:^|[\\s(,.—-])с\\s+' +
    T +
    '(\\d{1,2})\\s+(' +
    G +
    ')(?:\\s+(\\d{4}))?[\\s\\S]{0,80}?(?:до|по)\\s+' +
    T +
    '(\\d{1,2})\\s+(' +
    G +
    ')(?:\\s+(\\d{4}))?',
  'i'
);

const norm = s =>
  String(s || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const cap = s => (s ? s[0].toUpperCase() + s.slice(1) : s);
const nums = s =>
  String(s)
    .split('/')
    .map(x => parseInt(x, 10))
    .filter(n => Number.isFinite(n));

function parsePubDate(s) {
  const m = String(s || '').match(/(\d{2})\.(\d{2})\.(\d{4})/);
  return m ? new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1])) : new Date();
}

function parseRange(text, pub) {
  const mt = norm(text).match(RE_RANGE);
  if (!mt) return null;
  const sMon = MONTH_GEN[mt[2].toLowerCase()],
    eMon = MONTH_GEN[mt[5].toLowerCase()];
  let sYear = mt[3] ? Number(mt[3]) : pub.getFullYear();
  if (!mt[3] && sMon < pub.getMonth() + 1 - 6) sYear += 1; // новость в декабре о январском этапе
  const eYear = mt[6] ? Number(mt[6]) : eMon < sMon ? sYear + 1 : sYear;
  return { startDate: iso(sYear, sMon, Number(mt[1])), endDate: iso(eYear, eMon, Number(mt[4])) };
}

/** «Успешное выполнение четырех испытаний позволит вам завладеть Летним ларцом июня» */
function parseBonus(text) {
  const t = norm(text);
  // Modern news puts the count in words and the complete reward list after a colon.
  // Keep punctuation inside quantities such as «100 шт.» instead of truncating at a dot.
  const additional = t.match(
    /(?:пройдя|завершив|выполнив)\s+(\d+|[а-яё]+)\s+(?:испытани|задани|поручени)[а-яё]*\s+из\s+(?:\d+|[а-яё]+)[\s\S]*?получите\s+дополнительн[а-яё]*\s+наград[а-яё]*\s*:\s*(.+)/i
  );
  if (additional) {
    const needTasks = /^\d+$/.test(additional[1]) ? Number(additional[1]) : NUM_WORDS[additional[1].toLowerCase()];
    if (needTasks) return { needTasks, text: additional[2].replace(/[.\s]+$/, '') };
  }
  const m = t.match(
    /(?:выполнени[а-яё]*|пройдя|завершив|выполнив)\s+(\d+|[а-яё]+)\s+(?:из\s+\S+\s+)?(?:испытани|задани|поручени)[а-яё]*[^.]*?(?:завладеть|получить|получите|достанется|вознагра[а-яё]*)\s+([^,.:;]+)/i
  );
  if (!m) return null;
  const n = /^\d+$/.test(m[1]) ? Number(m[1]) : NUM_WORDS[m[1].toLowerCase()];
  if (!n) return null;
  return { needTasks: n, text: cap(toNominative(m[2].trim())) };
}

/** «Летним ларцом июня» → «Летний ларец июня» (для типичных названий наград). */
const NOUNS = {
  ларцом: 'ларец',
  сундуком: 'сундук',
  сундучком: 'сундучок',
  шкатулкой: 'шкатулка',
  ларцами: 'ларцы',
  сундуками: 'сундуки',
  наградой: 'награда',
  призом: 'приз',
  подарком: 'подарок',
  набором: 'набор'
};
function toNominative(text) {
  const words = text.split(' ');
  const ni = words.findIndex(w => NOUNS[w.toLowerCase()]);
  if (ni === -1) return text;
  return words
    .map((w, i) => {
      if (i === ni) return NOUNS[w.toLowerCase()];
      if (i < ni) {
        const fem = /а$/.test(NOUNS[words[ni].toLowerCase()]);
        if (/[нк]им$/i.test(w)) return w.replace(/им$/i, fem ? 'яя' : 'ий').replace(/кяя$/, 'кая');
        if (/ым$/i.test(w)) return w.replace(/ым$/i, 'ый');
        if (/ой$/i.test(w) && fem) return w.replace(/ой$/i, 'ая');
      }
      return w;
    })
    .join(' ');
}

/** Текст ячейки: <br> и абзацы превращаются в переводы строк, мягкие переносы исходника HTML — в пробелы. */
function cellText(td) {
  const c = td.cloneNode(true);
  // Структурные границы помечаем.sentinel-символом, а не '\n': собственные переносы строк
  // исходника HTML не должны рвать фразу («Список\nподземелий:»), а границы абзацев — должны.
  c.querySelectorAll('br').forEach(b => b.replaceWith('\u0000'));
  c.querySelectorAll('p, div, li').forEach(b => b.append('\u0000'));
  return c.textContent
    .replace(/\u00a0/g, ' ')
    .split('\u0000')
    .map(l => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** Текст ячейки в одну строку: <br> и границы абзацев превращаются в пробелы. */
function lineText(el) {
  const c = el.cloneNode(true);
  c.querySelectorAll('br').forEach(b => b.replaceWith(' '));
  c.querySelectorAll('p, div, li').forEach(b => b.append(' '));
  return norm(c.textContent);
}

/** Заголовок секции в декоративном блоке («❅ Задания марафона ❅») без значков по краям. */
function sectionHeadingText(el) {
  return lineText(el)
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[^\p{L}\p{N})»]+$/u, '')
    .trim();
}

function cellsOf(tr) {
  return [...tr.children].filter(c => c.tagName === 'TD' || c.tagName === 'TH');
}
function isHeaderRow(tr) {
  const c = cellsOf(tr).map(x => lineText(x).toLowerCase());
  return (
    c.length >= 3 &&
    c.some(x => x.startsWith('задача') || x.startsWith('задание')) &&
    c.some(x => x.startsWith('награда') || x.includes('монет') || x.includes('древн'))
  );
}
function isTaskTable(t) {
  return [...t.rows].some(r => r.closest('table') === t && isHeaderRow(r));
}

/**
 * Таблица этапов марафона активности: «Этап | Период» (без таблицы заданий).
 * Встречается в новостях вроде «Марафон активности на «Капелле»», где задания
 * заменены условиями активности. Возвращает этапы с датами, если их удалось разобрать.
 */
function parseStagePeriods(root, pub) {
  const out = [];
  for (const table of root.querySelectorAll('table')) {
    if ([...table.querySelectorAll('table')].some(t => t !== table)) continue;
    const rows = [...table.rows].filter(r => r.closest('table') === table);
    if (rows.length < 2) continue;
    const head = cellsOf(rows[0]).map(c => norm(c.textContent).toLowerCase());
    const hasStage = head.some(h => h.startsWith('этап'));
    const hasPeriod = head.some(h => h.startsWith('период'));
    if (!hasStage || !hasPeriod) continue;
    for (const row of rows.slice(1)) {
      const cells = cellsOf(row).map(c => norm(c.textContent));
      if (cells.length < 2) continue;
      const number = (cells[0].match(/\d+/) || [])[0];
      const range = parseRange(cells[1], pub);
      if (!range) continue;
      const n = number || String(out.length + 1);
      out.push({
        name: `Этап ${n}`,
        key: `этап ${n}`,
        startDate: range.startDate,
        endDate: range.endDate,
        guessed: false,
        bonus: null
      });
    }
  }
  return out;
}

function tableHeaderInfo(table) {
  const header = [...table.rows].find(r => r.closest('table') === table && isHeaderRow(r));
  if (!header) return { coinsHeader: false };
  const cells = cellsOf(header).map(c => lineText(c).toLowerCase());
  const reward = cells[cells.length - 1] || '';
  return { coinsHeader: /монет|древн|\bдм\b/i.test(reward) };
}

/** Декоративный заголовок секции перед таблицей в новом оформлении новостей. */
function tableSectionHeading(table, root) {
  let node = table.parentElement;
  for (let depth = 0; depth < 5 && node && node !== root; depth++, node = node.parentElement) {
    const prev = node.previousElementSibling;
    if (!prev || prev.querySelector('table') || prev.tagName === 'P') continue;
    const text = sectionHeadingText(prev);
    if (!text || text.length > 140) continue;
    if (!/марафон|задани|этап|испытан/i.test(text)) continue;
    return text;
  }
  return '';
}

/** Короткие декоративные заголовки-«плашки» вроде «❅ Зимний марафон ❅» / «❅ Задания марафона ❅». */
function decorativeHeadingElements(root) {
  const out = new Set();
  for (const el of root.querySelectorAll('div')) {
    if (el.querySelector('table') || el.querySelector('div')) continue;
    const text = sectionHeadingText(el);
    if (!text || text.length < 2 || text.length > 80) continue;
    if (!/марафон|задани|этап/i.test(text)) continue;
    out.add(el);
  }
  return out;
}

function parseTaskRow(tr, { coinsHeader = false } = {}) {
  const cells = cellsOf(tr);
  if (cells.length < 3) return null;
  const name = lineText(cells[0]);
  const task = lineText(cells[1]);
  const description = cellText(cells[1]);
  const reward = lineText(cells[cells.length - 1]);
  if (!name || /^всего\b/i.test(name) || isHeaderRow(tr)) return null;
  const goalsAll = [...task.matchAll(/(\d+(?:\s*\/\s*\d+)*)\s*раз/gi)];
  // «… 10/15/20 раз.» — основной вариант; бывает и без слова «раз»: «… сдать задание Старейшине 10/12/15.»
  const tail = task.match(/(\d+(?:\s*\/\s*\d+)+)\s*[.!]?\s*$/);
  const goals = goalsAll.length
    ? nums(goalsAll[goalsAll.length - 1][1].replace(/\s/g, ''))
    : tail
      ? nums(tail[1].replace(/\s/g, ''))
      : [];
  const coinM = reward.match(/(\d+(?:\s*\/\s*\d+)*)\s*(?:древн[а-яё]*\s*)?(?:монет[а-яё]*|дм)/i);
  let coins = coinM ? nums(coinM[1].replace(/\s/g, '')) : [];
  let extraText = coinM ? norm(reward.replace(coinM[0], '').replace(/^[+,;и\s]+|[+,;\s]+$/g, '')) : reward;
  // Новый формат: в колонке «Древние монеты» стоит только число («◆ 40»).
  if (!coinM && coinsHeader) {
    const cleaned = norm(reward.replace(/[◆●•·]/g, ' '));
    const numbers = cleaned.match(/\d+(?:\s*\/\s*\d+)*/g) || [];
    if (numbers.length) {
      coins = nums(numbers.join('/').replace(/\s/g, ''));
      extraText = norm(cleaned.replace(/\d+(?:\s*\/\s*\d+)*/g, ' '));
    }
  }
  const thresholds = goals.length ? goals : [1];
  const rewards = thresholds
    .map((g, i) => ({
      threshold: g,
      rewardCoins:
        coins.length === thresholds.length ? coins[i] : i === thresholds.length - 1 ? coins[coins.length - 1] || 0 : 0,
      rewardText: extraText || (coins.length ? 'Монеты' : '')
    }))
    .filter(r => r.rewardCoins || r.rewardText);
  return {
    title: name,
    description,
    goal: Math.max(...thresholds),
    goalFound: goals.length > 0,
    weekly: /еженедельн|раз в неделю/i.test(task),
    rewards
  };
}

/**
 * @param {string} html  HTML текста новости
 * @param {object} meta  { title, publishedAt: 'дд.мм.гггг', newsUrl }
 * @returns {{ name, sourceUrl, newsUrl, stages, quests, debug }}
 */
function stageHeadingName(h) {
  const m = String(h || '').match(/^Задания марафона(?:\s+на\s+(.+))?$/i);
  if (!m) return '';
  return m[1] ? `Марафон на ${m[1]}` : 'Основной марафон';
}

function stageHeadingKey(h) {
  const m = String(h || '').match(/^Задания марафона(?:\s+на\s+(.+))?$/i);
  if (!m) return '';
  if (!m[1]) return 'основной';
  if (/нереид/i.test(m[1])) return 'нереида';
  const quoted = m[1].match(/«([^»]+)»/);
  return (
    norm((quoted ? quoted[1] : m[1]).replace(/[^\p{L}\p{N}\s-]+/gu, ''))
      .toLowerCase()
      .replace(/\s+/g, '-') || ''
  );
}

export function parseNewsHtml(html, meta = {}) {
  const doc = new DOMParser().parseFromString(`<div id="tf-news-root">${html}</div>`, 'text/html');
  const root = doc.getElementById('tf-news-root');
  const pub = parsePubDate(meta.publishedAt);
  const debug = [];
  const title = norm(root.querySelector('h1')?.textContent) || norm(meta.title) || 'Марафон из новости';

  // Ссылка на страницу с отметками (FAQ: «Где я могу проследить…? — Здесь»)
  const checkLinks = checkPageLinks(html, meta.newsUrl || 'https://pwonline.ru/news.php');
  const sourceUrl = checkLinks.length === 1 ? checkLinks[0] : null;
  debug.push(
    sourceUrl
      ? `Страница отметок: ${sourceUrl}`
      : checkLinks.length > 1
        ? `Страниц отметок несколько: ${checkLinks.join(', ')} — выберите нужную вручную`
        : 'Ссылка на страницу отметок в новости не найдена — укажите её вручную'
  );

  // Обход в порядке документа: заголовки, абзацы, таблицы заданий
  const sections = [];
  let ctx = { heading: null, range: null, bonus: null };
  let introRange = null;
  const recordBonus = bonus => {
    ctx.bonus = bonus;
    // A reward paragraph may follow its task table, as in the November news.
    const previous = sections.at(-1);
    if (previous && previous.heading === ctx.heading && !previous.bonus) previous.bonus = bonus;
  };
  const headingEls = decorativeHeadingElements(root);
  const els = [...root.querySelectorAll('h2, h3, h4, .click_spoiler, p, li, table, div')].filter(
    el => el.tagName !== 'DIV' || headingEls.has(el)
  );
  for (const el of els) {
    if (el.closest('table') && el.tagName !== 'TABLE' && el.closest('table') !== el) {
      // текст внутри таблиц: таблицы заданий обрабатываются целиком, но бонус бывает в обычных таблицах-раскладках
      if (!isTaskTable(el.closest('table'))) {
        if (el.tagName === 'P' || el.tagName === 'LI') {
          const b = parseBonus(el.textContent);
          if (b) recordBonus(b);
          const r = parseRange(el.textContent, pub);
          if (r && !ctx.range) ctx.range = r;
        }
      }
      continue;
    }
    if (/^H[2-4]$/.test(el.tagName) || el.classList.contains('click_spoiler') || headingEls.has(el)) {
      const h = headingEls.has(el) ? sectionHeadingText(el) : norm(el.textContent);
      if (h && h !== ctx.heading) ctx = { heading: h, range: null, bonus: null };
      continue;
    }
    if (el.tagName === 'P' || el.tagName === 'LI') {
      const r = parseRange(el.textContent, pub);
      if (r && !ctx.range) ctx.range = r;
      if (r && !introRange) introRange = r;
      const b = parseBonus(el.textContent);
      if (b) recordBonus(b);
      continue;
    }
    if (el.tagName === 'TABLE' && isTaskTable(el) && ![...el.querySelectorAll('table')].some(isTaskTable)) {
      const heading = tableSectionHeading(el, root) || ctx.heading;
      const { coinsHeader } = tableHeaderInfo(el);
      const quests = [...el.rows]
        .filter(r => r.closest('table') === el)
        .map(tr => parseTaskRow(tr, { coinsHeader }))
        .filter(Boolean);
      if (!quests.length) continue;
      sections.push({ heading, range: ctx.range || introRange, bonus: ctx.bonus, quests });
    }
  }
  debug.push(`Таблиц заданий: ${sections.length}`);
  const periodStages = parseStagePeriods(root, pub);
  const activity = !sections.length && periodStages.length > 0;

  const stages = [];
  const allQuests = [];
  if (activity) {
    // Новый формат «марафон активности»: таблица этапов/периодов есть, таблицы заданий нет.
    stages.push(...periodStages);
    debug.push('Формат без таблицы заданий: добавлены этапы и сроки из новости — задания добавьте вручную.');
  } else {
    sections.forEach((s, i) => {
      const h = s.heading || '';
      const monthInHead = MONTH_NOM.find(m => h.toLowerCase().includes(m));
      const period = periodStages[i];
      const range = s.range || period || null;
      const monthOfEnd = range ? MONTH_NOM[Number(range.endDate.slice(5, 7)) - 1] : null;
      const headingKey = stageHeadingKey(h);
      const headingName = stageHeadingName(h);
      const keyBase =
        monthInHead || headingKey || (sections.length > 1 ? monthOfEnd || `этап ${i + 1}` : 'весь марафон');
      let key = keyBase;
      let suffix = 2;
      while (stages.some(st => st.key === key)) key = `${keyBase}-${suffix++}`;
      const name =
        sections.length > 1
          ? cap(h.includes(':') ? h.split(':').pop().trim() : monthInHead || headingName || h || `Этап ${i + 1}`)
          : title;
      if (!range) debug.push(`Сроки для «${name}» не найдены — укажите даты вручную`);
      stages.push({
        name,
        key,
        startDate: range?.startDate || null,
        endDate: range?.endDate || null,
        guessed: !range,
        bonus: s.bonus
      });
      if (s.bonus) debug.push(`«${name}»: бонус за ${s.bonus.needTasks} заданий — ${s.bonus.text}`);
      s.quests.forEach(q => {
        if (!q.goalFound) debug.push(`«${q.title}»: не найдено «N раз» в описании — цель поставлена 1, проверьте`);
        allQuests.push({ ...q, stageKey: key });
      });
    });
    if (!stages.length && introRange) {
      stages.push({
        name: title,
        key: 'весь марафон',
        startDate: introRange.startDate,
        endDate: introRange.endDate,
        guessed: false,
        bonus: null
      });
      debug.push('Таблица заданий не найдена: добавлен этап по общим срокам новости — задания добавьте вручную.');
    }
  }

  // Даты для этапов без сроков: по месяцу из заголовка
  stages.forEach(st => {
    if (st.startDate) return;
    const mi = MONTH_NOM.indexOf(st.key);
    if (mi === -1) return;
    let y = pub.getFullYear();
    if (mi + 1 < pub.getMonth() + 1 - 6) y += 1;
    st.startDate = iso(y, mi + 1, 1);
    st.endDate = iso(y, mi + 1, new Date(y, mi + 1, 0).getDate());
  });

  const descriptionRoot = (root.querySelector('.js-mediator-article') || root).cloneNode(true);
  descriptionRoot.querySelectorAll('script, style, iframe, form, input, button').forEach(node => node.remove());
  const description = norm(descriptionRoot.textContent);
  return {
    name: title,
    description,
    sourceUrl,
    newsUrl: meta.newsUrl || null,
    stages,
    quests: allQuests,
    activity: !sections.length && stages.length > 0,
    debug
  };
}
