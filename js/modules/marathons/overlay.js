// js/modules/marathons/overlay.js
// Лёгкое модальное окно для мастера марафона и карточки ячейки (без жёсткой формы showModal).

import { escapeHtml } from '../../core/utils.js';
import { registerModal, isTopModal } from '../../core/modalLifecycle.js';

export function openOverlay({ title = '', wide = false, onClose } = {}) {
  const root = document.getElementById('modal-root') || document.body;
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay tf-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  if (title) overlay.setAttribute('aria-label', title);
  overlay.innerHTML = `
    <div class="modal-container tf-dialog ${wide ? 'tf-wide' : ''}">
      <div class="modal-header tf-dialog-head">
        <h3 class="tf-dialog-title">${escapeHtml(title)}</h3>
        <button type="button" class="icon-btn tf-close" title="Закрыть" aria-label="Закрыть">✕</button>
      </div>
      <div class="tf-dialog-sub"></div>
      <div class="modal-body tf-dialog-body" data-scroll-key="dialog-body"></div>
      <div class="modal-footer tf-dialog-foot"></div>
    </div>`;
  root.appendChild(overlay);

  let closed = false;
  const api = {
    el: overlay,
    sub: overlay.querySelector('.tf-dialog-sub'),
    body: overlay.querySelector('.tf-dialog-body'),
    foot: overlay.querySelector('.tf-dialog-foot'),
    setTitle(t) {
      overlay.querySelector('.tf-dialog-title').textContent = t;
    },
    close() {
      if (closed) return;
      closed = true;
      unregister();
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      if (previousFocus?.isConnected) previousFocus.focus();
      onClose?.();
    }
  };
  // Клавиатурная навигация остаётся внутри открытого окна: Tab не уходит в страницу под ним.
  const focusables = () =>
    [
      ...overlay.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    ].filter(el => el instanceof HTMLElement && el.offsetParent !== null);
  const onKey = e => {
    if (!isTopModal(overlay)) return;
    if (e.key === 'Escape') {
      api.close();
      return;
    }
    if (e.key !== 'Tab') return;
    const list = focusables();
    if (!list.length) return;
    const first = list[0];
    const last = list.at(-1);
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  const unregister = registerModal(overlay, () => api.close());
  document.addEventListener('keydown', onKey);
  overlay.querySelector('.tf-close').onclick = () => api.close();
  overlay.querySelector('.tf-close').focus();
  return api;
}
