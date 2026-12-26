// Подсказки игрового аккаунта для страниц pwonline.ru (/pin, /promo_items.php).
// У одного входа VK Play может быть несколько игровых аккаунтов; на сайте тогда
// появляется выбор аккаунта. Сопоставляем варианты с тем, что уже сохранено
// у персонажа в настройках GameCenter.

const squash = value => String(value ?? '').trim();

function gameAccountsOf(char) {
  const out = [];
  const own = char?.launch?.gcGameAccount;
  if (own && typeof own === 'object') out.push(own);
  const map = char?.launch?.gcGameAccounts;
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    for (const value of Object.values(map)) {
      if (value && typeof value === 'object') out.push(value);
    }
  }
  return out;
}

/** Строковые подсказки: id/имя игрового аккаунта из GameCenter, «u_<id>», ник и игровой ID персонажа. */
export function gameAccountHints(char) {
  const out = [];
  const seen = new Set();
  const add = value => {
    const text = squash(value);
    if (!text) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(text);
  };
  for (const account of gameAccountsOf(char)) {
    const id = squash(account.id);
    const name = squash(account.name);
    if (id) {
      add(id);
      if (/^\d+$/.test(id)) add(`u_${id}`);
    }
    if (name) add(name);
  }
  add(char?.nick);
  if (char?.gameCharacterId != null) add(String(char.gameCharacterId));
  return out.slice(0, 24);
}

/** Числовые id игровых аккаунтов из GameCenter (для сопоставления с ключом получателя на сайте). */
export function gameAccountIds(char) {
  const ids = new Set();
  for (const account of gameAccountsOf(char)) {
    const id = squash(account.id);
    if (id) ids.add(id);
  }
  return [...ids];
}
