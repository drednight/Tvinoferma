// Read-only extraction. HTML is parsed in an inert document, never inserted into the application.
import { siteItemImage } from './siteItemIcon.js';
const SITE = 'https://pwonline.ru';
const SITE_HOSTS = ['pwonline.ru', 'www.pwonline.ru'];
// News pages keep promo links on both the main site and the legacy pw.mail.ru host.
const PIN_HOSTS = [...SITE_HOSTS, 'pw.mail.ru', 'www.pw.mail.ru'];
export function officialUrl(value, base = SITE + '/news.php', hosts = SITE_HOSTS) {
  try {
    const u = new URL(value, base);
    if (!['http:', 'https:'].includes(u.protocol) || !hosts.includes(u.hostname) || u.username || u.password || u.port)
      return null;
    return u;
  } catch {
    return null;
  }
}
export function articleId(value) {
  const u = officialUrl(value);
  const id = u?.searchParams.get('article');
  return u?.pathname === '/news.php' && /^\d{1,12}$/.test(id || '') ? id : null;
}
export function pinCode(value, base) {
  const u = officialUrl(value, base, PIN_HOSTS);
  if (!u) return null;
  try {
    const m = /^\/pin\/([A-Za-z0-9_-]{4,40})\/?$/.exec(decodeURIComponent(u.pathname));
    return m?.[1].toUpperCase() || null;
  } catch {
    return null;
  }
}
function documentOf(html) {
  if (typeof html !== 'string' || html.length > 2 * 1024 * 1024) throw Error('news_size');
  // Template contents stay inert, including resource elements: no images/iframes
  // are fetched while parsing HTTP HTML from the news site.
  const template = document.createElement('template');
  template.innerHTML = html;
  // Keep only the image address in a non-resource placeholder: the site uses
  // these pictures for reward icons, but the parser must never load them itself.
  template.content.querySelectorAll('img').forEach(img => {
    const holder = document.createElement('span');
    const src = img.getAttribute('src');
    if (src) holder.setAttribute('data-tf-src', src);
    img.replaceWith(holder);
  });
  template.content
    .querySelectorAll(
      'script,style,noscript,iframe,nav,header,footer,img,svg,video,audio,source,object,embed,link,meta,base'
    )
    .forEach(n => n.remove());
  const doc = document.implementation.createHTMLDocument('');
  doc.title = template.content.querySelector('title')?.textContent || '';
  doc.body.append(template.content);
  if (
    /проверка безопасности|checking your browser|just a moment|captcha/i.test(
      doc.title + ' ' + doc.body.textContent.slice(0, 300)
    )
  )
    throw Error('news_challenge');
  return doc;
}
/** Readable, inert excerpt for expanded Today cards; never copy remote HTML. */
export function newsArticleText(html) {
  const doc = documentOf(html),
    body = doc.querySelector('.js-mediator-article, .news-content, .news-body, article');
  if (!body) throw Error('news_markup');
  const paragraphs = [...body.querySelectorAll('p')]
    .map(p => p.textContent.trim().replace(/\s+/g, ' '))
    .filter(Boolean);
  const text = (
    paragraphs.length ? paragraphs.slice(0, 3).join('\n\n') : body.textContent.trim().replace(/\s+/g, ' ')
  ).slice(0, 1800);
  if (!text) throw Error('news_markup');
  return text;
}
export function newsArticles(html) {
  const doc = documentOf(html);
  const ids = [
    ...new Set([...doc.querySelectorAll('a[href]')].map(a => articleId(a.getAttribute('href'))).filter(Boolean))
  ];
  if (!ids.length) throw Error('news_markup');
  return ids;
}
export function expiryHint(text) {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  const match =
    /(?:срок действия|промокод|пин[- ]?код|активир\S*)[^!?]{0,180}?(?:до|по)\s+(?:(\d{1,2}:\d{2})\s*(мск|по Москве)?\s*)?(\d{1,2})[.\s/-]+(\d{1,2}|января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)[.\s/-]*(\d{4})?(?:\s*года)?(?:\s*включительно)?(?:\s*[,;]?\s*(?:до|в)?\s*\d{1,2}:\d{2}\s*(?:мск|по Москве)?)?/i.exec(
      clean
    );
  if (!match) return { expiresText: null, expiresOn: null };
  const month = /^\d+$/.test(match[4])
    ? Number(match[4])
    : [
        'января',
        'февраля',
        'марта',
        'апреля',
        'мая',
        'июня',
        'июля',
        'августа',
        'сентября',
        'октября',
        'ноября',
        'декабря'
      ].indexOf(match[4].toLowerCase()) + 1;
  const day = Number(match[3]);
  let expiresOn = null;
  if (match[5]) {
    const iso = `${match[5]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const date = new Date(iso + 'T00:00:00Z');
    if (Number.isFinite(+date) && date.toISOString().startsWith(iso)) expiresOn = iso;
  }
  return { expiresText: match[0].slice(0, 220), expiresOn };
}
const REWARD_INTRO =
  /(?:состав|содержим|внутри|вы получите|вам достанутся|в награду|код (?:содержит|включает|хранит)|следующие предметы|список подарков)/i;
const REWARD_TABLE_INTRO =
  /(?:код (?:хранит|содержит|включает)|(?:стартовый\s+)?набор\s+для|список подарков|вы получите|следующие предметы|состав|содержим|внутри|вам достанутся|в награду)/i;
const REWARD_INSTRUCTION = /^(?:выберите|активировав|нажмите|откройте|получите|подробнее|описание)(?:\s|[.,:;!?]|$)/i;

function rewardText(element) {
  const copy = element.cloneNode(true);
  // На сайте описание находится во всплывающей карточке, не в названии награды.
  copy.querySelectorAll('.img_item_small_cont, .item-tooltip, [role="tooltip"]').forEach(el => el.remove());
  return copy.textContent
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[•–—-]\s*/, '')
    .replace(/([^\s\d])([×xх]\s*\d)/g, '$1 $2')
    .trim()
    .slice(0, 300);
}
function safeRewardImage(element) {
  const holder = element.querySelector('[data-tf-src], img[src]');
  if (!holder) return '';
  return siteItemImage(holder.getAttribute('data-tf-src') || holder.getAttribute('src'));
}
function validReward(row) {
  return !!row.text && !REWARD_INSTRUCTION.test(row.text);
}
function rewardsFromList(list) {
  return [...list.querySelectorAll(':scope > li')]
    .map(li => ({
      text: rewardText(li),
      image: safeRewardImage(li)
    }))
    .filter(validReward);
}
function rewardsFromTooltips(container) {
  const out = [];
  const seen = new Set();
  for (const tooltip of container.querySelectorAll('.img_item_small_cont')) {
    if (tooltip.parentElement?.closest('.img_item_small_cont')) continue;
    let node = tooltip.parentElement;
    while (node && node !== container && node.querySelectorAll('.img_item_small_cont').length > 1) {
      node = node.parentElement;
    }
    if (!node || node === container) node = tooltip.parentElement;
    const text = rewardText(node);
    const image = safeRewardImage(tooltip) || safeRewardImage(node);
    if (!text || seen.has(text) || !validReward({ text, image })) continue;
    seen.add(text);
    out.push({ text, image });
  }
  return out;
}
function previousMeaningfulSibling(element) {
  let previous = element.previousElementSibling;
  for (let n = 0; n < 3 && previous && !previous.textContent.trim(); n++) previous = previous.previousElementSibling;
  return previous;
}
function nearestPrecedingCode(element, pins) {
  let code = null;
  for (const pin of pins) {
    if (pin.anchor === element) continue;
    if (pin.anchor.compareDocumentPosition(element) & 4) code = pin.code;
  }
  return code;
}
function addRewardRows(map, code, rows) {
  if (!code || !rows.length) return;
  const existing = map.get(code) || [];
  const seen = new Set(existing.map(row => row.text));
  for (const row of rows) {
    if (seen.has(row.text)) continue;
    seen.add(row.text);
    existing.push(row);
  }
  map.set(code, existing);
}
function collectRewards(content, pins) {
  const map = new Map();
  const rewardLists = new Set();
  for (const list of content.querySelectorAll('ul,ol')) {
    if (list.closest('.img_item_small_cont')) continue;
    const before = previousMeaningfulSibling(list)?.textContent || '';
    if (!REWARD_INTRO.test(before)) continue;
    const code = nearestPrecedingCode(list, pins);
    if (!code) continue;
    rewardLists.add(list);
    addRewardRows(map, code, rewardsFromList(list));
  }
  for (const table of content.querySelectorAll('table')) {
    if (table.closest('.img_item_small_cont')) continue;
    if ([...table.querySelectorAll('ul,ol')].some(list => rewardLists.has(list))) continue;
    const header = [
      table.querySelector('caption')?.textContent,
      table.querySelector('th')?.textContent,
      table.querySelector('thead')?.textContent,
      table.querySelector('p,strong')?.textContent,
      previousMeaningfulSibling(table)?.textContent
    ]
      .filter(Boolean)
      .join(' ');
    if (!REWARD_TABLE_INTRO.test(header)) continue;
    const rows = rewardsFromTooltips(table);
    if (!rows.length) continue;
    addRewardRows(map, nearestPrecedingCode(table, pins), rows);
  }
  // Отдельный блок подарков с кодом в шапке и карточками-строками вместо списка (например, 9179).
  for (const pin of pins) {
    if ((map.get(pin.code) || []).length) continue;
    let node = pin.anchor.parentElement;
    let rows = [];
    while (node && node !== content.parentElement) {
      const codes = new Set(pins.filter(item => node.contains(item.anchor)).map(item => item.code));
      if (codes.size > 1) break;
      rows = rewardsFromTooltips(node);
      if (rows.length) break;
      node = node.parentElement;
    }
    if (rows.length) addRewardRows(map, pin.code, rows);
  }
  return map;
}
export function articleCodes(html, id) {
  if (!/^\d{1,12}$/.test(String(id))) throw Error('news_request_invalid');
  const doc = documentOf(html);
  const sourceUrl = `${SITE}/news.php?article=${id}`;
  const content =
    doc.querySelector('.js-mediator-article,#content_body,article,.news-text,.news_text,.news-content,#news-content') ||
    doc.body;
  const title = (doc.querySelector('h1')?.textContent || doc.title || 'Новость Perfect World').trim().slice(0, 200);
  if (content === doc.body && !doc.querySelector('h1')) throw Error('news_markup');
  const pins = [...content.querySelectorAll('a[href]')]
    .map(anchor => ({ anchor, code: pinCode(anchor.getAttribute('href'), sourceUrl) }))
    .filter(pin => pin.code);
  const allCodes = new Set(pins.map(pin => pin.code));
  const rewardsByCode = collectRewards(content, pins);
  const found = new Map();
  for (const pin of pins) {
    const { anchor: a, code } = pin;
    const paragraph = a.closest('p,li') || a.parentElement;
    const paragraphCodes = new Set(
      [...paragraph.querySelectorAll('a[href]')]
        .map(link => pinCode(link.getAttribute('href'), sourceUrl))
        .filter(Boolean)
    );
    const scope = allCodes.size === 1 ? content : paragraph;
    const hints =
      paragraphCodes.size > 1
        ? { expiresText: 'Несколько кодов и условий — проверьте новость', expiresOn: null }
        : expiryHint((scope?.textContent || '').replace(/\s+/g, ' ').slice(0, 50000));
    const scopeText = scope?.textContent || '';
    let serverMatch =
      /(?:перевести|переводить|передать)[^.!?]{0,100}?только\s+на\s+(?:сервер\s*)?[«"]([^»"]{1,60})[»"]/i.exec(
        scopeText
      ) ||
      /(?:только|доступен|предназначен|действует)[^.!?]{0,80}?(?:для|на)\s+(?:сервер[а-я]*\s*)?[«"]([^»"]{1,60})[»"]/i.exec(
        scopeText
      ) ||
      /(?:на|для)\s+сервер[а-я]*\s*[«"]([^»"]{1,60})[»"]/i.exec(scopeText);
    // «на «Нереиде» сможет получить стартовый набор…» — сервер указан в падеже
    // рядом с кодом, поэтому берём имя из заголовка новости «новый сервер «Нереида»».
    if (!serverMatch) {
      const nearbyText = paragraph?.textContent || '';
      if (/(?:сервер|стартов|новичк|путешествие)/i.test(nearbyText + ' ' + title)) {
        serverMatch = /(?:^|[^а-яё])на\s+[«"]([^»"]{1,60})[»"]/i.exec(nearbyText);
      }
    }
    let serverRestriction = null;
    if (serverMatch) {
      serverRestriction = serverMatch[1].trim();
      const titleServer = /сервер[а-я]*\s*[«"]([^»"]{1,60})[»"]/i.exec(title);
      if (
        titleServer &&
        titleServer[1].trim().toLowerCase().slice(0, 4) === serverRestriction.toLowerCase().slice(0, 4)
      )
        serverRestriction = titleServer[1].trim();
    }
    const rewardRows = (rewardsByCode.get(code) || []).slice(0, 60);
    const old = found.get(code);
    found.set(code, {
      code,
      title,
      sourceUrl,
      pinUrl: `${SITE}/pin/${code}`,
      ...hints,
      serverRestriction,
      rewards: rewardRows.map(row => row.text),
      rewardImages: rewardRows.map(row => row.image || ''),
      ...(old && old.expiresText !== hints.expiresText
        ? { expiresText: 'В новости несколько условий — проверьте источник', expiresOn: null }
        : {})
    });
  }
  return [...found.values()];
}
