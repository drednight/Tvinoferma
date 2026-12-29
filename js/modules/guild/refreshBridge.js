// js/modules/guild/refreshBridge.js
// Крошечный мост между «Сегодня» и скрытой панелью клана: позволяет не
// загружать тяжёлый guild/page.js, пока панель действительно не включена.

let refreshToday = null;

export function setGuildRefresh(fn) {
  refreshToday = typeof fn === 'function' ? fn : null;
}

export function currentGuildRefresh() {
  return refreshToday;
}
