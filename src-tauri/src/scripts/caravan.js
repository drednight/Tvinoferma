// «Сундуки»: открытие сундуков-контейнеров из инвентаря на сайте. Режим задаёт Rust:
// window.__TF_CARAVAN = { mode, cartId, rewards?, count?, ... }.
// Настоящие страницы: tests/fixtures/site-promoitems-caravan.html (список), site-chest-activate.html (открытый сундук).
//   scan   — только чтение, страница /promo_items.php: все сундуки (`do=activate&cart_id=N`) с названием,
//            сроком, режимом (`all` — «вы получите всё», `one` — «выберите одну награду») и списком наград.
//   fill   — страница сундука: отмечает награды. Без `rewards` — все предметы; с `rewards` — только
//            совпавшие по названию (одну или несколько). Ничего не отправляет.
//   click  — повторно проверяет отметки и нажимает кнопку отправки формы ОДИН раз. Ответ пишется только при отказе.
//   after  — только чтение после нажатия: ждёт, пока откроется новая страница (метка window.__TF_CARAVAN_MARK пропадает),
//            и коротко описывает её. Ответ: { state: 'after', title, text, hasForm }.
// Ответ: #TF_CARAVAN_V1_<json> = { data, error }. Все тексты и селекторы: selectors.json (caravan.*, transfer.*).
(function () {
  function report(data, error) {
    var payload = { data: data, error: error ? String(error) : null };
    window.location.hash = 'TF_CARAVAN_V1_' + encodeURIComponent(JSON.stringify(payload));
  }
  var TF = window.__TF;
  if (!TF) { report(null, 'config_missing'); return; }
  var cfg = window.__TF_CARAVAN || {};
  var mode = cfg.mode || 'scan';

  function squash(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  function textOf(el) { return el ? squash(el.innerText || el.textContent) : ''; }
  function hash(s) {
    var h = 5381;
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return String(h >>> 0);
  }
  function norm(s) {
    return squash(s)
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/\s*[xх×]\s*/g, 'x')
      .replace(/\s+/g, '');
  }
  function itemKey(s) {
    return squash(s)
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/\s*[xх×]\s*\d+\s*$/i, '')
      .trim();
  }
  function absUrl(raw) {
    raw = String(raw || '').trim();
    if (!raw) return '';
    try {
      return new URL(raw.indexOf('//') === 0 ? 'https:' + raw : raw, window.location.href).href;
    } catch (_) {
      return '';
    }
  }
  var pageItemImages = {};
  function rememberImage(name, url) {
    var key = itemKey(name);
    if (key && !pageItemImages[key]) pageItemImages[key] = url;
  }
  function labelName(label) {
    if (!label) return '';
    var clone = label.cloneNode(true);
    var untilEl = TF.q('transfer.until', clone);
    if (untilEl) untilEl.remove();
    var text = squash(clone.textContent);
    var m = TF.match('transfer.item', text);
    return squash(m ? m[1] : text);
  }
  function collectItemImages() {
    pageItemImages = {};
    TF.qa('caravan.image').forEach(function (img) {
      var url = absUrl(img.getAttribute('src'));
      if (!url) return;
      var altName = squash(img.getAttribute('alt') || img.getAttribute('title') || '');
      if (altName) rememberImage(altName, url);
      var row = img.closest ? img.closest('tr') : null;
      var label = row ? TF.q('transfer.label', row) : null;
      var name = labelName(label);
      if (name) rememberImage(name, url);
    });
  }
  function cartIdOf(url) {
    var m = TF.match('caravan.cartId', String(url || ''));
    return m ? m[1] : '';
  }
  function pending() { return document.readyState === 'complete' ? 'complete' : 'loading'; }

  function containerOf(box) {
    if (box && box.closest) {
      var row = box.closest('tr');
      if (row) return row;
      var c = box.closest('.promo_container');
      if (c) return c;
      var table = box.closest('table');
      if (table && table.parentElement) return table.parentElement;
    }
    return box ? box.parentElement : null;
  }

  // Один сундук на странице списка: { cartId, name, until, mode, rewards } или null.
  function readChest(box) {
    var block = box && box.closest ? box.closest('.chest_input_block') || box : box;
    var link = block && block.tagName === 'A' ? block : TF.q('caravan.link', block);
    if (!link) return null;
    var label = TF.q('transfer.label', block);
    var clone = label ? label.cloneNode(true) : null;
    var until = '';
    if (clone) {
      var u = TF.q('transfer.until', clone);
      if (u) { until = textOf(u).replace(/^\(\s*до\s*/i, '').replace(/\)\s*$/, ''); u.remove(); }
    }
    var name = squash(clone ? clone.textContent : (label || block).getAttribute('title') || '').substring(0, 120);
    var cont = containerOf(block);
    var condEl = cont ? TF.q('caravan.condition', cont) : null;
    var condText = textOf(condEl || cont || block).toLowerCase().replace(/ё/g, 'е');
    var choiceMode = /вы сможете выбрать одну|выберите одну|одну из следующих|на выбор/.test(condText) ? 'one' : 'all';
    var rewards = [];
    var image = '';
    if (cont) {
      TF.qa('caravan.reward', cont).forEach(function (el) {
        var text = textOf(el);
        if (text && rewards.indexOf(text) === -1) rewards.push(text.substring(0, 160));
      });
      var img = TF.q('caravan.image', cont);
      if (img) image = absUrl(img.getAttribute('src'));
    }
    var kept = rewards.slice(0, 50);
    var rewardImages = {};
    kept.forEach(function (reward) {
      var mapped = pageItemImages[itemKey(reward)];
      if (mapped) rewardImages[reward] = mapped;
    });
    return {
      cartId: cartIdOf(link.getAttribute('href') || link.href),
      name: name,
      until: until,
      mode: choiceMode,
      rewards: kept,
      rewardImages: rewardImages,
      image: image
    };
  }

  function boxesOf(form) {
    return TF.qa('caravan.itemBox', form).filter(function (b) { return !b.disabled; });
  }
  function labelOfBox(b) {
    var l = b.parentNode ? TF.q('caravan.itemLabel', b.parentNode) : null;
    if (!l && b.labels && b.labels[0]) l = b.labels[0];
    return textOf(l || b.parentNode || b).substring(0, 160);
  }
  // Какие галочки нужно отметить: все или только выбранные по названию награды.
  function targetBoxes(boxes, wanted) {
    if (!wanted || !wanted.length) return { targets: boxes.slice(), names: boxes.map(labelOfBox) };
    var targets = [];
    var names = [];
    for (var i = 0; i < wanted.length; i++) {
      var want = norm(wanted[i]);
      var found = boxes.filter(function (b) { return norm(labelOfBox(b)) === want; });
      if (!found.length) return { error: 'reward_not_found', missing: String(wanted[i]).substring(0, 120) };
      if (found.length > 1) return { error: 'reward_ambiguous', missing: String(wanted[i]).substring(0, 120) };
      if (targets.indexOf(found[0]) === -1) {
        targets.push(found[0]);
        names.push(labelOfBox(found[0]));
      }
    }
    return { targets: targets, names: names };
  }

  try {
    if (TF.isChallenge()) { report(TF.waitKind(), 'challenge'); return; }
    var bodyText = squash((document.body && document.body.innerText) || '');
    var loginUrl = TF.has(window.location.href, 'balance.notLoggedInUrl');
    if (loginUrl || TF.has(bodyText, ['common.notLoggedIn', 'balance.notLoggedIn'])) { report(bodyText.substring(0, 240), 'not_logged_in'); return; }

    if (mode === 'scan') {
      // Страница прогружена, когда есть форма передачи или заголовок «Передача предметов»
      var heading = TF.q('transfer.title');
      var content = TF.q('transfer.content');
      var emptyCart = !TF.q('transfer.form') && heading && content && !TF.qa('transfer.row').length &&
        TF.has(textOf(heading), ['transfer.titleText', 'transfer.emptyTitle']) && TF.has(textOf(content), 'transfer.emptyText');
      var loaded = emptyCart || !!TF.q('transfer.form');
      if (!loaded) { report(pending(), 'pending'); return; }
      collectItemImages();
      var chests = [];
      var seen = {};
      var other = 0;
      var boxes = TF.qa('caravan.box');
      if (!boxes.length) boxes = TF.qa('transfer.chest');
      boxes.forEach(function (box) {
        var c = readChest(box);
        if (!c || !c.cartId) { if (c) other++; return; }
        if (seen[c.cartId]) return;
        seen[c.cartId] = true;
        chests.push(c);
      });
      if (chests.length > 500) { report(null, 'inventory_limit'); return; }
      report({ state: 'scan', chests: chests, other: other, account: textOf(TF.q('transfer.accountName')) }, null);
      return;
    }

    if (mode === 'fill' || mode === 'click') {
      var wantId = String(cfg.cartId || '');
      if (!wantId || cartIdOf(window.location.href) !== wantId) { report(pending(), 'pending'); return; }
      var form = TF.q('caravan.form');
      if (!form || cartIdOf(form.getAttribute('action')) !== wantId) {
        // Страница загрузилась, но формы этого сундука нет: сундук уже открыт или недоступен
        report(pending(), document.readyState === 'complete' ? 'chest_not_found' : 'pending');
        return;
      }
      var itemBoxes = boxesOf(form);
      if (!itemBoxes.length) { report(null, 'no_items'); return; }
      var submit = TF.q('caravan.submit', form);
      if (!submit) { report(null, 'button_not_found'); return; }
      var planned = targetBoxes(itemBoxes, Array.isArray(cfg.rewards) ? cfg.rewards : []);
      if (planned.error) { report(planned.missing || null, planned.error); return; }

      if (mode === 'fill') {
        itemBoxes.forEach(function (b) { b.checked = planned.targets.indexOf(b) !== -1; });
        collectItemImages();
        var rewardImages = {};
        if (Array.isArray(cfg.allRewards)) {
          cfg.allRewards.forEach(function (reward) {
            var mapped = pageItemImages[itemKey(reward)];
            if (mapped) rewardImages[String(reward)] = mapped;
          });
        }
        report({ state: 'ready', cartId: wantId, count: planned.targets.length, names: planned.names, sig: hash(bodyText.toLowerCase()), rewardImages: rewardImages }, null);
        return;
      }

      // click: отмечено ровно то, что было при fill (и именно выбранные награды)
      var checked = itemBoxes.filter(function (b) { return b.checked; }).length;
      var exact =
        checked === planned.targets.length &&
        planned.targets.every(function (b) { return b.checked; }) &&
        (!cfg.count || Number(cfg.count) === checked);
      if (!exact) { report(checked, 'selection_changed'); return; }
      window.__TF_CARAVAN_MARK = true;
      submit.click();
      return;
    }

    if (mode === 'after') {
      // Старая страница ещё не ушла: метка стоит, ждём новую
      if (window.__TF_CARAVAN_MARK) { report(pending(), 'pending'); return; }
      if (document.readyState !== 'complete') { report('loading', 'pending'); return; }
      var head = TF.q('transfer.title');
      report({
        state: 'after',
        title: head ? textOf(head).substring(0, 120) : squash(document.title).substring(0, 120),
        text: bodyText.substring(0, 160),
        hasForm: !!TF.q('caravan.form')
      }, null);
      return;
    }
    report(null, 'bad_mode');
  } catch (e) {
    report(null, 'exception_' + String(e.message).substring(0, 20));
  }
})();
