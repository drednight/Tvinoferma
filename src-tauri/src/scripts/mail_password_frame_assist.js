// Auto-login only: fills the password field inside the Sandboxed Mail.ru iframe
// (account.mail.ru/login on the VK ID password page). Runs in every frame of the hidden
// auto-login window; the password arrives only via postMessage from trusted parent pages
// and is kept only in this closure, never in DOM attributes or logs.
(() => {
  const allowedParents = new Set([
    'https://id.vk.ru',
    'https://id.vk.com',
    'https://account.vkplay.ru',
    'https://account.astrum-play.ru'
  ]);

  if (window.top === window) {
    window.addEventListener('message', event => {
      if (event.origin !== 'https://account.mail.ru') return;
      const data = event.data;
      if (!data || data.tfAutoLogin !== 'mail_password_filled') return;
      window.__tfMailPasswordFilled = true;
    });
    return;
  }

  if (
    location.protocol !== 'https:' ||
    location.hostname.toLowerCase() !== 'account.mail.ru' ||
    !location.pathname.startsWith('/login')
  ) {
    return;
  }

  let pendingPassword = null;

  const fill = () => {
    if (typeof pendingPassword !== 'string' || !pendingPassword) return false;
    const input = document.querySelector('input#password, input[type="password"]');
    if (!input || input.disabled) return false;
    try {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, pendingPassword);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (_) {
      return false;
    }
    try {
      if (window.top) window.top.postMessage({ tfAutoLogin: 'mail_password_filled' }, '*');
    } catch (_) {
      /* parent not available */
    }
    return true;
  };

  const scheduleFill = () => {
    if (fill()) return;
    let tries = 0;
    const timer = window.setInterval(() => {
      tries++;
      if (fill() || tries >= 60) window.clearInterval(timer);
    }, 100);
  };

  window.addEventListener('message', event => {
    if (!allowedParents.has(event.origin)) return;
    const data = event.data;
    if (
      !data ||
      data.tfAutoLogin !== 'mail_password' ||
      typeof data.password !== 'string' ||
      !data.password ||
      data.password.length > 1024 ||
      data.password.includes('\0')
    ) {
      return;
    }
    pendingPassword = data.password;
    scheduleFill();
  });
})();
