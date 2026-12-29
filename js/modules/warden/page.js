// js/modules/warden/page.js
// Раздел Warden: запись трафика (по умолчанию через основной интерфейс), разбор
// ников, проходок, характеристик и неба и архив записей. Работает только локально.

import { escapeHtml } from '../../core/utils.js';
import { toast } from '../../core/ui.js';
import { state } from '../../core/state.js';
import { applySections } from '../../core/sections.js';
import {
  wardenEnabled,
  setWardenEnabled,
  wardenAutoCapture,
  setWardenAutoCapture,
  wardenAllInterfaces,
  setWardenAllInterfaces,
  wardenSyncOptions,
  setWardenSyncOptions
} from './state.js';
import {
  ensureWardenLiveSync,
  onWardenSummary,
  syncWardenNow,
  applyWardenSummary,
  clearWardenSummary,
  matchWardenCharacters,
  wardenNickChoices,
  resolveWardenNickChoice,
  clearWardenNickChoices
} from './liveSync.js';
import * as warden from './client.js';
import { skyFromRealmLevel } from '../characters/skyProgress.js';
import { formatGameMoney } from '../../core/gameMoney.js';
import { addUiTask } from '../../core/uiScheduler.js';

const ERROR_TEXT = {
  warden_disabled: 'Warden недоступен в этой сборке.',
  warden_admin_required: 'Для захвата нужны права администратора.',
  warden_capture_busy: 'Запись уже идёт.',
  warden_no_recording: 'Запись сейчас не идёт.',
  warden_capture_running: 'Сначала остановите запись.',
  warden_no_ipv4: 'Не найден ни один IPv4-адрес для захвата.',
  warden_state_unavailable: 'Состояние записи сейчас недоступно.',
  warden_root_missing: 'Папка записей не найдена.',
  warden_root_write_failed: 'Не удалось создать папку записей.',
  warden_recording_missing: 'Запись не найдена.',
  warden_recording_write_failed: 'Не удалось создать папку записи.',
  warden_recording_exists: 'Запись с таким именем уже существует.',
  warden_recording_name_busy: 'Слишком много записей с одинаковым именем.',
  warden_invalid_recording_name: 'Недопустимое имя записи.',
  warden_pcap_missing: 'В записи нет файла pcap.',
  warden_keys_missing: 'В записи нет файла ключей.',
  warden_capture_failed: 'Не удалось выполнить операцию захвата.',
  warden_summary_failed: 'Не удалось разобрать запись.',
  warden_archive_failed: 'Не удалось упаковать запись в архив.',
  warden_open_folder_failed: 'Не удалось открыть папку записей.'
};

const errorText = error => {
  const raw = String(error?.message || error || '').trim();
  if (!raw) return 'Неизвестная ошибка';
  if (ERROR_TEXT[raw]) return ERROR_TEXT[raw];
  const prefix = 'warden_capture_open_failed:';
  if (raw.startsWith(prefix)) {
    const details = raw.slice(prefix.length).trim();
    return `Не удалось открыть захват пакетов.${details ? ` Причина: ${details}` : ''}`;
  }
  if (raw.startsWith('warden_pcap_write_failed:')) {
    return `Не удалось создать файл записи: ${raw.slice('warden_pcap_write_failed:'.length).trim()}`;
  }
  return raw;
};

const fmtSize = bytes => {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} МБ`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} ГБ`;
};

const fmtElapsed = seconds => {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return `${hours} ч ${String(minutes).padStart(2, '0')} мин`;
};

function captureText(c) {
  if (!c?.running) return '<span class="muted">Запись не идёт.</span>';
  const keysNote =
    Number(c.keysCount) === 0
      ? '<div class="tf-warn">Ключи ещё не получены: запись должна идти до входа персонажа в игру. Если клиент уже был запущен раньше — перезапустите его или перезайдите в мир при идущей записи.</div>'
      : '';
  return `<span class="warden-rec-on">● Запись идёт</span> <b>${escapeHtml(c.recording || '—')}</b>
    <span class="muted">пакетов ${Number(c.packets) || 0}, ${fmtSize(c.bytes)}, ключей ${Number(c.keysCount) || 0}, расшифровано ${Number(c.decodedPackets) || 0}, пропущено ${Number(c.skipped) || 0}, ${Number(c.seconds || 0).toFixed(1)} с (${fmtElapsed(c.seconds)})</span>${keysNote}`;
}

const fmtNum = n => Number(n).toLocaleString('ru-RU');

function statsHtml(stats) {
  if (!stats || typeof stats !== 'object') return '<span class="muted">—</span>';
  const parts = [];
  if (stats.level != null) parts.push(`ур. ${fmtNum(stats.level)}`);
  if (stats.hp != null) parts.push(`HP ${fmtNum(stats.hp)}`);
  if (stats.physAttack != null) parts.push(`ФА ${fmtNum(stats.physAttack)}`);
  if (stats.pa != null) parts.push(`ПА ${fmtNum(stats.pa)}`);
  if (stats.pz != null) parts.push(`ПЗ ${fmtNum(stats.pz)}`);
  const title = Object.entries(stats)
    .filter(([, value]) => value != null)
    .map(([key, value]) => `${key}: ${value}`)
    .join(', ');
  const sets = stats.stats_sets;
  const setVal = value => (value == null || value === '' ? '—' : fmtNum(value));
  const setsNote =
    sets?.pa || sets?.pz
      ? ` <span class="muted">· сеты: ПА ${escapeHtml(setVal(sets.pa?.pa))} / ПЗ ${escapeHtml(setVal(sets.pz?.pz))}</span>`
      : '';
  return `<span title="${escapeHtml(title)}">${escapeHtml(parts.join(' · ') || 'получены')}${setsNote}</span>`;
}

function realmHtml(realm) {
  const level = Math.trunc(Number(realm?.level));
  if (!Number.isFinite(level) || level < 1 || level > 100) return '<span class="muted">—</span>';
  const sky = skyFromRealmLevel(level);
  const exp = realm.exp != null && Number.isFinite(Number(realm.exp)) ? ` · ${fmtNum(realm.exp)} ДЗ` : '';
  return `<span title="Уровень неба ${level}">${escapeHtml(sky?.name || '')}${sky?.level ? ` (ур. ${sky.level})` : ''}${escapeHtml(exp)}</span>`;
}

function nickDiffers(c) {
  if (!c.appCharacter) return false;
  const gameNick = String(c.character ?? '').trim();
  if (!gameNick || /^#\d+$/.test(gameNick) || gameNick === c.appCharacter.nick) return false;
  return wardenSyncOptions().syncNick;
}

function nickChoicesHtml(sync) {
  if (!sync?.syncNick) return '';
  const choices = wardenNickChoices();
  if (!choices.length) return '';
  return `<div class="warden-nick-choices" data-w-nick-choices>
    <h5>Ник в игре отличается от карточки</h5>
    <p class="muted">На одном аккаунте может быть несколько персонажей. Выберите, поменять ли ник карточки на ник из игры.</p>
    ${choices
      .map(
        c => `<div class="warden-nick-choice" data-w-nick-choice="${escapeHtml(c.characterId)}">
          <div>Карточка: <b>${escapeHtml(c.oldNick || '—')}</b> → в игре: <b>${escapeHtml(c.nextNick)}</b>${c.pid != null ? ` <span class="muted">· PID ${escapeHtml(String(c.pid))}</span>` : ''}</div>
          <div class="row gap"><button type="button" class="btn primary" data-w-nick-accept="${escapeHtml(c.characterId)}">Поменять ник</button><button type="button" class="btn ghost" data-w-nick-decline="${escapeHtml(c.characterId)}">Оставить ник</button></div>
        </div>`
      )
      .join('')}
  </div>`;
}

function teamHtml(character) {
  const team = character?.team;
  if (!team || !Array.isArray(team.members)) return '<span class="muted">—</span>';
  if (!team.members.length) return '<span class="muted">не в пати</span>';
  const leaderId = team.leader_id ?? team.leaderId;
  const names = new Map(
    (state.characters || [])
      .filter(char => Number.isFinite(Number(char.gameCharacterId)))
      .map(char => [Number(char.gameCharacterId), char.nick])
  );
  return [...team.members]
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
    .map(member => {
      const label = names.get(Number(member.id)) || `#${member.id}`;
      return `${Number(member.id) === Number(leaderId) ? '★ ' : ''}${escapeHtml(label)}`;
    })
    .join(', ');
}

function charactersHtml(summary) {
  const rows = matchWardenCharacters(summary);
  if (!rows.length) return '<p class="muted">Персонажи и проходки ещё не расшифрованы.</p>';
  return `<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12px">
    <thead><tr><th style="text-align:left">Ник в игре</th><th>ID</th><th>PID</th><th style="text-align:left">Персонаж Твинофермы</th><th>Оружие</th><th>Реликвия</th><th>Доспех</th><th>Золото</th><th>Серебро</th><th style="text-align:left">Группа в игре</th><th style="text-align:left">Небо</th><th style="text-align:left">Характеристики</th><th style="text-align:left">Примечание</th></tr></thead>
    <tbody>${rows
      .map(
        c => `<tr>
          <td><b>${escapeHtml(c.character || '—')}</b></td>
          <td class="muted">${escapeHtml(String(c.character_id ?? ''))}</td>
          <td class="muted">${c.pid != null ? escapeHtml(String(c.pid)) : '—'}</td>
          <td>${
            c.appCharacter
              ? `<b>${escapeHtml(c.appCharacter.nick)}</b> <span class="muted">${escapeHtml(String(c.appCharacter.id))}${c.matchedBy === 'pid' ? ' · по PID' : c.matchedBy === 'game' ? ' · по ID в игре' : ' · по нику'}</span>${nickDiffers(c) ? ' · <span class="tf-warn">ник отличается — выберите выше</span>' : ''}`
              : '<span class="muted">не найден</span>'
          }</td>
          <td style="text-align:center">${c.has_inventory ? Number(c.weapon ?? 0) : '—'}</td>
          <td style="text-align:center">${c.has_inventory ? Number(c.relic ?? 0) : '—'}</td>
          <td style="text-align:center">${c.has_inventory ? Number(c.armor ?? 0) : '—'}</td>
          <td style="text-align:right;font-variant-numeric:tabular-nums">${c.gold != null ? escapeHtml(formatGameMoney(c.gold)) : '—'}</td>
          <td style="text-align:right;font-variant-numeric:tabular-nums">${c.silver != null ? escapeHtml(formatGameMoney(c.silver)) : '—'}</td>
          <td>${teamHtml(c)}</td>
          <td>${realmHtml(c.realm)}</td>
          <td>${statsHtml(c.stats)}</td>
          <td class="muted">${c.has_inventory ? escapeHtml(c.session || '') : 'инвентарь не открывался'}</td>
        </tr>`
      )
      .join('')}</tbody>
  </table></div>`;
}

/** Перейти в раздел Warden из настроек/инструментов, даже если он не добавлен в меню. */
export function openWardenPage() {
  if (!wardenEnabled()) return false;
  applySections(document, state.settings);
  const tab = document.querySelector('.tab[data-tab="warden"]');
  if (!tab) return false;
  const hiddenBySetting = tab.hidden;
  if (hiddenBySetting) tab.hidden = false;
  tab.click();
  if (hiddenBySetting) tab.hidden = true;
  return true;
}

function guideHtml() {
  return `
    <section class="warden-card warden-guide">
      <h4>Мини-гид</h4>
      <ol class="warden-guide-list">
        <li>Включите Warden в <b>«Настройки → Данные и безопасность → 🛡 Warden»</b>. Там же можно добавить его на основную панель меню или открыть из «Инструментов».</li>
        <li>Запустите игру и нажмите <b>«Начать запись»</b> либо включите автозапись при запуске персонажа или пати. Для захвата нужны права администратора.</li>
        <li>Во время записи Warden расшифровывает игровой трафик на лету и обновляет у сопоставленных персонажей проходки, характеристики, небо и (по желанию) предлагает сменить ник на игровой.</li>
        <li>Остановите запись. Она автоматически упакуется в один <code>.zip</code> с pcap, ключами и краткой сводкой; для обычной записи дублирующие расшифрованные потоки не хранятся, чтобы экономить место, а для продолженной — сохраняются вместе с маркером продолжения.</li>
        <li>После ручной остановки новый старт без перезахода в игру продолжает расшифровку с того же места. Кнопка <b>«Новый сегмент»</b> закрывает текущий сегмент в архив и сразу начинает следующий без разрыва захвата. Для продолженных записей в архив дополнительно кладутся расшифрованные потоки и маркер, чтобы их можно было разобрать заново без рукопожатия.</li>
        <li>Кнопка <b>«Открыть папку записей»</b> показывает архивы в проводнике. Записи остаются только на этом компьютере.</li>
      </ol>
    </section>
    <section class="warden-card warden-faq">
      <h4>Вопросы и ответы</h4>
      <details><summary>Почему нужны права администратора?</summary><p>Захват сетевых пакетов на порту 29000 требует повышенных прав. Без них кнопка записи недоступна; страница предложит перезапустить приложение от администратора.</p></details>
      <details><summary>Откуда записывается трафик?</summary><p>По умолчанию Warden слушает только основной сетевой интерфейс (адрес маршрута в интернет) и записывает только игровой трафик порта 29000. Если игра идёт через VPN или несколько сетевых адаптеров, включите «Захватывать все сетевые интерфейсы» в блоке записи. В окне остаются имя записи и её статистика.</p></details>
      <details><summary>Где хранятся записи?</summary><p>В папке <code>Документы\\Твиноферма</code> по датам. Кнопка «Открыть папку записей» открывает её в проводнике. Остановленная запись лежит одним ZIP-архивом; внутри — pcap, ключи, метаданные и краткая сводка.</p></details>
      <details><summary>Что-то отправляется в интернет?</summary><p>Нет. Warden работает только локально: записи сохраняются в папке записей на этом компьютере и никуда не отправляются.</p></details>
      <details><summary>Почему карточка персонажа не обновилась?</summary><p>Проверьте, что включены нужные галочки обновления, персонаж сопоставлен по PID запущенного клиента или точному нику, а в игре открывались инвентарь, окно характеристик или неба. Закрытые окна и несопоставленные персонажи не меняются.</p></details>
      <details><summary>Почему запись остановилась сама?</summary><p>Автоматическая запись останавливается через 30 секунд после закрытия всех клиентов игры, если новых запусков не было. Ручная запись сама не останавливается; её можно остановить кнопкой.</p></details>
      <details><summary>Можно ли пользоваться Warden без меню?</summary><p>Да. Включите Warden в настройках и при желании выключите «Добавить Warden на основную панель меню». Страница остаётся доступной из блока настроек и из раздела «Инструменты».</p></details>
    </section>`;
}

export function renderWardenPage(root = document.getElementById('warden-root')) {
  if (!root) return null;
  if (typeof root._wardenCleanup === 'function') root._wardenCleanup();
  if (!wardenEnabled()) {
    const locked = document.createElement('div');
    locked.className = 'warden-page';
    locked.innerHTML = `
      <section class="warden-card">
        <h4>Warden выключен</h4>
        <p class="muted">Функция закрыта. Включите Warden в «Настройки → Данные и безопасность → 🛡 Warden», чтобы открыть запись трафика и обновление карточек.</p>
      </section>`;
    root.replaceChildren(locked);
    return locked;
  }

  let closed = false;
  let busy = false;
  let status = null;
  let capture = null;
  let summary = null;
  let captureName = '';
  let networkInfo = null;
  let note = null;
  let poll = null;
  let seq = 0;

  const abort = new AbortController();
  const pageEl = root.closest?.('.page');
  const wrapper = document.createElement('div');
  wrapper.className = 'warden-page';
  wrapper.innerHTML = '<div data-w-body></div><div class="sd-foot warden-footer" data-w-foot></div>';
  const bodyEl = wrapper.querySelector('[data-w-body]');
  const footEl = wrapper.querySelector('[data-w-foot]');
  root.replaceChildren(wrapper);

  const offSummary = onWardenSummary(next => {
    if (!alive()) return;
    summary = next;
    render();
  });
  const cleanup = () => {
    if (closed) return;
    closed = true;
    offSummary();
    stopPoll();
    abort.abort();
    if (root._wardenCleanup === cleanup) root._wardenCleanup = null;
  };
  root._wardenCleanup = cleanup;
  pageEl?.addEventListener('tf-leave', cleanup, { signal: abort.signal });
  const alive = () => !closed && root.isConnected && wrapper.isConnected;
  const setNote = (text, tone = 'warn') => {
    note = text ? { text, tone } : null;
  };

  function captureHtml() {
    const running = !!capture?.running;
    const auto = wardenAutoCapture();
    const allInterfaces = wardenAllInterfaces();
    const admin = capture?.admin !== false;
    const allIps = networkInfo?.all || [];
    const multiple = networkInfo?.multiple === true || allIps.length > 1;
    const primary = networkInfo?.primary || '';
    const vpnAdapters = Array.isArray(networkInfo?.vpnAdapters) ? networkInfo.vpnAdapters : [];
    const primaryIsVpn = networkInfo?.primaryIsVpn === true;
    const modeText = allInterfaces
      ? `все сетевые интерфейсы${allIps.length ? ` (${allIps.length})` : ''}`
      : primary
        ? `основной интерфейс ${primary}`
        : 'основной сетевой интерфейс';
    const networkWarning =
      multiple && !allInterfaces
        ? `<p class="tf-warn">Найдено несколько IPv4-адресов (${escapeHtml(allIps.join(', '))}). По умолчанию запись идёт только через основной${primary ? ` (${escapeHtml(primary)})` : ''}. Если игра использует VPN или другой адаптер, включите «Захватывать все сетевые интерфейсы».</p>`
        : '';
    const vpnWarning =
      vpnAdapters.length && !allInterfaces
        ? primaryIsVpn
          ? `<p class="tf-warn">Основной маршрут проходит через VPN/TAP-адаптер: ${escapeHtml(vpnAdapters.join(', '))}. Захват по умолчанию может не видеть игровой трафик или конфликтовать с фильтрами VPN; при пустой записи включите «Захватывать все сетевые интерфейсы» или отключите VPN.</p>`
          : `<p class="tf-warn">Обнаружены VPN/TAP-адаптеры: ${escapeHtml(vpnAdapters.join(', '))}. По умолчанию они не захватываются; если игра ходит через VPN, включите «Захватывать все сетевые интерфейсы».</p>`
        : '';
    return `
      <section class="warden-card">
        <h4>Запись трафика</h4>
        <p class="muted">Порт 29000 Perfect World. Нужны права администратора${admin ? '' : ' (сейчас прав нет)'}; запись идёт через ${escapeHtml(modeText)}, в запись попадает только игровой трафик.</p>
        ${
          !admin
            ? `<div class="warden-admin">
                 <p class="tf-warn">Твиноферма запущена без прав администратора — захват трафика и автозапись недоступны.</p>
                 <button type="button" class="btn secondary" data-w-relaunch-admin>🛡 Перезапустить от администратора</button>
               </div>`
            : ''
        }
        <div class="warden-network">
          ${networkWarning}
          ${vpnWarning}
          <label class="warden-check" title="По умолчанию Warden слушает только основной сетевой интерфейс. Включайте для игры через VPN или несколько сетевых адаптеров: лишние raw-сокеты повышают нагрузку и риск конфликта с сетевыми фильтрами."><input type="checkbox" data-w-all-interfaces ${allInterfaces ? 'checked' : ''}/> Захватывать все сетевые интерфейсы <span class="muted">(VPN/несколько адаптеров; выше нагрузка)</span></label>
          <p class="muted">Изменение режима применится к следующей записи.</p>
        </div>
        <div class="warden-auto">
          <label class="warden-auto-switch">
            <input type="checkbox" role="switch" data-w-auto-capture ${auto ? 'checked' : ''}/>
            <span>Автоматически записывать при запуске персонажа или пати</span>
          </label>
          <p class="muted">Запись стартует при нажатии «Запустить» и остановится через 30 секунд после закрытия всех клиентов игры, если новых запусков не было. После остановки запись автоматически пакуется в один <code>.zip</code> (pcap, ключи и краткая сводка) для экономии места. Ручная запись этим тумблером не останавливается.</p>
        </div>
        <div class="warden-cap-status" data-w-cap-status>${captureText(capture)}</div>
        <div class="row gap warden-row">
          <input class="input warden-grow" data-w-cap-name placeholder="Имя записи (необязательно)" value="${escapeHtml(captureName)}"/>
          <button type="button" class="btn primary" data-w-capture-start ${running || !admin ? 'disabled' : ''}>▶ Начать запись</button>
          <button type="button" class="btn" data-w-capture-rotate ${running ? '' : 'disabled'} title="Закрыть текущий сегмент в архив и сразу начать следующий без остановки захвата">⟳ Новый сегмент</button>
          <button type="button" class="btn danger" data-w-capture-stop ${running ? '' : 'disabled'}>⏹ Остановить</button>
        </div>
      </section>`;
  }

  function summaryRowsHtml() {
    try {
      return charactersHtml(summary);
    } catch (error) {
      // Ошибка в одной строке сводки не должна скрывать управление записью.
      console.error('[WARDEN] Ошибка отрисовки сводки:', error);
      return `<p class="tf-warn">Не удалось показать сводку: ${escapeHtml(errorText(error))}</p>`;
    }
  }

  function stopPoll() {
    if (typeof poll === 'function') poll();
    poll = null;
  }

  function render() {
    if (!alive()) return;
    const body = [];
    if (note) body.push(`<p class="${note.tone === 'ok' ? 'warden-ok' : 'tf-warn'}">${escapeHtml(note.text)}</p>`);
    if (!status) {
      body.push('<p class="muted">Читаем состояние Warden…</p>');
    } else if (!status.enabled) {
      body.push(`
        <section class="warden-card">
          <h4>Warden</h4>
          <p class="tf-warn">Warden недоступен в этой сборке.</p>
        </section>`);
    } else {
      body.push(captureHtml());
      const sync = wardenSyncOptions();
      body.push(`
        <section class="warden-card">
          <div class="row gap warden-row" style="align-items:center">
            <h4 style="margin:0;flex:1">Ники и проходки (самоцветы грёз)</h4>
            <button type="button" class="btn ghost" data-w-summary-reset ${capture?.running ? 'disabled' : ''} title="Скрыть данные прошлых записей до начала новой записи">Сбросить сводку</button>
          </div>
          <p class="muted">${summary?.recording ? `Запись: <b>${escapeHtml(summary.recording)}</b>` : 'Последняя запись'}</p>
          <div class="warden-sync-options">
            <label class="warden-check"><input type="checkbox" data-w-sync-passes ${sync.syncPasses ? 'checked' : ''}/> Обновлять проходки персонажам по записи</label>
            <label class="warden-check"><input type="checkbox" data-w-sync-stats ${sync.syncStats ? 'checked' : ''}/> Обновлять характеристики персонажам по записи</label>
            <label class="warden-check"><input type="checkbox" data-w-sync-sky ${sync.syncSky ? 'checked' : ''}/> Обновлять небо и уровень неба по записи</label>
            <label class="warden-check"><input type="checkbox" data-w-sync-nick ${sync.syncNick ? 'checked' : ''}/> Предлагать менять ник на точный ник из игры</label>
            <p class="muted">Обновляются только персонажи, которых удалось сопоставить: по PID запущенного клиента, иначе по точному нику. Проходки и характеристики сохраняются по мере поступления пакетов и перед остановкой записи. Характеристики обновляются не чаще раза в московские сутки; вариант дня для сравнения добавляется только при заметном изменении (больше 2%). Ник Warden сам не меняет — при расхождении появится выбор «Поменять ник» или «Оставить ник».</p>
          </div>
          ${nickChoicesHtml(sync)}
          ${summaryRowsHtml()}
        </section>`);
    }
    body.push(guideHtml());
    bodyEl.innerHTML = body.join('');
    footEl.innerHTML = `
      <button type="button" class="btn ghost" data-w-refresh>↻ Обновить</button>
      <button type="button" class="btn ghost" data-w-open-folder>📂 Открыть папку записей</button>
      <span class="sd-foot-spacer"></span>
      <button type="button" class="btn ghost" data-w-hide title="Выключить Warden и скрыть его из меню">Выключить Warden</button>`;
    if (status?.enabled && capture?.running) ensurePoll();
    else stopPoll();
  }

  function updateLive() {
    if (!alive()) return;
    const capBox = bodyEl.querySelector('[data-w-cap-status]');
    if (capBox) capBox.innerHTML = captureText(capture);
  }

  function ensurePoll() {
    if (poll || closed) return;
    // Опрашиваем статус только пока запись действительно идёт: в простое у вкладки
    // нет ни одного периодического запроса. Скрытое окно задача тоже пропускает.
    let polling = false;
    poll = addUiTask(async () => {
      if (polling || closed || busy || !status?.enabled || !capture?.running) return;
      polling = true;
      try {
        const cap = await warden.wardenCaptureStatus().catch(() => capture);
        if (!alive()) return;
        const wasRunning = !!capture?.running;
        capture = cap;
        if (wasRunning !== !!cap?.running) render();
        else updateLive();
      } catch {
        /* повторим на следующем тике */
      } finally {
        polling = false;
      }
    }, 3000);
  }

  async function refresh() {
    const mine = ++seq;
    try {
      const st = await warden.wardenStatus();
      if (!alive() || mine !== seq) return;
      status = st;
      // Кнопки записи нужны сразу после ответа о состоянии, не дожидаясь
      // разбора большой сводки или старого архива.
      render();
      if (!st.enabled) return;
      const cap = await warden.wardenCaptureStatus().catch(() => null);
      if (!alive() || mine !== seq) return;
      capture = cap;
      networkInfo = await warden.wardenNetworkInfo().catch(() => networkInfo);
      if (!alive() || mine !== seq) return;
      if (cap?.running) ensureWardenLiveSync();
      render();
      const sum = await warden.wardenSummary().catch(() => summary);
      if (!alive() || mine !== seq) return;
      summary = sum;
      await applyWardenSummary(sum).catch(() => {});
      if (!alive() || mine !== seq) return;
    } catch (error) {
      if (!alive()) return;
      setNote(errorText(error));
    }
    render();
  }

  async function act(event, fn) {
    if (busy) return;
    busy = true;
    try {
      await fn(event);
    } catch (error) {
      const message = errorText(error);
      setNote(message);
      render();
      toast(message, 'error');
    } finally {
      busy = false;
    }
  }

  bodyEl.addEventListener('input', event => {
    const t = event.target;
    if (t.matches?.('[data-w-cap-name]')) captureName = t.value;
  });
  bodyEl.addEventListener('change', event => {
    const t = event.target;
    if (t.matches?.('[data-w-auto-capture]')) {
      const enabled = t.checked;
      void act(event, async () => {
        await setWardenAutoCapture(enabled);
        setNote(
          enabled
            ? 'Автозапись включена: запись начнётся при следующем запуске персонажа или пати.'
            : 'Автозапись выключена.',
          'ok'
        );
        render();
      });
    } else if (t.matches?.('[data-w-all-interfaces]')) {
      const enabled = t.checked;
      void act(event, async () => {
        await setWardenAllInterfaces(enabled);
        setNote(
          enabled
            ? 'Захват разрешён со всех сетевых интерфейсов. Изменение применится к следующей записи.'
            : 'Захват только через основной сетевой интерфейс. Изменение применится к следующей записи.',
          'ok'
        );
        render();
      });
    } else if (t.matches?.('[data-w-sync-passes]')) {
      const enabled = t.checked;
      void act(event, async () => {
        await setWardenSyncOptions({ syncPasses: enabled });
        setNote(enabled ? 'Обновление проходок включено.' : 'Обновление проходок выключено.', 'ok');
        if (enabled) await applyWardenSummary(summary, { syncPasses: true });
        render();
      });
    } else if (t.matches?.('[data-w-sync-stats]')) {
      const enabled = t.checked;
      void act(event, async () => {
        await setWardenSyncOptions({ syncStats: enabled });
        setNote(enabled ? 'Обновление характеристик включено.' : 'Обновление характеристик выключено.', 'ok');
        if (enabled) await applyWardenSummary(summary, { syncStats: true });
        render();
      });
    } else if (t.matches?.('[data-w-sync-sky]')) {
      const enabled = t.checked;
      void act(event, async () => {
        await setWardenSyncOptions({ syncSky: enabled });
        setNote(enabled ? 'Обновление неба включено.' : 'Обновление неба выключено.', 'ok');
        if (enabled) await applyWardenSummary(summary, { syncSky: true });
        render();
      });
    } else if (t.matches?.('[data-w-sync-nick]')) {
      const enabled = t.checked;
      void act(event, async () => {
        await setWardenSyncOptions({ syncNick: enabled });
        if (!enabled) clearWardenNickChoices();
        setNote(
          enabled ? 'Предложения сменить ник по игре включены.' : 'Предложения сменить ник по игре выключены.',
          'ok'
        );
        if (enabled) await applyWardenSummary(summary, { syncNick: true });
        render();
      });
    }
  });

  wrapper.addEventListener('click', event => {
    const target = event.target.closest?.(
      '[data-w-relaunch-admin],[data-w-capture-start],[data-w-capture-rotate],[data-w-capture-stop],[data-w-summary-reset],[data-w-refresh],[data-w-open-folder],[data-w-hide],[data-w-nick-accept],[data-w-nick-decline]'
    );
    if (!target) return;
    event.preventDefault();
    if (target.dataset.wNickAccept !== undefined) {
      const id = target.dataset.wNickAccept;
      void act(event, async () => {
        const result = await resolveWardenNickChoice(id, true);
        if (result?.changed) {
          setNote(`Ник карточки изменён на «${result.nick}».`, 'ok');
        } else if (result?.error === 'stale') {
          setNote('Карточка уже изменилась — выбор устарел.', 'warn');
        } else {
          setNote('Не удалось изменить ник по этому предложению.', 'warn');
        }
        render();
      });
      return;
    }
    if (target.dataset.wNickDecline !== undefined) {
      const id = target.dataset.wNickDecline;
      void act(event, async () => {
        await resolveWardenNickChoice(id, false);
        setNote('Ник оставлен без изменений.', 'ok');
        render();
      });
      return;
    }
    if (target.dataset.wOpenFolder !== undefined) {
      void act(event, async () => {
        const root = await warden.wardenOpenRecordings();
        setNote(root ? `Папка записей открыта: ${root}` : 'Папка записей открыта.', 'ok');
        render();
      });
      return;
    }
    if (target.dataset.wHide !== undefined) {
      void act(event, async () => {
        const wasRunning = !!capture?.running;
        await warden.wardenAutoCaptureEnd().catch(() => null);
        if (wasRunning) await warden.wardenCaptureStop().catch(() => null);
        await setWardenEnabled(false);
        setNote(null);
        toast('Warden выключен', 'info');
        cleanup();
        applySections(document, state.settings);
        const tools = document.querySelector('.tab[data-tab="tools"]:not([hidden])');
        (tools || document.querySelector('.tab:not([hidden])'))?.click();
        try {
          const { renderTools } = await import('../tools/index.js');
          renderTools();
        } catch {
          /* вкладка инструментов ещё не открывалась */
        }
      });
      return;
    }
    if (target.dataset.wRelaunchAdmin !== undefined) {
      void act(event, async () => {
        const { relaunchElevated } = await import('../../desktop/autostart.js');
        const relaunched = await relaunchElevated(false);
        if (!relaunched) setNote('Приложение уже запущено от администратора.', 'ok');
      });
      return;
    }
    if (target.dataset.wRefresh !== undefined) {
      void act(event, async () => {
        setNote(null);
        await refresh();
      });
      return;
    }
    if (target.dataset.wCaptureStart !== undefined) {
      void act(event, async () => {
        capture = await warden.wardenCaptureStart({ name: captureName.trim() || null });
        setNote(
          wardenAllInterfaces()
            ? 'Запись запущена. Захват идёт со всех сетевых интерфейсов.'
            : 'Запись запущена. Захват идёт через основной сетевой интерфейс.',
          'ok'
        );
        ensureWardenLiveSync();
        await refresh();
      });
      return;
    }
    if (target.dataset.wCaptureRotate !== undefined) {
      void act(event, async () => {
        const previous = capture?.recording || null;
        capture = await warden.wardenCaptureRotate();
        setNote(
          `Сегмент${previous ? ` ${previous}` : ''} сохранён в архив, запись продолжается${capture?.recording ? `: ${capture.recording}` : ''}.`,
          'ok'
        );
        if (previous) await syncWardenNow(previous);
        ensureWardenLiveSync();
        await refresh();
      });
      return;
    }
    if (target.dataset.wCaptureStop !== undefined) {
      void act(event, async () => {
        const stopped = await warden.wardenCaptureStop();
        const name = stopped?.recording || capture?.recording || null;
        setNote('Запись остановлена.', 'ok');
        await syncWardenNow(name);
        await refresh();
      });
      return;
    }
    if (target.dataset.wSummaryReset !== undefined) {
      void act(event, async () => {
        if (capture?.running) throw new Error('Сначала остановите запись.');
        await warden.wardenSummaryReset();
        summary = clearWardenSummary();
        setNote('Сводка Warden сброшена. Новые данные появятся после начала записи.', 'ok');
        render();
      });
    }
  });

  render();
  void refresh();
  return wrapper;
}
