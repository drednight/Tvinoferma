// GameCenter site login only: confirms the saved-account prompt on trusted VK Play/Astrum
// pages and skips the optional password setup page. No credentials are read or filled,
// and no other hosts/pages are touched. Repeated evaluations during one page are idempotent.
(() => {
  if (window.top !== window || window.__tfGcSiteAssistDone) return;
  const host = location.hostname;
  const path = location.pathname;
  const textOf = el => String(el.innerText || el.value || '').replace(/\s+/g, ' ').trim();
  const clickButton = pattern => {
    const buttons = document.querySelectorAll('button, input[type="submit"], [role="button"]');
    for (const el of buttons) {
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      if (!pattern.test(textOf(el))) continue;
      el.click();
      return true;
    }
    return false;
  };
  let clicked = false;
  if (host === 'account.vkplay.ru' && (path === '/oauth2/' || path === '/oauth2' || path.startsWith('/oauth2/confirm'))) {
    clicked = clickButton(/^(?:Продолжить|Continue)$/i);
  } else if (host === 'account.astrum-play.ru' && path.startsWith('/app/auth_set_password')) {
    clicked = clickButton(/^(?:Напомнить позже|Remind me later|Later)$/i);
  } else if (host === 'account.astrum-play.ru' && path.startsWith('/signup_terms_accept')) {
    clicked = clickButton(/^(?:Принять|Принимаю|Продолжить|Согласен|Accept|Continue)$/i);
  }
  if (clicked) window.__tfGcSiteAssistDone = true;
})();
