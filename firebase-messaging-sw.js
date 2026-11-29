/* Classic worker: compat SDK works without a bundler. No notification payload:
   only this handler displays background notifications (avoids duplicates). */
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
  const id = event.notification.data?.chatId;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id || '')) return;
  const url = new URL(`/?chat=${encodeURIComponent(id)}`, self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    const tab = windows.find(c => new URL(c.url).origin === self.location.origin);
    if (tab) { await tab.navigate(url); await tab.focus(); }
    else await clients.openWindow(url);
  })());
});
importScripts('https://www.gstatic.com/firebasejs/13.0.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/13.0.0/firebase-messaging-compat.js');
firebase.initializeApp({
  apiKey: 'AIzaSyBTp7gI9VnUOFDJihISaJzRP6HO6VO81_Y',
  authDomain: 'testy-beacon.firebaseapp.com', projectId: 'testy-beacon',
  messagingSenderId: '652393614900', appId: '1:652393614900:web:3c3fbf10c5e71624364461',
});
firebase.messaging().onBackgroundMessage(async ({ data }) => {
  if (!data?.chatId) return;
  const owner = await (await caches.open(ownerCache)).match('/__push_owner');
  if (!owner || await owner.text() !== data.uid) return;
  await self.registration.showNotification(data.title || 'Beacon', {
    body: data.body || 'Новое сообщение', icon: '/icon.png',
    tag: `beacon-${data.chatId}`, silent: data.silent === 'true',
    data: { chatId: data.chatId },
  });
});
