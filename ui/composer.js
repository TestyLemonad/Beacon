import * as Chat from '../services/chat.js?v=26.12.07.05';
import * as Media from '../services/media.js?v=26.12.07.05';
import * as Emoji from '../emoji.js?v=26.12.07.05';
import { dom } from './dom.js?v=26.12.07.05';
import { toggleReaction } from './message-menu.js?v=26.12.07.05';
import { scrollMessagesToBottom } from './messages.js?v=26.12.07.05';
import { getOwnDisplayName, getSenderName } from './profile-view.js?v=26.12.07.05';
import { state } from './state.js?v=26.12.07.05';
import { isTouchDevice, toast } from './utils.js?v=26.12.07.05';

/**
 * Поле ввода, черновики, отправка, ответ и редактирование
 *
 * Beacon — часть UI-слоя, вынесенная из app.js.
 */

let typingTimer = null;             // таймер «печатает…» (сброс после паузы)
let typingLastSent = 0;             // когда последний раз писали «печатает…» (unix-секунды)
let composerMeasure = { value: null, width: -1 }; // кэш замеров поля ввода
let pendingAttachment = null;       // { file, objectUrl, compressible }
let isUploadingAttachment = false;  // блокировка повторной отправки во время загрузки

/** Очистить выбранное вложение в композере. */
export function clearPendingAttachment() {
  if (pendingAttachment?.objectUrl) {
    URL.revokeObjectURL(pendingAttachment.objectUrl);
  }
  pendingAttachment = null;
  if (dom.attachInput) dom.attachInput.value = '';
  if (dom.composerAttachment) dom.composerAttachment.classList.add('hidden');
  if (dom.composerAttachmentThumb) dom.composerAttachmentThumb.innerHTML = '';
  if (dom.composerAttachmentProgress) dom.composerAttachmentProgress.classList.add('hidden');
  if (dom.composerAttachmentProgressBar) dom.composerAttachmentProgressBar.style.width = '0%';
}

/** Выбрать файл для прикрепления к сообщению. */
function selectAttachmentFile(file) {
  if (!file || !state.activeChatId || !state.user) return;
  const chat = state.chats.get(state.activeChatId);
  if (!Chat.canPostToChat(chat, state.user.uid)) {
    toast('В этот чат нельзя отправлять файлы', 'error');
    return;
  }
  try {
    Media.validateAttachmentFile(file);
  } catch (error) {
    toast(error.message || 'Файл не подходит для отправки', 'error');
    return;
  }

  clearPendingAttachment();
  const compressible = Media.isCompressibleImage(file);
  const isImage = (file.type || '').toLowerCase().startsWith('image/');
  const objectUrl = isImage ? URL.createObjectURL(file) : null;
  pendingAttachment = { file, objectUrl, compressible };

  dom.composerAttachmentThumb.innerHTML = '';
  if (objectUrl) {
    const img = document.createElement('img');
    img.src = objectUrl;
    img.alt = file.name || 'Изображение';
    dom.composerAttachmentThumb.append(img);
  } else {
    dom.composerAttachmentThumb.textContent = file.type?.startsWith('audio/')
      ? '🎵'
      : file.type?.startsWith('video/')
        ? '🎬'
        : '📎';
  }

  dom.composerAttachmentName.textContent = file.name || 'Файл';
  dom.composerAttachmentMeta.textContent = Media.formatFileSize(file.size);
  dom.composerAttachmentCompressLabel.classList.toggle('hidden', !compressible);
  dom.composerAttachmentCompress.checked = compressible;
  dom.composerAttachmentProgress.classList.add('hidden');
  dom.composerAttachmentProgressBar.style.width = '0%';
  dom.composerAttachment.classList.remove('hidden');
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
  } else {
    dom.composerContextTitle.textContent = `Ответ ${getSenderName(mode.message.sender)}`;
    dom.messageInput.value = '';
  }
  dom.composerContextText.textContent = Chat.messageSnippet(mode.message.text, 90);
  autoGrowComposer();
  updateComposerCounter();
  dom.messageInput.focus();
}

/** Сбросить режим ответа/правки (например, при смене чата). */
export function cancelComposerMode() {
  state.composerMode = null;
  dom.composerContext.classList.add('hidden');
  dom.messageInput.value = '';
  restoreDraftIntoComposer(); // вернуть в поле черновик чата
  updateComposerCounter();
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

async function handleSendMessage(event) {
  event.preventDefault();
  if (!state.activeChatId || !state.user || isUploadingAttachment) return;

  const text = dom.messageInput.value;
  const attachmentState = pendingAttachment;
  if (!text.trim() && !attachmentState) return;

  const chat = state.chats.get(state.activeChatId);
  if (!Chat.canPostToChat(chat, state.user.uid)) return;

  const mode = state.composerMode;
  const chatId = state.activeChatId;

  // Если прикреплён файл — сначала загружаем его в Cloud.ru с отображением прогресса.
  let uploadedAttachment = null;
  if (attachmentState && mode?.type !== 'edit') {
    isUploadingAttachment = true;
    dom.composerAttachmentProgress.classList.remove('hidden');
    dom.composerAttachmentProgressBar.style.width = '5%';
    dom.composerAttachmentCancel.disabled = true;
    dom.sendBtn.disabled = true;
    try {
      uploadedAttachment = await Media.uploadAttachment(chatId, attachmentState.file, {
        compress: Boolean(attachmentState.compressible && dom.composerAttachmentCompress?.checked),
        onProgress: (pct) => {
          dom.composerAttachmentProgressBar.style.width = `${Math.max(5, pct)}%`;
        },
      });
    } catch (error) {
      console.error(error);
      toast(error.message || 'Не удалось загрузить файл', 'error');
      dom.composerAttachmentProgress.classList.add('hidden');
      dom.composerAttachmentProgressBar.style.width = '0%';
      dom.composerAttachmentCancel.disabled = false;
      dom.sendBtn.disabled = false;
      isUploadingAttachment = false;
      return;
    }
    dom.composerAttachmentCancel.disabled = false;
    dom.sendBtn.disabled = false;
    isUploadingAttachment = false;
    clearPendingAttachment();
  }

  // Оптимистично очищаем поле; при ошибке вернём текст обратно.
  dom.messageInput.value = '';
  autoGrowComposer();
  updateComposerCounter();
  clearOwnTyping();
  if (mode?.type !== 'edit') clearDraft(chatId);
  dom.composerContext.classList.add('hidden');
  state.composerMode = null;
  if (mode?.type !== 'edit') state.stickToBottom = true;

  try {
    if (mode?.type === 'edit') {
      await Chat.editMessage(chatId, mode.message.id, state.user.uid, text);
    } else if (mode?.type === 'reply') {
      await Chat.sendMessage(chatId, state.user.uid, text, {
        attachment: uploadedAttachment,
        replyTo: {
          msgId: mode.message.id,
          sender: mode.message.sender,
          text: Chat.messageSnippet(mode.message.text || Chat.attachmentPreviewText(mode.message.attachment)),
        },
      });
      scrollMessagesToBottom({ smooth: false });
    } else {
      await Chat.sendMessage(chatId, state.user.uid, text, {
        attachment: uploadedAttachment,
      });
      scrollMessagesToBottom({ smooth: false });
    }
  } catch (error) {
    console.error(error);
    // Понятные причины (лимит длины, антиспам, нет прав) показываем как есть,
    // сырые коды Firebase заменяем общим текстом.
    const raw = String(error?.message || '');
    const friendly = raw && !/permission/i.test(raw) && !/^[A-Z_]+:/.test(raw);
    toast(
      friendly ? raw : (mode?.type === 'edit' ? 'Не удалось изменить сообщение' : 'Не удалось отправить сообщение'),
      'error',
    );
    dom.messageInput.value = text;
    autoGrowComposer();
    updateComposerCounter();
    if (mode?.type !== 'edit') saveDraft(chatId, text);
    if (mode) {
      state.composerMode = mode;
      dom.composerContext.classList.remove('hidden');
    }
  }

  dom.messageInput.focus();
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


/** Навесить обработчики интерфейса этого модуля. */
export function initComposer() {
  // --- Панель чата ---
  applyComposerLimits();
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
      selectAttachmentFile(files[0]);
      return;
    }
    window.setTimeout(autoGrowComposer, 0);
  });

  if (dom.attachBtn && dom.attachInput) {
    dom.attachBtn.addEventListener('click', () => {
      if (!state.activeChatId || !state.user || isUploadingAttachment) return;
      dom.attachInput.click();
    });
    dom.attachInput.addEventListener('change', () => {
      const file = dom.attachInput.files?.[0];
      if (file) selectAttachmentFile(file);
    });
  }

  if (dom.composerAttachmentCancel) {
    dom.composerAttachmentCancel.addEventListener('click', () => {
      if (!isUploadingAttachment) clearPendingAttachment();
    });
  }

  // Drag-and-Drop файлов на область чата.
  const dropZone = dom.chatView || dom.messageForm?.parentElement;
  if (dropZone && dom.dropOverlay) {
    let dragDepth = 0;
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    dropZone.addEventListener('dragenter', (event) => {
      if (!state.activeChatId || !hasFiles(event)) return;
      event.preventDefault();
      dragDepth += 1;
      dom.dropOverlay.classList.remove('hidden');
    });
    dropZone.addEventListener('dragover', (event) => {
      if (!state.activeChatId || !hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    });
    dropZone.addEventListener('dragleave', (event) => {
      if (!hasFiles(event)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dom.dropOverlay.classList.add('hidden');
    });
    dropZone.addEventListener('drop', (event) => {
      dragDepth = 0;
      dom.dropOverlay.classList.add('hidden');
      if (!state.activeChatId || !hasFiles(event)) return;
      event.preventDefault();
      const file = event.dataTransfer?.files?.[0];
      if (file) selectAttachmentFile(file);
    });
  }

  dom.composerContextCancel.addEventListener('click', cancelComposerMode);
}

