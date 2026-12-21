import { clearMedia } from '../services/app-worker.js?v=26.12.21.01';
import * as Chat from '../services/chat.js?v=26.12.21.01';
import * as OfflineCache from '../services/offline-cache.js?v=26.12.21.01';
import { state } from './state.js?v=26.12.21.01';

/**
 * Копия данных на устройстве: показать сохранённое, сохранить свежее, стереть при выходе
 *
 * Живые подписки сохраняют списки и профили сами (ui/subscriptions.js),
 * здесь — то, что касается состояния приложения целиком.
 */

/** Дольше копию не ждём: если IndexedDB молчит, запуск идёт обычным путём. */
const RESTORE_TIMEOUT = 1500;

/**
 * Заполнить состояние сохранёнными данными, не дожидаясь Auth и базы.
 * readsLoaded, chatMetaLoaded и settingsLoaded остаются false: копия могла
 * отстать, и по ней нельзя писать на сервер прочтения или позицию ленты.
 * @returns {Promise<boolean>} есть ли что показать
 */
export async function restoreSavedState() {
  const saved = await Promise.race([
    OfflineCache.load(),
    new Promise((resolve) => window.setTimeout(resolve, RESTORE_TIMEOUT)),
  ]);
  if (!saved) return false;

  const { user, account, chats, profiles } = saved;
  const profile = profiles.get(user.uid) || null;
  if (!Chat.isProfileComplete(profile)) return false;

  Chat.primeUserProfiles(profiles);
  state.user = user; // до ответа Auth: настоящий user заменит его в routeSignedInUser()
  state.profile = profile;
  state.myChatIds = new Set(account.get('chatIds'));
  for (const chatId of state.myChatIds) {
    if (chats.has(chatId)) state.chats.set(chatId, chats.get(chatId));
  }
  for (const key of ['chatMeta', 'folders', 'reads', 'blocked', 'localDeleted', 'settings']) {
    if (account.has(key)) state[key] = account.get(key);
  }
  return true;
}

/** Сохранить последние сообщения открытого чата. */
export function saveActiveMessages() {
  const chatId = state.activeChatId;
  if (!chatId || !state.messagesLoaded || state.messagesFromCache) return;
  // Канал, открытый без подписки, в списке чатов не показан — хранить его незачем.
  if (!state.myChatIds.has(chatId)) return;
  OfflineCache.saveMessages(
    chatId,
    // Неподтверждённое сообщение может не дойти: в копии оно выглядело бы отправленным.
    state.messages.filter((message) => !Chat.isMessageUndelivered(message.id)),
    { peerReadTs: state.peerReadTs, pollVotes: state.pollVotes, comments: state.chatComments },
  );
}

/** Стереть с устройства переписку и вложения (выход, бан, удаление аккаунта). */
export function forgetSavedState() {
  clearMedia();
  return OfflineCache.clear();
}
