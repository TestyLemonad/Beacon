// The only service worker of the app: background push and the offline cache (end of file).
// Replace the previous version immediately. Files are cached on the 'save-app' message, not
// during install: a slow network must not delay the activation that services/push.js waits for.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

/* Classic worker: compat SDK works without a bundler. No notification payload:
   only this handler displays background notifications (avoids duplicates). */
// Accept only the messenger's own root chat route, never arbitrary push URLs.
function notificationUrl(data) {
  try {
    const url = new URL(data?.url || `/?chat=${encodeURIComponent(data?.chatId || '')}`, self.location.origin);
    const id = url.searchParams.get('chat');
    if (url.origin !== self.location.origin || url.pathname !== '/' || url.username || url.password
        || !/^[A-Za-z0-9_-]{1,128}$/.test(id || '')) return null;
    return new URL(`/?chat=${encodeURIComponent(id)}`, self.location.origin).href;
  } catch { return null; }
}
const ownerCache = 'beacon-push-owner-v1';
self.addEventListener('message', event => {
  if (event.data?.type === 'push-user') event.waitUntil(
    caches.open(ownerCache).then(cache => cache.put('/__push_owner', new Response(event.data.uid || '')))
  );
  // Commands of services/app-worker.js. A failure only means "not available offline yet".
  const command = offlineCommands[event.data?.type];
  if (command) event.waitUntil(command(event.data).catch(error => console.warn('Офлайн-кэш:', error)));
});
// Register before Firebase imports so SDK doesn't replace our click handling.
self.addEventListener('notificationclick', event => {
  event.stopImmediatePropagation();
  event.notification.close();
  const url = notificationUrl(event.notification.data);
  if (!url) return;
  event.waitUntil((async () => {
    const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    const tab = windows.find(c => new URL(c.url).origin === self.location.origin);
    if (tab) {
      try {
        const navigated = await tab.navigate(url);
        if (navigated) { await navigated.focus(); return; }
      } catch { /* Tab closed during click: open a new one below. */ }
    }
    await clients.openWindow(url);
  })());
});
importScripts('https://www.gstatic.com/firebasejs/13.0.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/13.0.0/firebase-messaging-compat.js');
firebase.initializeApp({
  apiKey: 'AIzaSyBTp7gI9VnUOFDJihISaJzRP6HO6VO81_Y',
  authDomain: 'testy-beacon.firebaseapp.com', projectId: 'testy-beacon',
  databaseURL: 'https://testy-beacon-default-rtdb.firebaseio.com',
  storageBucket: 'testy-beacon.firebasestorage.app',
  measurementId: 'G-SEQL61H345',
  messagingSenderId: '652393614900', appId: '1:652393614900:web:3c3fbf10c5e71624364461',
});
firebase.messaging().onBackgroundMessage(async ({ data }) => {
  const url = notificationUrl(data);
  if (!url) return;
  const chatId = new URL(url).searchParams.get('chat');
  const owner = await (await caches.open(ownerCache)).match('/__push_owner');
  if (!owner || await owner.text() !== data.uid) return;
  await self.registration.showNotification(data.title || 'Beacon', {
    body: data.body || 'Новое сообщение', icon: '/icon.png',
    tag: `beacon-${chatId}`, silent: data.silent === 'true',
    data: { chatId, url },
  });
});

/* ---------- Offline cache ---------- */

// tools/version.mjs updates the version: every build gets its own cache of app files.
const STATIC_CACHE = 'beacon-static?v=26.12.21.01';
const STATIC_PREFIX = 'beacon-static';
const MEDIA_CACHE = 'beacon-media-v1';
const EMOJI_CACHE = 'beacon-emoji-v1';
const MEDIA_LIMIT = 150; // chat attachments; the oldest ones are removed first
const EMOJI_LIMIT = 400; // Twemoji pictures must not push photos out, so they are counted apart
// Attachment storages from media-config.js (a classic worker cannot import an ES module).
const MEDIA_HOSTS = ['testy-beacon.s3.cloud.ru', 'media.testylemonad.ru', 'media.beacon.testylemonad.ru'];
const EMOJI_HOST = 'emoji.beacon.testylemonad.ru';
const FIREBASE_SDK = 'https://www.gstatic.com/firebasejs/'; // the version is in the path, files never change
const STATIC_FILE = /\.(?:css|js|mjs|json|woff2|png|svg|ico)$/;
const PAGE = '/'; // one key for /, /?chat=…, /?u=… and /index.html
const NETWORK_TIMEOUT = 4000;
let networkSilentUntil = 0; // the network has missed the deadline: files of the page do not wait again

self.addEventListener('fetch', event => {
  const { request } = event;
  // 'no-store' callers need a live answer only: snow flags and public statistics.
  if (request.method !== 'GET' || request.cache === 'no-store') return;
  const url = new URL(request.url);
  if (url.origin === self.location.origin) {
    if (url.pathname.startsWith('/dashboard/')) return; // a separate page, online only
    if (request.mode === 'navigate') {
      if (url.pathname === '/' || url.pathname === '/index.html') event.respondWith(networkFirst(event, PAGE));
    } else if (STATIC_FILE.test(url.pathname)) event.respondWith(networkFirst(event, request));
  } else if (url.href.startsWith(FIREBASE_SDK)) event.respondWith(cacheFirst(event, STATIC_CACHE));
  else if (MEDIA_HOSTS.includes(url.hostname)) {
    // Players load audio and video in parts, and Safari and Firefox fail when a worker passes
    // such requests on. The browser does it itself; a saved file is opened by the page as blob:.
    if (['audio', 'video'].includes(request.destination) || request.headers.has('range')) return;
    event.respondWith(cacheFirst(event, MEDIA_CACHE, MEDIA_LIMIT));
  } else if (url.hostname === EMOJI_HOST) event.respondWith(cacheFirst(event, EMOJI_CACHE, EMOJI_LIMIT));
});

/** App files: a fresh answer updates the cache; without the network the saved copy is used. */
async function networkFirst(event, key) {
  const network = fetch(event.request).then(response => {
    networkSilentUntil = 0;
    // The page itself is saved by saveApp() only, together with all its files.
    if (response.ok && key !== PAGE) event.waitUntil(keep(STATIC_CACHE, key, response.clone()));
    return response;
  });
  event.waitUntil(network.catch(() => {}));
  try {
    const wait = key !== PAGE && Date.now() < networkSilentUntil ? 0 : NETWORK_TIMEOUT;
    const response = await Promise.race([network, new Promise(resolve => setTimeout(resolve, wait))]);
    // A redirect is an answer too: after a move of the site the saved copy must not hide it.
    if (response?.ok || response?.type === 'opaqueredirect') return response;
    if (!response) networkSilentUntil = Date.now() + 30000;
  } catch { /* No network: look for the saved copy below. */ }
  return (await savedFile(key)) || network;
}

async function cacheFirst(event, name, limit) {
  const { request } = event;
  const saved = await (await caches.open(name)).match(request.url, { ignoreVary: true });
  if (saved) return saved;
  const response = await fetch(request);
  // Attachments come from another origin without CORS: their responses are opaque.
  if (response.ok || response.type === 'opaque') event.waitUntil(keep(name, request.url, response.clone(), limit));
  return response;
}

const writes = new Map(); // files being written to a cache right now
/** Put a response into a cache and remove the oldest entries over the limit. */
async function keep(name, key, response, limit) {
  const cache = await caches.open(name);
  const removeOldest = async left => {
    const keys = await cache.keys(); // insertion order: the oldest first
    await Promise.all(keys.slice(0, Math.max(0, keys.length - left)).map(old => cache.delete(old)));
  };
  const write = cache.put(key, response);
  writes.set(key, write);
  try {
    await write;
    if (limit) await removeOldest(limit);
  } catch (error) {
    console.warn('Офлайн-кэш:', error);
    if (limit && error.name === 'QuotaExceededError') await removeOldest(limit / 3);
  } finally {
    writes.delete(key);
  }
}

/** Caches of app files, the newest build first. */
async function staticCaches() {
  return (await caches.keys()).filter(name => name.startsWith(STATIC_PREFIX)).reverse();
}

async function savedFile(key) {
  for (const name of await staticCaches()) {
    const saved = await (await caches.open(name)).match(key, { ignoreVary: true });
    if (saved) return saved;
  }
  return null;
}

let savingApp = null;
/**
 * Save the app for an offline start: the page and every file it links to. The page is
 * stored last, so a saved page always has all its files. Older builds are kept until then.
 */
async function saveApp() {
  const page = await fetch(PAGE, { cache: 'no-cache' });
  if (!page.ok) throw new Error(`HTTP ${page.status}`);
  const html = await page.clone().text();
  const cache = await caches.open(STATIC_CACHE);
  const saved = await cache.match(PAGE);
  if (!saved || await saved.text() !== html) {
    const links = [...html.matchAll(/\b(?:href|src)="([^"]+)"/g)].map(match => new URL(match[1], self.location.origin));
    const files = new Set(links.filter(({ origin, href, pathname }) => STATIC_FILE.test(pathname)
      && (origin === self.location.origin || href.startsWith(FIREBASE_SDK))).map(link => link.href));
    await Promise.all([...files].map(async file => {
      if (await cache.match(file, { ignoreVary: true })) return;
      const response = await fetch(file);
      if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
      await cache.put(file, response);
    }));
    await cache.put(PAGE, page);
  }
  for (const name of await staticCaches()) if (name !== STATIC_CACHE) await caches.delete(name);
}

const offlineCommands = {
  'save-app': () => (savingApp ||= saveApp().finally(() => { savingApp = null; })),
  /**
   * Audio or video the user has started to play: load the whole file for offline use. The page
   * must be able to read it, so the storage has to allow CORS. 'reload' skips the answer the
   * player has left in the HTTP cache: it was requested without CORS.
   */
  'save-media': async ({ url }) => {
    if (!MEDIA_HOSTS.includes(new URL(url).hostname)) return;
    if (await (await caches.open(MEDIA_CACHE)).match(url, { ignoreVary: true })) return;
    const response = await fetch(url, { mode: 'cors', credentials: 'omit', cache: 'reload' });
    if (response.ok) await keep(MEDIA_CACHE, url, response, MEDIA_LIMIT);
  },
  /** A broken file (the error page of an opaque response) or, without url, all attachments at sign-out. */
  'drop-media': async ({ url }) => {
    if (!url) return caches.delete(MEDIA_CACHE);
    await writes.get(url)?.catch(() => {}); // the page may notice the error before the file is written
    return (await caches.open(MEDIA_CACHE)).delete(url, { ignoreVary: true });
  },
};
