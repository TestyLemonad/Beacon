/**
 * Beacon — Service Worker со стороны страницы.
 *
 * Воркер один на всё приложение (firebase-messaging-sw.js): он показывает
 * фоновые push-уведомления и держит офлайн-кэш файлов. services/push.js
 * регистрирует его только тем, кто разрешил уведомления, а кэш нужен всем,
 * поэтому здесь регистрация повторяется при каждом запуске с теми же
 * параметрами: браузер вернёт уже существующую.
 */

/** Аудио и видео больше этого размера целиком не докачиваем. */
const MEDIA_FILE_LIMIT = 20 * 1024 * 1024;

/** Кэш вложений: имя совпадает с MEDIA_CACHE в firebase-messaging-sw.js. */
const MEDIA_CACHE = 'beacon-media-v1';

/** Сохранённые аудио и видео, уже открытые из кэша: адрес файла -> ссылка blob:. */
const openedMedia = new Map();

/** Передать команду воркеру; без него кэша нет, и делать нечего. */
function send(message) {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.ready
    .then((registration) => registration.active?.postMessage(message))
    .catch((error) => console.warn('Service Worker недоступен:', error));
}

/** Зарегистрировать воркер и сохранить текущую сборку для запуска без сети. */
export async function startAppWorker() {
  if (!('serviceWorker' in navigator)) return;
  const saveApp = () => send({ type: 'save-app' });
  // Новая версия воркера берёт страницу себе сразу и собирает кэш заново.
  navigator.serviceWorker.addEventListener('controllerchange', saveApp);
  try {
    await navigator.serviceWorker.register('/firebase-messaging-sw.js', { scope: '/', updateViaCache: 'none' });
    saveApp();
  } catch (error) {
    console.warn('Приложение не сможет открыться без сети:', error);
  }
}

/**
 * Адрес аудио или видео для плеера: сохранённая копия, а без неё — исходный адрес.
 * Воркер запросы плееров не обслуживает (см. обработчик fetch в firebase-messaging-sw.js),
 * поэтому копию открываем сами: ссылка blob: умеет и перемотку.
 */
export async function playableUrl(url) {
  if (openedMedia.has(url)) return openedMedia.get(url);
  try {
    const saved = await caches.match(url, { cacheName: MEDIA_CACHE, ignoreVary: true });
    const file = await saved?.blob();
    if (!file?.size) return url;
    openedMedia.set(url, URL.createObjectURL(file));
    return openedMedia.get(url);
  } catch {
    return url; // Cache API недоступен — играем из сети
  }
}

/** Докачать файл, который пользователь включил: плеер запрашивает его частями, а в кэш нужен целый. */
export function keepMediaOffline(url, size) {
  if (!url || Number(size) > MEDIA_FILE_LIMIT || navigator.connection?.saveData) return;
  send({ type: 'save-media', url });
}

/** Убрать из кэша файл, который не открылся: иначе вместо него навсегда осталась бы страница ошибки. */
export function forgetMedia(url) {
  if (!url) return;
  openedMedia.delete(url);
  send({ type: 'drop-media', url });
}

/** Стереть все сохранённые вложения (выход из аккаунта). */
export function clearMedia() {
  for (const link of openedMedia.values()) URL.revokeObjectURL(link);
  openedMedia.clear();
  send({ type: 'drop-media' });
}
