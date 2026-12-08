// Offline worker contract tests; no live Firebase data is touched.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const handlers = {};
const notifications = [];
let background;
let owner = '';
let opened;
const context = {
  URL, Response, importScripts() {},
  firebase: { initializeApp() {}, messaging: () => ({ onBackgroundMessage(fn) { background = fn; } }) },
  caches: { open: async () => ({ put: async (_, response) => { owner = await response.text(); }, match: async () => new Response(owner) }) },
  clients: { matchAll: async () => [], openWindow: async url => { opened = url; } },
  self: { location: { origin: 'https://beacon.testylemonad.ru' }, addEventListener(type, fn) { handlers[type] = fn; }, registration: { showNotification: async (...args) => notifications.push(args) } },
};
vm.runInNewContext(await readFile('firebase-messaging-sw.js', 'utf8'), context);
const payload = { data: { uid: 'alice', chatId: '-chat123', body: 'Привет', silent: 'true' } };
await background(payload);
assert.equal(notifications.length, 0, 'unregistered worker must not display');
let pending;
handlers.message({ data: { type: 'push-user', uid: 'alice' }, waitUntil(p) { pending = p; } });
await pending;
await background(payload);
assert.equal(notifications.length, 1);
assert.equal(notifications[0][1].silent, true);
await background({ data: { ...payload.data, uid: 'bob' } });
assert.equal(notifications.length, 1, 'other account must not display');
handlers.notificationclick({ stopImmediatePropagation() {}, notification: { close() {}, data: { chatId: '-chat123' } }, waitUntil(p) { pending = p; } });
await pending;
assert.equal(opened, 'https://beacon.testylemonad.ru/?chat=-chat123');
opened = null;
handlers.notificationclick({ stopImmediatePropagation() {}, notification: { close() {}, data: { chatId: 'https://evil.example/' } }, waitUntil(p) { pending = p; } });
assert.equal(opened, null, 'external navigation must be rejected');
handlers.message({ data: { type: 'push-user', uid: '' }, waitUntil(p) { pending = p; } });
await pending;
await background(payload);
assert.equal(notifications.length, 1, 'logout must silence the worker');
JSON.parse(await readFile('RTDB-rules.json', 'utf8'));
JSON.parse(await readFile('structure-template.json', 'utf8'));
console.log('PASS: worker ownership, logout, display, click, URL validation; JSON parsing');

// Notification URL payload and existing-window navigation.
owner = 'alice';
await background({ data: { ...payload.data, title: 'Beacon test', url: '/?chat=from-url' } });
const latest = notifications.at(-1);
assert.equal(latest[0], 'Beacon test');
assert.equal(latest[1].icon, '/icon.png');
assert.equal(latest[1].body, 'Привет');
assert.equal(latest[1].data.url, 'https://beacon.testylemonad.ru/?chat=from-url');
const count = notifications.length;
for (const url of ['https://evil.example/?chat=abc', '//evil.example/?chat=abc', 'javascript:alert(1)', '/admin?chat=abc', '/?chat=../bad']) {
  await background({ data: { ...payload.data, url } });
}
assert.equal(notifications.length, count, 'unsafe push URLs must not display');
let navigated;
let focused = false;
context.clients.matchAll = async () => [
  { url: 'https://other.example/' },
  { url: 'https://beacon.testylemonad.ru/', navigate: async url => {
    navigated = url;
    return { focus: async () => { focused = true; } };
  } },
];
opened = null;
handlers.notificationclick({ stopImmediatePropagation() {}, notification: { close() {}, data: latest[1].data }, waitUntil(p) { pending = p; } });
await pending;
assert.equal(navigated, latest[1].data.url);
assert.equal(focused, true);
assert.equal(opened, null, 'existing window is reused');
context.clients.matchAll = async () => [{ url: 'https://beacon.testylemonad.ru/', navigate: async () => null }];
handlers.notificationclick({ stopImmediatePropagation() {}, notification: { close() {}, data: latest[1].data }, waitUntil(p) { pending = p; } });
await pending;
assert.equal(opened, latest[1].data.url, 'closed tab falls back to a new window');
// Keep the classic-worker Firebase configuration in sync with the ESM app.
const configSource = await readFile('firebase-config.js', 'utf8');
const appConfig = vm.runInNewContext('(' + configSource.match(/export const firebaseConfig = (\{[\s\S]*?\n\});/)[1] + ')');
let workerConfig;
context.firebase.initializeApp = config => { workerConfig = config; };
vm.runInNewContext(await readFile('firebase-messaging-sw.js', 'utf8'), { ...context });
assert.equal(JSON.stringify(workerConfig, Object.keys(workerConfig).sort()), JSON.stringify(appConfig, Object.keys(appConfig).sort()));
console.log('PASS: data.url, same-origin validation, tab reuse/fallback, Firebase config parity');

// The new worker must not remain waiting behind an old open tab.
let skipped = false;
let claimed = false;
context.self.skipWaiting = async () => { skipped = true; };
context.self.clients = { claim: async () => { claimed = true; } };
handlers.install({ waitUntil(p) { pending = p; } });
await pending;
handlers.activate({ waitUntil(p) { pending = p; } });
await pending;
assert.equal(skipped, true);
assert.equal(claimed, true);
const html = await readFile('index.html', 'utf8');
assert.ok(!html.includes('Уведомления приходят, пока вкладка Beacon открыта.'));
const pushSource = await readFile('services/push.js', 'utf8');
assert.ok(pushSource.includes("updateViaCache: 'none'"));
assert.ok(pushSource.includes('serviceWorkerRegistration: reg'));
console.log('PASS: worker activation and notification copy regression');

// CloudPub API paths must not contain a double slash if the configured base has a trailing slash.
const apiConfigSource = await readFile('push-config.js', 'utf8');
const apiConfig = await import(`data:text/javascript;base64,${Buffer.from(apiConfigSource).toString('base64')}`);
// apiUrl() strips the trailing slash of the base and the leading slashes of the path.
const apiBase = apiConfig.apiBaseUrl.replace(/\/+$/, '');
assert.equal(apiConfig.apiUrl('/api/media-policy'), `${apiBase}/api/media-policy`);
assert.equal(apiConfig.apiUrl('///api/presign-upload'), `${apiBase}/api/presign-upload`);
assert.ok(!apiConfig.apiUrl('/api/notify').includes('//api/'));
assert.ok(!apiConfig.apiBaseUrl.includes('tuna.free'));
assert.ok(!apiConfig.apiBaseUrl.includes('noble-salmon-9304'));
console.log('PASS: CloudPub API URL normalization prevents //api paths');

// Frontend API calls use standard CORS requests: Bearer auth and JSON.
const mediaSource = await readFile('services/media.js', 'utf8');
assert.ok(mediaSource.includes('const token = await user.getIdToken()'));
assert.ok(mediaSource.includes("if (typeof token !== 'string' || !token.trim())"));
assert.ok(mediaSource.includes("if (typeof idToken !== 'string' || !idToken.trim())"));
assert.ok(mediaSource.includes('Authorization: `Bearer ${token}`'));
assert.ok(mediaSource.includes('Authorization: `Bearer ${idToken}`'));
assert.ok(mediaSource.includes("'Content-Type': 'application/json'"));
assert.ok(!mediaSource.includes('encodeURIComponent(token)'));
assert.ok(!mediaSource.includes('token: idToken'));
assert.ok(!mediaSource.includes('text/plain'));
assert.ok(!mediaSource.includes('tuna-skip-browser-warning'));
assert.ok(pushSource.includes('Authorization: `Bearer ${idToken}`'));
assert.ok(pushSource.includes("'Content-Type': 'application/json'"));
assert.ok(!pushSource.includes('text/plain'));
assert.ok(!pushSource.includes('token: await user.getIdToken()'));
assert.ok(!pushSource.includes('tuna-skip-browser-warning'));
console.log('PASS: CloudPub API calls use Bearer authorization and application/json');

// The Rust API must not retain the old Tuna compatibility hooks.
const backendSource = await readFile('backend/src/main.rs', 'utf8');
assert.ok(!backendSource.includes('tuna-skip-browser-warning'));
assert.ok(!backendSource.includes('TUNA_'));
assert.ok(!backendSource.includes('TokenQuery'));
assert.ok(backendSource.includes('Method::OPTIONS'));
assert.ok(backendSource.includes('header::AUTHORIZATION'));
assert.ok(backendSource.includes('header::CONTENT_TYPE'));
assert.ok(backendSource.includes('http://localhost:8000'));
console.log('PASS: backend CORS is standard and Tuna compatibility hooks are gone');

// Username sign-in: the email is resolved by the API and is not readable in the database.
const authSource = await readFile('services/auth.js', 'utf8');
assert.ok(authSource.includes('apiUrl(`/api/login-email?username=${encodeURIComponent(username)}`)'));
assert.ok(backendSource.includes('.route("/api/login-email", get(login_email))'));
assert.ok(backendSource.includes('header::CACHE_CONTROL'));
assert.ok(backendSource.includes('valid_username'));
const rulesRaw = await readFile('RTDB-rules.json', 'utf8');
assert.ok(!rulesRaw.includes('numChildren'), 'RTDB rules language has no numChildren()');
const databaseRules = JSON.parse(rulesRaw).rules;
assert.ok(!JSON.stringify(databaseRules.login_index).includes('email'), 'login_index must not store email');
assert.ok(!JSON.stringify(databaseRules.usernames).includes('email'), 'usernames must not store email');
assert.ok(JSON.stringify(databaseRules.user_emails).includes('auth.token.email'));
assert.equal(databaseRules.users.$uid.email['.validate'], '!newData.exists()');
const template = JSON.parse(await readFile('structure-template.json', 'utf8'));
assert.ok(!JSON.stringify(template.login_index).includes('email'), 'template login_index must not store email');
assert.ok(!JSON.stringify(template.users).includes('"email"'), 'template users must not store email');
console.log('PASS: username sign-in goes through /api/login-email; email is not in public indexes');

// App limits live in /app_config and are enforced by the rules and the client, without upper caps on root changes.
for (const field of ['maxMessageLength', 'maxCommentLength', 'messageCooldownMs', 'commentCooldownMs', 'maxChatsPerUser', 'maxMarkdownImages', 'maxReactionsPerMessage', 'maxPollOptions', 'antiSpamEnabled']) {
  assert.ok(JSON.stringify(databaseRules.app_config).includes(field), `app_config rules must cover ${field}`);
  assert.ok(JSON.stringify(template.app_config).includes(field), `app_config template must cover ${field}`);
  if (field !== 'antiSpamEnabled') {
    assert.ok(!databaseRules.app_config[field]['.validate'].includes('<='), `${field} rule must not have an upper bound`);
  }
}
for (const match of html.matchAll(/<input[^>]+id="prefs-limit-[^"]+"[^>]*>/g)) {
  assert.ok(!/\bmax=/.test(match[0]), `limit input must not have max attribute: ${match[0]}`);
}
const chatSource = await readFile('services/chat.js', 'utf8');
assert.ok(chatSource.includes('export const APP_CONFIG_DEFAULTS'));
assert.ok(chatSource.includes('export const APP_CONFIG_MIN'));
assert.ok(!chatSource.includes('APP_CONFIG_LIMITS'));
assert.ok(chatSource.includes('export function getAppConfig()'));
assert.ok(chatSource.includes('export async function saveAppConfig'));
assert.ok(JSON.stringify(databaseRules.rate_limits).includes('lastMessageAt'));
assert.ok(JSON.stringify(databaseRules.rate_limits).includes('createdChatsCount'));
console.log('PASS: app_config and rate_limits are present in rules, template and client without upper caps');
