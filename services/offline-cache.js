/**
 * Beacon — копия данных аккаунта на устройстве (IndexedDB).
 *
 * Отсюда интерфейс рисуется сразу при запуске и при переключении чатов,
 * а потом заменяется живыми данными. Источник правды — Realtime Database:
 * копию только показываем, на сервер из неё ничего не уходит.
 *
 * Хранилища:
 *   account   — owner { uid, email } и личные данные: chatIds, chatMeta, folders,
 *               reads, blocked, localDeleted, settings;
 *   chats     — chatId -> узел /chats/$chat_id;
 *   profiles  — uid -> профиль /users/$uid;
 *   messages  — chatId -> { messages, peerReadTs, pollVotes, comments }.
 *
 * База всегда принадлежит одному аккаунту и стирается при выходе. Ошибки
 * хранилища приложению не мешают: без копии оно просто ждёт сеть.
 */

const DB_NAME = 'beacon-offline';
const DB_VERSION = 1;
const STORES = ['account', 'chats', 'profiles', 'messages'];

/** Сколько последних сообщений диалога хранить. */
const MESSAGES_LIMIT = 200;

/** Изменения приходят пачками: записываем их одной транзакцией. */
const FLUSH_DELAY = 700;

let dbPromise = null;
let available = true;        // false — браузер не даёт хранилище (например, приватный режим)
let ownerUid = '';           // чьи данные сейчас записываем ('' — никого)
let flushTimer = 0;
const pending = new Map();   // «хранилище/ключ» -> { store, key, value }

/** Дождаться запроса IndexedDB. */
function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Дождаться, пока транзакция запишется. */
function finished(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error || new Error('Транзакция IndexedDB прервана'));
    transaction.onerror = () => reject(transaction.error);
  });
}

function openDb() {
  dbPromise ||= new Promise((resolve, reject) => {
    const request = window.indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      for (const name of STORES) request.result.createObjectStore(name);
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      // Базу удаляют (выход с экрана загрузки) или обновляют в другой вкладке.
      const forget = () => { dbPromise = null; };
      db.onversionchange = () => { db.close(); forget(); };
      db.onclose = forget;
      resolve(db);
    };
  }).catch((error) => {
    available = false;
    throw error;
  });
  return dbPromise;
}

const warn = (error) => console.warn('Копия данных на устройстве недоступна:', error);

function schedule(store, key, value) {
  if (!ownerUid || !available) return;
  pending.set(`${store}/${key}`, { store, key, value });
  flushTimer ||= window.setTimeout(flush, FLUSH_DELAY);
}

/** Записать накопленные изменения. */
async function flush() {
  window.clearTimeout(flushTimer);
  flushTimer = 0;
  if (!pending.size) return;
  const uid = ownerUid;
  const writes = [...pending.values()];
  pending.clear();

  try {
    const transaction = (await openDb()).transaction(STORES, 'readwrite');
    const owner = transaction.objectStore('account').get('owner');
    owner.onsuccess = () => {
      // Другая вкладка могла выйти из аккаунта: стёртое не возвращаем.
      if (owner.result?.uid !== uid) return;
      for (const { store, key, value } of writes) {
        if (value === null) transaction.objectStore(store).delete(key);
        else transaction.objectStore(store).put(value, key);
      }
    };
    await finished(transaction);
  } catch (error) {
    warn(error);
  }
}

// Вкладку могут закрыть раньше, чем сработает таймер.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flush();
});
window.addEventListener('pagehide', flush);

/**
 * Начать запись данных аккаунта. Данные другого аккаунта при этом стираются.
 * @param {{ uid: string, email?: string|null }} user
 */
export async function start(user) {
  if (!user?.uid || ownerUid === user.uid) return;
  ownerUid = user.uid;
  try {
    const transaction = (await openDb()).transaction(STORES, 'readwrite');
    const account = transaction.objectStore('account');
    const owner = account.get('owner');
    owner.onsuccess = () => {
      if (owner.result && owner.result.uid !== user.uid) {
        for (const name of STORES) transaction.objectStore(name).clear();
      }
      account.put({ uid: user.uid, email: user.email || '' }, 'owner');
    };
    await finished(transaction);
  } catch (error) {
    warn(error);
  }
}

/** Стереть копию (выход, удаление или блокировка аккаунта). */
export async function clear() {
  ownerUid = '';
  pending.clear();
  try {
    const transaction = (await openDb()).transaction(STORES, 'readwrite');
    for (const name of STORES) transaction.objectStore(name).clear();
    await finished(transaction);
  } catch (error) {
    warn(error);
  }
}

/** Всё хранилище: ключ -> значение. */
async function entries(store) {
  const [keys, values] = await Promise.all([result(store.getAllKeys()), result(store.getAll())]);
  return new Map(keys.map((key, index) => [key, values[index]]));
}

/**
 * Прочитать копию целиком, кроме сообщений: их берёт loadMessages() при открытии чата.
 * @returns {Promise<{ user: {uid: string, email: string}, account: Map, chats: Map, profiles: Map }|null>}
 *   null — на устройстве ничего не сохранено
 */
export async function load() {
  try {
    const transaction = (await openDb()).transaction(['account', 'chats', 'profiles'], 'readonly');
    const [account, chats, profiles] = await Promise.all(
      ['account', 'chats', 'profiles'].map((name) => entries(transaction.objectStore(name))),
    );
    const user = account.get('owner');
    // Без списка чатов копия неполная: вход прервался раньше, чем пришли данные.
    return user?.uid && account.has('chatIds') ? { user, account, chats, profiles } : null;
  } catch (error) {
    warn(error);
    return null;
  }
}

/** Последние сообщения диалога вместе с прочтением, голосами и комментариями (null — не сохранены). */
export async function loadMessages(chatId) {
  const waiting = pending.get(`messages/${chatId}`);
  if (waiting) return waiting.value;
  if (!available) return null;
  try {
    const store = (await openDb()).transaction('messages', 'readonly').objectStore('messages');
    return (await result(store.get(chatId))) || null;
  } catch (error) {
    warn(error);
    return null;
  }
}

/** Сохранить личные данные аккаунта: список чатов, папки, прочтения, настройки… */
export function saveAccount(key, value) {
  schedule('account', key, value);
}

export function saveChat(chatId, chat) {
  schedule('chats', chatId, chat);
}

export function saveProfile(uid, profile) {
  schedule('profiles', uid, profile);
}

/** Чат ушёл из списка: стираем его вместе с перепиской. */
export function removeChat(chatId) {
  schedule('chats', chatId, null);
  schedule('messages', chatId, null);
}

/**
 * Сохранить последние сообщения диалога.
 * @param {Array<object>} messages — вся лента по возрастанию времени
 * @param {{ peerReadTs?: number, pollVotes?: Map, comments?: Map }} extra — карты по id сообщения
 */
export function saveMessages(chatId, messages, { peerReadTs = 0, pollVotes = new Map(), comments = new Map() } = {}) {
  const last = messages.slice(-MESSAGES_LIMIT);
  const ofLast = (map) => new Map(last.filter(({ id }) => map.has(id)).map(({ id }) => [id, map.get(id)]));
  schedule('messages', chatId, { messages: last, peerReadTs, pollVotes: ofLast(pollVotes), comments: ofLast(comments) });
}
