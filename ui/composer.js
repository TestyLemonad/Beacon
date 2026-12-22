import * as Chat from '../services/chat.js?v=26.12.21.01';
import { isConnected } from '../services/connection.js?v=26.12.21.01';
import * as Media from '../services/media.js?v=26.12.21.01';
import * as Emoji from '../emoji.js?v=26.12.21.01';
import { MAX_ATTACHMENTS_PER_MESSAGE } from '../media-config.js?v=26.12.21.01';
import { dom } from './dom.js?v=26.12.21.01';
import { openPollModal } from './extras.js?v=26.12.21.01';
import { toggleReaction } from './message-menu.js?v=26.12.21.01';
import { scrollMessagesToBottom } from './messages.js?v=26.12.21.01';
import { getOwnDisplayName, getSenderName } from './profile-view.js?v=26.12.21.01';
import { state } from './state.js?v=26.12.21.01';
import { isTouchDevice, toast } from './utils.js?v=26.12.21.01';

/**
 * Поле ввода, черновики, отправка, ответ и редактирование
 *
 * Beacon — часть UI-слоя, вынесенная из app.js.
 */

/**
 * Очередь вложений: массив записей
 * { id, file, objectUrl, kind, status: 'ready'|'uploading'|'done'|'error', progress, error }
 */
let pendingAttachments = [];
let pendingSeq = 0;
let typingTimer = null;             // таймер «печатает…» (сброс после паузы)
let typingLastSent = 0;             // когда последний раз писали «печатает…» (unix-секунды)
let composerMeasure = { value: null, width: -1 }; // кэш замеров поля ввода
let isUploadingAttachment = false;  // блокировка повторной отправки во время загрузки
let dropOverlayTimer = 0;           // таймер «Отпустите файлы…»

/** Тип вложения по MIME — для иконки, плитки и подписи. */
function attachmentKind(file) {
  const mime = String(file?.type || '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'file';
}

/** Скруглённая «плитка» размера файла для лотка. */
function formatTileSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024) return `${size} Б`;
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} КБ`;
  return `${(size / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} МБ`;
}

/** Иконка-заглушка для не-изображений в лотке. */
function attachmentGlyph(kind) {
  if (kind === 'audio') return '🎵';
  if (kind === 'video') return '🎬';
  return '📎';
}

/** Показывать ли галочку «сжимать фото»: есть хотя бы одно сжимаемое изображение. */
function hasCompressible() {
  return pendingAttachments.some(
    (item) => item.status === 'ready' && item.file && Media.isCompressibleImage(item.file),
  );
}

/** Сколько ещё можно прикрепить. */
function remainingSlots() {
  const active = pendingAttachments.filter((item) => item.status !== 'error').length;
  return Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - active);
}

/** Подпись «N фото · M файл» для заголовка лотка. */
function attachmentsSummary() {
  const active = pendingAttachments.filter((item) => item.status !== 'error');
  const images = active.filter((item) => item.kind === 'image').length;
  const videos = active.filter((item) => item.kind === 'video').length;
  const files = active.length - images - videos;
  const parts = [];
  if (images) parts.push(`${images} фото`);
  if (videos) parts.push(`${videos} видео`);
  if (files) parts.push(`${files} ${files === 1 ? 'файл' : files < 5 ? 'файла' : 'файлов'}`);
  return parts.join(' · ');
}

/** Освободить objectURL плиток. */
function releaseObjectUrls() {
  for (const item of pendingAttachments) {
    if (item.objectUrl) URL.revokeObjectURL(item.objectUrl);
    item.objectUrl = null;
  }
}

let sendHintTimer = 0;

/**
 * Подсказка над полем ввода: «Отправлено», «Файлы уже загружены…».
 * Живёт пару секунд и не мешает печатать.
 */
function showSendHint(text, { sticky = false } = {}) {
  const el = dom.composerSendHint;
  if (!el) return;
  window.clearTimeout(sendHintTimer);
  sendHintTimer = 0;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
  if (text && !sticky) {
    sendHintTimer = window.setTimeout(() => {
      el.classList.add('hidden');
      el.textContent = '';
    }, 2600);
  }
}

/** Подсказка в пустом поле: без связи можно только писать черновик. */
export function composerPlaceholder() {
  return dom.messengerScreen.classList.contains('is-disconnected') ? 'Черновик...' : 'Сообщение...';
}

/** Показать/скрыть подсказку под лотком. */
function setAttachmentHint(text) {
  if (!dom.composerAttachmentHint) return;
  dom.composerAttachmentHint.textContent = text || '';
  dom.composerAttachmentHint.classList.toggle('hidden', !text);
}

/** Очистить выбранные вложения в композере. */
export function clearPendingAttachment() {
  releaseObjectUrls();
  pendingAttachments = [];
  if (dom.attachInput) dom.attachInput.value = '';
  setAttachmentHint('');
  if (dom.composerAttachment) dom.composerAttachment.classList.add('hidden');
  if (dom.composerAttachmentsList) dom.composerAttachmentsList.innerHTML = '';
  setUploadProgress(null);
}

/** Отрисовать прогресс загрузки (null — спрятать). */
function setUploadProgress(percent) {
  const wrap = dom.composerAttachmentProgress;
  const bar = dom.composerAttachmentProgressBar;
  if (!wrap || !bar) return;
  if (percent === null) {
    wrap.classList.add('hidden');
    bar.style.width = '0%';
    wrap.setAttribute('aria-valuenow', '0');
    return;
  }
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  wrap.classList.remove('hidden');
  bar.style.width = `${value}%`;
  wrap.setAttribute('aria-valuenow', String(value));
}

/** Блокировать/разблокировать поле ввода и кнопки во время загрузки. */
function setBusy(busy) {
  isUploadingAttachment = busy;
  document.body.classList.toggle('composer-uploading', busy);
  if (!busy) {
    if (dom.sendBtn) dom.sendBtn.disabled = false;
  }
  for (const item of pendingAttachments) {
    if (item.el?.removeBtn) item.el.removeBtn.disabled = busy;
  }
}

/**
 * Собрать плитку одного вложения в лотке. Плитка кликабельна для
 * изображений (открывает полноэкранный просмотр) и удаляется крестиком.
 */
function buildAttachmentTile(item) {
  const tile = document.createElement('div');
  tile.className = `composer-file is-${item.kind}`;
  tile.setAttribute('role', 'listitem');
  if (item.objectUrl) tile.classList.add('is-thumb');
  tile.title = `${item.name || 'Файл'} · ${formatTileSize(item.size)}`;

  if (item.objectUrl) {
    const img = document.createElement('img');
    img.src = item.objectUrl;
    img.alt = item.name || 'Изображение';
    img.loading = 'lazy';
    img.draggable = false;
    tile.append(img);
    // Размер поверх миниатюры — только у крупных превью.
    const shade = document.createElement('span');
    shade.className = 'composer-file-shade';
    shade.textContent = formatTileSize(item.size);
    tile.append(shade);
  } else {
    tile.append(createTileFallback(item));
  }

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'composer-file-remove';
  removeBtn.title = 'Убрать';
  removeBtn.setAttribute('aria-label', `Убрать ${item.name || 'файл'}`);
  removeBtn.innerHTML = '<svg viewBox="0 0 24 24" width="11" height="11" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"/></svg>';
  removeBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (isUploadingAttachment) return;
    removeAttachment(item.id);
  });
  tile.append(removeBtn);
  item.el = { tile, removeBtn };

  // Кольцо прогресса поверх плитки.
  const ring = document.createElement('span');
  ring.className = 'composer-file-progress';
  ring.style.setProperty('--p', '0');
  tile.append(ring);
  item.el.ring = ring;

  const status = document.createElement('span');
  status.className = 'composer-file-status';
  tile.append(status);
  item.el.status = status;

  return tile;
}

/** Значок + имя для не-изображений (PDF, архив, аудио, уже загруженный файл). */
function createTileFallback(item) {
  const box = document.createElement('span');
  box.className = 'composer-file-card';
  const name = String(item.name || 'Файл');
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase().slice(0, 5) : '';
  const glyph = document.createElement('span');
  glyph.className = 'composer-file-glyph';
  glyph.textContent = attachmentGlyph(item.kind);
  const body = document.createElement('span');
  body.className = 'composer-file-body';
  const nameEl = document.createElement('span');
  nameEl.className = 'composer-file-name';
  nameEl.textContent = name;
  const meta = document.createElement('span');
  meta.className = 'composer-file-meta';
  meta.textContent = `${ext ? ext.toUpperCase() + ' · ' : ''}${formatTileSize(item.size)}`;
  body.append(nameEl, meta);
  box.append(glyph, body);
  return box;
}

/** Обновить одну плитку (прогресс/ошибка) без полной перерисовки. */
function updateAttachmentTile(item) {
  const el = item.el;
  if (!el) return;
  if (el.ring) el.ring.style.setProperty('--p', String(item.progress || 0));
  if (item.status === 'error') {
    el.tile.classList.add('is-error');
    el.status.textContent = item.error || 'Ошибка';
  } else if (item.status === 'uploading') {
    el.status.textContent = `${item.progress || 0}%`;
  } else if (item.status === 'done') {
    el.status.textContent = '✓';
  } else {
    el.status.textContent = '';
  }
}

/** Перерисовать лоток целиком. */
function renderAttachments() {
  const wrap = dom.composerAttachment;
  const list = dom.composerAttachmentsList;
  if (!wrap || !list) return;

  const visible = pendingAttachments.filter((item) => item.status !== 'removed');
  if (!visible.length) {
    wrap.classList.add('hidden');
    list.innerHTML = '';
    setAttachmentHint('');
    dom.attachBtn?.classList.remove('has-attachments');
    return;
  }

  wrap.classList.remove('hidden');
  list.innerHTML = '';
  for (const item of visible) {
    item.el = null;
    list.append(buildAttachmentTile(item));
    updateAttachmentTile(item);
  }

  const total = visible.filter((item) => item.status !== 'error').length;
  if (dom.attachBtn) dom.attachBtn.classList.toggle('has-attachments', total > 0);
  const label = attachmentsSummary() || `${total} ${total === 1 ? 'файл' : 'файлов'}`;
  if (dom.composerAttachmentTitle) {
    dom.composerAttachmentTitle.textContent = label;
  }
  if (dom.composerAttachmentsClear) {
    dom.composerAttachmentsClear.classList.toggle('hidden', total < 2);
  }
  // Галочка сжатия нужна, только пока есть что сжимать.
  const compressible = hasCompressible();
  dom.composerAttachmentCompressLabel?.classList.toggle('hidden', !compressible);
  if (compressible && dom.composerAttachmentCompress && dom.composerAttachmentCompress.dataset.touched !== '1') {
    dom.composerAttachmentCompress.checked = true;
  }
  list.classList.toggle('is-many', visible.length > 1);
}

/** Убрать одно вложение из лотка. */
function removeAttachment(id) {
  const index = pendingAttachments.findIndex((item) => item.id === id);
  if (index < 0) return;
  const [item] = pendingAttachments.splice(index, 1);
  if (item.objectUrl) URL.revokeObjectURL(item.objectUrl);
  renderAttachments();
}

/**
 * Добавить файлы в очередь вложений.
 * Уже выбранные файлы сохраняются — можно добирать по одному, как в Telegram.
 * @returns {boolean} принят ли хотя бы один файл
 */
export function addAttachmentFiles(files, { silentReject = false } = {}) {
  if (!state.activeChatId || !state.user) return false;
  // В режиме правки меняется только текст: вложения остаются у сообщения.
  if (state.composerMode?.type === 'edit') {
    toast('В режиме редактирования меняется только текст сообщения', 'info');
    return false;
  }
  const chat = state.chats.get(state.activeChatId);
  if (!Chat.canPostToChat(chat, state.user.uid)) {
    toast('В этот чат нельзя отправлять файлы', 'error');
    return false;
  }

  const list = [...(files || [])].filter(Boolean);
  if (!list.length) return false;

  // Политика медиа (лимит размера, запрещённые расширения) кешируется на
  // 30 секунд и грузится лениво: подтягиваем её заранее, чтобы следующий
  // выбор файла уже проверялся по актуальным правилам.
  Media.fetchMediaPolicy().catch(() => {});

  const free = remainingSlots();
  if (free <= 0) {
    toast(`К этому сообщению уже прикреплено ${MAX_ATTACHMENTS_PER_MESSAGE} файлов`, 'error');
    return false;
  }

  let incoming = list;
  if (incoming.length > free) {
    toast(`Можно прикрепить ещё ${free} ${free === 1 ? 'файл' : 'файла'}: лишние пропущены`, 'info');
    incoming = incoming.slice(0, free);
  }

  const { accepted, rejected } = Media.checkAttachmentBatch(incoming);
  let added = 0;
  for (const file of accepted) {
    const kind = attachmentKind(file);
    pendingAttachments.push({
      id: `buff-${pendingSeq += 1}`,
      file,
      kind,
      name: (file.name || 'Файл').slice(0, 255),
      size: file.size,
      objectUrl: kind === 'image' ? URL.createObjectURL(file) : null,
      status: 'ready',
      progress: 0,
      error: '',
    });
    added += 1;
  }

  if (rejected.length) {
    const first = rejected[0];
    const suffix = rejected.length > 1 ? ` и ещё ${rejected.length - 1}` : '';
    toast(`${first.file.name || 'Файл'}: ${first.error}${suffix}`, 'error');
  } else if (silentReject && !added) {
    toast('Файлы не подошли для отправки', 'error');
  }

  if (added) {
    renderAttachments();
    // Подсказка для альбома: несколько файлов уйдут одним сообщением.
    setAttachmentHint(pendingAttachments.length > 1 ? 'Можно отправить альбомом одним сообщением' : '');
  }
  return added > 0;
}

/** Совместимость: выбрать один файл. */
export function selectAttachmentFile(file) {
  return addAttachmentFiles([file], { silentReject: true });
}

/**
 * Сбросить лоток при смене чата: файлы принадлежат конкретному чату,
 * и в другой чат их «перетаскивать» нельзя.
 */
export function resetComposerAttachments() {
  if (isUploadingAttachment) return;
  clearPendingAttachment();
}

/** Сбросить «печатает…» для чата, из которого уходим. */
export function clearOwnTyping() {
  clearTimeout(typingTimer);
  typingTimer = null;
  typingLastSent = 0;
  if (state.activeChatId && state.user) {
    Chat.clearTyping(state.activeChatId, state.user.uid).catch(() => {});
  }
}

/* ============================================================
 *  Отправка, ответ и редактирование сообщений
 * ============================================================ */

/* --- Черновики: localStorage, отдельный для каждого чата --- */

const DRAFT_PREFIX = 'beacon-draft:';

/** Черновики, ещё не сброшенные в localStorage: chatId -> текст. */
const pendingDrafts = new Map();
let draftsFlushTimer = 0;

/** Ключ черновика чата в localStorage. */
function draftKey(chatId) {
  return `${DRAFT_PREFIX}${chatId}`;
}

/** Собственно запись в localStorage. */
function persistDraft(chatId, value) {
  try {
    const text = String(value ?? '');
    if (text.trim()) localStorage.setItem(draftKey(chatId), text);
    else localStorage.removeItem(draftKey(chatId));
  } catch (error) { /* приватный режим — черновик просто не сохранится */ }
}

/** Записать все отложенные черновики (смена чата, отправка, выход, выгрузка). */
export function flushDrafts() {
  if (draftsFlushTimer) {
    window.clearTimeout(draftsFlushTimer);
    draftsFlushTimer = 0;
  }
  if (!pendingDrafts.size) return;
  for (const [chatId, text] of pendingDrafts) persistDraft(chatId, text);
  pendingDrafts.clear();
}

/**
 * Сохранить черновик чата (пустой текст — удаляем запись).
 * Запись отложена: localStorage синхронный, и писать его на каждое нажатие
 * клавиши — лишняя работа в обработчике ввода.
 */
function saveDraft(chatId, value) {
  if (!chatId) return;
  pendingDrafts.set(chatId, String(value ?? ''));
  if (draftsFlushTimer) return;
  draftsFlushTimer = window.setTimeout(flushDrafts, 400);
}

/** Черновик чата ('' — черновика нет). */
function loadDraft(chatId) {
  if (!chatId) return '';
  if (pendingDrafts.has(chatId)) return pendingDrafts.get(chatId);
  try {
    return localStorage.getItem(draftKey(chatId)) || '';
  } catch (error) {
    return '';
  }
}

/** Убрать черновик чата (после отправки). */
function clearDraft(chatId) {
  if (!chatId) return;
  pendingDrafts.delete(chatId);
  try {
    localStorage.removeItem(draftKey(chatId));
  } catch (error) { /* ignore */ }
}

window.addEventListener('beforeunload', flushDrafts);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushDrafts();
});

/** Подставить черновик активного чата в поле ввода. */
export function restoreDraftIntoComposer() {
  dom.messageInput.value = loadDraft(state.activeChatId);
  autoGrowComposer();
  updateComposerCounter();
}

/** Счётчик длины сообщения: показывается у самого лимита. */
function updateComposerCounter() {
  const counter = dom.composerCounter;
  if (!counter) return;
  const max = dom.messageInput.maxLength || Chat.APP_CONFIG_DEFAULTS.maxMessageLength;
  const length = dom.messageInput.value.length;
  const nearLimit = length >= Math.floor(max * 0.9);
  counter.classList.toggle('hidden', !nearLimit);
  counter.classList.toggle('limit', length >= max);
  counter.textContent = nearLimit ? `${length} / ${max}` : '';
}

/**
 * Применить лимиты из /app_config к полю ввода.
 * maxlength не даёт набрать и вставить больше лимита; правила БД и
 * Chat.sendMessage всё равно проверяют длину на отправке.
 */
export function applyComposerLimits(config = Chat.getAppConfig()) {
  const max = Number(config?.maxMessageLength) || Chat.APP_CONFIG_DEFAULTS.maxMessageLength;
  if (dom.messageInput) dom.messageInput.maxLength = max;
  updateComposerCounter();
}

/** Плашка над полем ввода: обычный режим / «ответ» / «редактирование». */
export function setComposerMode(mode) {
  state.composerMode = mode;

  if (!mode) {
    dom.composerContext.classList.add('hidden');
    dom.messageInput.value = '';
    autoGrowComposer();
    updateComposerCounter();
    return;
  }

  dom.composerContext.classList.remove('hidden');
  if (mode.type === 'edit') {
    dom.composerContextTitle.textContent = 'Редактирование';
    dom.messageInput.value = mode.message.text || '';
    // У редактирования нет вложений: лоток на время правки скрываем,
    // но файлы не теряем — они вернутся, когда режим снимут.
    dom.composerAttachment?.classList.add('hidden');
  } else {
    dom.composerContextTitle.textContent = `Ответ ${getSenderName(mode.message.sender)}`;
    dom.messageInput.value = '';
    if (pendingAttachments.length) dom.composerAttachment?.classList.remove('hidden');
  }
  const preview = mode.message.text || Chat.attachmentPreviewText(mode.message);
  dom.composerContextText.textContent = Chat.messageSnippet(preview, 90);
  autoGrowComposer();
  updateComposerCounter();
  dom.messageInput.focus();
}

/** Сбросить режим ответа/правки (например, при смене чата). */
export function cancelComposerMode() {
  // Меню скрепки относится к прошлому чату — на новом оно не должно висеть.
  closeAttachMenu();
  state.composerMode = null;
  dom.composerContext.classList.add('hidden');
  dom.messageInput.value = '';
  restoreDraftIntoComposer(); // вернуть в поле черновик чата
  updateComposerCounter();
  if (pendingAttachments.length) dom.composerAttachment?.classList.remove('hidden');
}

/** Авторастягивание поля ввода: от одной строки до 148 px. */
export function autoGrowComposer() {
  const el = dom.messageInput;
  // Замер высоты заставляет браузер пересчитывать вёрстку. Пока текст и ширина
  // поля не менялись (например, пришло новое сообщение), повторять его незачем.
  const width = el.clientWidth;
  if (composerMeasure.value === el.value && composerMeasure.width === width) return;
  composerMeasure = { value: el.value, width };

  el.style.height = 'auto';
  const height = el.scrollHeight;
  if (!height) {
    // Панель чата скрыта — высоту не запоминаем, посчитаем при показе.
    el.style.height = '';
    el.style.overflowY = '';
    return;
  }
  el.style.height = `${Math.min(height, 148)}px`;
  el.style.overflowY = height > 148 ? 'auto' : 'hidden';
}

/** Сообщить в RTDB «печатает…» (не чаще раза в 3 секунды, сброс после паузы). */
function notifyTyping() {
  if (!state.activeChatId || !state.user || state.composerMode?.type === 'edit') return;
  if (!isConnected()) return; // черновик: никто не увидит, а записи копились бы до связи

  const now = Date.now() / 1000;
  if (now - typingLastSent > 3) {
    typingLastSent = now;
    Chat.setTyping(state.activeChatId, state.user.uid, getOwnDisplayName()).catch(() => {});
  }

  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => {
    typingTimer = null;
    typingLastSent = 0;
    if (state.activeChatId && state.user) {
      Chat.clearTyping(state.activeChatId, state.user.uid).catch(() => {});
    }
  }, 2600);
}

/**
 * Загрузить очередь вложений.
 * Возвращает массив готовых объектов attachment (ошибки показываются в плитках).
 */
async function uploadPendingAttachments(chatId) {
  const queue = pendingAttachments.filter(
    (item) => item.file && (item.status === 'ready' || item.status === 'error'),
  );
  if (!queue.length) return [];

  for (const item of queue) {
    item.status = 'uploading';
    item.progress = 0;
    item.error = '';
    updateAttachmentTile(item);
    item.el?.tile.classList.remove('is-error');
  }

  let results = [];
  try {
    results = await Media.uploadAttachments(
      chatId,
      queue.map((item) => item.file),
      {
        compress: Boolean(dom.composerAttachmentCompress?.checked),
        onProgress: (percent) => setUploadProgress(percent),
        onFileProgress: (index, percent) => {
          const item = queue[index];
          if (!item) return;
          item.progress = percent;
          updateAttachmentTile(item);
        },
      },
    );
  } catch (error) {
    for (const item of queue) {
      item.status = 'error';
      item.error = error.message || 'Не удалось загрузить';
      updateAttachmentTile(item);
    }
    throw error;
  }

  const attachments = [];
  results.forEach((result, index) => {
    const item = queue[index];
    if (!item) return;
    if (result?.error) {
      item.status = 'error';
      item.error = result.error.message || 'Не удалось загрузить';
      updateAttachmentTile(item);
      return;
    }
    item.status = 'done';
    item.progress = 100;
    updateAttachmentTile(item);
    if (result?.attachment) attachments.push(result.attachment);
  });
  return attachments;
}

async function handleSendMessage(event) {
  event.preventDefault();
  if (!state.activeChatId || !state.user || isUploadingAttachment) return;

  const text = dom.messageInput.value;
  const queued = pendingAttachments.filter((item) => item.status !== 'error');
  if (!text.trim() && !queued.length) return;

  const chat = state.chats.get(state.activeChatId);
  if (!Chat.canPostToChat(chat, state.user.uid)) return;

  // Неотправленное SDK хранит только в памяти вкладки: закроют её — сообщение пропадёт.
  // Поэтому без связи не отправляем, а текст и файлы оставляем в поле ввода.
  if (!isConnected()) {
    showSendHint('Нет соединения. Всё останется здесь — отправьте, когда связь вернётся');
    return;
  }

  const mode = state.composerMode;
  const chatId = state.activeChatId;
  const isEdit = mode?.type === 'edit';
  // Файлы из прошлой неудачной отправки уже лежат в хранилище — повторно их не грузим.
  const readyAttachments = queued.filter((item) => item.uploaded).map((item) => item.uploaded);
  const needUpload = queued.some((item) => item.file);

  if (isEdit && !text.trim()) return;

  showSendHint('');

  let uploaded = [];
  if (needUpload && !isEdit) {
    setBusy(true);
    setUploadProgress(2);
    setAttachmentHint('');
    try {
      uploaded = await uploadPendingAttachments(chatId);
    } catch (error) {
      console.error(error);
      toast(error.message || 'Не удалось загрузить файлы', 'error');
      setUploadProgress(null);
      setBusy(false);
      setAttachmentHint('Не получилось загрузить — проверьте файлы и попробуйте снова');
      return;
    }
    setUploadProgress(null);
    setBusy(false);

    if (!uploaded.length && !readyAttachments.length) {
      toast('Не удалось загрузить ни один файл', 'error');
      return;
    }
    const failed = pendingAttachments.filter((item) => item.status === 'error').length;
    if (failed) setAttachmentHint(`Не загрузилось файлов: ${failed}. Их можно убрать из списка.`);
  }

  // Оптимистично очищаем поле; при ошибке вернём текст обратно.
  dom.messageInput.value = '';
  autoGrowComposer();
  updateComposerCounter();
  clearOwnTyping();
  if (!isEdit) clearDraft(chatId);
  dom.composerContext.classList.add('hidden');
  state.composerMode = null;
  if (!isEdit) state.stickToBottom = true;

  const sentQueued = !isEdit && queued.length > 0;
  if (sentQueued) clearPendingAttachment();

  try {
    if (isEdit) {
      await Chat.editMessage(chatId, mode.message.id, state.user.uid, text);
    } else {
      const album = [...readyAttachments, ...uploaded];
      const options = {};
      if (album.length === 1) options.attachment = album[0];
      else if (album.length > 1) options.attachments = album;
      if (mode?.type === 'reply') {
        options.replyTo = {
          msgId: mode.message.id,
          sender: mode.message.sender,
          text: Chat.messageSnippet(mode.message.text || Chat.attachmentPreviewText(mode.message)),
        };
      }
      await Chat.sendMessage(chatId, state.user.uid, text, options);
      scrollMessagesToBottom({ smooth: false });
      if (album.length > 1) {
        const noun = album.length % 10 >= 2 && album.length % 10 <= 4 && (album.length % 100 < 12 || album.length % 100 > 14)
          ? 'файла'
          : 'файлов';
        showSendHint(`Отправлено: ${album.length} ${noun}`);
      }
    }
  } catch (error) {
    console.error(error);
    // Понятные причины (лимит длины, антиспам, нет прав) показываем как есть,
    // сырые коды Firebase заменяем общим текстом.
    const raw = String(error?.message || '');
    const friendly = raw && !/permission/i.test(raw) && !/^[A-Z_]+:/.test(raw);
    toast(
      friendly ? raw : (isEdit ? 'Не удалось изменить сообщение' : 'Не удалось отправить сообщение'),
      'error',
    );
    dom.messageInput.value = text;
    autoGrowComposer();
    updateComposerCounter();
    if (!isEdit) saveDraft(chatId, text);
    if (mode) {
      state.composerMode = mode;
      dom.composerContext.classList.remove('hidden');
    }
    // Если загрузка прошла, а отправка — нет, файлы не теряем: покажем лоток
    // с уже загруженными вложениями и попробуем отправить снова.
    if (sentQueued && (uploaded.length || readyAttachments.length)) {
      setRetryAttachments([...readyAttachments, ...uploaded]);
    }
  }

  dom.messageInput.focus();
}

/** Вернуть в лоток уже загруженные файлы, если отправка не прошла. */
function setRetryAttachments(attachments) {
  clearPendingAttachment();
  pendingAttachments = attachments.map((attachment) => {
    const kind = attachmentKind({ type: attachment.mime || '' });
    return {
      id: `retry-${pendingSeq += 1}`,
      file: null,
      kind,
      name: attachment.name || 'Файл',
      size: Number(attachment.size) || 0,
      objectUrl: null,
      status: 'done',
      progress: 100,
      error: '',
      uploaded: attachment,
    };
  });
  renderAttachments();
  setAttachmentHint('Файлы уже загружены в хранилище');
  showSendHint('Сообщение не отправилось — нажмите «Отправить» ещё раз', { sticky: true });
}

/** Вставить эмодзи в поле ввода в позицию курсора. */
function insertEmojiIntoComposer(emoji) {
  const input = dom.messageInput;
  if (!input || input.disabled || !state.activeChatId) return;

  const start = Number.isInteger(input.selectionStart) ? input.selectionStart : input.value.length;
  const end = Number.isInteger(input.selectionEnd) ? input.selectionEnd : start;
  input.setRangeText(emoji, start, end, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));

  // На мобильных не возвращаем фокус: иначе сразу выедет клавиатура
  // и закроет панель эмодзи. На ПК — наоборот, продолжаем печатать.
  if (!window.matchMedia?.('(max-width: 768px)').matches) {
    input.focus({ preventScroll: true });
  }
}

/** Выбор из общего пикера: вставка в сообщение или реакция. */
function handleEmojiSelect(emoji, context) {
  if (context.mode === 'reaction') {
    if (context.message) toggleReaction(context.message, emoji);
    return;
  }
  insertEmojiIntoComposer(emoji);
}

/** Показать/скрыть экран «Отпустите файлы…». */
function showDropOverlay(text) {
  if (!dom.dropOverlay) return;
  if (dom.dropOverlayText && text) dom.dropOverlayText.textContent = text;
  dom.dropOverlay.classList.remove('hidden');
  window.clearTimeout(dropOverlayTimer);
  dropOverlayTimer = 0;
}

function hideDropOverlay() {
  if (!dom.dropOverlay) return;
  window.clearTimeout(dropOverlayTimer);
  dropOverlayTimer = window.setTimeout(() => {
    dom.dropOverlay.classList.add('hidden');
    if (dom.dropOverlayText) dom.dropOverlayText.textContent = 'Отпустите файлы, чтобы прикрепить их к сообщению';
  }, 80);
}

/* ============================================================
 *  Меню скрепки: опрос или файл
 *  Скрепка в поле ввода открывает небольшую модалку (как в Telegram),
 *  чтобы не держать отдельные кнопки «опрос» и «файл» в композере.
 *  На ПК — поповер у кнопки, на мобильных — панель снизу.
 * ============================================================ */

let attachMenuOpen = false;
let attachMenuTriggerAt = 0; // когда меню открыли — защита от «фантомного» клика

/** Открытие меню нажатием: клик, случившийся сразу после, — часть того же жеста. */
const ATTACH_MENU_GUARD_MS = 350;

/**
 * Закрывать ли меню после клика по фону.
 *
 * После тапа кнопка получает фокус, а фокус на iOS/Android может прокрутить
 * страницу и дать «осевший» клик по фону — он прилетал сразу за открытием
 * и меню пропадало. Поэтому клики в первые мгновения после открытия
 * игнорируем: закрыть меню может только явное нажатие по фону позже.
 */
function shouldIgnoreBackdropClick(event) {
  if (performance.now() - attachMenuTriggerAt < ATTACH_MENU_GUARD_MS) return true;
  const { clientX, clientY } = event;
  // Клик без координат — программный (element.click()), это не пользователь.
  return clientX === 0 && clientY === 0 && event.detail > 0;
}

function isAttachSheet() {
  return window.matchMedia?.('(max-width: 768px)').matches ?? window.innerWidth <= 768;
}

/** Поставить меню у скрепки (ПК). На мобильных позицию задаёт CSS-панель снизу. */
function positionAttachMenu() {
  const root = dom.composerAttachMenu;
  const trigger = dom.attachBtn;
  if (!root || !trigger) return;
  root.style.left = '';
  root.style.top = '';
  if (root.classList.contains('composer-attach-menu--sheet')) return;

  const rect = trigger.getBoundingClientRect();
  const margin = 8;
  // Свежие размеры: меню могло ещё не отрисоваться в момент открытия.
  const width = root.offsetWidth || 304;
  const height = root.offsetHeight || 132;

  let left = rect.right - width;
  left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));

  // Меню раскрывается вверх: композер всегда у нижнего края окна.
  let top = rect.top - height - margin;
  if (top < margin) top = rect.bottom + margin;
  top = Math.max(margin, Math.min(top, window.innerHeight - height - margin));

  root.style.left = `${Math.round(left)}px`;
  root.style.top = `${Math.round(top)}px`;
}

/** Переключить меню между поповером и нижней панелью после смены раскладки. */
function applyAttachSheetMode() {
  const root = dom.composerAttachMenu;
  if (!root || !attachMenuOpen) return;
  const sheet = isAttachSheet();
  root.classList.toggle('composer-attach-menu--sheet', sheet);
  dom.composerAttachOverlay?.classList.toggle('composer-attach-overlay--sheet', sheet);
  if (sheet) {
    // У панели снизу позиция из CSS: ручные координаты не нужны.
    root.style.left = '';
    root.style.top = '';
  } else {
    positionAttachMenu();
  }
}

export function closeAttachMenu({ focus = false } = {}) {
  if (!attachMenuOpen) return;
  attachMenuOpen = false;
  dom.composerAttachOverlay?.classList.add('hidden');
  dom.composerAttachOverlay?.classList.remove('composer-attach-overlay--sheet');
  dom.composerAttachMenu?.classList.add('hidden');
  dom.composerAttachMenu?.classList.remove('composer-attach-menu--sheet');
  dom.attachBtn?.classList.remove('is-open');
  dom.attachBtn?.setAttribute('aria-expanded', 'false');
  if (focus && dom.attachBtn?.offsetParent !== null) {
    dom.attachBtn.focus({ preventScroll: true });
  }
}

/**
 * Высота композера для нижней панели меню.
 *
 * Панель стоит на `bottom: var(--composer-height)`, то есть ровно над полем
 * ввода: иначе она накрывает его собой и тап по скрепке и полю не проходит.
 * Меряем сам композер вместе с плашками (ответ/вложения) — они тоже часть низа.
 */
function syncComposerHeightVar() {
  const form = dom.messageForm;
  if (!form) return;
  const height = Math.round(form.getBoundingClientRect().height);
  document.documentElement.style.setProperty('--composer-height', `${Math.max(0, height)}px`);
}

/** Открыть меню скрепки. */
export function openAttachMenu() {
  if (!dom.composerAttachMenu || !dom.attachBtn) return;
  if (!state.activeChatId || !state.user || isUploadingAttachment) return;

  attachMenuTriggerAt = performance.now();
  const sheet = isAttachSheet();
  syncComposerHeightVar();
  attachMenuOpen = true;
  dom.composerAttachOverlay?.classList.remove('hidden');
  dom.composerAttachOverlay?.classList.toggle('composer-attach-overlay--sheet', sheet);
  dom.composerAttachMenu.classList.remove('hidden');
  dom.composerAttachMenu.classList.toggle('composer-attach-menu--sheet', sheet);
  dom.attachBtn.classList.add('is-open');
  dom.attachBtn.setAttribute('aria-expanded', 'true');

  if (sheet) {
    dom.attachBtn.blur?.();
  } else {
    positionAttachMenu();
    // Как в Telegram: в меню сразу активен первый пункт, Enter выбирает его.
    requestAnimationFrame(() => {
      if (!attachMenuOpen) return;
      positionAttachMenu();
      dom.attachMenuPoll?.focus({ preventScroll: true });
    });
  }
}

function toggleAttachMenu() {
  if (attachMenuOpen) closeAttachMenu();
  else openAttachMenu();
}

/** «Файл»: системный диалог выбора файлов. */
function pickAttachmentFiles() {
  closeAttachMenu();
  if (!state.activeChatId || !state.user || isUploadingAttachment) return;
  // Не даём открыть системный диалог, если места в альбоме уже нет.
  if (remainingSlots() <= 0) {
    toast(`К сообщению уже прикреплено ${MAX_ATTACHMENTS_PER_MESSAGE} файлов`, 'error');
    return;
  }
  dom.attachInput?.click();
}

/** Перемещение стрелками между пунктами меню (role="menu"). */
function moveAttachMenuFocus(event) {
  const items = [dom.attachMenuPoll, dom.attachMenuFile].filter(Boolean);
  if (!items.length) return;
  const index = items.indexOf(document.activeElement);
  let next = index;
  if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % items.length;
  else if (event.key === 'ArrowUp') next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
  else return;
  event.preventDefault();
  items[next].focus({ preventScroll: true });
}

/** Навесить обработчики интерфейса этого модуля. */
export function initComposer() {
  // --- Панель чата ---
  applyComposerLimits();
  // Политика медиа нужна для проверки файлов ещё до первой загрузки.
  Media.fetchMediaPolicy().catch(() => {});
  Emoji.init({ onSelect: handleEmojiSelect });

  dom.emojiBtn.addEventListener('click', () => {
    Emoji.openPicker({
      mode: 'insert',
      anchor: dom.emojiBtn,
      trigger: dom.emojiBtn,
      focusSource: dom.messageInput,
    });
  });

  dom.messageForm.addEventListener('submit', handleSendMessage);

  /** Enter ли это — с запасным вариантом для клавиатур без event.key. */
  function isEnterKey(event) {
    if (event.key === 'Enter' || event.key === 'Return') return true;
    return !event.key && (event.keyCode === 13 || event.which === 13);
  }

  /** Отправить из композера так же, как кнопкой (requestSubmit есть не везде). */
  function submitComposer() {
    if (typeof dom.messageForm.requestSubmit === 'function') {
      dom.messageForm.requestSubmit();
      return;
    }
    dom.messageForm.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
  }

  // Поле ввода: Enter отправляет (на тач-устройствах — перенос строки), Shift+Enter — перенос.
  dom.messageInput.addEventListener('keydown', (event) => {
    // Композиция IME: Enter подтверждает ввод, а не отправляет сообщение.
    if (event.isComposing || event.keyCode === 229) return;
    if (!isEnterKey(event)) return;
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    if (isTouchDevice()) return;
    event.preventDefault();
    submitComposer();
  });
  dom.messageInput.addEventListener('input', () => {
    autoGrowComposer();
    updateComposerCounter();
    if (dom.messageInput.value.trim()) notifyTyping();
    if (!state.composerMode) saveDraft(state.activeChatId, dom.messageInput.value);
  });
  dom.messageInput.addEventListener('paste', (event) => {
    const files = event.clipboardData?.files;
    if (files && files.length > 0) {
      event.preventDefault();
      addAttachmentFiles(files);
      return;
    }
    window.setTimeout(autoGrowComposer, 0);
  });

  // Скрепка открывает меню «Опрос / Файл» (как в Telegram).
  if (dom.attachBtn) {
    dom.attachBtn.addEventListener('click', toggleAttachMenu);
  }
  if (dom.composerAttachMenu) {
    dom.composerAttachMenu.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeAttachMenu({ focus: true });
        return;
      }
      if (event.key === 'Tab') {
        closeAttachMenu();
        return;
      }
      moveAttachMenuFocus(event);
    });
  }
  dom.attachMenuPoll?.addEventListener('click', () => {
    // Окно опроса открывается поверх: сначала убираем меню, иначе оно
    // останется висеть под модалкой.
    closeAttachMenu();
    openPollModal();
  });
  dom.attachMenuFile?.addEventListener('click', pickAttachmentFiles);
  // Фон меню: закрываем только явным нажатием пользователя, не «фантомным»
  // кликом сразу после открытия (см. shouldIgnoreBackdropClick).
  dom.composerAttachOverlay?.addEventListener('click', (event) => {
    if (shouldIgnoreBackdropClick(event)) return;
    closeAttachMenu();
  });
  if (dom.attachInput) {
    dom.attachInput.addEventListener('change', () => {
      const files = dom.attachInput.files;
      if (files && files.length) addAttachmentFiles(files);
      // Сбрасываем значение, чтобы можно было выбрать те же файлы снова.
      dom.attachInput.value = '';
    });
  }
  // Меню привязано к композеру, который меняет высоту вместе с полем ввода
  // (перенос строки, адресная строка, системная клавиатура). Поэтому на ресайз
  // и появление клавиатуры меню НЕ закрываем, а только пересчитываем позицию
  // или переключаем раскладку «поповер ↔ панель снизу». Закрывают его лишь
  // явные действия: пункт меню, фон, Esc, Tab или повторное нажатие скрепки.
  const reflowAttachMenu = () => {
    if (!attachMenuOpen) return;
    const sheet = isAttachSheet();
    const isSheet = dom.composerAttachMenu.classList.contains('composer-attach-menu--sheet');
    if (sheet) syncComposerHeightVar();
    if (sheet !== isSheet) applyAttachSheetMode();
    else if (!sheet) positionAttachMenu();
  };
  window.addEventListener('resize', reflowAttachMenu);
  window.visualViewport?.addEventListener('resize', reflowAttachMenu);
  // Вернулись в поле ввода — клавиатура выедет под панелью, меню закрываем.
  // Как в Telegram: меню живёт только пока пользователь им пользуется.
  // pointerdown, а не focusin: тап по уже сфокусированному полю фокуса не меняет.
  dom.messageInput.addEventListener('pointerdown', () => closeAttachMenu());

  if (dom.composerAttachmentsClear) {
    dom.composerAttachmentsClear.addEventListener('click', () => {
      if (isUploadingAttachment) return;
      clearPendingAttachment();
    });
  }

  if (dom.composerAttachmentCompress) {
    dom.composerAttachmentCompress.addEventListener('change', () => {
      dom.composerAttachmentCompress.dataset.touched = '1';
    });
  }

  // Drag-and-Drop файлов на область чата.
  const dropZone = dom.chatView || dom.messageForm?.parentElement;
  if (dropZone && dom.dropOverlay) {
    let dragDepth = 0;
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    const dropCount = (event) => {
      const items = event.dataTransfer?.items;
      if (items && typeof items.length === 'number') {
        // items виден только при dragenter/dragover; files пуст до drop.
        const count = Array.from(items).filter((item) => item.kind === 'file').length;
        if (count) return count;
      }
      return event.dataTransfer?.files?.length || 0;
    };
    const dropLabel = (count) => {
      if (!count) return 'Отпустите файлы, чтобы прикрепить их к сообщению';
      if (count === 1) return 'Отпустите файл, чтобы прикрепить его к сообщению';
      return `Отпустите ${count} файлов, чтобы прикрепить их к сообщению`;
    };
    dropZone.addEventListener('dragenter', (event) => {
      if (!state.activeChatId || !hasFiles(event)) return;
      event.preventDefault();
      dragDepth += 1;
      showDropOverlay(dropLabel(dropCount(event)));
    });
    dropZone.addEventListener('dragover', (event) => {
      if (!state.activeChatId || !hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      if (dom.dropOverlay.classList.contains('hidden')) {
        showDropOverlay(dropLabel(dropCount(event)));
      }
    });
    dropZone.addEventListener('dragleave', (event) => {
      if (!hasFiles(event)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) hideDropOverlay();
    });
    dropZone.addEventListener('drop', (event) => {
      dragDepth = 0;
      hideDropOverlay();
      if (!state.activeChatId || !hasFiles(event)) return;
      event.preventDefault();
      const files = event.dataTransfer?.files;
      if (files && files.length) addAttachmentFiles(files);
    });
  }

  dom.composerContextCancel.addEventListener('click', cancelComposerMode);
}
