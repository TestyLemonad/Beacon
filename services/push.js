import { app, auth, db } from '../firebase-config.js?v=26.12.08.01';
import { onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/13.0.0/firebase-auth.js';
import { ref, set, remove, update } from 'https://www.gstatic.com/firebasejs/13.0.0/firebase-database.js';
import { vapidKey, apiUrl } from '../push-config.js?v=26.12.08.01';

let sdkPromise;
let registration;
let device;
let stopForeground;
let queue = Promise.resolve();
export const pushReady = () => Boolean(device);
const sdk = () => sdkPromise ||= import('https://www.gstatic.com/firebasejs/13.0.0/firebase-messaging.js');
const serialize = (fn) => (queue = queue.catch(() => {}).then(fn));

async function worker() {
  // Firebase's implicit registration used a different scope. Retire only that
  // known FCM registration; never unregister unrelated application workers.
  for (const old of await navigator.serviceWorker.getRegistrations()) {
    const scope = new URL(old.scope);
    const scripts = [old.active, old.waiting, old.installing].filter(Boolean);
    if (scope.origin === location.origin && scope.pathname.replace(/\/$/, '') === '/firebase-cloud-messaging-push-scope'
        && scripts.every(w => new URL(w.scriptURL).pathname === '/firebase-messaging-sw.js')) {
      await old.unregister();
    }
  }
  registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js', {
    scope: '/', updateViaCache: 'none',
  });
  await registration.update();
  const next = registration.installing || registration.waiting;
  if (next && next.state !== 'activated') {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('Обновление Web Push не завершилось. Повторите подключение.')), 15000);
      function finish(error) {
        clearTimeout(timer);
        next.removeEventListener('statechange', changed);
        error ? reject(error) : resolve();
      }
      function changed() {
        if (next.state === 'activated') finish();
        else if (next.state === 'redundant') finish(new Error('Не удалось активировать Web Push'));
      }
      next.addEventListener('statechange', changed);
      changed();
    });
  }
  if (!registration.active) throw new Error('Web Push ещё не активирован');
  return registration;
}

export function syncPush(enabled = true) {
  return serialize(async () => {
    if (!enabled) { await clearDevice(); return; }
    const user = auth.currentUser;
    if (!user || !vapidKey || !('Notification' in window) || Notification.permission !== 'granted') return;
    const m = await sdk();
    if (!await m.isSupported()) throw new Error('Web Push не поддерживается этим браузером');
    const reg = await worker();
    const token = await m.getToken(m.getMessaging(app), { vapidKey, serviceWorkerRegistration: reg });
    if (auth.currentUser !== user) return;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const key = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    const path = `fcmTokens/${user.uid}/${key}`;
    await set(ref(db, path), { token, platform: navigator.platform || 'web', updatedAt: Math.floor(Date.now() / 1000), focused: false, chatId: '' });
    // Retire this browser's previous token after rotation (not other devices).
    try {
      const storageKey = `beacon.pushTokenKey.${user.uid}`;
      const previous = localStorage.getItem(storageKey);
      if (previous && previous !== key && /^[a-f0-9]{64}$/.test(previous)) {
        await remove(ref(db, `fcmTokens/${user.uid}/${previous}`));
      }
      localStorage.setItem(storageKey, key);
    } catch (error) { console.warn('Не удалось очистить прежний push-токен:', error.message); }
    device = { uid: user.uid, path };
    reg.active?.postMessage({ type: 'push-user', uid: user.uid });
    // Foreground notifications are already rendered by ui/notifications.js (RTDB).
    stopForeground ||= m.onMessage(m.getMessaging(app), () => {});
  });
}
async function clearDevice() {
  if (device && auth.currentUser?.uid === device.uid) await remove(ref(db, device.path));
  device = null;
  if ('serviceWorker' in navigator) {
    const reg = await navigator.serviceWorker.getRegistration('/');
    reg?.active?.postMessage({ type: 'push-user', uid: '' });
  }
  if (sdkPromise) { const m = await sdk(); if (await m.isSupported()) await m.deleteToken(m.getMessaging(app)); }
}
export const disablePush = () => serialize(clearDevice);
export async function updatePushFocus(chatId) {
  if (!device || auth.currentUser?.uid !== device.uid) return;
  await update(ref(db, device.path), { chatId: chatId || '', focused: document.visibilityState === 'visible' && document.hasFocus(), updatedAt: Math.floor(Date.now() / 1000) });
}
// Called only after the message has been persisted; never delays message sending.
export async function notifyMessage(chatId, messageId) {
  const user = auth.currentUser;
  if (!user) return;
  const idToken = await user.getIdToken();
  if (typeof idToken !== 'string' || !idToken.trim()) {
    throw new Error('Firebase не вернул ID token');
  }
  const response = await fetch(apiUrl('/api/notify'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ chatId, messageId }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Push API: HTTP ${response.status}`);
  const result = await response.json();
  if (result.failed) console.warn('Часть push-уведомлений не доставлена:', result.failed);
}

// Also silence the worker on sign-out propagated from another tab/revoked session.
onAuthStateChanged(auth, user => {
  if (!user) {
    device = null;
    if ('serviceWorker' in navigator) navigator.serviceWorker.getRegistration('/')
      .then(reg => reg?.active?.postMessage({ type: 'push-user', uid: '' })).catch(() => {});
  }
});
