// Replace the previous version immediately; this worker does not cache app assets.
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
