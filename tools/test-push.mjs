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
