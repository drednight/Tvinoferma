// Активация промокода на странице /pin/<КОД> (Issue #25). Режим задаёт Rust: window.__TF_PIN = { mode, code, baseline }.
// Настоящая страница: форма POST /pin.php?do=activate, поле input#pin (код подставляет сам адрес /pin/<код>),
// кнопка input[type=submit] «Активировать» (tests/fixtures/site-pin-*.html). Ответы сайта: tests/fixtures/site-pin-result-*.html.
//   inspect — только чтение: вошёл ли игрок, подставлен ли код в поле, найдена ли ровно одна кнопка «Активировать».
//             Rust повторяет этот режим, пока страница не дорисуется. Ответ при успехе: { state: 'ready', label, sig }.
//   click   — нажимает кнопку «Активировать» ОДИН раз (Rust выполняет его единственный раз и не повторяет: повтор
//             мог бы активировать код дважды). Код в поле сам НЕ вводится. Ответ пишется только при отказе (error).
//   result  — только чтение: что ответил сайт после нажатия. baseline = sig страницы до нажатия: пока текст
//             не изменился, страница считается неотвеченной (pending). Успех: { state, detail, rewards }.
// Ответ: #TF_PIN_V1_<json> = { data, error }. Все тексты и селекторы: selectors.json (promo.*).
(function () {
  function report(data, error) {
    var payload = { data: data, error: error ? String(error) : null };
    window.location.hash = 'TF_PIN_V1_' + encodeURIComponent(JSON.stringify(payload));
  }
  var TF = window.__TF; // селекторы и тексты: selectors.json
  if (!TF) { report(null, 'config_missing'); return; }
  var cfg = window.__TF_PIN || {};
  var mode = cfg.mode || 'inspect';

  function squash(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  function textOf(el) { return squash(el.innerText || el.textContent); }
  function hidden(el) {
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.hidden) return true;
      var st = window.getComputedStyle ? window.getComputedStyle(n) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden')) return true;
    }
    return false;
  }
  function labelOf(el) { return squash(el.tagName === 'INPUT' ? el.value : el.textContent).toLowerCase(); }
  function ready(el) { return !hidden(el) && !el.disabled; }
  // Форма ввода кода: поле `pin` (form[action*="pin.php"] > input#pin + submit «Активировать»)
  function findForm() {
    var inputs = TF.qa('promo.input').filter(function (el) { return !hidden(el); });
    for (var i = 0; i < inputs.length; i++) {
      var f = inputs[i].form || inputs[i].closest('form');
      if (f) return { form: f, input: inputs[i] };
    }
    return null;
  }
  // Кнопки отправки В ЭТОЙ форме, подпись которых ЦЕЛИКОМ совпадает с «Активировать» (или запасной подписью
  // из selectors.json); посторонние кнопки страницы (выход, меню) не рассматриваются.
  function findButtons(form) {
    var labels = TF.texts('promo.buttonLabels');
    return TF.qa('promo.controls', form).filter(function (el) {
      return ready(el) && labels.indexOf(labelOf(el)) !== -1;
    });
  }
  function hash(s) {
    var h = 5381;
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return String(h >>> 0);
  }
  function fireSelect(sel) {
    if (window.jQuery) window.jQuery(sel).trigger('change');
    sel.dispatchEvent(new Event('input', { bubbles: true }));
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function choiceSelects(form) {
    return TF.qa('promo.choice', form).filter(function (sel) {
      return !hidden(sel) && sel.options && sel.options.length > 1;
    });
  }
  function optionScore(opt, hints) {
    var value = squash(opt.value).toLowerCase();
    var text = squash(opt.textContent || opt.label || '').toLowerCase();
    if (!value || opt.disabled) return 0;
    var score = 0;
    for (var i = 0; i < hints.length; i++) {
      var hint = squash(hints[i]).toLowerCase();
      if (hint.length < 2) continue;
      if (value === hint || text === hint) { score = Math.max(score, 4); continue; }
      var digits = hint.replace(/^u_/, '');
      if (/^\d{4,}$/.test(digits)) {
        var re = new RegExp('(^|\\D)' + digits + '(\\D|$)');
        if (re.test(value) || re.test(text)) { score = Math.max(score, 3); continue; }
      }
      var u = 'u_' + hint;
      if (value === u || text === u) { score = Math.max(score, 4); continue; }
      if (text.indexOf(hint) !== -1 || value.indexOf(hint) !== -1) score = Math.max(score, 1);
    }
    return score;
  }
  // Выбор игрового аккаунта на форме. Возвращает 'none' (выбора нет), 'ok' (выбрано/не требуется)
  // или 'needs_choice' (выбор есть, но подходящий вариант не определён однозначно).
  function settleChoice(form, cfg) {
    var selects = choiceSelects(form);
    if (!selects.length) return 'none';
    if (selects.length > 1) return 'needs_choice';
    var hints = Array.isArray(cfg.accountHints) ? cfg.accountHints.map(squash).filter(function (x) { return x.length >= 2; }) : [];
    if (!hints.length) return 'needs_choice';
    var sel = selects[0];
    var best = 0;
    var matches = [];
    Array.prototype.forEach.call(sel.options, function (opt) {
      var score = optionScore(opt, hints);
      if (!score) return;
      if (score > best) { best = score; matches = [opt]; }
      else if (score === best) matches.push(opt);
    });
    if (!matches.length || matches.length !== 1) return 'needs_choice';
    if (sel.value !== matches[0].value) {
      sel.value = matches[0].value;
      if (sel.value !== matches[0].value) return 'needs_choice';
      fireSelect(sel);
    }
    return squash(sel.value) ? 'ok' : 'needs_choice';
  }
  // Сообщение об ошибке на странице (`.m_error`) → код ошибки или null, если сообщения нет
  function pageError() {
    var el = TF.q('promo.error');
    if (!el) return null;
    var text = textOf(el);
    if (!text) return null;
    var lower = text.toLowerCase();
    // Незнакомый текст в блоке ошибки — всё равно явный отказ сайта, а не неясный результат нажатия.
    var kind = 'rejected';
    if (TF.has(lower, 'promo.empty')) kind = 'code_empty';
    else if (TF.has(lower, 'promo.used')) kind = 'already_used';
    else if (TF.has(lower, 'promo.expired')) kind = 'expired';
    else if (TF.has(lower, 'promo.invalid')) kind = 'invalid_code';
    return { kind: kind, text: text.substring(0, 240) };
  }
  // Награды со страницы успеха: «Метеорит x 100 (ID: 47493), привязанный»
  function readRewards() {
    return TF.qa('promo.rewards').map(function (li) {
      var text = textOf(li);
      var m = TF.match('promo.reward', text);
      if (!m) return { name: text.substring(0, 120), qty: 1, id: null, bound: false };
      return {
        name: squash(m[1]).substring(0, 120),
        qty: m[2] ? Number(m[2]) : 1,
        id: m[3] || null,
        bound: /привязан/i.test(m[4] || '') && !/не\s+привязан/i.test(m[4] || '')
      };
    }).filter(function (r) { return r.name; });
  }

  try {
    if (TF.isChallenge()) { report(TF.waitKind(), 'challenge'); return; }
    var bodyText = squash((document.body && document.body.innerText) || '');
    var sig = hash(bodyText.toLowerCase());

    var loginUrl = TF.has(window.location.href, 'balance.notLoggedInUrl');
    if (loginUrl || TF.has(bodyText, ['common.notLoggedIn', 'balance.notLoggedIn'])) { report(bodyText.substring(0, 240), 'not_logged_in'); return; }

    var err = pageError();

    if (mode === 'result') {
      if (sig === cfg.baseline) { report(document.readyState === 'complete' ? 'complete' : 'loading', 'pending'); return; }
      if (err) { report(err.text, err.kind); return; }
      if (TF.q('promo.rewardsBox') || TF.has(bodyText.toLowerCase(), 'promo.success')) {
        var heading = TF.qa('promo.title').filter(function (h) { return TF.has(textOf(h).toLowerCase(), 'promo.success'); })[0];
        var title = heading ? textOf(heading) : 'Код активирован';
        report({ state: 'success', detail: title.substring(0, 240), rewards: readRewards() }, null);
        return;
      }
      // Промежуточную страницу переадресации/загрузки пережидаем, а не считаем ответом
      if (TF.isIntermediate()) {
        report(document.readyState === 'complete' ? 'complete' : 'loading', 'pending');
        return;
      }
      var rest = TF.q('promo.content');
      report(squash(rest ? textOf(rest) : bodyText).substring(0, 240), 'unknown');
      return;
    }

    // inspect / click: код ещё не отправлен
    if (err) { report(err.text, err.kind === 'code_empty' ? 'code_not_filled' : err.kind); return; }
    var found = findForm();
    var buttons = found ? findButtons(found.form) : [];
    if (!buttons.length) {
      report(document.readyState === 'complete' ? 'complete' : 'loading', mode === 'click' ? 'button_not_found' : 'pending');
      return;
    }
    if (buttons.length > 1) { report(buttons.length, 'button_ambiguous'); return; }
    if (settleChoice(found.form, cfg) === 'needs_choice') { report(null, 'needs_choice'); return; }

    // Код должен быть подставлен самим адресом /pin/<код>; сами мы в поле ничего не вводим
    var filled = squash(found.input.value).toLowerCase() === String(cfg.code || '').toLowerCase();
    if (!filled) { report(null, 'code_not_filled'); return; }

    if (mode === 'click') { buttons[0].click(); return; }
    report({ state: 'ready', label: labelOf(buttons[0]), sig: sig }, null);
  } catch (e) {
    report(null, 'exception_' + String(e.message).substring(0, 20));
  }
})();
