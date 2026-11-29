/**
 * Beacon — автообновление публичной статистики.
 *
 * Пока супер-администратор онлайн в обычном мессенджере (и включены
 * админ-права), модуль периодически пересчитывает общую статистику
 * и публикует снимок в /public_stats — его читает страница /dashboard.
 *
 * Настройки лежат в /user_settings/$uid/statsAuto:
 *   enabled  — переключатель «Администрирование → Публичная статистика»;
 *   minutes  — как часто пересчитывать, в минутах.
 */
import * as Chat from '../services/chat.js?v=26.11.29.16';
import * as Stats from '../services/stats.js?v=26.11.29.16';
import { state } from './state.js?v=26.11.29.16';
import { toast } from './utils.js?v=26.11.29.16';

/** Пауза перед первой публикацией после входа: не мешаем загрузке чатов. */
const START_DELAY_MS = 3000;

/** Текущие настройки автообновления из /user_settings/$uid. */
export function currentStatsAutoSettings() {
  return Chat.normalizeStatsAutoSettings(state.settings?.statsAuto);
}

let timer = 0;
let generation = 0;       // сбрасывает незавершённую публикацию при выходе/выключении
let publishing = false;
let blocked = false;      // нет прав на запись — не повторяем до смены настроек
let connected = false;
let listening = false;
let connectionUnsub = null;
let snapshotUnsub = null;
let lastUpdatedAt = 0;    // updatedAt последнего снимка /public_stats (unix-секунды)
let notBefore = 0;        // пауза после неудачной попытки
let configKey = '';
let bound = false;

/** Автообновление разрешено текущему пользователю и его настройками. */
function isEligible() {
  if (!state.user || !state.settingsLoaded) return false;
  if (!state.rootAdmins.has(state.user.uid)) return false;
  if (state.settings?.adminMode === false) return false;
  return currentStatsAutoSettings().enabled;
}

function clearTimer() {
  if (!timer) return;
  window.clearTimeout(timer);
  timer = 0;
}

/** Запланировать следующую публикацию по времени последнего снимка. */
function schedule() {
  clearTimer();
  if (!listening || !connected || publishing || blocked) return;
  if (!isEligible()) return;

  const { minutes } = currentStatsAutoSettings();
  const intervalMs = minutes * 60_000;
  const updatedMs = lastUpdatedAt * 1000;
  const fromSnapshot = updatedMs
    ? updatedMs + intervalMs - Date.now()
    : 0;
  const delay = Math.max(
    START_DELAY_MS,
    fromSnapshot,
    notBefore - Date.now(),
  );

  timer = window.setTimeout(() => {
    timer = 0;
    runPublish();
  }, delay);
}

/** Пересчитать статистику и опубликовать снимок. */
async function runPublish() {
  if (!listening || !connected || publishing || blocked || !isEligible()) return;

  const { minutes } = currentStatsAutoSettings();

  // Другой супер-администратор уже обновил снимок — не считаем заново.
  if (lastUpdatedAt && Date.now() / 1000 - lastUpdatedAt < minutes * 60) {
    schedule();
    return;
  }

  publishing = true;
  const token = generation;
  try {
    const stats = await Stats.loadGlobalStats();
    if (token !== generation || !connected || !isEligible()) return;

    const payload = await Stats.publishPublicSnapshot(stats);
    if (token !== generation) return;

    lastUpdatedAt = Number(payload?.updatedAt) || Math.floor(Date.now() / 1000);
    notBefore = 0;
  } catch (error) {
    if (token !== generation) return;
    console.warn('Автообновление публичной статистики:', error);
    if (Stats.isPermissionDenied(error)) {
      // Правила базы не разрешают запись: повторять бессмысленно.
      blocked = true;
      toast('Автообновление статистики: нет прав на запись. Проверьте правила базы.', 'error');
    } else {
      // Временная ошибка сети — попробуем на следующем интервале.
      notBefore = Date.now() + minutes * 60_000;
    }
  } finally {
    if (token === generation) {
      publishing = false;
      schedule();
    }
  }
}

/** Подписки на связь и на публичный снимок (пока автообновление включено). */
function ensureListeners() {
  if (listening) return;
  listening = true;

  connectionUnsub = Stats.subscribeToConnection((online) => {
    connected = online;
    if (online) schedule();
    else clearTimer();
  }, (error) => console.warn('Не удалось отследить связь для статистики:', error));

  snapshotUnsub = Stats.subscribeToPublicSnapshot((snapshot) => {
    lastUpdatedAt = Number(snapshot?.updatedAt) || 0;
    if (!publishing) schedule();
  }, (error) => console.warn('Не удалось следить за публичной статистикой:', error));
}

function releaseListeners() {
  connectionUnsub?.();
  snapshotUnsub?.();
  connectionUnsub = null;
  snapshotUnsub = null;
  listening = false;
  connected = false;
  lastUpdatedAt = 0;
}

/** Пересобрать таймер после входа, смены настроек или прав. */
export function refreshStatsAuto() {
  const settings = currentStatsAutoSettings();
  const key = [
    state.user?.uid || '',
    state.rootAdmins.has(state.user?.uid) ? 'root' : 'user',
    state.settings?.adminMode !== false ? 'on' : 'off',
    settings.enabled ? 'enabled' : 'disabled',
    settings.minutes,
  ].join('|');

  if (key !== configKey) {
    configKey = key;
    blocked = false;
    notBefore = 0;
  }

  clearTimer();
  if (!isEligible()) {
    generation += 1;
    publishing = false;
    releaseListeners();
    return;
  }

  ensureListeners();
  schedule();
}

/** Запустить автообновление после входа. */
export function startStatsAuto() {
  if (!bound) {
    bound = true;
    window.addEventListener('online', refreshStatsAuto);
    window.addEventListener('offline', () => {
      connected = false;
      clearTimer();
    });
  }
  refreshStatsAuto();
}

/** Остановить автообновление при выходе. */
export function stopStatsAuto() {
  generation += 1;
  publishing = false;
  blocked = false;
  notBefore = 0;
  configKey = '';
  clearTimer();
  releaseListeners();
}
