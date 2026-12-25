// js/modules/warden/page.js
// Раздел Warden: запись трафика со всех локальных интерфейсов, разбор ников,
// проходок, характеристик и неба, архив записей и отправка на сервер приёма.

import { escapeHtml } from '../../core/utils.js';
import { toast } from '../../core/ui.js';
import { state } from '../../core/state.js';
import { applySections } from '../../core/sections.js';
import {
  wardenEnabled,
  setWardenEnabled,
  wardenAutoCapture,
  setWardenAutoCapture,
  wardenSyncOptions,
  setWardenSyncOptions
} from './state.js';
import {
  ensureWardenLiveSync,
  onWardenSummary,
  syncWardenNow,
  applyWardenSummary,
  clearWardenSummary,
  matchWardenCharacters
} from './liveSync.js';
import * as warden from './client.js';
import { skyFromRealmLevel } from '../characters/skyProgress.js';

const ERROR_TEXT = {
  warden_disabled: 'Warden не включён в этой сборке (нужен --features warden-private).',
  warden_admin_required: 'Для захвата нужны права администратора.',
  warden_capture_busy: 'Запись уже идёт.',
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
  warden_upload_url_missing: 'Укажите адрес сервера приёма.',
  warden_upload_url_invalid: 'Адрес сервера должен начинаться с http:// или https://',
  warden_upload_busy: 'Отправка уже идёт.',
  warden_capture_failed: 'Не удалось выполнить операцию захвата.',
  warden_summary_failed: 'Не удалось разобрать запись.',
  warden_upload_config_write_failed: 'Не удалось сохранить настройки отправки.',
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

function captureText(c) {
  if (!c?.running) return '<span class="muted">Запись не идёт.</span>';
  return `<span class="warden-rec-on">● Запись идёт</span> <b>${escapeHtml(c.recording || '—')}</b>
    <span class="muted">пакетов ${Number(c.packets) || 0}, ${fmtSize(c.bytes)}, ключей ${Number(c.keysCount) || 0}, расшифровано ${Number(c.decodedPackets) || 0}, пропущено ${Number(c.skipped) || 0}, ${Number(c.seconds || 0).toFixed(1)} с</span>`;
}

function uploadText(u) {
  if (!u || u.state === 'idle') return '<span class="muted">Отправок ещё не было.</span>';
  if (u.state === 'uploading') return `<span class="warden-rec-on">⇪ Отправка…</span> ${escapeHtml(u.recording || '')}`;
  if (u.state === 'done') {
    return `<span class="warden-ok">✓ ${escapeHtml(u.message || 'отправлено')}</span> <b>${escapeHtml(u.recording || '')}</b> <span class="muted">id ${escapeHtml(u.uploadId || '')}</span>`;
  }
  return `<span class="tf-warn">⚠ ${escapeHtml(u.message || 'ошибка отправки')}</span>`;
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
  const sets = c.stats_sets;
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

function charactersHtml(summary) {
  const rows = matchWardenCharacters(summary);
  if (!rows.length) return '<p class="muted">Персонажи и проходки ещё не расшифрованы.</p>';
  return `<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12px">
    <thead><tr><th style="text-align:left">Ник в игре</th><th>ID</th><th>PID</th><th style="text-align:left">Персонаж Твинофермы</th><th>Оружие</th><th>Реликвия</th><th>Доспех</th><th style="text-align:left">Небо</th><th style="text-align:left">Характеристики</th><th style="text-align:left">Примечание</th></tr></thead>
    <tbody>${rows
      .map(
        c => `<tr>
          <td><b>${escapeHtml(c.character || '—')}</b></td>
          <td class="muted">${escapeHtml(String(c.character_id ?? ''))}</td>
          <td class="muted">${c.pid != null ? escapeHtml(String(c.pid)) : '—'}</td>
          <td>${
            c.appCharacter
              ? `<b>${escapeHtml(c.appCharacter.nick)}</b> <span class="muted">${escapeHtml(String(c.appCharacter.id))}${
                  c.matchedBy === 'pid' ? ' · по PID' : ' · по нику'
                }</span>`
              : '<span class="muted">не найден</span>'
          }</td>
          <td style="text-align:center">${c.has_inventory ? Number(c.weapon ?? 0) : '—'}</td>
          <td style="text-align:center">${c.has_inventory ? Number(c.relic ?? 0) : '—'}</td>
          <td style="text-align:center">${c.has_inventory ? Number(c.armor ?? 0) : '—'}</td>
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
        <li>Во время записи Warden расшифровывает игровой трафик на лету и обновляет у сопоставленных персонажей проходки, характеристики, небо и (по желанию) ник.</li>
        <li>Остановите запись. Она автоматически упакуется в один <code>.zip</code> с pcap, ключами и краткой сводкой; дублирующие расшифрованные потоки не хранятся, чтобы экономить место.</li>
        <li>Кнопка <b>«Открыть папку записей»</b> показывает архивы в проводнике. Для отправки на сервер приёма укажите его адрес ниже — файлы шифруются публичным ключом сервера.</li>
      </ol>
    </section>
    <section class="warden-card warden-faq">
      <h4>Вопросы и ответы</h4>
      <details><summary>Почему нужны права администратора?</summary><p>Захват сетевых пакетов на порту 29000 требует повышенных прав. Без них кнопка записи недоступна; страница предложит перезапустить приложение от администратора.</p></details>
      <details><summary>Откуда записывается трафик и видно ли IP?</summary><p>Warden автоматически слушает все локальные IPv4-интерфейсы. Выбор и показ IP-адресов в интерфейсе не нужны: запись идёт со всех доступных адресов, а в окне остаются только имя записи и её статистика.</p></details>
      <details><summary>Где хранятся записи?</summary><p>В папке <code>Документы\\Твиноферма</code> по датам. Кнопка «Открыть папку записей» открывает её в проводнике. Остановленная запись лежит одним ZIP-архивом; внутри — pcap, ключи, метаданные и краткая сводка.</p></details>
      <details><summary>Что попадает в архив и почему он меньше?</summary><p>В архив входят только файлы, нужные для хранения и повторной расшифровки: <code>запись.pcap</code>, <code>ключи.txt</code>, метаданные и <code>сводка.json</code>. Расшифрованные потоки после остановки не дублируются: основная информация уже получена во время живой расшифровки.</p></details>
      <details><summary>Что-то отправляется в интернет?</summary><p>Нет, пока не указан сервер приёма и не включена отправка. При отправке архивные файлы шифруются публичным ключом сервера (age X25519); без настроенного адреса Warden работает только локально.</p></details>
      <details><summary>Почему карточка персонажа не обновилась?</summary><p>Проверьте, что включены нужные галочки обновления, персонаж сопоставлен по PID запущенного клиента или точному нику, а в игре открывались инвентарь, окно характеристик или неба. Закрытые окна и несопоставленные персонажи не меняются.</p></details>
      <details><summary>Почему запись остановилась сама?</summary><p>Автоматическая запись останавливается через 30 секунд после закрытия всех клиентов игры, если новых запусков не было. Ручная запись сама не останавливается; её можно остановить кнопкой.</p></details>
      <details><summary>Можно ли пользоваться Warden без меню?</summary><p>Да. Включите Warden в настройках и при желании выключите «Добавить Warden на основную панель меню». Страница остаётся доступной из блока настроек и из раздела «Инструменты».</p></details>
    </section>`;
}

export function renderWardenPage(root = document.getElementById('warden-root')) {
  if (!root) return null;
  if (typeof root._wardenCleanup === 'function') root._wardenCleanup();

  let closed = false;
  let busy = false;
  let status = null;
  let capture = null;
  let summary = null;
  let uploadConfig = { url: '', autoSend: true };
  let uploadStatus = null;
  let captureName = '';
  let note = null;
  let poll = null;
  let pollTick = 0;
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
    if (poll) clearInterval(poll);
    poll = null;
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
    const admin = capture?.admin !== false;
    return `
      <section class="warden-card">
        <h4>Запись трафика</h4>
        <p class="muted">Порт 29000 Perfect World. Нужны права администратора${admin ? '' : ' (сейчас прав нет)'}; запись идёт со всех локальных интерфейсов, в запись попадает только игровой трафик.</p>
        ${
          !admin
            ? `<div class="warden-admin">
                 <p class="tf-warn">Твиноферма запущена без прав администратора — захват трафика и автозапись недоступны.</p>
                 <button type="button" class="btn secondary" data-w-relaunch-admin>🛡 Перезапустить от администратора</button>
               </div>`
            : ''
        }
        <div class="warden-auto">
          <label class="warden-auto-switch">
            <input type="checkbox" role="switch" data-w-auto-capture ${auto ? 'checked' : ''}/>
            <span>Автоматически записывать при запуске персонажа или пати</span>
          </label>
          <p class="muted">Запись стартует при нажатии «Запустить» и остановится через 30 секунд после закрытия всех клиентов игры, если новых запусков не было. После остановки запись автоматически пакуется в один <code>.zip</code> (pcap, ключи и краткая сводка) для экономии места и уходит на сервер приёма, если он настроен. Ручная запись этим тумблером не останавливается.</p>
        </div>
        <div class="warden-cap-status" data-w-cap-status>${captureText(capture)}</div>
        <div class="row gap warden-row">
          <input class="input warden-grow" data-w-cap-name placeholder="Имя записи (необязательно)" value="${escapeHtml(captureName)}"/>
          <button type="button" class="btn primary" data-w-capture-start ${running || !admin ? 'disabled' : ''}>▶ Начать запись</button>
          <button type="button" class="btn danger" data-w-capture-stop ${running ? '' : 'disabled'}>⏹ Остановить</button>
        </div>
      </section>`;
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
          <p class="tf-warn">Warden не включён в этой сборке. Приватная сборка: <code>--features warden-private</code>.</p>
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
            <label class="warden-check"><input type="checkbox" data-w-sync-nick ${sync.syncNick ? 'checked' : ''}/> Менять ник на точный ник из игры</label>
            <p class="muted">Обновляются только персонажи, которых удалось сопоставить: по PID запущенного клиента, иначе по точному нику. Проходки и характеристики сохраняются по мере поступления пакетов и перед остановкой записи.</p>
          </div>
          ${charactersHtml(summary)}
        </section>`);
      body.push(`
        <section class="warden-card">
          <h4>Сервер приёма</h4>
          <p class="muted">Запись шифруется публичным ключом сервера и отправляется туда; в PW Warden её можно забрать и добавить в базу.</p>
          <div class="row gap warden-row">
            <input class="input warden-grow" data-w-upload-url placeholder="http://127.0.0.1:8790" value="${escapeHtml(uploadConfig.url || '')}"/>
            <button type="button" class="btn ghost" data-w-upload-save>Сохранить адрес</button>
          </div>
          <label class="warden-check" style="margin-top:6px"><input type="checkbox" data-w-upload-auto ${uploadConfig.autoSend !== false ? 'checked' : ''}/> Отправлять запись автоматически после остановки</label>
          <div class="row gap warden-row" style="margin-top:8px;align-items:center">
            <button type="button" class="btn primary" data-w-upload-send ${capture?.running ? 'disabled' : ''}>⇪ Отправить последнюю запись</button>
            <span data-w-upload-status>${uploadText(uploadStatus)}</span>
          </div>
        </section>`);
    }
    body.push(guideHtml());
    bodyEl.innerHTML = body.join('');
    footEl.innerHTML = `
      <button type="button" class="btn ghost" data-w-refresh>↻ Обновить</button>
      <button type="button" class="btn ghost" data-w-open-folder>📂 Открыть папку записей</button>
      <span class="sd-foot-spacer"></span>
      <button type="button" class="btn ghost" data-w-hide title="Выключить Warden и скрыть его из меню">Выключить Warden</button>`;
    if (status?.enabled) ensurePoll();
  }

  function updateLive() {
    if (!alive()) return;
    const capBox = bodyEl.querySelector('[data-w-cap-status]');
    if (capBox) capBox.innerHTML = captureText(capture);
    const upBox = bodyEl.querySelector('[data-w-upload-status]');
    if (upBox) upBox.innerHTML = uploadText(uploadStatus);
  }

  function ensurePoll() {
    if (poll || closed) return;
    poll = setInterval(async () => {
      if (closed || busy || !status?.enabled) return;
      pollTick += 1;
      try {
        const [cap, up] = await Promise.all([
          warden.wardenCaptureStatus().catch(() => capture),
          warden.wardenUploadStatus().catch(() => uploadStatus)
        ]);
        if (!alive()) return;
        const wasRunning = !!capture?.running;
        capture = cap;
        uploadStatus = up;
        if (wasRunning !== !!cap?.running) render();
        else updateLive();
      } catch {
        /* повторим на следующем тике */
      }
    }, 1500);
  }

  async function refresh() {
    const mine = ++seq;
    try {
      const st = await warden.wardenStatus();
      if (!alive() || mine !== seq) return;
      status = st;
      if (!st.enabled) {
        render();
        return;
      }
      const [cap, upCfg, upStatus, sum] = await Promise.all([
        warden.wardenCaptureStatus().catch(() => null),
        warden.wardenUploadConfigGet().catch(() => uploadConfig),
        warden.wardenUploadStatus().catch(() => null),
        warden.wardenSummary().catch(() => summary)
      ]);
      if (!alive() || mine !== seq) return;
      capture = cap;
      if (upCfg && typeof upCfg === 'object') uploadConfig = upCfg;
      uploadStatus = upStatus;
      summary = sum;
      if (cap?.running) ensureWardenLiveSync();
      void applyWardenSummary(sum).catch(() => {});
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
    else if (t.matches?.('[data-w-upload-url]')) uploadConfig.url = t.value;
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
    } else if (t.matches?.('[data-w-upload-auto]')) {
      uploadConfig.autoSend = t.checked;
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
        setNote(enabled ? 'Смена ника по игре включена.' : 'Смена ника по игре выключена.', 'ok');
        if (enabled) await applyWardenSummary(summary, { syncNick: true });
        render();
      });
    }
  });

  wrapper.addEventListener('click', event => {
    const target = event.target.closest?.(
      '[data-w-relaunch-admin],[data-w-capture-start],[data-w-capture-stop],[data-w-summary-reset],[data-w-upload-save],[data-w-upload-send],[data-w-refresh],[data-w-open-folder],[data-w-hide]'
    );
    if (!target) return;
    event.preventDefault();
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
        setNote('Запись запущена. Захват идёт со всех локальных интерфейсов.', 'ok');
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
      return;
    }
    if (target.dataset.wUploadSave !== undefined) {
      void act(event, async () => {
        const urlInput = bodyEl.querySelector('[data-w-upload-url]');
        const autoInput = bodyEl.querySelector('[data-w-upload-auto]');
        uploadConfig = await warden.wardenUploadConfigSet({
          url: urlInput?.value?.trim() || '',
          autoSend: autoInput?.checked !== false
        });
        setNote('Адрес сервера сохранён.', 'ok');
        render();
      });
      return;
    }
    if (target.dataset.wUploadSend !== undefined) {
      void act(event, async () => {
        if (!uploadConfig.url?.trim()) throw new Error('warden_upload_url_missing');
        setNote('Отправляем запись…', 'ok');
        render();
        const result = await warden.wardenUploadSend(null);
        uploadStatus = result;
        setNote(result?.message || 'Запись отправлена на сервер приёма.', 'ok');
        render();
      });
    }
  });

  render();
  void refresh();
  return wrapper;
}
