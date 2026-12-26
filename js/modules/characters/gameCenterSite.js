import { state } from '../../core/state.js';
import { attachedGcs, accountKey, resolveGameCenter } from '../launcher/gameCenters.js';
import { openOverlay } from '../marathons/overlay.js';
import { openCharacterWebLink } from '../../core/linkBrowser.js';
import { escapeHtml } from '../../core/utils.js';
// Native Rust prepares a fresh one-use exchange URL from the saved GameCenter login;
// the URL/tokens never cross IPC. A pasted one-use URL exists only in this dialog and
// the navigation request.
export function gameCenterSiteUrl(value) {
  try {
    const u = new URL(String(value || '').trim());
    const allowed = ['pwonline.ru', 'vkplay.ru', 'vk.com', 'vk.ru'];
    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      u.port ||
      !allowed.some(h => u.hostname === h || u.hostname.endsWith(`.${h}`))
    )
      return '';
    return u.href;
  } catch {
    return '';
  }
}
export function openGameCenterSitePilot(char) {
  let closed = false,
    attempt = null,
    verifyTimer = null,
    pageTimer = null,
    unlistenPage = null,
    pageDoneResolve = null;
  const clearVerifyTimer = () => {
    if (verifyTimer) {
      clearTimeout(verifyTimer);
      verifyTimer = null;
    }
  };
  const clearPageWait = () => {
    if (pageTimer) {
      clearTimeout(pageTimer);
      pageTimer = null;
    }
    unlistenPage?.();
    unlistenPage = null;
    pageDoneResolve?.();
    pageDoneResolve = null;
  };
  const cancelWait = async () => {
    clearVerifyTimer();
    const id = attempt;
    if (!id) return;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('gc_site_login_cancel', { requestId: id });
    } catch {
      /* never show raw IPC errors */
    }
  };
  const ov = openOverlay({
    title: `Вход через GameCenter: ${char.nick}`,
    onClose: () => {
      closed = true;
      clearPageWait();
      void cancelWait();
    }
  });
  ov.body.innerHTML = `<section class="gc-site-login-wait"><p><b>Вход на сайт через GameCenter</b></p><p>Нажмите «Войти» — приложение использует сохранённый вход выбранного GameCenter, запрашивает свежую одноразовую ссылку и открывает её в профиле этого персонажа. Нажимать «Пополнить счёт» в GameCenter и платить не нужно.</p><label>Привязанный GameCenter<select data-gc-site-launcher></select></label><button type="button" class="btn secondary" data-gc-site-bind>Выбрать / привязать GameCenter и запомнить аккаунт…</button><div class="row gap"><button type="button" class="btn primary" data-gc-site-start>Войти через GameCenter</button><button type="button" class="btn ghost" data-gc-site-cancel disabled>Отмена</button></div><p class="muted">Ссылка и токены не показываются и не сохраняются в журнале. Идентификатор аккаунта сверяется с сохранённым входом; открытие страницы ещё не подтверждает итоговую сессию сайта.</p></section><details><summary>Ручной способ — если автоматический вход не сработал</summary><p><b>Ручная проверка</b></p><ol><li>В GameCenter выберите аккаунт этого персонажа и нажмите «Пополнить счёт». Платить ничего не нужно.</li><li>Если доступна исходная ссылка перехода, откройте её ниже в профиле персонажа. Уже использованная одноразовая ссылка может не сработать. Обычный адрес сайта не переносит авторизацию из другого браузера.</li><li>В окне сайта вручную проверьте аккаунт, затем проверьте наличие входа. Cookies этого профиля сохраняются отдельно от других персонажей.</li></ol><p class="muted">Автоматический вход не подменяет браузер и не переключает GameCenter. Ссылки и cookies не нужно присылать в чат.</p><label>Одноразовая ссылка (не сохраняется)<input class="input" type="password" autocomplete="off" spellcheck="false" data-gc-site-url></label><p class="muted">Разрешены только HTTPS-страницы Perfect World и VK/VK Play. Адрес используется только для этой попытки.</p><div class="row gap"><button type="button" class="btn" data-gc-site-open>Открыть ссылку в профиле ${escapeHtml(char.nick)}</button></div></details><p><button type="button" class="btn" data-gc-site-home>Открыть сайт персонажа «${escapeHtml(char.nick)}»</button></p><p><label><input type="checkbox" data-gc-site-identity> Я проверил, что на сайте открыт нужный аккаунт</label></p><button type="button" class="btn" data-gc-site-check disabled>Проверить наличие входа на сайте</button><p role="status" aria-live="polite" data-gc-site-status>Способ входа: GameCenter. Вход пока не проверен этой процедурой.</p>`;
  ov.foot.innerHTML = '<button type="button" class="btn" data-gc-site-close>Закрыть</button>';
  ov.body.querySelector('[data-gc-site-bind]').onclick = async () => {
    if (busy) return;
    const { openGameCentersModal } = await import('../launcher/gcSettingsModal.js');
    ov.close();
    openGameCentersModal({ onClose: () => openGameCenterSitePilot(char) });
  };
  const input = ov.body.querySelector('[data-gc-site-url]');
  const status = ov.body.querySelector('[data-gc-site-status]');
  const check = ov.body.querySelector('[data-gc-site-check]');
  let busy = false;
  const launcherSelect = ov.body.querySelector('[data-gc-site-launcher]');
  const start = ov.body.querySelector('[data-gc-site-start]');
  const cancel = ov.body.querySelector('[data-gc-site-cancel]');
  const settings = state.settings?.launcher || {};
  const gcs = attachedGcs(char, settings.gameCenters || []);
  const resolved = resolveGameCenter(char, {
    gameCenters: settings.gameCenters || [],
    preferredId: settings.preferredGcId
  });
  const targets = gcs.length
    ? gcs.map(gc => ({ key: accountKey(char, gc.id), name: gc.name, saved: !!char.launch?.gcAccounts?.[gc.id] }))
    : resolved
      ? [
          {
            key: resolved.key,
            name: resolved.gc?.name || (resolved.kind === 'astrum' ? 'AstrumPlay персонажа' : 'GameCenter персонажа'),
            saved: resolved.saved
          }
        ]
      : [];
  launcherSelect.innerHTML = targets
    .map(
      target =>
        `<option value="${escapeHtml(target.key)}" ${target.key === resolved?.key ? 'selected' : ''}>${escapeHtml(target.name)}${target.saved ? '' : ' — вход не запомнен'}</option>`
    )
    .join('');
  const updateStart = () => {
    start.disabled = busy || !targets.some(target => target.key === launcherSelect.value && target.saved);
  };
  launcherSelect.onchange = updateStart;
  const messages = {
    wrong_account:
      'Выбран неправильный аккаунт: сохранённый вход относится к другому аккаунту, а ID входа не совпадает с аккаунтом персонажа для выбранного GameCenter. Ссылка не открыта.',
    missing_account: 'Сначала запомните вход этого персонажа для выбранного GameCenter.',
    missing_uid:
      'В сохранённом входе нет подходящего MyComUserUid. Повторно выполните «Запомнить вход» для нужного аккаунта.',
    missing_magic:
      'В сохранённом входе нет подходящего токена GameCenter. Повторно выполните «Запомнить вход» для нужного аккаунта.',
    invalid_magic:
      'Не удалось расшифровать сохранённый вход на этом ПК. Войдите в GameCenter заново и снова нажмите «Запомнить вход».',
    machine_key_unavailable:
      'Не удалось получить системные данные ПК для расшифровки сохранённого входа. Вход не запускался.',
    login_expired: 'Сохранённый вход GameCenter устарел. Войдите в GameCenter и снова нажмите «Запомнить вход».',
    network_unavailable: 'Не удалось связаться с сервисом входа. Проверьте подключение и повторите.',
    token_failed: 'Сервис входа не выдал доступ по сохранённому входу. Повторите позже или обновите сохранённый вход.',
    portal_failed:
      'Сервис входа не выдал свежую ссылку входа. Повторите позже; для AstrumPlay используйте ручной способ ниже.',
    invalid_response: 'Сервис входа вернул неожиданный ответ. Ссылка не открыта; повторите позже.',
    account_changed: 'Сохранённый вход изменился во время подготовки. Запустите вход заново.',
    account_unavailable: 'Хранилище входов недоступно. Авторизация не запускалась.',
    busy: 'Уже запущен вход для другого окна. Завершите его перед новой попыткой.',
    windows_only: 'Вход через GameCenter доступен только в Windows.',
    open_failed: 'Ссылка входа получена, но открыть браузер персонажа не удалось. Ссылка не сохранена.',
    cancelled: 'Вход отменён.'
  };
  start.onclick = async () => {
    if (busy || !targets.some(target => target.key === launcherSelect.value && target.saved)) return;
    busy = true;
    clearVerifyTimer();
    updateStart();
    cancel.disabled = false;
    launcherSelect.disabled = true;
    identity.checked = false;
    check.disabled = true;
    const id = crypto.randomUUID();
    attempt = id;
    status.textContent = 'Проверяем сохранённый вход и запрашиваем свежую ссылку…';
    try {
      const pageDone = new Promise(resolve => {
        pageDoneResolve = resolve;
        pageTimer = setTimeout(() => {
          pageTimer = null;
          resolve();
        }, 50000);
      });
      const { listen } = await import('@tauri-apps/api/event');
      unlistenPage = await listen('gc-site-login-page-done', event => {
        if (event.payload === id) pageDoneResolve?.();
      });
      if (closed || attempt !== id) return;
      const { invoke } = await import('@tauri-apps/api/core');
      const result = await invoke('gc_site_login_open', {
        requestId: id,
        charId: char.id,
        charNick: char.nick,
        accountKey: launcherSelect.value
      });
      if (closed || attempt !== id) return;
      if (result === 'opened') {
        cancel.disabled = true;
        status.textContent = 'Окно входа открыто. Подтверждаем вход и проверяем сессию…';
        await pageDone;
        if (pageTimer) {
          clearTimeout(pageTimer);
          pageTimer = null;
        }
        if (closed || attempt !== id) return;
        status.textContent = 'Проверяем наличие сессии сайта…';
        try {
          const { refreshAuthFor } = await import('../sync/syncManager.js');
          const authMessage = () =>
            char.isLoggedIn === true
              ? 'Ссылка входа открыта; сайт подтвердил наличие входа. Аккаунт итоговой сессии сверьте в браузере персонажа.'
              : 'Ссылка входа открыта. Вход пока не подтверждён: дождитесь загрузки сайта, затем повторите проверку ниже.';
          await refreshAuthFor(char);
          if (closed) return;
          status.textContent = authMessage();
          // Страница сайта могла ещё не успеть загрузиться и выставить cookies:
          // один отложенный повтор проверки снимает ложное «вход не подтверждён».
          if (char.isLoggedIn !== true && window.__TAURI_INTERNALS__) {
            clearVerifyTimer();
            verifyTimer = setTimeout(async () => {
              verifyTimer = null;
              if (closed) return;
              try {
                const { refreshAuthFor: retryAuthFor } = await import('../sync/syncManager.js');
                await retryAuthFor(char);
                if (!closed) status.textContent = authMessage();
              } catch {
                /* первая проверка уже показала состояние */
              }
            }, 1500);
          }
        } catch {
          if (!closed)
            status.textContent =
              'Ссылка входа открыта в профиле персонажа. После загрузки страницы проверьте вход кнопкой ниже.';
        }
      }
    } catch (error) {
      if (!closed && attempt === id)
        status.textContent =
          messages[typeof error === 'string' ? error : ''] ||
          'Не удалось выполнить авторизацию. Ссылка и технические подробности не выводятся.';
    } finally {
      clearPageWait();
      if (attempt === id) attempt = null;
      busy = false;
      if (!closed) {
        cancel.disabled = true;
        launcherSelect.disabled = false;
        updateStart();
        check.disabled = !identity.checked;
      }
    }
  };
  cancel.onclick = () => {
    status.textContent = 'Отменяем вход…';
    void cancelWait();
  };
  updateStart();
  if (!targets.some(target => target.saved))
    status.textContent =
      'Нет запомненного входа GameCenter. Сначала привяжите GameCenter и выполните «Запомнить вход» для этого персонажа.';

  const navigate = async home => {
    if (busy) return;
    const url = home ? 'https://pwonline.ru/' : gameCenterSiteUrl(input.value);
    input.value = '';
    if (!url) {
      status.textContent = 'Ссылка не поддерживается. Допустимы HTTPS-страницы Perfect World и VK/VK Play.';
      return;
    }
    identity.checked = false;
    check.disabled = true;
    busy = true;
    try {
      await openCharacterWebLink(url, char);
      status.textContent = 'Окно открыто. Вручную сверьте аккаунт. Открытие страницы не подтверждает вход.';
    } catch {
      // Never display/log an IPC exception: it may contain an authorization URL.
      status.textContent =
        'Не удалось открыть профиль. Нужна настольная версия приложения. Ссылка не сохранена; повторно использованная ссылка может уже не действовать.';
    } finally {
      busy = false;
      check.disabled = !identity.checked;
    }
  };
  ov.body.querySelector('[data-gc-site-open]').onclick = () => navigate(false);
  ov.body.querySelector('[data-gc-site-home]').onclick = () => navigate(true);
  const identity = ov.body.querySelector('[data-gc-site-identity]');
  identity.onchange = () => {
    check.disabled = busy || !identity.checked;
  };
  check.onclick = async () => {
    if (busy || !identity.checked) return;
    busy = true;
    check.disabled = true;
    try {
      const { refreshAuthFor } = await import('../sync/syncManager.js');
      await refreshAuthFor(char);
      status.textContent =
        char.isLoggedIn === true
          ? 'Сайт подтвердил наличие входа. Соответствие аккаунта вы проверили вручную; автоматического сравнения личности в прототипе нет.'
          : 'Вход не подтверждён. Cookies внешнего браузера сами по себе не переносятся в профиль Твинофермы.';
    } catch {
      status.textContent = 'Проверка входа не завершилась. Повторите после закрытия окна сайта.';
    } finally {
      busy = false;
      check.disabled = !identity.checked;
    }
  };
  ov.foot.querySelector('button').onclick = () => {
    input.value = '';
    ov.close();
  };
  return ov;
}
