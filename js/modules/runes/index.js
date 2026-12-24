// js/modules/runes/index.js

import { CLASSES, getClassIconSrc } from '../../core/constants.js';
import { copyToClipboard, escapeHtml } from '../../core/utils.js';
import { toast } from '../../core/ui.js';
import { filterRunes, loadRuneCatalog } from './catalog.js';
import { createRuneSubmission, submitRuneSuggestion } from './submit.js';
import { openOverlay } from '../marathons/overlay.js';

const view = { runes: [], className: '', status: 'loading', fromCache: false, message: '' };

export function bindRunes() {
  const root = document.getElementById('runes-root');
  if (!root || root.dataset.runesBound) return;
  root.dataset.runesBound = 'true';
  root.addEventListener('change', event => {
    if (event.target.matches('[data-runes-class]')) {
      view.className = event.target.value;
      renderRunes();
    }
  });
  root.addEventListener('click', async event => {
    const noteToggle = event.target.closest('[data-rune-note-toggle]');
    if (noteToggle) {
      toggleRuneNote(noteToggle);
      return;
    }
    const copy = event.target.closest('[data-rune-copy]');
    if (copy) {
      const ok = await copyToClipboard(copy.dataset.runeCopy);
      toast(ok ? 'Руны скопированы' : 'Не удалось скопировать руны', ok ? 'success' : 'error');
      return;
    }
    if (event.target.closest('[data-runes-refresh]')) await refreshRunes();
    if (event.target.closest('[data-runes-submit]')) openRuneSubmission();
  });
  renderRunes();
  refreshRunes();
}

async function refreshRunes() {
  view.status = 'loading';
  view.message = '';
  renderRunes();
  try {
    const result = await loadRuneCatalog();
    view.runes = result.catalog.runes;
    view.fromCache = result.fromCache;
    view.status = 'ready';
    view.message =
      result.source === 'bundle'
        ? 'Встроенный каталог · GitHub пока недоступен'
        : result.fromCache
          ? `Офлайн-кэш · ${formatDateTime(result.cachedAt)}`
          : `Обновлено ${formatDateTime(result.cachedAt)}`;
  } catch (error) {
    view.status = 'error';
    view.message = `Не удалось загрузить каталог: ${error.message}`;
  }
  renderRunes();
}

export function renderRunes() {
  const root = document.getElementById('runes-root');
  if (!root) return;
  const runes = filterRunes(view.runes, view.className);
  const status = view.status === 'loading' ? 'Загрузка каталога…' : view.message;
  root.innerHTML = `
		<header class="runes-header">
			<div><p class="runes-kicker">Сборки сообщества</p><h2>Руны</h2><p class="muted">PvE, PvP и дополнительные варианты для каждого класса.</p></div>
			<button class="btn primary" type="button" data-runes-submit>Предложить раскладку</button>
		</header>
		<div class="runes-toolbar">
			<label class="runes-class-filter">Класс
				<select class="select" data-runes-class aria-label="Фильтр по классу">
					<option value="" ${view.className ? '' : 'selected'}>Все классы</option>
					${CLASSES.map(name => `<option value="${escapeHtml(name)}" ${view.className === name ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}
				</select>
			</label>
			<p class="runes-status${view.status === 'error' ? ' is-error' : ''}" role="status" aria-live="polite">${escapeHtml(status)}</p>
			<button class="btn ghost" type="button" data-runes-refresh ${view.status === 'loading' ? 'disabled' : ''} title="Загрузить каталог с GitHub">Обновить</button>
		</div>
		<div class="runes-table-wrap">
			<table class="runes-table">
				<thead><tr><th>Дата</th><th>Автор</th><th>Класс</th><th>PvE руны</th><th>PvP руны</th><th class="runes-additional-heading">Благословение белой Владычицы</th><th>Примечание</th></tr></thead>
				<tbody>${runes.length ? runes.map(runeRow).join('') : `<tr><td class="runes-empty" colspan="7">${view.status === 'loading' ? 'Подключаемся к GitHub…' : view.status === 'error' ? 'Каталог пока недоступен.' : 'Для выбранного фильтра раскладок пока нет.'}</td></tr>`}</tbody>
			</table>
		</div>
		<p class="runes-footnote">Предложения попадут на проверку и появятся в каталоге после одобрения.</p>`;
  setupRuneNotes(root);
}

function openRuneSubmission() {
  const overlay = openOverlay({ title: 'Предложить раскладку рун' });
  overlay.body.innerHTML = `
		<form class="runes-submit-form">
			<label class="field">Класс<select class="select" name="class" required><option value="">Выберите класс</option>${CLASSES.map(name => `<option value="${escapeHtml(name)}" ${view.className === name ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}</select></label>
			<label class="field">Автор<input class="input" name="author" maxlength="100" required autocomplete="nickname" placeholder="Игровой ник или имя"/></label>
			<label class="field">PvE руны<textarea class="input" name="pve" rows="3" maxlength="2000" required placeholder="Укажите коды рун"></textarea></label>
			<label class="field">PvP руны<textarea class="input" name="pvp" rows="3" maxlength="2000" required placeholder="Укажите коды рун"></textarea></label>
			<label class="field">Дополнительные руны<textarea class="input" name="additional" rows="2" maxlength="2000" placeholder="Необязательно"></textarea></label>
			<label class="field">Примечание<textarea class="input" name="note" rows="3" maxlength="500" placeholder="До 500 символов"></textarea></label>
			<p class="runes-submit-status muted" data-submit-status role="status" aria-live="polite"></p>
		</form>`;
  overlay.foot.innerHTML =
    '<button type="button" class="btn ghost" data-submit-close>Отмена</button><button type="button" class="btn primary" data-submit-send>Отправить на проверку</button>';
  overlay.body.querySelector('form').addEventListener('submit', event => {
    event.preventDefault();
    overlay.foot.querySelector('[data-submit-send]').click();
  });
  overlay.foot.querySelector('[data-submit-close]').onclick = () => overlay.close();
  overlay.foot.querySelector('[data-submit-send]').onclick = async event => {
    const button = event.currentTarget;
    const form = overlay.body.querySelector('form');
    if (!form.reportValidity()) return;
    const values = Object.fromEntries(new FormData(form));
    const status = overlay.body.querySelector('[data-submit-status]');
    button.disabled = true;
    status.textContent = 'Отправляем…';
    try {
      const payload = createRuneSubmission(values);
      await submitRuneSuggestion(payload);
      overlay.body.innerHTML =
        '<div class="runes-submit-result"><h4>Спасибо, что отправили свой вариант рун</h4><p>После проверки вашего варианта он будет опубликован.</p></div>';
      overlay.foot.innerHTML = '<button type="button" class="btn primary" data-submit-done>Готово</button>';
      overlay.foot.querySelector('[data-submit-done]').onclick = () => overlay.close();
    } catch (error) {
      status.textContent = error.message;
      status.classList.add('is-error');
      button.disabled = false;
    }
  };
}

function runeRow(rune) {
  const icon = getClassIconSrc(rune.class);
  const note = String(rune.note || '');
  const noteCell = note
    ? `<div class="runes-note-wrap">
			<span class="runes-note-text is-collapsed" data-rune-note>${escapeHtml(note)}</span>
			<button class="runes-note-toggle" type="button" data-rune-note-toggle aria-expanded="false" hidden>Показать полностью</button>
		</div>`
    : '<span class="muted">—</span>';
  return `<tr>
		<td>${escapeHtml(formatDate(rune.addedAt))}</td>
		<td>${escapeHtml(rune.author) || '<span class="muted">—</span>'}</td>
		<th scope="row" class="runes-class-cell">${icon ? `<img src="${icon}" alt="" loading="lazy"/>` : ''}<span>${escapeHtml(rune.class)}</span></th>
		${copyCell(rune.pve)}${copyCell(rune.pvp)}${copyCell(rune.additional)}
		<td class="runes-note">${noteCell}</td>
	</tr>`;
}

/**
 * Длинные примечания сворачиваются до четырёх строк и получают кнопку
 * «Показать полностью». Короткие остаются как есть — кнопка им не нужна.
 */
function setupRuneNotes(root) {
  root.querySelectorAll('.runes-note').forEach(cell => {
    const text = cell.querySelector('.runes-note-text');
    const toggle = cell.querySelector('[data-rune-note-toggle]');
    if (!text || !toggle) return;
    // В разметке текст изначально свёрнут по CSS max-height, поэтому
    // scrollHeight > clientHeight показывает, что текст действительно обрезан.
    const overflowing = text.scrollHeight > text.clientHeight + 1;
    toggle.hidden = !overflowing;
    if (overflowing) return;
    text.classList.remove('is-collapsed');
  });
}

function toggleRuneNote(toggle) {
  const text = toggle.closest('.runes-note')?.querySelector('.runes-note-text');
  if (!text) return;
  const expanded = toggle.getAttribute('aria-expanded') === 'true';
  const next = !expanded;
  text.classList.toggle('is-collapsed', !next);
  toggle.setAttribute('aria-expanded', String(next));
  toggle.textContent = next ? 'Свернуть' : 'Показать полностью';
}

function copyCell(value) {
  if (!value) return '<td><span class="muted">—</span></td>';
  return `<td><button class="runes-code" type="button" data-rune-copy="${escapeHtml(value)}" title="Скопировать руны"><span>${escapeHtml(value)}</span><span class="runes-copy-icon" aria-hidden="true">⧉</span></button></td>`;
}

function formatDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return '—';
  return new Date(`${value}T00:00:00`).toLocaleDateString('ru-RU');
}

function formatDateTime(value) {
  if (!value) return '';
  return new Date(value).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}
