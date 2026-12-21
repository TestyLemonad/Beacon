import { isConnected, watchConnection } from '../services/connection.js?v=26.12.21.01';
import { composerPlaceholder } from './composer.js?v=26.12.21.01';
import { dom } from './dom.js?v=26.12.21.01';
import { renderMessages } from './messages.js?v=26.12.21.01';
import { state } from './state.js?v=26.12.21.01';
import { toast } from './utils.js?v=26.12.21.01';

/**
 * Полоска «Соединение...» над мессенджером и запрет отправки без связи
 */

const LABELS = { connecting: 'Соединение...', offline: 'Ожидание сети...' };

/** Короткие переподключения не показываем, иначе полоска мигала бы при каждом запуске. */
const CONNECTING_DELAY = 1200;

let showTimer = 0;

/** Показать состояние связи; null — связь есть. Текст не стираем: полоска ещё уезжает с ним. */
function renderConnection(label) {
  if (label) dom.connectionBarText.textContent = label;
  dom.connectionBar.setAttribute('aria-hidden', label ? 'false' : 'true');
  dom.messengerScreen.classList.toggle('is-disconnected', Boolean(label));
  if (!dom.messageInput.disabled) dom.messageInput.placeholder = composerPlaceholder();
}

function handleConnection(connection) {
  window.clearTimeout(showTimer);
  const label = LABELS[connection] || null;
  const shown = dom.messengerScreen.classList.contains('is-disconnected');
  if (connection === 'connecting' && !shown) {
    showTimer = window.setTimeout(() => renderConnection(label), CONNECTING_DELAY);
  } else {
    renderConnection(label);
  }

  // Пустая лента объясняет, загружается она или ждёт сеть.
  if (state.activeChatId && !state.messagesLoaded) renderMessages();
  if (connection === 'offline' && !dom.bootScreen.classList.contains('hidden')) {
    dom.bootStatus.textContent = label;
  }
}

/**
 * Проверить связь перед действием, которое без неё потерялось бы: SDK хранит
 * неотправленное только в памяти вкладки.
 * @returns {boolean} false — связи нет, пользователю это уже сказано
 */
export function requireConnection() {
  if (isConnected()) return true;
  toast('Нет соединения. Повторите, когда связь вернётся', 'error');
  return false;
}

/** Навесить обработчики интерфейса этого модуля. */
export function initConnectionBar() {
  watchConnection(handleConnection);
}
