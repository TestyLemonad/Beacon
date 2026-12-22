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

// Offline cache of the same worker: app files, attachments and what it must never touch.
const workerSource = await readFile('firebase-messaging-sw.js', 'utf8');
const site = 'https://beacon.testylemonad.ru';
const s3 = 'https://testy-beacon.s3.cloud.ru/chats/a';
const stores = new Map();
const keyOf = key => new URL(key.url || key, site).href;
const fakeCaches = {
  open: async name => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name);
    return {
      match: async key => store.get(keyOf(key))?.clone(),
      put: async (key, response) => {
        if (keyOf(key).endsWith('slow.png')) await new Promise(resolve => setTimeout(resolve, 15));
        store.delete(keyOf(key));
        store.set(keyOf(key), response);
      },
      delete: async key => store.delete(keyOf(key)),
      keys: async () => [...store.keys()].map(url => ({ url })),
    };
  },
  keys: async () => [...stores.keys()],
  delete: async name => stores.delete(name),
};
const network = new Map(); // address -> body, status code or 'silent'
const requested = [];
const listeners = {};
const timers = [];
vm.runInNewContext(workerSource, {
  URL, Response, importScripts() {}, console: { warn() {} }, caches: fakeCaches,
  setTimeout: (fn, ms) => { timers.push(ms); return setTimeout(fn, ms ? 20 : 0); },
  firebase: { initializeApp() {}, messaging: () => ({ onBackgroundMessage() {} }) },
  self: { location: { origin: site }, addEventListener(type, fn) { listeners[type] = fn; } },
  fetch: async target => {
    const url = keyOf(target).replace(/\/(?:index\.html)?(?:\?.*)?$/, '/'); // the server ignores the query of the page
    requested.push(url);
    const answer = network.get(url);
    if (answer === 'silent') return new Promise(() => {});
    if (answer === undefined) throw new TypeError('Failed to fetch');
    return typeof answer === 'number' ? new Response('error', { status: answer }) : new Response(answer);
  },
});
/** Send a request through the worker; null means it was left to the browser. */
async function request(url, { mode = 'cors', method = 'GET', cache = 'default', destination = '', range } = {}) {
  let answer = null;
  const extended = [];
  listeners.fetch({
    request: { url: keyOf(url), mode, method, cache, destination, headers: new Headers(range ? { range } : {}) },
    respondWith(promise) { answer = promise; }, waitUntil(promise) { extended.push(promise); },
  });
  if (!answer) return null;
  const response = await answer.catch(() => 'failed');
  if (response !== 'failed') await Promise.race([Promise.all(extended), new Promise(resolve => setTimeout(resolve, 30))]);
  return response;
}
async function command(data) {
  const extended = [];
  listeners.message({ data, waitUntil(promise) { extended.push(promise); } });
  await Promise.all(extended);
}
const staticCache = workerSource.match(/const STATIC_CACHE = '([^']+)'/)[1];
const page = '<link href="styles.css?v=2"><script src="app.js?v=2"></script><link href="https://www.gstatic.com/firebasejs/1/a.js"><a href="https://other.example/x.js">';

// Files: a fresh answer first, the saved copy when the network fails or keeps silent.
network.set(`${site}/app.js?v=2`, 'new');
assert.equal(await (await request('/app.js?v=2')).text(), 'new');
network.set(`${site}/app.js?v=2`, 'newer');
assert.equal(await (await request('/app.js?v=2')).text(), 'newer', 'online always gets the fresh file');
for (const state of [undefined, 503, 'silent']) {
  network.set(`${site}/app.js?v=2`, state);
  assert.equal(await (await request('/app.js?v=2')).text(), 'newer', `saved copy when the network gives ${state}`);
}
await request('/app.js?v=2');
assert.equal(timers.at(-1), 0, 'the next file does not wait for a network that has just been silent');
await request('/', { mode: 'navigate' });
assert.equal(timers.at(-1), 4000, 'the page always gives the network a chance');

// The app: the page appears in the cache only together with all its files.
stores.set('beacon-static?v=1', new Map([[`${site}/`, new Response('old page')]]));
stores.set('beacon-push-owner-v1', new Map());
network.set(`${site}/`, page);
network.set(`${site}/styles.css?v=2`, 'css');
await command({ type: 'save-app' });
assert.ok(!stores.get(staticCache).has(`${site}/`), 'an incomplete build is not saved');
assert.equal(await (await request('/?chat=abc', { mode: 'navigate' })).text(), page, 'online page comes from the network');
network.delete(`${site}/`);
assert.equal(await (await request('/?chat=abc', { mode: 'navigate' })).text(), 'old page', 'offline start uses the last complete build');
network.set(`${site}/`, page);
network.set('https://www.gstatic.com/firebasejs/1/a.js', 'sdk');
await command({ type: 'save-app' });
assert.ok(!stores.has('beacon-static?v=1'), 'the previous build is removed');
assert.ok(stores.has('beacon-push-owner-v1'), 'cleanup keeps the push owner');
network.clear();
for (const address of ['/', '/index.html', '/?u=@name']) {
  assert.equal(await (await request(address, { mode: 'navigate' })).text(), page, `${address} opens offline`);
}
assert.equal(await (await request('https://www.gstatic.com/firebasejs/1/a.js')).text(), 'sdk');
assert.equal(await request('/not-saved.js'), 'failed', 'a missing file is an error, not an empty answer');

// Attachments: from the cache first, at most 150, the oldest are removed.
for (let i = 0; i < 160; i += 1) {
  network.set(`${s3}/${i}.png`, `photo ${i}`);
  await request(`${s3}/${i}.png`, { mode: 'no-cors' });
}
const media = stores.get('beacon-media-v1');
assert.equal(media.size, 150);
assert.ok(!media.has(`${s3}/9.png`) && media.has(`${s3}/10.png`) && media.has(`${s3}/159.png`));
requested.length = 0;
assert.equal(await (await request(`${s3}/159.png`, { mode: 'no-cors' })).text(), 'photo 159');
assert.equal(requested.length, 0, 'a saved photo is not requested again');
network.set(`${s3}/broken.png`, 503);
await request(`${s3}/broken.png`);
assert.ok(!media.has(`${s3}/broken.png`), 'an error is not saved instead of a photo');
network.set(`${s3}/slow.png`, 'error page of an opaque response');
const loading = request(`${s3}/slow.png`, { mode: 'no-cors' });
await new Promise(resolve => setTimeout(resolve, 5));
await command({ type: 'drop-media', url: `${s3}/slow.png` });
await loading;
assert.ok(!media.has(`${s3}/slow.png`), 'a broken file is removed even if it was still being saved');
network.set(`${s3}/voice.ogg`, '0123456789');
await command({ type: 'save-media', url: `${s3}/voice.ogg` });
await command({ type: 'save-media', url: 'https://other.example/file.ogg' });
assert.ok(media.size <= 150 && media.has(`${s3}/voice.ogg`) && !media.has('https://other.example/file.ogg'));
assert.equal(requested.at(-1), `${s3}/voice.ogg`);
network.set(`${s3}/forbidden.ogg`, 403);
await command({ type: 'save-media', url: `${s3}/forbidden.ogg` });
assert.ok(!media.has(`${s3}/forbidden.ogg`));
await command({ type: 'drop-media', url: `${s3}/voice.ogg` });
assert.ok(!media.has(`${s3}/voice.ogg`));
await command({ type: 'drop-media' });
assert.ok(!stores.has('beacon-media-v1') && stores.has('beacon-push-owner-v1') && stores.has(staticCache), 'sign-out removes attachments only');

// Everything else goes to the browser as before.
for (const [url, options] of [
  ['/.snow', {}], ['/snow.js', { cache: 'no-store' }], ['/app.js', { method: 'POST' }],
  ['/dashboard/', { mode: 'navigate' }], ['/dashboard/public-stats.json', {}],
  [`${s3}/upload.png`, { method: 'PUT' }], [apiConfig.apiUrl('/api/notify'), {}],
  [`${s3}/voice.ogg`, { mode: 'no-cors', range: 'bytes=0-' }], [`${s3}/clip.mp4`, { mode: 'no-cors', destination: 'video' }],
  ['https://testy-beacon-default-rtdb.firebaseio.com/.lp', {}], ['https://securetoken.googleapis.com/v1/token', {}],
]) assert.equal(await request(url, options), null, `${options.method || 'GET'} ${url} is not intercepted`);
console.log('PASS: offline cache: network first, complete builds only, media limit, untouched requests and players');

// The worker cannot import modules, so its addresses are checked against the app.
const mediaConfig = await readFile('media-config.js', 'utf8');
const mediaHosts = workerSource.match(/const MEDIA_HOSTS = \[([^\]]+)\]/)[1];
for (const [, host] of mediaConfig.matchAll(/^\s+\w+: 'https:\/\/([^'/]+)/gm)) assert.ok(mediaHosts.includes(`'${host}'`), `worker must cache ${host}`);
const mediaCache = workerSource.match(/const MEDIA_CACHE = '([^']+)'/)[1];
assert.ok((await readFile('services/app-worker.js', 'utf8')).includes(`'${mediaCache}'`) && html.includes(`caches.delete('${mediaCache}')`));
assert.ok((await readFile('emoji.js', 'utf8')).includes(workerSource.match(/const EMOJI_HOST = '([^']+)'/)[1]));

// The page is the list of files to save: a module missing from it would not open offline.
const linked = new Set([...html.matchAll(/(?:href|src)="([^"?]+)/g)].map(match => match[1]));
const modules = new Set();
async function collect(file) {
  if (modules.has(file)) return;
  modules.add(file);
  for (const [, spec] of (await readFile(file, 'utf8')).matchAll(/^(?:import|export)\b[^'"]*?from\s*['"](\.{1,2}\/[^'"?]+)/gm)) {
    await collect(new URL(spec, `file:///${file}`).pathname.slice(1));
  }
}
await collect('app.js');
assert.ok(modules.size > 40);
assert.deepEqual([...modules].filter(file => !linked.has(file)), [], 'add these modules to modulepreload in index.html');
const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
assert.ok(html.includes('<link rel="manifest" href="/manifest.json" />'), 'the manifest address must stay the same in every build');
for (const { src, sizes } of manifest.icons) {
  const icon = await readFile(src.slice(1));
  assert.equal(`${icon.readUInt32BE(16)}x${icon.readUInt32BE(20)}`, sizes, src);
}
console.log('PASS: worker addresses, offline list of modules, manifest and icons');
