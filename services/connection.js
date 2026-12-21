/**
 * Beacon — состояние связи с сервером.
 *
 * navigator.onLine знает только про сеть устройства, поэтому решает
 * .info/connected: true означает, что база на связи. Пока базы нет,
 * navigator.onLine подсказывает причину — пропала сеть или ещё соединяемся.
 */
import { goOffline, goOnline, onValue, ref } from 'https://www.gstatic.com/firebasejs/13.0.0/firebase-database.js';
import { db } from '../firebase-config.js?v=26.12.21.01';

let connected = false;
let current = '';
const listeners = new Set();

/** Есть ли связь с базой: только с ней сообщения уходят сразу. */
export function isConnected() {
  return connected;
}

/** 'online' — на связи, 'connecting' — сеть есть, базы ещё нет, 'offline' — сети нет. */
export function connectionState() {
  if (connected) return 'online';
  return navigator.onLine === false ? 'offline' : 'connecting';
}

/**
 * Следить за связью: обработчик получает текущее состояние сразу и при каждой смене.
 * @param {(state: 'online'|'connecting'|'offline') => void} callback
 * @returns {() => void} функция отписки
 */
export function watchConnection(callback) {
  listeners.add(callback);
  callback(connectionState());
  return () => listeners.delete(callback);
}

function notify() {
  const next = connectionState();
  if (next === current) return;
  current = next;
  for (const callback of [...listeners]) callback(next);
}

// Подписка живёт, пока открыта страница: .info/connected — локальный узел SDK.
onValue(ref(db, '.info/connected'), (snapshot) => {
  connected = snapshot.val() === true;
  notify();
});

window.addEventListener('offline', notify);
window.addEventListener('online', () => {
  // SDK увеличивает паузу между попытками до пяти минут, а событие online
  // пропускает, если страница открылась уже без сети. Подключаемся сами.
  if (!connected) {
    goOffline(db);
    goOnline(db);
  }
  notify();
});
