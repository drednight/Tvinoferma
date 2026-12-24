// js/modules/warden/page.js
// Скрытая страница Warden в левом меню (под «Инструментами»): owner-доступ,
// записи, захват и расшифровка. Появляется после фразы «pw-warden» в «Пробном
// запуске» промокода; команды Rust требуют feature `warden-private` и unlock.

import { escapeHtml, copyToClipboard } from '../../core/utils.js';
import { toast } from '../../core/ui.js';
import { isTauri } from '../../core/storage.js';
import { state } from '../../core/state.js';
import { applySections } from '../../core/sections.js';
import { setWardenEnabled, wardenAutoCapture, setWardenAutoCapture } from './state.js';
import * as warden from './client.js';

const ERROR_TEXT = {
  warden_disabled: 'Warden не включён в этой сборке (нужен --features warden-private).',
  warden_owner_locked: 'Сначала разблокируйте доступ ключом владельца.',
  warden_owner_not_configured: 'Ключ владельца ещё не задан.',
  warden_owner_invalid: 'Неверный ключ владельца.',
  warden_owner_weak_secret: 'Ключ владельца должен быть от 8 до 256 символов.',
  warden_owner_already_configured: 'Ключ владельца уже задан.',
  warden_owner_unavailable: 'Хранилище ОС недоступно.',
  warden_encryption_unavailable: 'Хранилище ОС недоступно для ключа шифрования.',
  warden_encryption_invalid: 'Сохранённый ключ шифрования повреждён.',
  warden_encryption_invalid_public_key: 'Некорректный публичный ключ.',
  warden_encrypt_failed: 'Не удалось зашифровать данные.',
  warden_decrypt_failed: 'Не удалось расшифровать данные.',
  warden_admin_required: 'Для захвата нужны права администратора.',
  warden_capture_busy: 'Запись уже идёт.',
  warden_no_ipv4: 'Не найден ни один IPv4-адрес для захвата.',
  warden_state_unavailable: 'Состояние записи сейчас недоступно.',
  warden_root_missing: 'Папка записей не найдена.',
  warden_root_write_failed: 'Не удалось создать папку записей.',
  warden_recording_write_failed: 'Не удалось создать папку записи.',
  warden_recording_exists: 'Запись с таким именем уже существует.',
  warden_recording_name_busy: 'Слишком много записей с одинаковым именем.',
  warden_recording_missing: 'Запись не найдена.',
  warden_invalid_recording_name: 'Недопустимое имя записи.',
  warden_pcap_missing: 'В записи нет файла pcap.',
  warden_decode_no_packets: 'Расшифровка не дала пакетов: проверьте ключи и запись.',
  warden_decode_failed: 'Расшифровка не удалась.',
  warden_export_destination_required: 'Укажите папку для экспорта.',
  warden_export_same_directory: 'Папка экспорта совпадает с папкой записи.',
  warden_capture_failed: 'Не удалось выполнить операцию захвата.'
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

const fmtDate = secs => {
  const n = Number(secs);
  return n > 0 ? new Date(n * 1000).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) : '—';
};

function captureText(c) {
  if (!c?.running) return '<span class="muted">Запись не идёт.</span>';
  return `<span class="warden-rec-on">● Запись идёт</span> <b>${escapeHtml(c.recording || '—')}</b>
    <span class="muted">пакетов ${Number(c.packets) || 0}, ${fmtSize(c.bytes)}, ключей ${Number(c.keysCount) || 0}, расшифровано ${Number(c.decodedPackets) || 0}, пропущено ${Number(c.skipped) || 0}, ${Number(c.seconds || 0).toFixed(1)} с</span>`;
}

/** Перейти в раздел Warden (после активации фразой «pw-warden» или из «Инструментов»). */
export function openWardenPage() {
  applySections(document, state.settings);
  const tab = document.querySelector('.tab[data-tab="warden"]');
  if (!tab || tab.hidden) return false;
  tab.click();
  return true;
}

export function renderWardenPage(root = document.getElementById('warden-root')) {
  if (!root) return null;
  if (typeof root._wardenCleanup === 'function') root._wardenCleanup();

  let closed = false;
  let busy = false;
  let status = null;
  let owner = null;
  let encryption = null;
  let recordings = [];
  let devices = [];
  let capture = null;
  let selected = null;
  let details = null;
  let note = null;
  let secret = '';
  let captureName = '';
  let exportDest = '';
  let includeDecoded = false;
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

  const cleanup = () => {
    if (closed) return;
    closed = true;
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

  function ownerHtml() {
    if (!owner?.configured) {
      return `
        <p class="muted">Ключ владельца ещё не задан. Он хранится в хранилище ОС и нужен для экспорта pcap, ключей, захвата и расшифровки.</p>
        <div class="row gap warden-row">
          <input class="input warden-grow" type="password" autocomplete="new-password" data-w-secret placeholder="Ключ владельца (от 8 символов)" value="${escapeHtml(secret)}"/>
          <button type="button" class="btn primary" data-w-owner-setup>Задать ключ</button>
        </div>`;
    }
    if (!owner.unlocked) {
      return `
        <p class="muted">Доступ заблокирован. Введите ключ владельца для этого запуска приложения.</p>
        <div class="row gap warden-row">
          <input class="input warden-grow" type="password" autocomplete="current-password" data-w-secret placeholder="Ключ владельца" value="${escapeHtml(secret)}"/>
          <button type="button" class="btn primary" data-w-owner-unlock>Разблокировать</button>
        </div>`;
    }
    return `
      <p class="warden-ok">🔓 Доступ разблокирован в этом запуске.</p>
      <button type="button" class="btn ghost" data-w-owner-lock>Заблокировать</button>`;
  }

  function encryptionHtml() {
    if (!owner?.configured || !owner.unlocked) return '';
    return `
      <div class="warden-encryption">
        <h5>Ключ шифрования входящих записей</h5>
        ${
          encryption?.configured && encryption.publicKey
            ? `<p class="muted">Публичный ключ для recorder — им шифруются архивы перед отправкой:</p>
               <div class="row gap warden-row">
                 <code class="warden-key">${escapeHtml(encryption.publicKey)}</code>
                 <button type="button" class="btn small" data-w-enc-copy>Копировать</button>
               </div>`
            : `<p class="muted">Ключ ещё не создан. Приватная часть сохранится в хранилище ОС, публичную можно передать в публичный recorder.</p>
               <button type="button" class="btn secondary" data-w-enc-setup>Создать ключ шифрования</button>`
        }
      </div>`;
  }

  function captureHtml() {
    const running = !!capture?.running;
    const auto = wardenAutoCapture();
    const admin = capture?.admin !== false;
    return `
      <section class="warden-card">
        <h4>Запись трафика</h4>
        <p class="muted">Порт 29000 Perfect World. Нужны права администратора; в запись попадает только игровой трафик.</p>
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
          <p class="muted">Запись стартует при нажатии «Запустить» и остановится через 30 секунд после закрытия всех клиентов игры, если новых запусков не было. Ручная запись этим тумблером не останавливается.</p>
        </div>
        <div class="warden-cap-status" data-w-cap-status>${captureText(capture)}</div>
        <div class="warden-devices">${devices.length ? devices.map(ip => `<label class="warden-check"><input type="checkbox" data-w-device value="${escapeHtml(ip)}" checked/> ${escapeHtml(ip)}</label>`).join('') : '<span class="muted">IPv4-адреса не найдены.</span>'}</div>
        <div class="row gap warden-row">
          <input class="input warden-grow" data-w-cap-name placeholder="Имя записи (необязательно)" value="${escapeHtml(captureName)}"/>
          <button type="button" class="btn primary" data-w-capture-start ${running || !devices.length || !admin ? 'disabled' : ''}>▶ Начать запись</button>
          <button type="button" class="btn danger" data-w-capture-stop ${running ? '' : 'disabled'}>⏹ Остановить</button>
        </div>
      </section>`;
  }

  function detailsHtml() {
    if (!selected) return '';
    if (!details) return `<div class="warden-details"><p class="muted">Читаем запись…</p></div>`;
    const r = details.recording;
    return `
      <div class="warden-details">
        <h5>${escapeHtml(r.name)}</h5>
        <p class="muted">${fmtDate(r.modifiedAt)} · ${fmtSize(r.sizeBytes)}</p>
        <ul class="warden-files">${details.files
          .map(
            f =>
              `<li><code>${escapeHtml(f.name)}</code> <span class="muted">${escapeHtml(f.kind)} · ${fmtSize(f.sizeBytes)}</span></li>`
          )
          .join('')}</ul>
        ${details.description ? `<pre class="warden-desc">${escapeHtml(details.description)}</pre>` : ''}
        <div class="row gap warden-row">
          <button type="button" class="btn secondary" data-w-decode>🧩 Расшифровать</button>
        </div>
        <div class="warden-export">
          <label class="muted">Папка для экспорта pcap и ключей</label>
          <div class="row gap warden-row">
            <input class="input warden-grow" data-w-dest placeholder="C:\\путь\\для\\экспорта" value="${escapeHtml(exportDest)}"/>
            <button type="button" class="btn ghost" data-w-pick-dest ${isTauri() ? '' : 'disabled'}>📂 Выбрать…</button>
            <button type="button" class="btn primary" data-w-export>📤 Экспортировать</button>
          </div>
          <label class="warden-check"><input type="checkbox" data-w-include-decoded ${includeDecoded ? 'checked' : ''}/> добавить папку «расшифровка»</label>
        </div>
      </div>`;
  }

  function recordingsHtml() {
    return `
      <section class="warden-card">
        <div class="warden-card-head">
          <h4>Записи</h4>
          <button type="button" class="btn ghost small" data-w-refresh>↻ Обновить</button>
        </div>
        ${
          recordings.length
            ? `<div class="warden-list">${recordings
                .map(
                  r => `
              <div class="warden-rec ${selected === r.name ? 'is-selected' : ''}">
                <div class="warden-rec-main">
                  <b>${escapeHtml(r.name)}</b>
                  <small class="muted">${fmtDate(r.modifiedAt)} · ${fmtSize(r.sizeBytes)}</small>
                  <span class="warden-badges">
                    ${r.pcap ? '<span>pcap</span>' : ''}${r.keys ? '<span>ключи</span>' : ''}${r.decoded ? '<span>расшифровка</span>' : ''}${r.chat ? '<span>чат</span>' : ''}
                  </span>
                </div>
                <button type="button" class="btn small" data-w-rec="${escapeHtml(r.name)}">Открыть</button>
              </div>`
                )
                .join('')}</div>`
            : '<p class="muted">Записей нет.</p>'
        }
        ${detailsHtml()}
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
      body.push(`
        <section class="warden-card">
          <h4>Доступ</h4>
          <p class="muted">Папка записей: <code>${escapeHtml(status.root || '—')}</code>${status.rootExists ? '' : ' (не найдена)'} · записей: ${Number(status.recordingCount) || 0}</p>
          ${ownerHtml()}
          ${encryptionHtml()}
        </section>`);
      if (owner?.configured && owner.unlocked) {
        body.push(captureHtml());
        body.push(recordingsHtml());
      }
    }
    bodyEl.innerHTML = body.join('');
    footEl.innerHTML = `
      <button type="button" class="btn ghost" data-w-refresh>↻ Обновить</button>
      <span class="sd-foot-spacer"></span>
      <button type="button" class="btn ghost" data-w-hide title="Скрыть раздел Warden до следующей активации фразой">Скрыть Warden</button>`;
    if (owner?.configured && owner.unlocked) ensurePoll();
  }

  function ensurePoll() {
    if (poll || closed) return;
    poll = setInterval(async () => {
      if (closed || busy || !owner?.configured || !owner?.unlocked) return;
      try {
        const next = await warden.wardenCaptureStatus();
        if (!alive()) return;
        const changed = !!capture?.running !== !!next?.running;
        capture = next;
        if (changed) {
          render();
          return;
        }
        const box = bodyEl.querySelector('[data-w-cap-status]');
        if (box) box.innerHTML = captureText(capture);
      } catch {
        /* состояние обновится следующим действием */
      }
    }, 1200);
  }

  async function refresh() {
    const mine = ++seq;
    try {
      const st = await warden.wardenStatus();
      if (!alive() || mine !== seq) return;
      status = st;
      if (!st.enabled) {
        owner = { enabled: false, configured: false, unlocked: false };
        encryption = null;
        recordings = [];
        devices = [];
        capture = null;
        selected = null;
        details = null;
        render();
        return;
      }
      const ow = await warden.wardenOwnerStatus();
      if (!alive() || mine !== seq) return;
      owner = ow;
      if (ow.configured && ow.unlocked) {
        const [enc, recs, devs, cap] = await Promise.all([
          warden.wardenEncryptionStatus().catch(() => null),
          warden.wardenListRecordings(),
          warden.wardenCaptureDevices().catch(() => []),
          warden.wardenCaptureStatus().catch(() => null)
        ]);
        if (!alive() || mine !== seq) return;
        encryption = enc;
        recordings = Array.isArray(recs) ? recs : [];
        devices = Array.isArray(devs) ? devs : [];
        capture = cap;
        if (selected && !recordings.some(r => r.name === selected)) {
          selected = null;
          details = null;
        }
        if (selected) details = await warden.wardenReadRecording(selected).catch(() => null);
      } else {
        encryption = null;
        recordings = [];
        devices = [];
        capture = null;
        details = null;
      }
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
      toast(message, 'error');
      render();
    } finally {
      busy = false;
    }
  }

  bodyEl.addEventListener('input', event => {
    const t = event.target;
    if (t.matches?.('[data-w-secret]')) secret = t.value;
    else if (t.matches?.('[data-w-cap-name]')) captureName = t.value;
    else if (t.matches?.('[data-w-dest]')) exportDest = t.value;
  });
  bodyEl.addEventListener('change', event => {
    const t = event.target;
    if (t.matches?.('[data-w-include-decoded]')) includeDecoded = t.checked;
    else if (t.matches?.('[data-w-auto-capture]')) {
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
    }
  });

  wrapper.addEventListener('click', event => {
    const target = event.target.closest?.(
      '[data-w-relaunch-admin],[data-w-owner-setup],[data-w-owner-unlock],[data-w-owner-lock],[data-w-enc-setup],[data-w-enc-copy],[data-w-capture-start],[data-w-capture-stop],[data-w-rec],[data-w-decode],[data-w-export],[data-w-pick-dest],[data-w-refresh],[data-w-hide]'
    );
    if (!target) return;
    event.preventDefault();
    if (target.dataset.wHide !== undefined) {
      void act(event, async () => {
        await setWardenEnabled(false);
        setNote(null);
        toast('Раздел Warden скрыт', 'info');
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
    if (target.dataset.wOwnerSetup !== undefined) {
      void act(event, async () => {
        const value = secret;
        secret = '';
        owner = await warden.wardenOwnerSetup(value);
        setNote('Ключ владельца сохранён, доступ разблокирован.', 'ok');
        await refresh();
      });
      return;
    }
    if (target.dataset.wOwnerUnlock !== undefined) {
      void act(event, async () => {
        const value = secret;
        secret = '';
        owner = await warden.wardenOwnerUnlock(value);
        setNote('Доступ разблокирован.', 'ok');
        await refresh();
      });
      return;
    }
    if (target.dataset.wOwnerLock !== undefined) {
      void act(event, async () => {
        owner = await warden.wardenOwnerLock();
        setNote('Доступ заблокирован.', 'ok');
        await refresh();
      });
      return;
    }
    if (target.dataset.wEncSetup !== undefined) {
      void act(event, async () => {
        encryption = await warden.wardenEncryptionSetup();
        setNote('Ключ шифрования создан. Публичный ключ можно передать в recorder.', 'ok');
        await refresh();
      });
      return;
    }
    if (target.dataset.wEncCopy !== undefined) {
      void act(event, async () => {
        if (!encryption?.publicKey) return;
        await copyToClipboard(encryption.publicKey);
        toast('Публичный ключ скопирован', 'success');
      });
      return;
    }
    if (target.dataset.wCaptureStart !== undefined) {
      void act(event, async () => {
        target.disabled = true;
        target.textContent = '⏳ Запуск…';
        const ips = [...bodyEl.querySelectorAll('[data-w-device]:checked')].map(el => el.value);
        capture = await warden.wardenCaptureStart({ ips, name: captureName.trim() || null });
        setNote('Запись запущена.', 'ok');
        await refresh();
      });
      return;
    }
    if (target.dataset.wCaptureStop !== undefined) {
      void act(event, async () => {
        const res = await warden.wardenCaptureStop();
        capture = res || { running: false };
        setNote('Запись остановлена.', 'ok');
        await refresh();
      });
      return;
    }
    if (target.dataset.wRec !== undefined) {
      void act(event, async () => {
        selected = target.dataset.wRec;
        details = null;
        setNote(null);
        render();
        details = await warden.wardenReadRecording(selected);
        render();
      });
      return;
    }
    if (target.dataset.wDecode !== undefined) {
      void act(event, async () => {
        if (!selected) return;
        const res = await warden.wardenDecodeRecording(selected);
        setNote(`Расшифровано: кадров ${res.frames}, пакетов ${res.packets}, ключей ${res.keys}.`, 'ok');
        await refresh();
      });
      return;
    }
    if (target.dataset.wPickDest !== undefined) {
      void act(event, async () => {
        const { invoke } = await import('@tauri-apps/api/core');
        const picked = await invoke('layout_pick_folder', { initial: exportDest || null });
        if (picked) {
          exportDest = String(picked);
          render();
        }
      });
      return;
    }
    if (target.dataset.wExport !== undefined) {
      void act(event, async () => {
        if (!selected) return;
        const res = await warden.wardenExportRecording({
          name: selected,
          destination: exportDest.trim(),
          includeDecoded
        });
        setNote(`Экспортировано файлов: ${res.files.length}, ${fmtSize(res.totalBytes)} → ${res.destination}`, 'ok');
        render();
      });
    }
  });

  render();
  void refresh();
  return wrapper;
}
