// Сверка ника на странице сайта с ником персонажа (только чтение, без переходов).
// Короткий код результата пишется в hash под уникальным префиксом этого вызова.
(function () {
  const report = code => {
    try {
      window.location.hash = __TF_IDENT_PREFIX__ + code;
    } catch (_) {}
  };
  try {
    const TF = window.__TF;
    if (!TF) {
      report('unknown');
      return;
    }
    const marker = TF.q('auth.nick') || TF.q('balance.userMarker');
    if (!marker) {
      report('unknown');
      return;
    }
    const raw = String(marker.innerText || marker.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!raw) {
      report('unknown');
      return;
    }
    const normalize = value =>
      String(value || '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLocaleLowerCase('ru')
        .replace(/ё/g, 'е');
    const expected = __TF_EXPECTED_NICK__;
    report(normalize(raw) === normalize(expected) ? 'match' : 'mismatch');
  } catch (_) {
    report('unknown');
  }
})();
