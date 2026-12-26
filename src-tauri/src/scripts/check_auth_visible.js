// Read-only проверка входа в уже открытом видимом окне персонажа.
// Ничего не нажимает и не переходит: читает шапку/признаки страницы pwonline.ru.
(function () {
  function report(data, error) {
    const payload = { data: data, error: error ? String(error) : null };
    window.location.hash = 'TF_AUTH_VISIBLE_V1_' + encodeURIComponent(JSON.stringify(payload));
  }
  const TF = window.__TF;
  if (!TF) {
    report(null, 'config_missing');
    return;
  }
  try {
    if (TF.isChallenge()) {
      report(TF.waitKind(), 'challenge');
      return;
    }
    const bodyText = (document.body && document.body.innerText) || '';
    const loginButton = TF.q('auth.loginButton');
    const loginVisible = !!(
      loginButton &&
      (!loginButton.getClientRects || loginButton.getClientRects().length > 0)
    );
    const marker = TF.q('auth.nick') || TF.q('balance.userMarker');
    if (marker && !loginVisible) {
      report('online', null);
      return;
    }
    if (loginVisible || TF.has(bodyText, 'common.notLoggedIn')) {
      report('offline', 'not_logged_in');
      return;
    }
    report(document.readyState === 'complete' ? 'complete' : 'loading', 'pending');
  } catch (e) {
    report(null, 'exception_' + String(e.message).substring(0, 20));
  }
})();
