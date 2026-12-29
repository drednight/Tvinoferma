// Общий слой для скриптов разбора страниц. Выполняется перед каждым скриптом.
// Rust (parsers.rs → with_common) подставляет сюда selectors.json вместо маркера в строке ниже.
// Селекторы, тексты и регулярные выражения живут только в selectors.json: имя → список вариантов
// [основной, запасной, ...]. Если сайт изменит вёрстку, правится JSON, а не код скриптов.
window.__TF_SELECTORS = {} /*TF_SELECTORS*/;
window.__TF = (function () {
  var cfg = window.__TF_SELECTORS || {};

  function entry(kind, name) {
    var v = cfg[kind] && cfg[kind][name];
    if (!Array.isArray(v) || !v.length) throw new Error('config_missing:' + name);
    return v;
  }
  // Первый вариант из списка, который что-то нашёл. Неверный селектор не ломает остальные.
  function firstOf(list, fn) {
    for (var i = 0; i < list.length; i++) {
      try { var r = fn(list[i]); if (r) return r; } catch (e) { /* пробуем запасной */ }
    }
    return null;
  }
  function hasChallengeText(text) {
    var lower = String(text == null ? '' : text).toLowerCase();
    var titles = (cfg.texts && cfg.texts['common.challengeTitle']) || [];
    return Array.isArray(titles) && titles.some(function (t) {
      var s = String(t || '').toLowerCase();
      return s.length >= 8 && lower.indexOf(s) !== -1;
    });
  }

  return {
    version: cfg.version || 0,
    /** Первый найденный элемент: основной селектор, затем запасные. */
    q: function (name, root) {
      return firstOf(entry('selectors', name), function (s) { return (root || document).querySelector(s); });
    },
    /** Все элементы по первому селектору, который что-то нашёл (иначе пустой массив). */
    qa: function (name, root) {
      return firstOf(entry('selectors', name), function (s) {
        var list = (root || document).querySelectorAll(s);
        return list.length ? Array.prototype.slice.call(list) : null;
      }) || [];
    },
    /** Содержит ли текст хотя бы одну фразу из перечисленных списков. */
    has: function (text, names) {
      text = String(text == null ? '' : text);
      return [].concat(names).some(function (n) {
        return entry('texts', n).some(function (p) { return text.indexOf(p) !== -1; });
      });
    },
    /** Список фраз целиком (для точного сравнения, а не поиска подстроки). */
    texts: function (name) {
      return entry('texts', name);
    },
    /** Первое совпадение среди регулярных выражений списка (основное, затем запасные). */
    match: function (name, text) {
      return firstOf(entry('regex', name), function (src) { return String(text).match(new RegExp(src)); });
    },
    /** Причина, по которой страница считается проверкой безопасности ('' — не проверка). */
    challengeReason: function () {
      if (document.readyState === 'loading') return 'loading';
      if (this.has(document.title || '', 'common.challengeTitle')) return 'title';
      if (this.q('common.challengeScript')) return 'script';
      var overlay = this.q('common.challengeOverlay');
      if (overlay) {
        var overlayText = String(overlay.innerText || overlay.textContent || '');
        if (hasChallengeText(overlayText) || (overlay.querySelector && overlay.querySelector('iframe'))) return 'overlay';
      }
      var body = String((document.body && (document.body.innerText || document.body.textContent)) || '');
      var compact = body.replace(/\s+/g, ' ').trim();
      // На обычной большой странице заранее загруженный виджет SmartCaptcha тоже содержит
      // фразу «подтвердите, что вы не робот» — это не проверка. Проверкой считаем
      // короткую страницу-заглушку с такой фразой (или заголовок/видимый оверлей выше).
      if (compact.length <= 3000 && hasChallengeText(compact)) return 'body';
      return '';
    },
    /** Сайт показывает «Проверку безопасности» или страница ещё грузится. */
    isChallenge: function () {
      return !!this.challengeReason();
    },
    /**
     * Что именно мешает читать страницу, когда isChallenge() = true: 'loading' (документ ещё грузится)
     * или 'page' («Проверка безопасности»). Уходит в `data` ответа; по таймауту Rust отличает
     * «сайт не ответил» от «сайт держит проверку безопасности».
     */
    waitKind: function () {
      return document.readyState === 'loading' ? 'loading' : 'page';
    },
    /**
     * Промежуточная страница: документ ещё грузится, стоит meta refresh или это
     * короткая/служебная страница переадресации «подождите…». Такие страницы
     * нужно переждать, а не считать окончательным ответом «не распознано».
     */
    isIntermediate: function () {
      if (document.readyState === 'loading') return true;
      var metas = document.getElementsByTagName ? document.getElementsByTagName('meta') : [];
      for (var i = 0; i < metas.length; i++) {
        if (String(metas[i].getAttribute('http-equiv') || '').toLowerCase() === 'refresh') return true;
      }
      var title = String(document.title || '').toLowerCase();
      var body = String((document.body && (document.body.innerText || document.body.textContent)) || '').toLowerCase();
      var text = title + ' ' + body;
      var words = [
        'перенаправ', 'переадрес', 'подождите', 'загрузка', 'загружается',
        'обновление страницы', 'идёт загрузка', 'идет загрузка',
        'please wait', 'redirect', 'loading'
      ];
      for (var j = 0; j < words.length; j++) if (text.indexOf(words[j]) !== -1) return true;
      return body.replace(/\s+/g, '').length < 12;
    }
  };
})();
