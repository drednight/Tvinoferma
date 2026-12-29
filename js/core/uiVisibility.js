// js/core/uiVisibility.js
// Единая проверка, видно ли окно приложения. Нужна только для визуальных
// таймеров и подписей: фоновые задачи (Warden, автовход, запись) не зависят от неё.

export function uiVisible() {
  if (typeof document === 'undefined') return true;
  return document.hidden !== true && document.visibilityState !== 'hidden';
}

/** Подписка на возврат окна: fn(true) — стало видно, fn(false) — скрыто. */
export function onUiVisibilityChange(fn) {
  if (typeof document === 'undefined') return () => {};
  const handler = () => {
    try {
      fn(uiVisible());
    } catch {
      /* подписчик не должен ломать обработчик */
    }
  };
  document.addEventListener('visibilitychange', handler);
  return () => document.removeEventListener('visibilitychange', handler);
}
