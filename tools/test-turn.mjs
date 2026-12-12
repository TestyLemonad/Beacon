#!/usr/bin/env node
// Тестируем сервис без сети и реальной базы.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = (await readFile(new URL('../services/calls.js', import.meta.url), 'utf8'))
  .replace(/import\s*\{[\s\S]*?\}\s*from\s*'[^']+';\s*/, '')
  .replace(/^import .*;\s*$/gm, '')
  .replace(/^export /gm, '');
let stored = {};
let failRead = false;
const context = vm.createContext({
  db: {}, ref: (_, path) => path,
  get: async () => { if (failRead) throw Error('offline'); return { val: () => stored }; },
  set: async (_, value) => { stored = value; },
  console: { warn() {} },
});
vm.runInContext(source + '\nglobalThis.api = {validateTurnServers, saveTurnServers, getTurnServers, loadIceServers};', context);
const { validateTurnServers, saveTurnServers, getTurnServers, loadIceServers } = context.api;
const servers = [
  { urls: ['turn:a.example:3478?transport=udp', 'turn:a.example:3478?transport=tcp'], username: 'a', credential: 'one' },
  { urls: ['turns:b.example:5349'], username: 'b', credential: 'two' },
];
await saveTurnServers(servers);
assert.equal((await getTurnServers()).length, 2);
assert.equal((await loadIceServers()).length, 5);
assert.deepEqual([...stored.server_0.urls], servers[0].urls);
assert.equal((await loadIceServers())[3].urls.length, 2);
stored.server_2 = { urls: 'https://invalid', username: 'x', credential: 'x' };
assert.equal((await loadIceServers()).length, 5);
assert.throws(() => validateTurnServers([{ ...servers[0], urls: ['http://invalid'] }]));
assert.throws(() => validateTurnServers([{ ...servers[0], urls: ['turn:'] }]));
assert.throws(() => validateTurnServers([{ ...servers[0], urls: [] }]));
assert.throws(() => validateTurnServers([{ ...servers[0], credential: '' }]));
assert.throws(() => validateTurnServers(Array(21).fill(servers[0])));
// Старые записи, порядок после 9 и миграция при сохранении.
stored = { server_10: { ...servers[1], urls: 'turn:legacy.example:3478' }, server_2: servers[0] };
const legacy = await getTurnServers();
assert.equal(legacy[0].username, 'a');
assert.deepEqual([...legacy[1].urls], ['turn:legacy.example:3478']);
await saveTurnServers(legacy);
assert.ok(Array.isArray(stored.server_1.urls));
await saveTurnServers([]);
assert.equal((await getTurnServers()).length, 0);
failRead = true;
assert.equal((await loadIceServers()).length, 3);
console.log('TURN service tests passed');
