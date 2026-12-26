// GameCenter site login only: confirms the saved-account prompt on trusted VK Play/Astrum
// pages and skips the optional password setup page. No credentials are read or filled,
// and no other hosts/pages are touched. Repeated evaluations during one page are idempotent.
(() => {
  if (window.top !== window || window.__tfGcSiteAssistDone) return;
  const host = location.hostname;
  const path = location.pathname;
  const textOf = el => String(el.innerText || el.value || '').replace(/\s+/g, ' ').trim();
  const enabled = el => el && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const buttons = () => [...document.querySelectorAll('button, input[type="submit"], [role="button"]')];
  const click = el => {
    if (!enabled(el)) return false;
    el.click();
    return true;
  };
  const clickText = pattern => click(buttons().find(el => enabled(el) && pattern.test(textOf(el))));
  let clicked = false;

  if (
    (host === 'account.vkplay.ru' || host === 'account.astrum-play.ru') &&
    (path === '/oauth2/' || path === '/oauth2' || path.startsWith('/oauth2/confirm'))
  ) {
    // Do not touch a real password/login form; only confirmation/permission pages.
    if (!document.querySelector('input[type="password"]')) {
      const form = path.startsWith('/oauth2/confirm')
        ? [...document.querySelectorAll('form')].find(
            candidate =>
              candidate.querySelector('input[name="token"], input[name="user_id"]') &&
              !/сменить|change/i.test(textOf(candidate))
          )
        : null;
      const submit = form?.querySelector('button[type="submit"], input[type="submit"], button');
      if (submit && enabled(submit)) {
        submit.click();
        clicked = true;
      } else {
        const chosen =
          buttons().find(
            el => enabled(el) && /^(?:Продолжить|Continue|Подтвердить|Confirm)$/i.test(textOf(el))
          ) ||
          buttons().find(
            el =>
              enabled(el) &&
              !/(?:сменить|change|друг|another|выйти|logout|отмен|cancel|назад|back)/i.test(textOf(el))
          );
        clicked = click(chosen);
      }
    }
  } else if (host === 'account.astrum-play.ru' && path.startsWith('/app/')) {
    // Skip optional password/email setup steps; the account keeps its sign-in method.
    let chosen = buttons().find(
      el =>
        enabled(el) &&
        /(?:Напомнить позже|Remind me later|Remind later|Later|Позже|Пропустить|Skip|Настроить позже)/i.test(
          textOf(el)
        )
    );
    if (!chosen && path.startsWith('/app/auth_set_password')) {
      const withoutCode = buttons().filter(
        el =>
          enabled(el) &&
          !/(?:получить код|get code|send code|отправить код|support|поддержк)/i.test(textOf(el))
      );
      chosen = withoutCode[withoutCode.length - 1];
    }
    clicked = click(chosen);
  } else if (host === 'account.astrum-play.ru' && path.startsWith('/signup_terms_accept')) {
    clicked = clickText(/^(?:Принять|Принимаю|Согласен|Продолжить|Accept|Agree|Continue)$/i);
  }
  if (clicked) window.__tfGcSiteAssistDone = true;
})();
