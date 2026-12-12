#!/usr/bin/env node
// Requires jsdom installed externally: JSDOM_MODULE=/path/to/jsdom/lib/api.js node tools/test-turn-ui.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { JSDOM } = require(process.env.JSDOM_MODULE || 'jsdom');
const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const document = new JSDOM(html).window.document;
const source = await readFile(new URL('../ui/prefs.js', import.meta.url), 'utf8');
const editor = source.slice(source.indexOf('/* Редактор TURN:'), source.indexOf('/** Навесить обработчики интерфейса этого модуля. */'));
let saved;
let failLoad = false;
let errors = [];
const server = { urls: ['turn:a.example:3478', 'turn:a.example:3478?transport=tcp'], username: 'alice', credential: 'secret' };
const Calls = {
  getTurnServers: async () => { if (failLoad) throw Error('offline'); return [server, { ...server, username: 'bob' }]; },
  validateTurnServers: (servers) => { if (servers.some((s) => !s.urls.length || !s.username.trim() || !s.credential.trim() || s.urls.some((u) => !/^turns?:/.test(u)))) throw Error('Ошибка сервера'); },
  saveTurnServers: async (servers) => { saved = servers; },
};
const context = vm.createContext({
  document, Calls, adminRightsOn: () => true,
  window: { confirm: () => true },
  toast: (message, kind) => { if (kind === 'error') errors.push(message); },
  createEl: (tag, className, text) => { const el = document.createElement(tag); el.className = className; if (text != null) el.textContent = text; return el; },
});
vm.runInContext(editor + '\nglobalThis.api = {loadTurnEditor, saveTurnEditor, createTurnCard, updateTurnEditor};', context);
const { loadTurnEditor, saveTurnEditor, createTurnCard, updateTurnEditor } = context.api;
await loadTurnEditor();
const list = document.getElementById('prefs-turn-servers');
assert.equal(list.children.length, 2);
assert.equal(list.children[0].querySelector('.turn-urls').value.split('\n').length, 2);
list.children[1].querySelector('.turn-up').click();
assert.equal(list.children[0].querySelector('.turn-username').value, 'bob');
assert.equal(list.children[0].querySelector('.turn-up').disabled, true);
list.children[1].querySelector('.turn-remove').click();
list.append(createTurnCard());
updateTurnEditor();
await saveTurnEditor();
assert.equal(saved, undefined);
assert.equal(errors.length, 1);
const newCard = list.children[1];
newCard.querySelector('.turn-urls').value = '\nturn:new.example:3478\n\nturns:new.example:5349\n';
newCard.querySelector('.turn-username').value = 'new';
newCard.querySelector('.turn-credential').value = 'pass';
await saveTurnEditor();
assert.deepEqual([...saved[1].urls], ['turn:new.example:3478', 'turns:new.example:5349']);
assert.equal(saved[0].username, 'bob');
failLoad = true;
await loadTurnEditor();
assert.equal(list.children.length, 2, 'failed reload preserves unsaved editor');
assert.equal(document.getElementById('prefs-turn-save').disabled, false);
console.log('TURN editor tests passed');
