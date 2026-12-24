// js/modules/warden/features.js
// Скрытая страница Warden не показывается в публичном меню: она включается
// фразой «pw-warden» в «Пробном запуске» промокода. Реальные команды всё равно
// защищены в Rust: feature `warden-private` + owner-unlock.

export const WARDEN_ENABLED = true;
