import * as Chat from '../services/chat.js?v=26.12.13.04';
import * as Media from '../services/media.js?v=26.12.13.04';
import * as Emoji from '../emoji.js?v=26.12.13.04';
import { getChatMeta, scheduleChatListRender } from './chat-list.js?v=26.12.13.04';
import { buildUnreadDivider, computeUnreadDivider, isChatPanelVisible, renderPinBar, selectChat } from './chat-view.js?v=26.12.13.04';
import { dom } from './dom.js?v=26.12.13.04';
import { openCommentsModal } from './extras.js?v=26.12.13.04';
import { openMsgMenu, openReactionPicker, toggleReaction } from './message-menu.js?v=26.12.13.04';
import { applyUserStatus, createIcon, getSenderName, hydrateUsers } from './profile-view.js?v=26.12.13.04';
import { openDeepLinkUsername, openGlobalSearch } from './search.js?v=26.12.13.04';
import { state } from './state.js?v=26.12.13.04';
import { renderMessageMarkdown } from './markdown.js?v=26.12.13.04';
import { bindBackdropClose, createEl, formatDayLabel, formatTime, toast } from './utils.js?v=26.12.13.04';

/**
 * Лента сообщений: рендер, устойчивый скролл, прочтение, опросы, просмотры
 *
 * Beacon — часть UI-слоя, вынесенная из app.js.
 */

const BOTTOM_THRESHOLD = 64;          // px от нижнего края, где лента считается «внизу»
const READ_SAVE_DEBOUNCE_MS = 350;    // задержка записи /user_reads при скролле
const SCROLL_SAVE_DEBOUNCE_MS = 650;  // задержка записи /user_chat_meta/.../scroll

let messagesObserver = null;        // IntersectionObserver просмотров постов
let messagesObserverChatId = null;  // чат, для которого создан этот наблюдатель
const viewsPending = new Map();     // msgId -> таймер «пост пробыл на виду»
let messagesRenderHandle = 0;       // запланированная перерисовка ленты (batch подписок голосов/просмотров)
let messagesRenderFallback = 0;     // таймер-страховка перерисовки ленты

let layoutResizeObserver = null;    // ResizeObserver для компенсации сдвига при загрузке медиа
const observedNodes = new Set();    // DOM-узлы, за которыми сейчас наблюдает ResizeObserver
let scrollInitialized = false;      // слушатели скролла ленты уже навешены

const scrollState = {
  chatId: null,
  pendingTarget: null,              // { type: 'bottom'|'divider'|'anchor'|'message', ... }
  anchor: null,                     // { kind: 'msg'|'divider', msgId, ts, edge, offset, topOffset }
  userInteracted: false,            // скроллил ли пользователь руками после открытия чата
  programmaticTop: null,            // ожидаемый scrollTop после программной установки
  programmaticResetTimer: 0,
  lastScrollTop: 0,
  readSaveTimer: 0,
  readSaveChatId: null,
  readSaveTs: 0,
  lastSavedReadTs: new Map(),       // chatId -> последний отправленный в БД readTs
  scrollSaveTimer: 0,
  scrollSaveChatId: null,
  scrollSavePayload: undefined,
};

/**
 * Подпись сообщения для ленты. Пока подпись не меняется, DOM-узел
 * переиспользуется: реакции, просмотры или чужое прочтение больше не
 * пересобирают всю историю чата.
 */
const messageBodySignatureCache = new WeakMap();

/**
 * Неизменяемая часть подписи сообщения (id, текст, реакции, ответ, опрос).
 * Кэш по объекту сообщения: голоса, просмотры и комментарии приходят чаще,
 * чем сами сообщения, а JSON.stringify по каждому сообщению на каждый рендер
 * был основной ценой перерисовки ленты.
 */
function messageBodySignature(message) {
  const cached = messageBodySignatureCache.get(message);
  if (cached !== undefined) return cached;
  const signature = [
    message.id,
    Number(message.timestamp) || 0,
    message.sender || '',
    message.text || '',
    message.editedAt || '',
    message.reactions ? JSON.stringify(message.reactions) : '',
    message.replyTo ? JSON.stringify(message.replyTo) : '',
    message.savedFrom ? JSON.stringify(message.savedFrom) : '',
    message.forwardedFrom ? JSON.stringify(message.forwardedFrom) : '',
    message.poll ? JSON.stringify(message.poll) : '',
    message.attachment ? JSON.stringify(message.attachment) : '',
    message.attachments ? JSON.stringify(message.attachments) : '',
  ].join('\u0001');
  messageBodySignatureCache.set(message, signature);
  return signature;
}

function messageRenderSignature(message, chat, showSender) {
  const senderStatus = showSender ? Chat.getCachedUserStatus(message.sender) : null;
  const parts = [
    messageBodySignature(message),
    showSender ? getSenderName(message.sender) : '',
    senderStatus ? JSON.stringify(senderStatus) : '',
    chat?.pinned?.[message.id] ? '1' : '0',
    message.replyTo ? getSenderName(message.replyTo.sender) : '',
  ];
  if (message.poll) {
    // У опроса от результата зависят проценты, а от членства — доступность кнопок.
    parts.push(JSON.stringify(state.pollVotes.get(message.id) || null));
    parts.push(Chat.canVoteInChat(chat, state.user?.uid, state.myChatIds.has(state.activeChatId)) ? '1' : '0');
  }
  if (chat?.type === 'private') {
    parts.push(Number(message.timestamp) <= state.peerReadTs ? 'read' : 'sent');
  }
  if (chat?.type === 'channel') {
    parts.push(String(Object.keys(state.chatViews.get(message.id) || {}).length));
    parts.push(String(Object.keys(state.chatComments.get(message.id) || {}).length));
  }
  return parts.join('\u0001');
}

/**
 * Ключ дня для разделителя дат. Кэш по объекту сообщения: новый Date
 * на каждое сообщение при каждом рендере стоил дороже самой отрисовки.
 */
const messageDayKeyCache = new WeakMap();
function messageDayKey(message) {
  const cached = messageDayKeyCache.get(message);
  if (cached !== undefined) return cached;
  const key = new Date(message.timestamp * 1000).toDateString();
  messageDayKeyCache.set(message, key);
  return key;
}

/** Привести узлы ленты к нужному порядку, лишние убрать из DOM. */
export function syncMessageList(container, ordered) {
  const wanted = new Set(ordered);
  for (let index = container.childNodes.length - 1; index >= 0; index -= 1) {
    const child = container.childNodes[index];
    if (!wanted.has(child)) {
      if (observedNodes.has(child)) {
        layoutResizeObserver?.unobserve(child);
        observedNodes.delete(child);
      }
      child.remove();
    }
  }

  let ref = container.firstChild;
  for (const el of ordered) {
    if (ref === el) {
      ref = el.nextSibling;
      continue;
    }
    container.insertBefore(el, ref);
  }
}

/** Видим ли контейнер сообщений в макете (не скрыт и не свёрнут). */
function isMessagesLayoutReady() {
  return Boolean(dom.messages && dom.messages.clientHeight > 0);
}

/** Было ли ручное взаимодействие со скроллом после открытия чата. */
export function hasUserScrolledChat() {
  return scrollState.userInteracted;
}

/** Проверить, находится ли скролл у нижнего края ленты. */
function isAtBottom(container = dom.messages) {
  if (!container || container.clientHeight <= 0) return state.stickToBottom;
  return container.scrollHeight - container.scrollTop - container.clientHeight < BOTTOM_THRESHOLD;
}

/** Установить scrollTop без ложного срабатывания ручного скролла. */
function setScrollTopImmediate(container, nextTop) {
  if (!container) return 0;
  const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const clamped = Math.max(0, Math.min(Number(nextTop) || 0, maxTop));
  scrollState.lastScrollTop = clamped;
  if (Math.abs(container.scrollTop - clamped) < 0.5) return clamped;

  scrollState.programmaticTop = clamped;
  window.clearTimeout(scrollState.programmaticResetTimer);
  scrollState.programmaticResetTimer = window.setTimeout(() => {
    scrollState.programmaticTop = null;
  }, 150);
  container.scrollTop = clamped;
  return clamped;
}

/** Найти DOM-узел якоря: по msgId, разделителю или ближайшему timestamp. */
function findAnchorElement(anchor) {
  if (!anchor) return null;
  if (anchor.kind === 'divider') {
    return state.messageNodes.get('u')?.el || dom.messages.querySelector('.message-unread-divider');
  }
  if (anchor.msgId) {
    const exact = findMessageElement(anchor.msgId);
    if (exact) return exact;
  }
  const targetTs = Number(anchor.ts) || 0;
  if (!targetTs) return null;
  const items = dom.messages.querySelectorAll('.message[data-msg-id]');
  for (const el of items) {
    if ((Number(el.dataset.msgTs) || 0) >= targetTs) return el;
  }
  return items.length ? items[items.length - 1] : null;
}

/** Захватить текущий видимый якорь ленты для удержания позиции и сохранения. */
function captureAnchor(container = dom.messages, { allowDivider = true } = {}) {
  if (!container || container.clientHeight <= 0) return scrollState.anchor;
  const containerRect = container.getBoundingClientRect();

  for (const el of container.children) {
    const isMsg = Boolean(el.dataset?.msgId);
    const isDivider = allowDivider && el.classList?.contains('message-unread-divider');
    if (!isMsg && !isDivider) continue;

    const elRect = el.getBoundingClientRect();
    if (elRect.bottom <= containerRect.top + 8) continue;

    const topOffset = Math.round(elRect.top - containerRect.top);
    const msgId = isMsg ? el.dataset.msgId : null;
    const ts = isMsg ? (Number(el.dataset.msgTs) || 0) : (state.unreadDivider?.ts || 0);

    if (elRect.top >= containerRect.top - 4) {
      return {
        kind: isMsg ? 'msg' : 'divider',
        msgId,
        ts,
        edge: 'top',
        offset: topOffset,
        topOffset,
      };
    }

    // Длинное сообщение частично ушло за верхний край: если оно доходит до низа
    // экрана (или занимает почти всё окно), держимся за его нижний край, чтобы
    // догрузка картинок в ушедшей вверх части не двигала читаемый текст.
    return {
      kind: isMsg ? 'msg' : 'divider',
      msgId,
      ts,
      edge: 'bottom',
      offset: Math.round(elRect.bottom - containerRect.top),
      topOffset,
    };
  }
  return null;
}

/** Якорь реального сообщения для записи в БД (без служебного разделителя). */
function capturePersistableAnchor(container = dom.messages) {
  const anchor = captureAnchor(container, { allowDivider: false });
  if (!anchor || !anchor.msgId) return null;
  return {
    msgId: anchor.msgId,
    ts: anchor.ts,
    offset: anchor.topOffset,
  };
}

/** Восстановить скролл по сохранённому якорю после изменения высот/DOM. */
function restoreAnchor(container, anchor) {
  if (!container || !anchor || container.clientHeight <= 0) return false;
  const el = findAnchorElement(anchor);
  if (!el) return false;

  const containerRect = container.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  const matchedExact = anchor.kind === 'divider'
    ? el.classList.contains('message-unread-divider')
    : el.dataset?.msgId === anchor.msgId;

  let delta = 0;
  if (matchedExact && anchor.edge === 'bottom') {
    delta = (elRect.bottom - containerRect.top) - anchor.offset;
  } else {
    const targetOffset = matchedExact && Number.isFinite(anchor.offset)
      ? (anchor.edge === 'bottom' ? anchor.topOffset : anchor.offset)
      : 12;
    delta = (elRect.top - containerRect.top) - targetOffset;
  }

  if (Math.abs(delta) >= 0.5) {
    setScrollTopImmediate(container, container.scrollTop + delta);
  }
  return true;
}

/** Подсветить сообщение в ленте (уже существующий элемент). */
function triggerFlashAnimation(el) {
  el.classList.remove('flash');
  void el.offsetWidth; // перезапуск анимации
  el.classList.add('flash');
  window.setTimeout(() => el.classList.remove('flash'), 1200);
}

/** Навести ленту на конкретное сообщение по id. */
function focusMessageElement(msgId, { instant = false, flash = true } = {}) {
  const el = findMessageElement(msgId);
  if (!el) return false;

  const container = dom.messages;
  if (container && container.clientHeight > 0) {
    const containerRect = container.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const desiredOffset = Math.max(12, Math.round((container.clientHeight - elRect.height) / 2));
    const targetTop = container.scrollTop + (elRect.top - containerRect.top) - desiredOffset;

    if (instant || Math.abs(targetTop - container.scrollTop) > container.clientHeight * 1.5) {
      setScrollTopImmediate(container, targetTop);
      const atBottom = isAtBottom(container);
      state.stickToBottom = atBottom;
      if (atBottom) {
        scrollState.anchor = null;
      } else {
        const freshTop = Math.round(el.getBoundingClientRect().top - containerRect.top);
        scrollState.anchor = {
          kind: 'msg',
          msgId,
          ts: Number(el.dataset.msgTs) || 0,
          edge: 'top',
          offset: freshTop,
          topOffset: freshTop,
        };
      }
    } else {
      state.stickToBottom = false;
      scrollState.anchor = null;
      container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
    }
    updateScrollBottomButton();
    scheduleSaveScrollAnchor();
    evaluateReadProgress();
  }

  if (flash) triggerFlashAnimation(el);
  return true;
}

/** Применить начальную цель открытия чата (после загрузки сообщений). */
function applyPendingScrollTarget(container, dividerEl) {
  const target = scrollState.pendingTarget;
  if (!target || !isMessagesLayoutReady()) return false;
  scrollState.pendingTarget = null;
  state.dividerScrollPending = false;

  if (target.type === 'message') {
    const ok = focusMessageElement(target.msgId, { instant: true, flash: target.flash !== false });
    if (ok) return true;
    toast('Сообщение не подгружено в историю — оно выше загруженных');
  }

  if (target.type === 'divider' && dividerEl) {
    const containerRect = container.getBoundingClientRect();
    const dividerRect = dividerEl.getBoundingClientRect();
    setScrollTopImmediate(container, container.scrollTop + (dividerRect.top - containerRect.top) - 12);
    if (isAtBottom(container)) {
      state.stickToBottom = true;
      scrollState.anchor = null;
    } else {
      state.stickToBottom = false;
      const freshRect = dividerEl.getBoundingClientRect();
      const offset = Math.round(freshRect.top - containerRect.top);
      scrollState.anchor = {
        kind: 'divider',
        msgId: null,
        ts: state.unreadDivider?.ts || 0,
        edge: 'top',
        offset,
        topOffset: offset,
      };
    }
    return true;
  }

  if (target.type === 'anchor') {
    const el = findAnchorElement({ kind: 'msg', msgId: target.msgId, ts: target.ts });
    if (el) {
      const containerRect = container.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const exact = el.dataset?.msgId === target.msgId;
      const offset = exact && Number.isFinite(target.offset)
        ? Math.max(-el.offsetHeight + 32, Math.min(target.offset, container.clientHeight - 32))
        : 12;
      setScrollTopImmediate(container, container.scrollTop + (elRect.top - containerRect.top) - offset);
      if (isAtBottom(container)) {
        state.stickToBottom = true;
        scrollState.anchor = null;
      } else {
        state.stickToBottom = false;
        scrollState.anchor = captureAnchor(container, { allowDivider: false });
      }
      return true;
    }
  }

  // По умолчанию (или если цель не найдена) — прижимаемся к низу.
  setScrollTopImmediate(container, container.scrollHeight - container.clientHeight);
  state.stickToBottom = true;
  scrollState.anchor = null;
  return true;
}

/** Настроить цель скролла при открытии или смене чата. */
export function prepareChatScroll(chatId, { targetMsgId = null } = {}) {
  scrollState.chatId = chatId;
  scrollState.userInteracted = false;
  scrollState.anchor = null;
  scrollState.programmaticTop = null;
  window.clearTimeout(scrollState.programmaticResetTimer);

  if (targetMsgId) {
    scrollState.pendingTarget = { type: 'message', msgId: targetMsgId, flash: true };
    state.dividerScrollPending = false;
    state.stickToBottom = false;
    return;
  }

  if (state.unreadDivider && state.unreadDivider.chatId === chatId) {
    scrollState.pendingTarget = { type: 'divider' };
    state.dividerScrollPending = true;
    state.stickToBottom = false;
    return;
  }

  const savedScroll = getChatMeta(chatId)?.scroll;
  if (savedScroll && savedScroll.msgId && !savedScroll.atBottom) {
    scrollState.pendingTarget = {
      type: 'anchor',
      msgId: savedScroll.msgId,
      ts: Number(savedScroll.ts) || 0,
      offset: Number(savedScroll.offset),
    };
    state.dividerScrollPending = false;
    state.stickToBottom = false;
    return;
  }

  scrollState.pendingTarget = { type: 'bottom' };
  state.dividerScrollPending = false;
  state.stickToBottom = true;
}

/** Применить сохранённый в БД скролл или границу непрочитанных, если чат только открылся. */
export function reapplyInitialScroll(target) {
  if (!state.activeChatId || scrollState.userInteracted) return;
  scrollState.pendingTarget = target;
  state.dividerScrollPending = target?.type === 'divider';
  state.stickToBottom = target?.type === 'bottom';
  if (state.messagesLoaded) renderMessages();
}

/** Сфокусироваться на сообщении в уже открытом чате (или дождаться загрузки). */
export function focusMessageTarget(msgId, { flash = true } = {}) {
  if (!msgId) return;
  if (state.messagesLoaded && isMessagesLayoutReady()) {
    scrollState.pendingTarget = null;
    if (!focusMessageElement(msgId, { instant: false, flash })) {
      toast('Сообщение не подгружено в историю — оно выше загруженных');
    }
    return;
  }
  scrollState.pendingTarget = { type: 'message', msgId, flash };
}

/** Прокрутить ленту в самый низ, снять непрочитанные и сбросить сохранённый якорь. */
export function scrollMessagesToBottom({ smooth = false } = {}) {
  const container = dom.messages;
  state.stickToBottom = true;
  scrollState.anchor = null;
  scrollState.pendingTarget = null;
  state.dividerScrollPending = false;

  if (container && container.clientHeight > 0) {
    const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
    if (smooth && maxTop - container.scrollTop <= container.clientHeight * 1.5) {
      scrollState.programmaticTop = maxTop;
      window.clearTimeout(scrollState.programmaticResetTimer);
      scrollState.programmaticResetTimer = window.setTimeout(() => {
        scrollState.programmaticTop = null;
        setScrollTopImmediate(container, container.scrollHeight - container.clientHeight);
      }, 450);
      container.scrollTo({ top: maxTop, behavior: 'smooth' });
    } else {
      setScrollTopImmediate(container, maxTop);
    }
  }

  updateScrollBottomButton();
  if (state.activeChatId) {
    scheduleSaveScrollAnchor(null, { immediate: true });
    evaluateReadProgress({ immediate: true });
  }
}

/** Посчитать число непрочитанных сообщений, оставшихся ниже текущей границы чтения. */
function countRemainingUnread() {
  if (!state.activeChatId || !state.user) return 0;
  const mineRead = Number(state.reads.get(state.activeChatId)) || 0;
  let count = 0;
  for (const message of state.messages) {
    if (message.sender === state.user.uid) continue;
    if (state.blocked.has(message.sender)) continue;
    if (state.localDeleted.has(`${state.activeChatId}/${message.id}`)) continue;
    if ((Number(message.timestamp) || 0) > mineRead) count += 1;
  }
  return count;
}

/** Показать/скрыть кнопку «Вниз» и обновить счётчик непрочитанных на ней. */
export function updateScrollBottomButton() {
  const btn = dom.scrollBottomBtn;
  const badge = dom.scrollBottomBadge;
  if (!btn || !badge) return;

  const container = dom.messages;
  const hasOverflow = Boolean(
    container
    && container.clientHeight > 0
    && (container.scrollHeight - container.clientHeight > BOTTOM_THRESHOLD),
  );
  const show = Boolean(state.activeChatId && state.messagesLoaded && !state.stickToBottom && hasOverflow);
  btn.classList.toggle('hidden', !show);

  if (!show) {
    badge.classList.add('hidden');
    badge.textContent = '';
    return;
  }

  const unread = countRemainingUnread();
  if (unread > 0) {
    badge.textContent = unread > 99 ? '99+' : String(unread);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
    badge.textContent = '';
  }
}

/** Запланировать или сразу отправить запись прогресса прочтения в RTDB. */
function scheduleMarkChatRead(chatId, ts, { immediate = false } = {}) {
  if (!state.user || !chatId || !ts) return;
  const value = Math.floor(Number(ts) || 0);
  if (!value) return;
  const lastSent = scrollState.lastSavedReadTs.get(chatId) || 0;
  if (value <= lastSent && !immediate) return;

  scrollState.readSaveChatId = chatId;
  scrollState.readSaveTs = Math.max(scrollState.readSaveTs || 0, value);
  window.clearTimeout(scrollState.readSaveTimer);

  const commit = () => {
    scrollState.readSaveTimer = 0;
    const targetChatId = scrollState.readSaveChatId;
    const targetTs = scrollState.readSaveTs;
    scrollState.readSaveChatId = null;
    scrollState.readSaveTs = 0;
    if (!targetChatId || !targetTs || !state.user) return;
    const prevSent = scrollState.lastSavedReadTs.get(targetChatId) || 0;
    if (targetTs <= prevSent) return;
    scrollState.lastSavedReadTs.set(targetChatId, targetTs);
    Chat.markChatRead(state.user.uid, targetChatId, targetTs).catch(() => {});
  };

  if (immediate) commit();
  else scrollState.readSaveTimer = window.setTimeout(commit, READ_SAVE_DEBOUNCE_MS);
}

/** Запланировать или сразу сохранить якорь скролла в /user_chat_meta/$uid/$chatId/scroll. */
function scheduleSaveScrollAnchor(explicitPayload = undefined, { immediate = false } = {}) {
  if (!state.user || !state.activeChatId) return;
  const chatId = state.activeChatId;
  const payload = explicitPayload !== undefined
    ? explicitPayload
    : (state.stickToBottom ? null : capturePersistableAnchor(dom.messages));

  scrollState.scrollSaveChatId = chatId;
  scrollState.scrollSavePayload = payload;
  window.clearTimeout(scrollState.scrollSaveTimer);

  const commit = () => {
    scrollState.scrollSaveTimer = 0;
    const targetChatId = scrollState.scrollSaveChatId;
    const targetPayload = scrollState.scrollSavePayload;
    scrollState.scrollSaveChatId = null;
    scrollState.scrollSavePayload = undefined;
    if (!targetChatId || !state.user) return;

    const currentSaved = getChatMeta(targetChatId)?.scroll || null;
    if (!targetPayload && !currentSaved) return;
    if (
      targetPayload
      && currentSaved
      && currentSaved.msgId === targetPayload.msgId
      && Math.abs((Number(currentSaved.offset) || 0) - targetPayload.offset) <= 4
    ) {
      return;
    }
    Chat.setChatScrollAnchor(state.user.uid, targetChatId, targetPayload).catch(() => {});
  };

  if (immediate) commit();
  else scrollState.scrollSaveTimer = window.setTimeout(commit, SCROLL_SAVE_DEBOUNCE_MS);
}

/** Срочно отправить отложенные записи прочтения и скролла (смена чата / фон). */
export function flushPendingPersistence(chatId = state.activeChatId) {
  if (!state.user) return;
  if (scrollState.readSaveTimer && (!chatId || scrollState.readSaveChatId === chatId)) {
    window.clearTimeout(scrollState.readSaveTimer);
    scrollState.readSaveTimer = 0;
    const targetChatId = scrollState.readSaveChatId;
    const targetTs = scrollState.readSaveTs;
    scrollState.readSaveChatId = null;
    scrollState.readSaveTs = 0;
    if (targetChatId && targetTs) {
      const prevSent = scrollState.lastSavedReadTs.get(targetChatId) || 0;
      if (targetTs > prevSent) {
        scrollState.lastSavedReadTs.set(targetChatId, targetTs);
        Chat.markChatRead(state.user.uid, targetChatId, targetTs).catch(() => {});
      }
    }
  }

  if (chatId && chatId === state.activeChatId && state.messagesLoaded) {
    // Зафиксировать актуальную позицию скролла перед выходом из чата.
    const payload = state.stickToBottom ? null : capturePersistableAnchor(dom.messages);
    if (payload !== null || getChatMeta(chatId)?.scroll) {
      scrollState.scrollSaveChatId = chatId;
      scrollState.scrollSavePayload = payload;
    }
  }

  if (scrollState.scrollSaveTimer || (scrollState.scrollSaveChatId && (!chatId || scrollState.scrollSaveChatId === chatId))) {
    window.clearTimeout(scrollState.scrollSaveTimer);
    scrollState.scrollSaveTimer = 0;
    const targetChatId = scrollState.scrollSaveChatId;
    const targetPayload = scrollState.scrollSavePayload;
    scrollState.scrollSaveChatId = null;
    scrollState.scrollSavePayload = undefined;
    if (targetChatId && targetPayload !== undefined) {
      const currentSaved = getChatMeta(targetChatId)?.scroll || null;
      if (targetPayload || currentSaved) {
        Chat.setChatScrollAnchor(state.user.uid, targetChatId, targetPayload).catch(() => {});
      }
    }
  }
}

/**
 * Оценить, докуда дочитан открытый чат, на основе видимой области экрана.
 * Не отмечает ничего, пока чат скрыт или не загружены сообщения / reads.
 */
export function evaluateReadProgress({ immediate = false } = {}) {
  const chatId = state.activeChatId;
  if (!chatId || !state.user || !state.readsLoaded || !state.messagesLoaded) return;
  if (!isChatPanelVisible()) return;
  const container = dom.messages;
  if (!container || container.clientHeight <= 0) return;

  const chat = state.chats.get(chatId) || null;
  let targetTs = 0;

  if (state.stickToBottom) {
    targetTs = state.messages.length
      ? (Number(state.messages[state.messages.length - 1].timestamp) || 0)
      : (Number(chat?.lastMessage?.timestamp) || 0);
  } else {
    const containerRect = container.getBoundingClientRect();
    const nodes = container.querySelectorAll('.message[data-msg-id]');
    for (const el of nodes) {
      const rect = el.getBoundingClientRect();
      // Сообщение уже ушло выше экрана или полностью видно внизу, либо длинный
      // пост просмотрен хотя бы на заметную верхнюю часть.
      const seen = rect.bottom <= containerRect.bottom + 24
        || (rect.top < containerRect.bottom - 96 && rect.height > containerRect.height * 0.65);
      if (seen) {
        const ts = Number(el.dataset.msgTs) || 0;
        if (ts > targetTs) targetTs = ts;
      } else if (rect.top >= containerRect.bottom) {
        break;
      }
    }
  }

  const currentRead = Number(state.reads.get(chatId)) || 0;
  if (targetTs > currentRead) {
    state.reads.set(chatId, targetTs);
    updateScrollBottomButton();
    scheduleChatListRender();
    scheduleMarkChatRead(chatId, targetTs, { immediate: immediate || state.stickToBottom });
  } else {
    updateScrollBottomButton();
  }
}

/**
 * Реакция на внешний откат прочтения (например, «Отметить непрочитанным»
 * из меню или на другом устройстве), когда этот чат сейчас открыт.
 */
export function applyExternalUnreadReset(chatId, newReadTs) {
  if (!chatId || chatId !== state.activeChatId) return;
  scrollState.lastSavedReadTs.set(chatId, newReadTs);
  state.unreadDivider = computeUnreadDivider(chatId);
  if (state.unreadDivider) {
    state.stickToBottom = false;
    if (isMessagesLayoutReady()) {
      scrollState.anchor = captureAnchor(dom.messages, { allowDivider: false });
    }
  }
  scheduleMessagesRender();
  updateScrollBottomButton();
}

/** Удержать позицию скролла при изменении размеров элементов (картинки/видео/окно). */
function reconcileScrollOnResize() {
  const container = dom.messages;
  if (!container || container.clientHeight <= 0 || !state.activeChatId || !state.messagesLoaded) return;

  if (scrollState.pendingTarget) {
    const dividerEl = state.messageNodes.get('u')?.el || null;
    applyPendingScrollTarget(container, dividerEl);
    updateScrollBottomButton();
    evaluateReadProgress();
    return;
  }

  if (state.stickToBottom) {
    setScrollTopImmediate(container, container.scrollHeight - container.clientHeight);
  } else if (scrollState.anchor) {
    restoreAnchor(container, scrollState.anchor);
  }
  updateScrollBottomButton();
  evaluateReadProgress();
}

/** Наблюдать за ResizeObserver для ленты и новых элементов сообщений. */
function observeLayoutNodes(container, created) {
  if (typeof ResizeObserver !== 'function') return;
  if (!layoutResizeObserver) {
    layoutResizeObserver = new ResizeObserver(() => {
      reconcileScrollOnResize();
    });
  }
  if (!observedNodes.has(container)) {
    layoutResizeObserver.observe(container);
    observedNodes.add(container);
  }
  for (const el of created) {
    if (!observedNodes.has(el)) {
      layoutResizeObserver.observe(el);
      observedNodes.add(el);
    }
  }
}

/** Обработчик ручного скролла пользователя в ленте. */
function handleMessagesScroll() {
  const container = dom.messages;
  if (!container || container.clientHeight <= 0 || !state.activeChatId || !state.messagesLoaded) return;

  // Игнорируем событие scroll, вызванное нашей программной установкой scrollTop.
  // Не сбрасываем programmaticTop сразу: браузер может послать несколько событий
  // подряд, и второе не должно выглядеть как ручное взаимодействие.
  if (
    scrollState.programmaticTop !== null
    && Math.abs(container.scrollTop - scrollState.programmaticTop) <= 2
  ) {
    scrollState.lastScrollTop = container.scrollTop;
    return;
  }
  scrollState.programmaticTop = null;

  const prevTop = scrollState.lastScrollTop;
  const currentTop = container.scrollTop;
  scrollState.lastScrollTop = currentTop;

  const atBottom = isAtBottom(container);
  // Если мы прижаты к низу и пользователь НЕ крутил вверх (scrollTop не падал),
  // а просто вырос scrollHeight (например, догрузилась картинка внизу),
  // не сбрасываем stickToBottom, а дотягиваем вниз.
  if (state.stickToBottom && !atBottom && currentTop >= prevTop - 2 && !scrollState.userInteracted) {
    setScrollTopImmediate(container, container.scrollHeight - container.clientHeight);
    updateScrollBottomButton();
    evaluateReadProgress();
    return;
  }

  scrollState.userInteracted = true;
  scrollState.pendingTarget = null;
  state.dividerScrollPending = false;

  if (atBottom) {
    const becameBottom = !state.stickToBottom;
    state.stickToBottom = true;
    scrollState.anchor = null;
    if (becameBottom) {
      scheduleSaveScrollAnchor(null);
      scheduleChatListRender();
    }
  } else {
    const leftBottom = state.stickToBottom;
    state.stickToBottom = false;
    scrollState.anchor = captureAnchor(container, { allowDivider: true });
    scheduleSaveScrollAnchor();
    // При подъёме от нижнего края у активного чата может появиться значок
    // непрочитанных: пока лента была внизу, isChatUnread его скрывал.
    if (leftBottom) scheduleChatListRender();
  }

  updateScrollBottomButton();
  evaluateReadProgress();
}

/** Подключить все слушатели скролла, догрузки медиа и сохранения позиции. */
export function initMessagesScroll() {
  if (scrollInitialized || !dom.messages) return;
  scrollInitialized = true;
  const container = dom.messages;

  // Любое явное взаимодействие пользователя с лентой сбрасывает ожидание программного скролла.
  const markManualInput = () => {
    scrollState.programmaticTop = null;
    scrollState.userInteracted = true;
  };
  container.addEventListener('wheel', markManualInput, { passive: true });
  container.addEventListener('touchstart', markManualInput, { passive: true });
  container.addEventListener('pointerdown', markManualInput, { passive: true });

  let scrollFrame = 0;
  container.addEventListener('scroll', () => {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      handleMessagesScroll();
    });
  }, { passive: true });

  // Событие load у <img> / loadedmetadata у <video> не всплывает, но ловится на capture:
  // выравниваем скролл сразу при загрузке любой картинки/медиа (включая Markdown).
  const onMediaReady = () => {
    reconcileScrollOnResize();
  };
  container.addEventListener('load', onMediaReady, true);
  container.addEventListener('loadedmetadata', onMediaReady, true);

  dom.scrollBottomBtn?.addEventListener('click', () => {
    scrollMessagesToBottom({ smooth: true });
  });

  // Экранная клавиатура уменьшает видимую область. Если лента прижата к низу,
  // остаёмся внизу; иначе удерживаем текущий якорь.
  window.visualViewport?.addEventListener('resize', () => {
    requestAnimationFrame(() => reconcileScrollOnResize());
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      evaluateReadProgress();
      scheduleChatListRender();
    } else {
      flushPendingPersistence();
    }
  });

  window.addEventListener('pagehide', () => {
    flushPendingPersistence();
  });
}

/** Перерисовать область сообщений активного чата. */
export function renderMessages() {
  const chat = state.chats.get(state.activeChatId) || null;
  const showSender = Boolean(chat) && (chat.type === 'group' || chat.type === 'channel');
  const container = dom.messages;
  const wasStick = state.stickToBottom;
  const divider = state.unreadDivider && state.unreadDivider.chatId === state.activeChatId
    ? state.unreadDivider
    : null;

  // Узлы другого чата переиспользовать нельзя — это другая лента.
  if (state.messageNodesChatId !== state.activeChatId) {
    state.messageNodes = new Map();
    state.messageNodesChatId = state.activeChatId;
  }

  // Если цель открытия уже отработала ранее и мы не прижаты к низу,
  // фиксируем актуальный якорь ДО изменения DOM (до перестановки/вставки узлов).
  const preRenderAnchor = (!scrollState.pendingTarget && !wasStick && state.messagesLoaded && isMessagesLayoutReady())
    ? (scrollState.anchor || captureAnchor(container, { allowDivider: true }))
    : null;

  const previousNodes = state.messageNodes;
  const nextNodes = new Map();
  const ordered = [];
  const created = [];

  // Не показываем сообщения из чёрного списка и «удалённые у меня».
  const visible = state.messages.filter((message) => (
    !state.blocked.has(message.sender)
    && !state.localDeleted.has(`${state.activeChatId}/${message.id}`)
  ));

  /** Взять готовый узел по ключу либо собрать новый. */
  const pushNode = (key, signature, build) => {
    const previous = previousNodes.get(key);
    if (previous && previous.sig === signature) {
      nextNodes.set(key, previous);
      ordered.push(previous.el);
      return previous.el;
    }
    const el = build();
    nextNodes.set(key, { el, sig: signature });
    ordered.push(el);
    created.push(el);
    return el;
  };

  let dividerEl = null;

  if (!visible.length) {
    const text = state.messages.length
      ? 'Сообщения скрыты'
      : 'В этом чате пока нет сообщений';
    pushNode('empty', text, () => createEl('p', 'messages-empty', text));
  } else {
    let lastDay = null;

    for (const message of visible) {
      const dayKey = messageDayKey(message);
      if (dayKey !== lastDay) {
        lastDay = dayKey;
        const label = formatDayLabel(message.timestamp);
        pushNode(`d:${dayKey}`, label, () => createEl('div', 'message-day', label));
      }
      // Линия «Новые сообщения» — перед первым сообщением после моего прочтения.
      if (!dividerEl && divider && message.timestamp > divider.ts) {
        dividerEl = pushNode('u', String(divider.ts), buildUnreadDivider);
      }
      pushNode(
        `m:${message.id}`,
        messageRenderSignature(message, chat, showSender),
        () => buildMessageElement(message, showSender),
      );
    }
  }

  syncMessageList(container, ordered);
  state.messageNodes = nextNodes;
  observeLayoutNodes(container, created);

  // Эмодзи разбираем только в новых узлах, а не во всей истории заново.
  for (const el of created) Emoji.parse(el);

  // Позиционируем скролл только когда первый реальный снимок сообщений уже загружен
  // и контейнер видим (иначе не сбрасываем pendingTarget преждевременно).
  if (state.messagesLoaded && isMessagesLayoutReady()) {
    if (scrollState.pendingTarget) {
      applyPendingScrollTarget(container, dividerEl);
    } else if (wasStick) {
      setScrollTopImmediate(container, container.scrollHeight - container.clientHeight);
    } else if (preRenderAnchor) {
      if (restoreAnchor(container, preRenderAnchor)) {
        scrollState.anchor = preRenderAnchor;
      }
    }
    updateScrollBottomButton();
    evaluateReadProgress();
  } else {
    updateScrollBottomButton();
  }

  setupViewsObserver(chat, visible, created);
  renderPinBar();
  hydrateUsers(visible.map((message) => message.sender));
}

/**
 * Отложенная перерисовка ленты. Голоса опросов, комментарии и просмотры
 * приходят пачками (особенно при открытии канала) — склеиваем их в один
 * рендер, как это уже сделано для списка чатов.
 */
export function scheduleMessagesRender() {
  if (messagesRenderHandle || messagesRenderFallback) return;

  const run = () => {
    if (messagesRenderHandle) cancelAnimationFrame(messagesRenderHandle);
    messagesRenderHandle = 0;
    if (messagesRenderFallback) {
      window.clearTimeout(messagesRenderFallback);
      messagesRenderFallback = 0;
    }
    renderMessages();
  };

  messagesRenderHandle = requestAnimationFrame(run);
  // requestAnimationFrame не срабатывает в скрытом или перекрытом окне.
  messagesRenderFallback = window.setTimeout(run, 250);
}

/**
 * Просмотры постов канала: пост считается просмотренным,
 * если пробыл в зоне видимости ~700 мс (и это не моё сообщение).
 * Наблюдатель живёт, пока открыт канал: обновление счётчиков просмотров
 * не пересоздаёт его и не переподписывает всю ленту.
 */
function setupViewsObserver(chat, visible, created = []) {
  if (chat?.type !== 'channel') {
    messagesObserver?.disconnect();
    messagesObserver = null;
    messagesObserverChatId = null;
    viewsPending.clear();
    return;
  }

  const observePost = (message) => {
    if (message.sender === state.user?.uid) return; // свои посты в статистику не идут
    const node = state.messageNodes.get(`m:${message.id}`);
    if (node?.el) messagesObserver.observe(node.el);
  };

  if (!messagesObserver || messagesObserverChatId !== state.activeChatId) {
    messagesObserver?.disconnect();
    viewsPending.clear();
    messagesObserverChatId = state.activeChatId;
    // Наблюдатель живёт дольше одного рендера: запоминаем канал, чтобы
    // просмотр не улетел в чат, открытый уже после переключения.
    const observerChatId = messagesObserverChatId;
    messagesObserver = new IntersectionObserver((entries) => {
      if (state.activeChatId !== observerChatId) return;
      for (const entry of entries) {
        const msgId = entry.target.dataset.msgId;
        if (!msgId) continue;

        if (entry.isIntersecting) {
          if (viewsPending.has(msgId)) continue;
          viewsPending.set(msgId, window.setTimeout(() => {
            viewsPending.delete(msgId);
            recordMessageView(msgId, observerChatId);
          }, 700));
        } else {
          clearTimeout(viewsPending.get(msgId));
          viewsPending.delete(msgId);
        }
      }
    }, { threshold: 0.6 });

    for (const message of visible) observePost(message);
  } else {
    // Тот же канал: подписываем только новые посты.
    for (const el of created) {
      if (el.dataset?.msgId && !el.classList.contains('own')) messagesObserver.observe(el);
    }
  }

  // Страховка: если IntersectionObserver не доставил событие (фоновая вкладка,
  // ленивый рендер), учитываем только что добавленные посты в видимой зоне.
  if (!created.length) return;
  const fallbackChatId = state.activeChatId;
  const containerRect = dom.messages.getBoundingClientRect();
  for (const el of created) {
    const msgId = el.dataset?.msgId;
    if (!msgId || el.classList.contains('own') || viewsPending.has(msgId)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.bottom <= containerRect.top || rect.top >= containerRect.bottom) continue;

    viewsPending.set(msgId, window.setTimeout(() => {
      viewsPending.delete(msgId);
      if (state.activeChatId !== fallbackChatId) return; // чат уже переключили
      const nowEl = findMessageElement(msgId);
      if (!nowEl) return;
      const nowRect = nowEl.getBoundingClientRect();
      const nowContainer = dom.messages.getBoundingClientRect();
      // Пост всё ещё в ленте на виду — засчитываем просмотр.
      if (nowRect.bottom > nowContainer.top && nowRect.top < nowContainer.bottom) {
        recordMessageView(msgId, fallbackChatId);
      }
    }, 700));
  }
}

/** Учесть уникальный просмотр поста (один раз за сессию). */
function recordMessageView(msgId, chatId = state.activeChatId) {
  // Просмотр засчитываем только для открытого сейчас канала: таймер мог
  // сработать уже после переключения ленты.
  if (!chatId || chatId !== state.activeChatId || !state.user) return;
  const key = `${chatId}/${msgId}`;
  if (state.viewedMessages.has(key)) return;
  state.viewedMessages.add(key);
  Chat.recordView(chatId, msgId, state.user.uid).catch(() => {});
}

/** Найти DOM-элемент сообщения в ленте по id. */
function findMessageElement(msgId) {
  const node = state.messageNodes.get(`m:${msgId}`);
  if (node?.el) return node.el;
  return dom.messages.querySelector(`[data-msg-id="${CSS.escape(String(msgId))}"]`);
}

/** Прокрутить к сообщению и подсветить его. false — сообщение не загружено. */
export function flashMessage(msgId) {
  return focusMessageElement(msgId, { instant: false, flash: true });
}

/** Регулярка ссылок, @упоминаний и #хэштегов в компактных превью. */
const MESSAGE_LINK_REGEX = /((?:https?:\/\/|www\.)[^\s<>"']+|[@#][A-Za-z0-9_А-Яа-яЁё]{2,32})/gi;

/** Убрать хвостовую пунктуацию, которая обычно не относится к ссылке. */
function trimTrailingUrlPunctuation(url) {
  let result = String(url || '').replace(/[.,;:!?…»"']+$/, '');
  for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
    while (result.endsWith(close) && result.split(close).length > result.split(open).length) {
      result = result.slice(0, -1);
    }
  }
  return result;
}

/** Текст с кликабельными ссылками и упоминаниями для компактных превью. */
export function buildMessageText(text) {
  const span = createEl('span', 'bubble-text');
  for (const part of String(text || '').split(MESSAGE_LINK_REGEX)) {
    if (!part) continue;
    if (/^(?:https?:\/\/|www\.)/i.test(part)) {
      const clean = trimTrailingUrlPunctuation(part);
      const suffix = part.slice(clean.length);
      if (clean) {
        const link = createEl('a', 'msg-link msg-url', clean);
        link.href = /^www\./i.test(clean) ? 'https://' + clean : clean;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        span.append(link);
      }
      if (suffix) span.append(document.createTextNode(suffix));
    } else if (/^[@#][A-Za-z0-9_А-Яа-яЁё]{2,32}$/.test(part)) {
      const link = createEl('button', 'msg-link', part);
      link.type = 'button';
      link.addEventListener('click', (event) => {
        event.stopPropagation();
        openMentionOrHashtag(part);
      });
      span.append(link);
    } else {
      span.append(document.createTextNode(part));
    }
  }
  return span;
}

/** Клик по @упоминанию / #хэштегу: сразу открыть адресата, а не поиск. */
async function openMentionOrHashtag(token) {
  const value = String(token || '').trim();
  // Хэштеги ищутся как обычный запрос, а @упоминание ведёт прямо к человеку,
  // каналу или группе — поиск остаётся запасным путём, если адресат не найден.
  if (!value.startsWith('@')) {
    openGlobalSearch(value);
    return;
  }
  await openDeepLinkUsername(value);
}

/** Блок опроса внутри сообщения: живые результаты и голосование. */
function buildPollBlock(message) {
  const poll = message.poll || {};
  const options = Array.isArray(poll.options) ? poll.options : [];
  const votes = state.pollVotes.get(message.id) || {};

  const voteCounts = {};
  for (const option of options) voteCounts[option.id] = 0;

  let voterCount = 0;
  for (const userVotes of Object.values(votes)) {
    let votedAny = false;
    for (const optionId of Object.keys(userVotes || {})) {
      if (optionId in voteCounts) {
        voteCounts[optionId] += 1;
        votedAny = true;
      }
    }
    if (votedAny) voterCount += 1;
  }

  const myVotes = votes[state.user?.uid] || {};
  const chat = state.chats.get(state.activeChatId) || null;
  const canVote = Chat.canVoteInChat(chat, state.user?.uid, state.myChatIds.has(state.activeChatId));

  const block = createEl('div', 'bubble-poll');
  block.append(createEl('div', 'bubble-poll-question', poll.question || 'Опрос'));
  if (poll.multiple) block.append(createEl('div', 'bubble-poll-hint', 'Можно выбрать несколько ответов'));

  for (const option of options) {
    const count = voteCounts[option.id] || 0;
    const percent = voterCount ? Math.round((count / voterCount) * 100) : 0;
    const mine = Boolean(myVotes[option.id]);

    const btn = createEl('button', `bubble-poll-option${mine ? ' mine' : ''}`);
    btn.type = 'button';
    btn.disabled = !canVote;
    btn.title = canVote ? (mine ? 'Убрать голос' : 'Голосовать') : 'Голосовать могут только участники и подписчики';

    const fill = createEl('span', 'bubble-poll-fill');
    fill.style.width = `${percent}%`;
    btn.append(fill);
    btn.append(createEl('span', 'bubble-poll-label', option.text || '…'));
    btn.append(createEl('span', 'bubble-poll-count', `${count} · ${percent}%`));
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      handlePollVote(message, option.id);
    });
    block.append(btn);
  }

  block.append(createEl('div', 'bubble-poll-footer', `Всего голосов: ${voterCount}`));
  return block;
}

/** Проголосовать или отозвать голос в опросе. */
async function handlePollVote(message, optionId) {
  if (!state.activeChatId || !state.user) return;
  const multiple = Boolean(message.poll?.multiple);
  try {
    await Chat.votePoll(state.activeChatId, message.id, state.user.uid, optionId, multiple);
  } catch (error) {
    console.error(error);
    toast('Не удалось проголосовать', 'error');
  }
}

/** Перейти к исходному сообщению закладки из «Избранного». */
function openSavedSource(savedFrom) {
  if (!savedFrom?.chatId) return;
  if (!state.myChatIds.has(savedFrom.chatId)) {
    toast('Исходный чат больше недоступен');
    return;
  }
  selectChat(savedFrom.chatId, { targetMsgId: savedFrom.msgId });
}

/** Собрать DOM одного сообщения. */
function buildMessageElement(message, showSender) {
  const own = message.sender === state.user?.uid;
  const chat = state.chats.get(state.activeChatId) || null;
  const wrap = createEl('div', `message ${own ? 'own' : 'other'}`);
  wrap.dataset.msgId = message.id;
  wrap.dataset.msgTs = String(Number(message.timestamp) || 0);
  wrap.tabIndex = 0; // ТВ-пульт и клавиатура: Enter открывает меню

  if (showSender) {
    const sender = createEl('div', 'message-sender');
    sender.append(createEl('span', 'message-sender-name', own ? 'Вы' : getSenderName(message.sender)));
    applyUserStatus(sender, message.sender);
    wrap.append(sender);
  }

  const bubble = createEl('div', 'bubble');

  // Пересланное сообщение.
  if (message.forwardedFrom) {
    const fwd = createEl('div', 'bubble-forward');
    fwd.append(createIcon('forward', 'bubble-forward-icon'));
    fwd.append(createEl('span', '', `Пересланное от ${message.forwardedFrom.name || 'пользователя'}`));
    bubble.append(fwd);
  }

  // Закладка из «Избранного»: цитата исходного сообщения с переходом.
  if (message.savedFrom) {
    const quote = createEl('button', 'bubble-reply bubble-saved');
    quote.type = 'button';
    quote.append(createEl('span', 'bubble-reply-name', message.savedFrom.chatTitle || 'Избранное'));
    quote.append(createEl('span', 'bubble-reply-text', message.savedFrom.text || ''));
    quote.addEventListener('click', () => openSavedSource(message.savedFrom));
    bubble.append(quote);
  }

  // Цитата: ответ на сообщение.
  if (message.replyTo) {
    const quote = createEl('button', 'bubble-reply');
    quote.type = 'button';
    quote.append(createEl('span', 'bubble-reply-name', getSenderName(message.replyTo.sender)));
    quote.append(createEl('span', 'bubble-reply-text', message.replyTo.text || ''));
    quote.addEventListener('click', () => {
      if (!flashMessage(message.replyTo.msgId)) toast('Сообщение не подгружено в историю');
    });
    bubble.append(quote);
  }

  // Текст с @упоминаниями и #хэштегами, вложение либо опрос (идеи 11, 18).
  if (message.poll) {
    bubble.append(buildPollBlock(message));
  } else {
    const attachments = Media.normalizeAttachments(message);
    if (attachments.length) {
      const hasVisual = attachments.some(
        (item) => Media.isImageAttachment(item) || Media.isVideoAttachment(item),
      );
      if (hasVisual) {
        bubble.classList.add('bubble-media');
        if (!message.text) bubble.classList.add('bubble-media-only');
      }
      bubble.append(buildAttachmentBlock(attachments));
    }
    if (message.text || !attachments.length) {
      bubble.append(renderMessageMarkdown(message.text || '', openMentionOrHashtag));
    }
  }

  // Служебная строка: закреп, «изм.», галочки/просмотры, время.
  const meta = createEl('span', 'bubble-meta');
  if (chat?.pinned?.[message.id]) meta.append(createIcon('pin', 'bubble-pin'));
  if (message.editedAt) meta.append(createEl('span', 'bubble-edited', 'изм.'));

  // Галочки прочтения в личных чатах — у своих сообщений (идея 6).
  if (own && chat?.type === 'private') {
    const read = Number(message.timestamp) <= state.peerReadTs;
    const ticks = createIcon(read ? 'checks' : 'check', 'bubble-ticks');
    if (read) ticks.classList.add('read');
    ticks.title = read ? 'Прочитано' : 'Отправлено';
    meta.append(ticks);
  }

  // Просмотры постов канала (идея 14).
  if (chat?.type === 'channel') {
    const views = Object.keys(state.chatViews.get(message.id) || {}).length;
    if (views > 0) {
      const viewsEl = createEl('span', 'bubble-views');
      viewsEl.append(createIcon('eye', 'bubble-views-icon'));
      viewsEl.append(createEl('span', '', String(views)));
      viewsEl.title = `Просмотры: ${views}`;
      meta.append(viewsEl);
    }
  }

  meta.append(createEl('span', 'bubble-time', formatTime(message.timestamp)));
  bubble.append(meta);

  // Кнопка комментариев под постом канала (идея 13).
  if (chat?.type === 'channel') {
    const comments = state.chatComments.get(message.id) || {};
    const count = Object.keys(comments).length;
    const btn = createEl('button', 'bubble-comments');
    btn.type = 'button';
    btn.title = 'Комментарии';
    btn.append(createIcon('comment', 'bubble-comments-icon'));
    btn.append(createEl('span', 'bubble-comments-count', String(count)));
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      openCommentsModal(message);
    });
    bubble.append(btn);
  }

  // Реакции под сообщением.
  const reactions = Object.entries(message.reactions || {})
    .map(([emoji, users]) => ({
      emoji,
      count: Object.keys(users || {}).length,
      mine: Boolean(users?.[state.user?.uid]),
    }))
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count);

  if (reactions.length) {
    const row = createEl('div', 'bubble-reactions');
    for (const item of reactions) {
      const pill = createEl('button', `reaction-pill${item.mine ? ' mine' : ''}`);
      pill.type = 'button';
      pill.title = item.mine ? 'Убрать реакцию' : 'Поставить реакцию';
      pill.append(createEl('span', 'reaction-emoji', item.emoji));
      pill.append(createEl('span', 'reaction-count', String(item.count)));
      pill.addEventListener('click', (event) => {
        event.stopPropagation();
        toggleReaction(message, item.emoji);
      });
      row.append(pill);
    }

    // Та же кнопка, что и в меню: открывает общий пикер в режиме реакции.
    const add = createEl('button', 'reaction-pill reaction-add');
    add.type = 'button';
    add.title = 'Добавить реакцию';
    add.setAttribute('aria-label', 'Добавить реакцию');
    add.append(createIcon('plus', 'reaction-add-icon'));
    add.addEventListener('click', (event) => {
      event.stopPropagation();
      openReactionPicker(message, add);
    });
    row.append(add);
    bubble.append(row);
  }

  wrap.append(bubble);

  // Меню сообщения: ПКМ на десктопе, долгое нажатие на тач-экранах.
  // В режиме выделения текста работает штатное меню браузера (копирование).
  wrap.addEventListener('contextmenu', (event) => {
    if (wrap.classList.contains('text-selectable')) return;
    event.preventDefault();
    openMsgMenu(message, event.clientX, event.clientY);
  });

  let longPressTimer = null;
  const cancelLongPress = () => {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  };
  wrap.addEventListener('touchstart', (event) => {
    if (wrap.classList.contains('text-selectable')) return;
    const touch = event.touches[0];
    if (!touch) return;
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      openMsgMenu(message, touch.clientX, touch.clientY);
    }, 480);
  }, { passive: true });
  wrap.addEventListener('touchend', cancelLongPress);
  wrap.addEventListener('touchmove', cancelLongPress, { passive: true });
  wrap.addEventListener('touchcancel', cancelLongPress);

  // ТВ-пульт и клавиатура: Enter на сообщении открывает меню.
  wrap.addEventListener('keydown', (event) => {
    // Не перехватывать клавиши ссылок, чекбоксов и других вложенных элементов Markdown.
    if (event.target !== wrap) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    const rect = wrap.getBoundingClientRect();
    openMsgMenu(message, rect.left + 40, rect.bottom - 6);
  });

  return wrap;
}

/** Сбросить отложенные перерисовки ленты, наблюдатели и временное состояние скролла. */
export function resetMessages({ resetSavedReads = false } = {}) {
  cancelAnimationFrame(messagesRenderHandle);
  messagesRenderHandle = 0;
  window.clearTimeout(messagesRenderFallback);
  messagesRenderFallback = 0;
  messagesObserver?.disconnect();
  messagesObserver = null;
  messagesObserverChatId = null;
  viewsPending.clear();

  layoutResizeObserver?.disconnect();
  observedNodes.clear();
  window.clearTimeout(scrollState.programmaticResetTimer);
  window.clearTimeout(scrollState.readSaveTimer);
  window.clearTimeout(scrollState.scrollSaveTimer);
  scrollState.chatId = null;
  scrollState.pendingTarget = null;
  scrollState.anchor = null;
  scrollState.userInteracted = false;
  scrollState.programmaticTop = null;
  scrollState.lastScrollTop = 0;
  scrollState.readSaveTimer = 0;
  scrollState.readSaveChatId = null;
  scrollState.readSaveTs = 0;
  scrollState.scrollSaveTimer = 0;
  scrollState.scrollSaveChatId = null;
  scrollState.scrollSavePayload = undefined;
  if (resetSavedReads) scrollState.lastSavedReadTs.clear();
  updateScrollBottomButton();
}

let lightboxInitialized = false;
let lightboxItems = [];
let lightboxIndex = 0;
let lightboxReturnFocus = null;
let lightboxScale = 1;
let lightboxOffsetX = 0;
let lightboxOffsetY = 0;
let lightboxPointers = new Map();
let lightboxPinchStart = null;
let lightboxDragStart = null;
const LIGHTBOX_MIN_SCALE = 1;
const LIGHTBOX_MAX_SCALE = 6;

function setLightboxTransform() {
  if (!dom.mediaLightboxImg) return;
  dom.mediaLightboxImg.style.transform = `translate3d(${lightboxOffsetX}px, ${lightboxOffsetY}px, 0) scale(${lightboxScale})`;
  if (dom.mediaLightboxZoomLabel) dom.mediaLightboxZoomLabel.textContent = `${Math.round(lightboxScale * 100)}%`;
  dom.mediaLightbox?.classList.toggle('is-zoomed', lightboxScale > 1.01);
}

function resetLightboxZoom() {
  lightboxScale = 1;
  lightboxOffsetX = 0;
  lightboxOffsetY = 0;
  setLightboxTransform();
}

function zoomLightbox(nextScale, clientX, clientY) {
  const stage = dom.mediaLightboxStage;
  const oldScale = lightboxScale;
  const scale = Math.max(LIGHTBOX_MIN_SCALE, Math.min(LIGHTBOX_MAX_SCALE, nextScale));
  if (stage && clientX != null && clientY != null) {
    const rect = stage.getBoundingClientRect();
    const x = clientX - (rect.left + rect.width / 2) - lightboxOffsetX;
    const y = clientY - (rect.top + rect.height / 2) - lightboxOffsetY;
    const ratio = scale / oldScale;
    lightboxOffsetX -= x * (ratio - 1);
    lightboxOffsetY -= y * (ratio - 1);
  }
  lightboxScale = scale;
  if (lightboxScale === 1) {
    lightboxOffsetX = 0;
    lightboxOffsetY = 0;
  }
  setLightboxTransform();
}

function updateLightboxItem(index) {
  if (!lightboxItems.length || !dom.mediaLightboxImg) return;
  lightboxIndex = (index + lightboxItems.length) % lightboxItems.length;
  const item = lightboxItems[lightboxIndex];
  dom.mediaLightboxImg.src = item.url;
  dom.mediaLightboxImg.alt = item.name || 'Изображение';
  if (dom.mediaLightboxCaption) dom.mediaLightboxCaption.textContent = item.name || '';
  if (dom.mediaLightboxDownload) {
    dom.mediaLightboxDownload.href = item.url;
    dom.mediaLightboxDownload.download = item.name || 'image';
  }
  if (dom.mediaLightboxCounter) {
    dom.mediaLightboxCounter.textContent = lightboxItems.length > 1 ? `${lightboxIndex + 1} / ${lightboxItems.length}` : '';
  }
  if (dom.mediaLightboxPrev) dom.mediaLightboxPrev.disabled = lightboxItems.length < 2;
  if (dom.mediaLightboxNext) dom.mediaLightboxNext.disabled = lightboxItems.length < 2;
  resetLightboxZoom();
}

function closeMediaLightbox() {
  if (!dom.mediaLightbox) return;
  dom.mediaLightbox.classList.add('hidden');
  if (dom.mediaLightboxImg) {
    dom.mediaLightboxImg.src = '';
    dom.mediaLightboxImg.style.transform = '';
  }
  lightboxPointers.clear();
  lightboxPinchStart = null;
  lightboxDragStart = null;
  if (document.fullscreenElement === dom.mediaLightbox) document.exitFullscreen?.().catch(() => {});
  lightboxReturnFocus?.focus?.();
}

function initMediaLightboxOnce() {
  if (lightboxInitialized || !dom.mediaLightbox) return;
  lightboxInitialized = true;
  dom.mediaLightboxClose?.addEventListener('click', closeMediaLightbox);
  dom.mediaLightboxZoomIn?.addEventListener('click', () => zoomLightbox(lightboxScale * 1.25));
  dom.mediaLightboxZoomOut?.addEventListener('click', () => zoomLightbox(lightboxScale / 1.25));
  dom.mediaLightboxReset?.addEventListener('click', resetLightboxZoom);
  dom.mediaLightboxPrev?.addEventListener('click', () => updateLightboxItem(lightboxIndex - 1));
  dom.mediaLightboxNext?.addEventListener('click', () => updateLightboxItem(lightboxIndex + 1));
  dom.mediaLightboxFullscreen?.addEventListener('click', () => {
    if (!document.fullscreenElement) dom.mediaLightbox.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.().catch(() => {});
  });
  bindBackdropClose(dom.mediaLightbox, closeMediaLightbox, {
    isBackdropTarget: (target) => target === dom.mediaLightbox || target === dom.mediaLightboxStage,
  });
  dom.mediaLightboxStage?.addEventListener('wheel', (event) => {
    event.preventDefault();
    zoomLightbox(lightboxScale * (event.deltaY < 0 ? 1.12 : 1 / 1.12), event.clientX, event.clientY);
  }, { passive: false });
  dom.mediaLightboxStage?.addEventListener('dblclick', (event) => {
    if (event.target.closest('.media-lightbox-nav')) return;
    zoomLightbox(lightboxScale > 1 ? 1 : 2.5, event.clientX, event.clientY);
  });
  dom.mediaLightboxStage?.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.media-lightbox-nav')) return;
    dom.mediaLightboxStage.setPointerCapture?.(event.pointerId);
    lightboxPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (lightboxPointers.size === 2) {
      const points = [...lightboxPointers.values()];
      lightboxPinchStart = {
        distance: Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y),
        scale: lightboxScale,
      };
      lightboxDragStart = null;
    } else if (lightboxScale > 1) {
      lightboxDragStart = { x: event.clientX, y: event.clientY, offsetX: lightboxOffsetX, offsetY: lightboxOffsetY };
    }
  });
  dom.mediaLightboxStage?.addEventListener('pointermove', (event) => {
    if (!lightboxPointers.has(event.pointerId)) return;
    lightboxPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (lightboxPointers.size === 2 && lightboxPinchStart) {
      const points = [...lightboxPointers.values()];
      const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
      zoomLightbox(lightboxPinchStart.scale * distance / Math.max(1, lightboxPinchStart.distance));
    } else if (lightboxDragStart && lightboxScale > 1) {
      lightboxOffsetX = lightboxDragStart.offsetX + event.clientX - lightboxDragStart.x;
      lightboxOffsetY = lightboxDragStart.offsetY + event.clientY - lightboxDragStart.y;
      setLightboxTransform();
    }
  });
  const endPointer = (event) => {
    lightboxPointers.delete(event.pointerId);
    if (lightboxPointers.size < 2) lightboxPinchStart = null;
    if (!lightboxPointers.size) lightboxDragStart = null;
    else if (lightboxScale > 1) {
      const point = [...lightboxPointers.values()][0];
      lightboxDragStart = { x: point.x, y: point.y, offsetX: lightboxOffsetX, offsetY: lightboxOffsetY };
    }
  };
  dom.mediaLightboxStage?.addEventListener('pointerup', endPointer);
  dom.mediaLightboxStage?.addEventListener('pointercancel', endPointer);
  document.addEventListener('keydown', (event) => {
    if (dom.mediaLightbox.classList.contains('hidden')) return;
    if (event.key === 'Escape') closeMediaLightbox();
    else if (event.key === 'ArrowLeft') updateLightboxItem(lightboxIndex - 1);
    else if (event.key === 'ArrowRight') updateLightboxItem(lightboxIndex + 1);
    else if (event.key === '+' || event.key === '=') zoomLightbox(lightboxScale * 1.25);
    else if (event.key === '-') zoomLightbox(lightboxScale / 1.25);
    else if (event.key === '0') resetLightboxZoom();
    else if (event.key.toLowerCase() === 'f') dom.mediaLightboxFullscreen?.click();
    else return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
}

/**
 * Открыть полноэкранный просмотр.
 * С альбомом (scope — список вложений сообщения) лайтбокс листает только
 * файлы этого альбома; без scope — все картинки ленты, как раньше.
 */
function openMediaLightbox(url, name, { scope = null } = {}) {
  if (!dom.mediaLightbox || !dom.mediaLightboxImg) return;
  initMediaLightboxOnce();
  lightboxReturnFocus = document.activeElement;
  const target = new URL(url, location.href).href;

  if (Array.isArray(scope) && scope.length) {
    lightboxItems = scope
      .filter((item) => Media.isImageAttachment(item))
      .map((item) => ({
        url: Media.resolveAttachmentUrl(item),
        name: item.name || 'Изображение',
      }))
      .filter((item) => item.url);
  } else {
    const buttons = [...document.querySelectorAll('.attachment-image-btn')];
    lightboxItems = buttons.map((button) => ({
      url: button.querySelector('img')?.src,
      name: button.querySelector('img')?.alt || 'Изображение',
    })).filter((item) => item.url);
  }

  lightboxIndex = Math.max(0, lightboxItems.findIndex((item) => item.url === target));
  if (!lightboxItems.length) lightboxItems = [{ url, name: name || 'Изображение' }];
  updateLightboxItem(lightboxIndex);
  dom.mediaLightbox.classList.remove('hidden');
  dom.mediaLightboxClose?.focus();
}

/** Отрисовать вложения сообщения: одно — как раньше, несколько — альбомом. */
function buildAttachmentBlock(source) {
  const attachments = Media.normalizeAttachments(source);
  if (!attachments.length) return createEl('div', 'bubble-attachment');
  if (attachments.length === 1) return buildSingleAttachment(attachments[0]);

  // В альбоме картинки и видео собираем в сетку, звук и файлы — карточками под ней.
  const visual = attachments.filter((item) => Media.isImageAttachment(item) || Media.isVideoAttachment(item));
  const rest = attachments.filter((item) => !visual.includes(item));
  const wrap = createEl('div', 'bubble-attachment bubble-album');

  if (visual.length) {
    const grid = createEl('div', `bubble-album-grid count-${Math.min(visual.length, 4)}`);
    visual.slice(0, 4).forEach((attachment, index) => {
      grid.append(buildAlbumTile(attachment, index, visual));
    });
    // Пятый и последующие файлы: «+3» на последней плитке.
    if (visual.length > 4) {
      const more = grid.lastElementChild?.querySelector('.bubble-album-more');
      if (more) {
        more.textContent = `+${visual.length - 4}`;
        more.classList.remove('hidden');
      }
    }
    wrap.append(grid);
  }

  for (const attachment of rest) wrap.append(buildSingleAttachment(attachment));
  return wrap;
}

/**
 * Плитка альбома. Клик по картинке открывает лайтбокс сразу на этом фото,
 * клик по видео — обычный проигрыватель в лайтбоксе недоступен, поэтому
 * видео остаётся обычным <video>.
 */
function buildAlbumTile(attachment, index, list) {
  const url = Media.resolveAttachmentUrl(attachment);
  const name = attachment?.name || 'Файл';
  const mime = String(attachment?.mime || '').toLowerCase();

  if (mime.startsWith('video/')) {
    const box = createEl('div', 'bubble-album-tile is-video');
    const video = document.createElement('video');
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.src = url;
    video.title = name;
    box.append(video);
    box.append(createEl('span', 'bubble-album-more hidden'));
    return box;
  }

  const btn = createEl('button', 'attachment-image-btn bubble-album-tile is-loading');
  btn.type = 'button';
  btn.title = 'Открыть на весь экран';
  const img = document.createElement('img');
  img.className = 'attachment-image';
  img.src = url;
  img.alt = name;
  img.loading = 'lazy';
  img.decoding = 'async';
  const done = () => {
    btn.classList.remove('is-loading');
    reconcileScrollOnResize();
  };
  img.addEventListener('load', done, { once: true });
  img.addEventListener('error', done, { once: true });
  if (img.complete) btn.classList.remove('is-loading');
  btn.append(img);
  btn.append(createEl('span', 'bubble-album-more hidden'));
  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    // Лайтбокс показывает только картинки: видео из альбома в него не попадает.
    openMediaLightbox(url, name, { scope: list.filter((item) => Media.isImageAttachment(item)) });
  });
  return btn;
}

/** Отрисовать одно вложение (изображение, аудио, видео, документ). */
function buildSingleAttachment(attachment) {
  const wrap = createEl('div', 'bubble-attachment');
  const url = Media.resolveAttachmentUrl(attachment);
  const mime = String(attachment?.mime || '').toLowerCase();
  const name = attachment?.name || 'Файл';
  const sizeLabel = Media.formatFileSize(attachment?.size);

  if (!url) {
    wrap.append(createEl('span', 'attachment-error', `Вложение недоступно (${name})`));
    return wrap;
  }

  if (mime.startsWith('image/')) {
    const btn = createEl('button', 'attachment-image-btn is-loading');
    btn.type = 'button';
    btn.title = 'Открыть на весь экран';
    const img = document.createElement('img');
    img.className = 'attachment-image';
    img.src = url;
    img.alt = name;
    img.loading = 'lazy';
    img.decoding = 'async';
    const done = () => {
      btn.classList.remove('is-loading');
      reconcileScrollOnResize();
    };
    img.addEventListener('load', done, { once: true });
    img.addEventListener('error', done, { once: true });
    if (img.complete) btn.classList.remove('is-loading');
    btn.append(img);
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      // Лайтбокс листает все картинки ленты; в списке — только этот чат.
      openMediaLightbox(url, name);
    });
    wrap.append(btn);
    return wrap;
  }

  if (mime.startsWith('audio/')) {
    const box = createEl('div', 'attachment-audio');
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'metadata';
    audio.src = url;
    const meta = createEl('div', 'attachment-media-meta', `${name} · ${sizeLabel}`);
    box.append(audio, meta);
    wrap.append(box);
    return wrap;
  }

  if (mime.startsWith('video/')) {
    const box = createEl('div', 'attachment-video');
    const video = document.createElement('video');
    video.className = 'is-loading';
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.src = url;
    const done = () => {
      video.classList.remove('is-loading');
      reconcileScrollOnResize();
    };
    video.addEventListener('loadedmetadata', done, { once: true });
    video.addEventListener('error', done, { once: true });
    const meta = createEl('div', 'attachment-media-meta', `${name} · ${sizeLabel}`);
    box.append(video, meta);
    wrap.append(box);
    return wrap;
  }

  // Документ / произвольный файл.
  const card = createEl('div', 'attachment-doc');
  const icon = createEl('div', 'attachment-doc-icon', '📄');
  const info = createEl('div', 'attachment-doc-info');
  info.append(
    createEl('div', 'attachment-doc-name', name),
    createEl('div', 'attachment-doc-size', sizeLabel),
  );
  const download = document.createElement('a');
  download.className = 'attachment-doc-download';
  download.href = url;
  download.download = name;
  download.target = '_blank';
  download.rel = 'noopener';
  download.title = 'Скачать файл';
  download.setAttribute('aria-label', `Скачать ${name}`);
  download.textContent = '⬇';
  download.addEventListener('click', (event) => event.stopPropagation());

  card.append(icon, info, download);
  wrap.append(card);
  return wrap;
}
