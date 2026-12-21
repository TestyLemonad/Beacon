/**
 * Beacon — звонки в личных чатах.
 *
 * WebRTC-медиа идёт напрямую между браузерами, сигналинг — через
 * services/calls.js и Realtime Database. Здесь только UI и медиапотоки:
 * окно входящего вызова, окно разговора, звуковые сигналы и управление.
 */
import * as Calls from '../services/calls.js?v=26.12.21.01';
import * as Chat from '../services/chat.js?v=26.12.21.01';
import { requireConnection } from './connection-bar.js?v=26.12.21.01';
import { dom } from './dom.js?v=26.12.21.01';
import { applyProfileAvatar, getPrivatePeerUid, getProfileName, hydrateUsers } from './profile-view.js?v=26.12.21.01';
import { state } from './state.js?v=26.12.21.01';
import { toast } from './utils.js?v=26.12.21.01';

/**
 * Состояние текущего звонка. Один звонок на вкладку: пока он активен,
 * кнопки вызова заблокированы.
 */
const call = {
  active: false,
  callId: '',
  peerUid: '',
  type: Calls.CALL_TYPE_AUDIO,
  role: '',                 // 'caller' | 'callee'
  status: '',
  pc: null,
  localStream: null,
  videoSender: null,
  remoteStream: null,
  remotePlaybackStream: null,
  remoteVideoTrack: null,
  unsubscribers: [],
  pendingCandidates: [],
  remoteDescriptionSet: false,
  appliedAnswerSdp: '',
  ringTimeout: null,
  durationTimer: null,
  startedAt: 0,
  minimized: false,
  muted: false,
  cameraOn: false,
  peerCameraOn: false,
  speakerOn: true,
  audioOutputMode: 'element',
  speakerSinkId: '',
  earpieceSinkId: '',
  remoteAudioPlaybackStream: null,
  remoteVideoPlaybackStream: null,
  ending: false,
  connectTimeout: null,
  disconnectedTimer: null,
  iceRestartAttempts: 0,
  restartInProgress: false,
  iceServers: [],
  peerRestartWaited: false,
  peerRestartTimer: null,
  appliedOfferSdp: '',
  candidateTypes: {},
  turnFailed: false,
  signalingReady: false,
  outgoingCandidates: [],
};

/** Сколько ждём установки соединения после ответа, прежде чем сдаться. */
const CALL_CONNECT_TIMEOUT = 30;

/** Сколько ждём восстановления после краткого обрыва ICE. */
const CALL_DISCONNECT_GRACE = 8;

/**
 * Сколько раз подряд звонящий может перезапустить ICE, пока соединение
 * не встанет. Один перезапуск не спасает, когда TURN-релей обрывается
 * регулярно (квота, перезапуск сервера, смена сети у собеседника):
 * после каждой удавшейся попытки счётчик обнуляется в markConnected().
 */
const CALL_ICE_RESTART_ATTEMPTS = 3;

/* ============================================================
 *  Wake Lock: экран телефона не гаснет во время звонка
 * ============================================================ */

/**
 * Экран телефона гаснет через минуту-две без касаний — ровно в этот момент
 * система вытесняет вкладку: WebRTC-медиа и соединение с базой встают,
 * а звонок обрывается «сам собой». Пока идёт разговор, держим экран
 * включённым через Screen Wake Lock API. Браузеры без него (старый iOS,
 * десктопный Firefox) работают как раньше.
 */
let wakeLock = null;
let wakeLockWanted = false;
let wakeLockAcquiredAt = 0;

async function requestCallWakeLock() {
  wakeLockWanted = true;
  if (wakeLock) return;
  if (!navigator.wakeLock?.request || document.visibilityState !== 'visible') return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    // Звонок могли завершить, пока запрашивалась блокировка.
    if (!wakeLockWanted || document.visibilityState !== 'visible') {
      lock.release().catch(() => {});
      return;
    }
    wakeLock = lock;
    wakeLockAcquiredAt = Date.now();
    lock.addEventListener('release', () => {
      if (wakeLock === lock) wakeLock = null;
      // Блокировку сняли вручную или вкладка снова стала видимой:
      // звонок продолжается, значит, экран надо поднять снова.
      // Если браузер снял её, едва получив, — он не хочет держать экран,
      // повтор только закрутил бы цикл.
      const heldLongEnough = Date.now() - wakeLockAcquiredAt > 1000;
      if (heldLongEnough && wakeLockWanted && document.visibilityState === 'visible') {
        requestCallWakeLock();
      }
    });
  } catch (error) {
    // Браузер не дал блокировку — просто продолжаем без неё.
    console.warn('Не удалось удержать экран во время звонка:', error);
  }
}

function releaseCallWakeLock() {
  wakeLockWanted = false;
  const lock = wakeLock;
  wakeLock = null;
  if (!lock) return;
  try {
    lock.release().catch(() => {});
  } catch (error) {
    // уже отпущена
  }
}

/** Входящий звонок, который ещё не принят. */
let incoming = null;
let incomingSubscription = null;
let incomingUid = null;

/** Звук: один AudioContext и таймеры гудков. */
let audioContext = null;
let ringbackTimer = null;
let incomingRingTimer = null;

const CALL_STATUS_LABELS = {
  ringing: 'Вызов…',
  connecting: 'Соединение…',
  connected: 'Разговор',
  ended: 'Звонок завершён',
  declined: 'Вызов отклонён',
  missed: 'Нет ответа',
};

/* ============================================================
 *  Звуковые сигналы (Web Audio API, без внешних файлов)
 * ============================================================ */

function ensureAudioContext() {
  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor) return null;
  if (!audioContext) audioContext = new AudioCtor();
  if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
  return audioContext;
}

/** Мягкий тон: плавная атака и затухание, без щелчков. */
function playTone(frequency, duration, volume = 0.06, delay = 0) {
  try {
    const ctx = ensureAudioContext();
    if (!ctx) return;
    const start = ctx.currentTime + delay;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(volume, start + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    gain.connect(ctx.destination);

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(frequency, start);
    osc.connect(gain);
    osc.start(start);
    osc.stop(start + duration + 0.02);
  } catch (error) {
    // Звук необязателен: звонок работает и без него.
  }
}

/** Гудки дозвона у звонящего. */
function startRingback() {
  stopRingback();
  const tick = () => {
    playTone(425, 0.85, 0.045);
    playTone(480, 0.85, 0.03, 0.02);
  };
  tick();
  ringbackTimer = window.setInterval(tick, 3500);
}

function stopRingback() {
  if (ringbackTimer) window.clearInterval(ringbackTimer);
  ringbackTimer = null;
}

/** Мелодия входящего вызова. */
function startIncomingRing() {
  stopIncomingRing();
  const tick = () => {
    playTone(660, 0.28, 0.065);
    playTone(880, 0.28, 0.06, 0.34);
  };
  tick();
  incomingRingTimer = window.setInterval(tick, 2000);
}

function stopIncomingRing() {
  if (incomingRingTimer) window.clearInterval(incomingRingTimer);
  incomingRingTimer = null;
}

function stopCallAudio() {
  stopRingback();
  stopIncomingRing();
}

/* ============================================================
 *  Вспомогательные функции звонка
 * ============================================================ */

function formatDuration(totalSeconds) {
  const total = Math.max(0, Math.floor(totalSeconds));
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** Понятный текст ошибки доступа к микрофону или камере. */
function mediaErrorMessage(error) {
  const name = String(error?.name || '');
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return 'Доступ к микрофону и камере запрещён. Разрешите его в настройках браузера для Beacon.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'Микрофон или камера не найдены. Проверьте подключение устройства.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Устройство занято другим приложением. Закройте его и попробуйте снова.';
  }
  if (name === 'OverconstrainedError') {
    return 'Камера не поддерживает запрошенное разрешение. Попробуйте ещё раз.';
  }
  return 'Не удалось получить доступ к микрофону или камере.';
}

/** Запрос локального медиапотока под тип звонка. */
async function openLocalMedia(type) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Браузер не поддерживает звонки.');
  }
  const constraints = {
    // Автоматическая регулировка громкости и шумоподавление заметно
    // вытягивают тихий микрофон на ноутбуках и телефонах.
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: { ideal: 1 },
    },
    video: type === Calls.CALL_TYPE_VIDEO
      ? {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
        facingMode: 'user',
      }
      : false,
  };
  try {
    return await navigator.mediaDevices.getUserMedia(constraints);
  } catch (error) {
    throw new Error(mediaErrorMessage(error));
  }
}

/** Остановить все треки потока (индикатор камеры/микрофона гаснет сразу). */
function stopStream(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch (error) {
      // уже остановлен
    }
  }
}

/** Объявляет ли браузер API setSinkId; наличие API не гарантирует маршруты. */
function canSelectAudioOutput() {
  return typeof HTMLMediaElement !== 'undefined'
    && typeof HTMLMediaElement.prototype.setSinkId === 'function';
}

/** Телефон или планшет: там маршрут звука задаёт сам браузер. */
function isMobileDevice() {
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPad|iPod/i.test(ua)) return true;
  // iPadOS представляется как Macintosh: выдаёт себя числом точек касания.
  return /Macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1;
}

function findSpeakerOutput(outputs) {
  return outputs.find((device) => /speaker|loud|динамик|громк|luidspreker|lautsprecher|altavoz|haut[- ]parleur|扬声器|スピーカー/i.test(device.label || ''));
}

function findEarpieceOutput(outputs) {
  return outputs.find((device) => /earpiece|receiver|headset|handset|telephone|telefoon|телефон|трубк|наушник|hoorn/i.test(device.label || ''));
}

/**
 * setSinkId может быть объявлен браузером, даже если на мобильном устройстве
 * он не перечисляет ни динамик, ни разговорный выход. В таком случае нельзя
 * считать, что маршрутом действительно можно управлять через sink.
 */
function usesAudioSinkRouting() {
  return canSelectAudioOutput() && (!isMobileDevice() || call.audioOutputMode === 'sink');
}

/** Идёт ли сейчас картинка собеседника (камера включена и трек живой). */
function remoteVideoLive() {
  const track = call.remoteVideoTrack;
  return Boolean(
    call.peerCameraOn
    && track
    && !track.muted
    && track.readyState !== 'ended',
  );
}

/**
 * Куда сейчас отдавать звук собеседника.
 *
 * На мобильных используем setSinkId, только если браузер действительно
 * перечислил маршруты вывода. Иначе переключаем <video> ↔ <audio>: Chrome на
 * Android может объявлять setSinkId, хотя менять им маршрут нельзя. В
 * видеозвонке картинка остаётся в <video> без звука, а сам звук можно
 * переключить на отдельный <audio>.
 */
function remoteMediaElement() {
  if (usesAudioSinkRouting() || !isMobileDevice()) return dom.callRemoteVideo;
  if (call.speakerOn || !dom.callRemoteAudio) return dom.callRemoteVideo;
  return dom.callRemoteAudio;
}

function sameTracks(stream, tracks) {
  if (!stream) return false;
  const existing = stream.getTracks();
  return existing.length === tracks.length && tracks.every((track) => existing.includes(track));
}

function getPlaybackStream(current, tracks) {
  return sameTracks(current, tracks) ? current : new MediaStream(tracks);
}

function playRemoteElement(element, stream, muted) {
  if (!element) return;
  if (element.srcObject !== stream) element.srcObject = stream;
  element.muted = muted;
  element.volume = 1;
  if (!stream) {
    element.pause?.();
    return;
  }
  const promise = element.play?.();
  if (promise?.catch) promise.catch(() => {});
}

/**
 * Отдать удалённый поток в нужный элемент и включить звук. Когда на телефоне
 * выключают громкую связь во время видеозвонка, видео остаётся в <video>,
 * но приглушённом, а аудиотрек играет отдельно через <audio>.
 */
function applyRemoteStream() {
  const stream = call.remoteStream;
  if (!stream) return;

  // Не отдаём плееру зарезервированный, но ещё немой видеотрек.
  // Иначе он ждёт первый видеокадр и не запускает даже готовый звук.
  // Поток приёмников храним отдельно: камера может ожить позже.
  const tracks = stream.getTracks().filter((track) => track.readyState !== 'ended'
    && (track.kind === 'audio' || (track === call.remoteVideoTrack && remoteVideoLive())));
  call.remotePlaybackStream = getPlaybackStream(call.remotePlaybackStream, tracks);

  const splitMobileVideo = !usesAudioSinkRouting()
    && isMobileDevice()
    && !call.speakerOn
    && remoteVideoLive()
    && Boolean(dom.callRemoteAudio);

  if (splitMobileVideo) {
    const audioTracks = tracks.filter((track) => track.kind === 'audio');
    const videoTracks = tracks.filter((track) => track.kind === 'video');
    call.remoteAudioPlaybackStream = getPlaybackStream(call.remoteAudioPlaybackStream, audioTracks);
    call.remoteVideoPlaybackStream = getPlaybackStream(call.remoteVideoPlaybackStream, videoTracks);
    playRemoteElement(dom.callRemoteVideo, call.remoteVideoPlaybackStream, true);
    playRemoteElement(dom.callRemoteAudio, call.remoteAudioPlaybackStream, false);
    return;
  }

  const target = remoteMediaElement();
  if (!target) return;
  const inactive = target === dom.callRemoteVideo ? dom.callRemoteAudio : dom.callRemoteVideo;
  if (inactive?.srcObject) {
    inactive.srcObject = null;
    inactive.pause?.();
  }
  playRemoteElement(target, call.remotePlaybackStream, false);
}

/** Стоит ли воспроизведение удалённого звука (браузер мог его заблокировать). */
function remotePlaybackPaused() {
  const target = remoteMediaElement();
  if (!target || !target.srcObject) return false;
  const splitVideoPaused = !usesAudioSinkRouting()
    && isMobileDevice()
    && !call.speakerOn
    && remoteVideoLive()
    && dom.callRemoteVideo.srcObject
    && dom.callRemoteVideo.paused;
  return target.paused || splitVideoPaused;
}

/** Повторить запуск медиа после касания: этого требуют Safari и мобильный Chrome. */
function resumeRemotePlayback() {
  if (!call.active) return;
  applyRemoteStream();
  dom.callLocalVideo.muted = true;
  dom.callLocalVideo.play?.().catch(() => {});
}

/** Показать локальный поток в маленьком окне и сразу запустить его. */
function attachLocalPreview(stream) {
  if (!dom.callLocalVideo) return;
  dom.callLocalVideo.muted = true;
  if (dom.callLocalVideo.srcObject !== (stream || null)) {
    dom.callLocalVideo.srcObject = stream || null;
  }
  if (stream) dom.callLocalVideo.play?.().catch(() => {});
  updateCallStage();
}

function clearRingTimeout() {
  if (call.ringTimeout) window.clearTimeout(call.ringTimeout);
  call.ringTimeout = null;
}

/** Снять сторожевые таймеры соединения. */
function clearConnectTimers() {
  if (call.connectTimeout) window.clearTimeout(call.connectTimeout);
  call.connectTimeout = null;
  if (call.disconnectedTimer) window.clearTimeout(call.disconnectedTimer);
  call.disconnectedTimer = null;
  if (call.peerRestartTimer) window.clearTimeout(call.peerRestartTimer);
  call.peerRestartTimer = null;
}

function clearCallSubscriptions() {
  for (const unsubscribe of call.unsubscribers) {
    try {
      unsubscribe();
    } catch (error) {
      // подписка уже снята
    }
  }
  call.unsubscribers = [];
}

function addCallSubscription(unsubscribe) {
  if (typeof unsubscribe === 'function') call.unsubscribers.push(unsubscribe);
}

function setCallStatus(status) {
  call.status = status;
  dom.callWidgetStatus.textContent = CALL_STATUS_LABELS[status] || '';
  dom.callWidget.dataset.status = status;
}

function startDuration() {
  if (call.durationTimer) return;
  call.startedAt = Date.now();
  dom.callWidgetTimer.textContent = '00:00';
  call.durationTimer = window.setInterval(() => {
    const seconds = Math.floor((Date.now() - call.startedAt) / 1000);
    dom.callWidgetTimer.textContent = formatDuration(seconds);
  }, 1000);
}

function stopDuration() {
  if (call.durationTimer) window.clearInterval(call.durationTimer);
  call.durationTimer = null;
}

/** Показать/скрыть видео или аватары в зависимости от камер собеседников. */
function updateCallStage() {
  // Видео показываем, только когда камера собеседника включена и его
  // видеотрек уже реально пошёл: иначе на время соединения висел бы
  // чёрный прямоугольник вместо аватарки.
  dom.callStage.classList.toggle('mode-video', remoteVideoLive());
  dom.callLocalVideo.classList.toggle('hidden', !call.cameraOn);
  dom.callLocalAvatar.classList.toggle('hidden', call.cameraOn);
}

function renderCameraButton() {
  dom.callCameraBtn.classList.toggle('is-off', !call.cameraOn);
  const label = call.cameraOn ? 'Выключить камеру' : 'Включить камеру';
  dom.callCameraBtn.title = label;
  dom.callCameraBtn.setAttribute('aria-label', label);
}

function renderMuteButton() {
  dom.callMuteBtn.classList.toggle('is-off', call.muted);
  dom.callMuteBtn.classList.toggle('is-danger', call.muted);
  const label = call.muted ? 'Включить микрофон' : 'Выключить микрофон';
  dom.callMuteBtn.title = label;
  dom.callMuteBtn.setAttribute('aria-label', label);
}

/**
 * Кнопка громкой связи. Используем setSinkId, когда маршруты реально доступны;
 * на мобильных без таких маршрутов переключаем <video> и <audio>.
 */
function renderSpeakerButton() {
  const btn = dom.callSpeakerBtn;
  if (!btn) return;
  const supported = canSelectAudioOutput() || isMobileDevice();
  btn.classList.toggle('hidden', !supported);
  if (!supported) return;
  btn.classList.toggle('is-off', !call.speakerOn);
  const label = call.speakerOn ? 'Выключить громкую связь' : 'Включить громкую связь';
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

/** Имя и аватарки собеседника и себя в окне разговора. */
function renderCallInfo() {
  const peerProfile = Chat.getCachedUserProfile(call.peerUid);
  const peerName = getProfileName(peerProfile) || 'Пользователь';
  dom.callWidgetPeer.textContent = peerName;
  applyProfileAvatar(dom.callPeerAvatar, peerProfile, call.peerUid);
  applyProfileAvatar(dom.callLocalAvatar, state.profile, state.user?.uid || 'me');
  if (call.cameraOn && call.localStream) attachLocalPreview(call.localStream);
  updateCallStage();
  renderMuteButton();
  renderCameraButton();
  renderSpeakerButton();
}

function showCallWidget() {
  dom.callWidget.classList.remove('hidden', 'minimized');
  call.minimized = false;
  dom.callMinimizeBtn.title = 'Свернуть';
  dom.callMinimizeBtn.setAttribute('aria-label', 'Свернуть');
  setCallStatus(call.status || Calls.CALL_STATUS.RINGING);
  dom.callWidgetTimer.textContent = '00:00';
  // Пока окно было скрыто, браузер мог не запустить видео и звук:
  // повторяем play() уже после появления окна.
  if (call.cameraOn && call.localStream) attachLocalPreview(call.localStream);
  resumeRemotePlayback();
}

function resetCallUi() {
  dom.callWidget.classList.add('hidden');
  dom.callWidget.classList.remove('minimized');
  dom.callWidget.dataset.status = '';
  dom.callWidgetStatus.textContent = '';
  dom.callWidgetTimer.textContent = '00:00';
  dom.callWidgetPeer.textContent = '';
  dom.callStage.classList.remove('mode-video');
  dom.callRemoteVideo.srcObject = null;
  dom.callRemoteVideo.muted = true;
  dom.callRemoteVideo.pause?.();
  if (dom.callRemoteAudio) {
    dom.callRemoteAudio.srcObject = null;
    dom.callRemoteAudio.pause?.();
  }
  dom.callLocalVideo.srcObject = null;
  dom.callLocalVideo.classList.add('hidden');
  dom.callLocalAvatar.classList.remove('hidden');
  dom.callMuteBtn.classList.remove('is-off');
  dom.callMuteBtn.classList.remove('is-danger');
  dom.callCameraBtn.classList.add('is-off');
  dom.callSpeakerBtn?.classList.add('hidden');
  dom.callMinimizeBtn.title = 'Свернуть';
  dom.callMinimizeBtn.setAttribute('aria-label', 'Свернуть');
}

function resetCallObject() {
  clearCallSubscriptions();
  clearRingTimeout();
  stopDuration();
  stopCallAudio();
  // Звонка больше нет — экран можно снова разблокировать.
  releaseCallWakeLock();
  call.active = false;
  call.callId = '';
  call.peerUid = '';
  call.type = Calls.CALL_TYPE_AUDIO;
  call.role = '';
  call.status = '';
  call.pc = null;
  call.localStream = null;
  call.videoSender = null;
  call.remoteStream = null;
  call.remotePlaybackStream = null;
  call.remoteAudioPlaybackStream = null;
  call.remoteVideoPlaybackStream = null;
  call.remoteVideoTrack = null;
  call.pendingCandidates = [];
  call.remoteDescriptionSet = false;
  call.appliedAnswerSdp = '';
  call.minimized = false;
  call.muted = false;
  call.cameraOn = false;
  call.peerCameraOn = false;
  call.speakerOn = true;
  call.audioOutputMode = 'element';
  call.speakerSinkId = '';
  call.earpieceSinkId = '';
  call.ending = false;
  call.iceRestartAttempts = 0;
  call.restartInProgress = false;
  call.iceServers = [];
  call.peerRestartWaited = false;
  call.appliedOfferSdp = '';
  call.candidateTypes = {};
  call.turnFailed = false;
  call.signalingReady = false;
  call.outgoingCandidates = [];
  clearConnectTimers();
}

/* ============================================================
 *  WebRTC
 * ============================================================ */

/**
 * Следить за удалённым видеотреком: он «немеет», когда собеседник выключает
 * камеру, и оживает, когда включает. По этим событиям перерисовываем сцену.
 */
function watchRemoteVideoTrack(track) {
  if (!track) return;
  call.remoteVideoTrack = track;
  const refresh = () => {
    if (!call.active) return;
    applyRemoteStream();
    updateCallStage();
  };
  track.onunmute = refresh;
  track.onmute = refresh;
  track.onended = refresh;
}

/** Есть ли в конфигурации TURN-релей: без него между разными сетями не соединиться. */
function hasTurnServer() {
  return call.iceServers.some((server) => [].concat(server.urls).some((url) => String(url).startsWith('turn')));
}

/** Сводка собранных кандидатов: сразу видно, есть ли релейный путь. */
function iceCandidateSummary() {
  const parts = Object.entries(call.candidateTypes).map(([type, count]) => `${type}:${count}`);
  return parts.length ? parts.join(', ') : 'нет';
}

/** Текст ошибки соединения, понятный без консоли. */
function connectionFailureText() {
  if (call.turnFailed) return 'Не удалось соединиться: TURN-сервер отклонил доступ';
  if (!hasTurnServer()) return 'Не удалось соединиться: нужен TURN-сервер для разных сетей';
  return 'Не удалось соединиться';
}

/**
 * Соединение установилось: убираем гудки, запускаем таймер и подхватываем
 * треки, которые могли прийти раньше ontrack.
 */
function markConnected() {
  clearConnectTimers();
  call.iceRestartAttempts = 0;
  call.peerRestartWaited = false;
  stopRingback();
  setCallStatus('connected');
  startDuration();
  syncRemoteTracks();
}

/** Страховка от зависания: соединение не встало за отведённое время. */
function startConnectWatchdog() {
  if (call.connectTimeout) window.clearTimeout(call.connectTimeout);
  call.connectTimeout = window.setTimeout(() => {
    call.connectTimeout = null;
    if (!call.active || call.ending) return;
    if (call.pc?.connectionState === 'connected' || call.pc?.iceConnectionState === 'connected') return;
    handleConnectionFailed();
  }, CALL_CONNECT_TIMEOUT * 1000);
}

/**
 * Перезапуск ICE: сеть могла смениться (Wi-Fi → мобильный, сон ноутбука),
 * и старые кандидаты больше не работают. Пересогласование делает звонящий.
 */
async function restartIce() {
  if (!call.pc || !call.active || call.role !== 'caller') return false;
  call.iceRestartAttempts += 1;
  try {
    const offer = await call.pc.createOffer({ iceRestart: true });
    await call.pc.setLocalDescription(offer);
    await Calls.writeOffer(call.callId, call.pc.localDescription, state.user.uid);
    setCallStatus('connecting');
    startConnectWatchdog();
    return true;
  } catch (error) {
    console.warn('Не удалось перезапустить ICE:', error);
    return false;
  }
}

/** ICE порвался: даём шанс восстановиться, потом пробуем перезапуск. */
function scheduleDisconnectCheck() {
  if (call.disconnectedTimer) return;
  call.disconnectedTimer = window.setTimeout(() => {
    call.disconnectedTimer = null;
    if (!call.active || call.ending || !call.pc) return;
    const ice = call.pc.iceConnectionState;
    if (ice === 'connected' || ice === 'completed') return;
    handleConnectionFailed();
  }, CALL_DISCONNECT_GRACE * 1000);
}

/** Соединение не встало или развалилось: несколько попыток перезапуска, затем конец. */
function handleConnectionFailed() {
  if (!call.active || call.ending || call.restartInProgress) return;
  if (call.role === 'caller' && call.iceRestartAttempts < CALL_ICE_RESTART_ATTEMPTS) {
    call.restartInProgress = true;
    restartIce().then((restarted) => {
      call.restartInProgress = false;
      if (!call.active || call.ending) return;
      if (restarted) return;
      // Перезапуск не удалось даже начать (сеть моргнула, база недоступна):
      // сторож соединения даст ещё одну попытку, а на исходе попыток
      // звонок завершится, чтобы не висеть в молчании.
      if (call.iceRestartAttempts < CALL_ICE_RESTART_ATTEMPTS) {
        startConnectWatchdog();
      } else {
        endCall(connectionFailureText(), Calls.CALL_STATUS.ENDED, true);
      }
    });
    return;
  }
  // Принимающий сам ICE не перезапускает: даём звонящему время заметить
  // обрыв и прислать новый offer, иначе разговор оборвётся у обоих сразу.
  if (call.role === 'callee') {
    if (call.peerRestartWaited) return;
    call.peerRestartWaited = true;
    call.peerRestartTimer = window.setTimeout(() => {
      call.peerRestartTimer = null;
      if (!call.active || call.ending) return;
      const ice = call.pc?.iceConnectionState;
      if (ice === 'connected' || ice === 'completed') return;
      endCall(connectionFailureText(), Calls.CALL_STATUS.ENDED, true);
    }, (CALL_CONNECT_TIMEOUT + CALL_DISCONNECT_GRACE) * 1000);
    return;
  }
  endCall(connectionFailureText(), Calls.CALL_STATUS.ENDED, true);
}

function createPeerConnection() {
  if (typeof window.RTCPeerConnection !== 'function') {
    throw new Error('Браузер не поддерживает звонки.');
  }
  call.candidateTypes = {};
  call.turnFailed = false;

  const pc = new RTCPeerConnection({
    iceServers: call.iceServers,
    // Один транспорт на всё: соединение устанавливается быстрее, меньше
    // шансов на «зависание» с лишними портами.
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  });

  pc.onicecandidate = (event) => {
    if (!event.candidate) {
      console.info('Звонок: ICE собраны —', iceCandidateSummary());
      return;
    }
    const type = event.candidate.type || 'unknown';
    call.candidateTypes[type] = (call.candidateTypes[type] || 0) + 1;
    if (!call.active) return;
    const side = call.role === 'caller' ? 'callerCandidates' : 'calleeCandidates';
    sendLocalCandidate(side, event.candidate);
  };

  // Ошибки TURN (неверные данные доступа, недоступный сервер) видны только
  // здесь — без этого звонок просто «не соединяется».
  pc.onicecandidateerror = (event) => {
    if (!event.url) return;
    console.warn('Звонок: кандидат недоступен', event.url, event.errorCode, event.errorText);
    if (event.errorCode === 401 || event.errorCode === 403) call.turnFailed = true;
  };

  pc.ontrack = (event) => {
    // Всегда донашиваем треки в один и тот же MediaStream: если пересоздать
    // поток, браузер заново стартует воспроизведение и на секунду пропадает
    // и звук, и картинка.
    const stream = call.remoteStream || event.streams[0] || new MediaStream();
    const incoming = event.streams[0];
    if (incoming && incoming !== stream) {
      for (const track of incoming.getTracks()) {
        if (!stream.getTracks().some((item) => item.id === track.id)) stream.addTrack(track);
      }
    }
    if (!stream.getTracks().some((track) => track.id === event.track.id)) {
      stream.addTrack(event.track);
    }
    call.remoteStream = stream;

    if (event.track.kind === 'video') watchRemoteVideoTrack(event.track);

    applyRemoteStream();
    updateCallStage();
  };

  pc.oniceconnectionstatechange = () => {
    if (pc !== call.pc || !call.active) return;
    const ice = pc.iceConnectionState;
    if (ice === 'connected' || ice === 'completed') {
      markConnected();
    } else if (ice === 'failed') {
      handleConnectionFailed();
    } else if (ice === 'disconnected') {
      scheduleDisconnectCheck();
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc !== call.pc || !call.active) return;
    if (pc.connectionState === 'connected') {
      markConnected();
    } else if (pc.connectionState === 'failed') {
      handleConnectionFailed();
    }
  };

  return pc;
}

/** Добавить локальные треки и зарезервировать видеолинию для будущей камеры. */
function attachLocalTracks(pc, stream) {
  for (const track of stream.getTracks()) pc.addTrack(track, stream);

  if (!stream.getVideoTracks().length) {
    // Видеолиния без трека: камеру можно включить позже через replaceTrack,
    // без повторного согласования SDP.
    // У принимающего offer уже создал видеолинию. addTransceiver до
    // setRemoteDescription оставлял лишнюю, не согласованную линию,
    // а replaceTrack затем отправлял камеру именно в неё.
    const transceiver = pc.getTransceivers().find((item) => !item.stopped
      && item.receiver.track.kind === 'video')
      || pc.addTransceiver('video', { direction: 'sendrecv' });
    transceiver.direction = 'sendrecv';
    call.videoSender = transceiver.sender;
  } else {
    call.videoSender = pc.getSenders().find((sender) => sender.track?.kind === 'video') || null;
  }
}

/**
 * Отправить свой ICE-кандидат. Пока ветка звонка ещё не создана (или в неё
 * нельзя писать), кандидаты копятся в очереди: иначе они терялись бы, и
 * соединение собиралось бы медленнее или не собиралось вовсе.
 */
function sendLocalCandidate(side, candidate) {
  if (!call.callId) return;
  if (!call.signalingReady) {
    call.outgoingCandidates.push({ side, candidate });
    return;
  }
  Calls.sendCandidate(call.callId, side, candidate)
    .catch((error) => console.warn('Не удалось отправить ICE-кандидат:', error));
}

/** Отправить накопленные кандидаты, когда ветка звонка уже готова. */
function flushOutgoingCandidates() {
  if (!call.signalingReady || !call.callId) return;
  const pending = call.outgoingCandidates.splice(0);
  for (const { side, candidate } of pending) {
    Calls.sendCandidate(call.callId, side, candidate)
      .catch((error) => console.warn('Не удалось отправить ICE-кандидат:', error));
  }
}

function subscribeRemoteCandidates() {
  const side = call.role === 'caller' ? 'calleeCandidates' : 'callerCandidates';
  addCallSubscription(Calls.subscribeToCandidates(call.callId, side, addRemoteCandidate));
}

/**
 * Все ufrag из текущего remote description. Перезапуск ICE меняет их,
 * и кандидаты прошлого обмена к новому описанию уже не подходят.
 */
function remoteUfrags() {
  const sdp = call.pc?.remoteDescription?.sdp;
  const ufrags = new Set();
  if (typeof sdp !== 'string') return ufrags;
  for (const match of sdp.matchAll(/^a=ice-ufrag:(.+)$/gm)) ufrags.add(match[1].trim());
  return ufrags;
}

/** Подходит ли кандидат собеседника к текущему remote description. */
function candidateMatchesRemote(candidate) {
  const got = candidate?.usernameFragment;
  if (typeof got !== 'string' || !got) return true;
  const ufrags = remoteUfrags();
  if (!ufrags.size) return true;
  return ufrags.has(got);
}

/**
 * Поставить кандидат собеседника в работу. Пока remote description не применён
 * или кандидат собран другим ICE-обменом (перезапуск собрал новые пары),
 * он ждёт в очереди: addIceCandidate с чужим ufrag браузер отбрасывает,
 * и кандидат теряется — после перезапуска соединение из-за этого не вставало.
 */
function addRemoteCandidate(candidate) {
  if (!call.pc || !call.active || !candidate) return;
  if (!call.remoteDescriptionSet || !candidateMatchesRemote(candidate)) {
    call.pendingCandidates.push(candidate);
    return;
  }
  call.pc.addIceCandidate(candidate)
    .catch((error) => console.warn('Не удалось добавить ICE-кандидат:', error));
}

function flushPendingCandidates() {
  if (!call.pc || !call.remoteDescriptionSet) return;
  const pending = call.pendingCandidates;
  call.pendingCandidates = [];
  for (const candidate of pending) {
    // Кандидат прошлого ICE-обмена новое описание не примет — он устарел.
    if (!candidateMatchesRemote(candidate)) continue;
    call.pc.addIceCandidate(candidate)
      .catch((error) => console.warn('Не удалось добавить ICE-кандидат:', error));
  }
}

/**
 * Подхватить треки, которые могли появиться после первого ontrack:
 * replaceTrack не всегда вызывает ontrack повторно.
 */
function syncRemoteTracks() {
  if (!call.pc || !call.active) return;
  const stream = call.remoteStream || new MediaStream();
  let hasVideo = false;

  for (const transceiver of call.pc.getTransceivers()) {
    // Не добавляем приёмники несогласованных или только исходящих линий.
    if (!['sendrecv', 'recvonly'].includes(transceiver.currentDirection)) continue;
    const track = transceiver.receiver.track;
    if (!track) continue;
    if (!stream.getTracks().some((item) => item.id === track.id)) stream.addTrack(track);
    if (track.kind === 'video') {
      watchRemoteVideoTrack(track);
      hasVideo = true;
    }
  }

  call.remoteStream = stream;
  if (hasVideo || stream.getAudioTracks().length) applyRemoteStream();
  updateCallStage();
}

/** Применить SDP Answer звонящего. */
async function applyAnswer(data) {
  if (!call.pc || call.role !== 'caller' || !data?.answer?.sdp) return;
  if (data.answer.sdp === call.appliedAnswerSdp) return;
  // Отметку ставим заранее, чтобы повторные события базы не запускали
  // применение параллельно, но снимаем, если браузер ответил отказом:
  // иначе повтор с тем же SDP был бы пропущен и звонок не восстановился.
  call.appliedAnswerSdp = data.answer.sdp;
  try {
    await call.pc.setRemoteDescription({ type: 'answer', sdp: data.answer.sdp });
  } catch (error) {
    call.appliedAnswerSdp = '';
    throw error;
  }
  call.remoteDescriptionSet = true;
  flushPendingCandidates();
  if (call.status === Calls.CALL_STATUS.RINGING) setCallStatus('connecting');
}

/**
 * Новый offer от звонящего — это пересогласование после перезапуска ICE.
 * Первый offer приходит ещё до принятия звонка, поэтому сравниваем с тем,
 * что уже применён.
 */
async function applyRenegotiation(data) {
  if (!call.pc || call.role !== 'callee' || !data?.offer?.sdp) return;
  if (data.offer.sdp === call.appliedOfferSdp) return;
  call.appliedOfferSdp = data.offer.sdp;
  try {
    await call.pc.setRemoteDescription({ type: 'offer', sdp: data.offer.sdp });
  } catch (error) {
    // Сбрасываем отметку: следующее событие базы повторит попытку,
    // а звонящий тем временем сможет прислать ещё один offer.
    call.appliedOfferSdp = '';
    throw error;
  }
  call.remoteDescriptionSet = true;
  flushPendingCandidates();
  const answer = await call.pc.createAnswer();
  await call.pc.setLocalDescription(answer);
  await Calls.writeAnswer(call.callId, call.pc.localDescription, state.user.uid);
  setCallStatus('connecting');
  // Начался новый раунд восстановления: снимаем ожидание перезапуска от
  // звонящего и снова ставим сторож — соединение должно встать за отведённое
  // время, иначе звонящий повторит ICE-рестарт, а мы завершим звонок.
  clearConnectTimers();
  call.peerRestartWaited = false;
  startConnectWatchdog();
}

/** Следить за звонком: статус, ответ, камеры и завершение. */
function handleCallData(data) {
  if (!call.active || call.ending) return;
  if (!data) {
    endCall('Собеседник завершил звонок', Calls.CALL_STATUS.ENDED, false);
    return;
  }

  const peerCameraOn = data.camera?.[call.peerUid] === true;
  if (peerCameraOn !== call.peerCameraOn) {
    call.peerCameraOn = peerCameraOn;
    syncRemoteTracks();
    updateCallStage();
  }

  if (call.role === 'caller' && data.answer) {
    applyAnswer(data).catch((error) => {
      console.error('Не удалось применить SDP Answer:', error);
      // Звонок не рвём сразу: соединение ещё может встать, а сторож
      // запустит перезапуск ICE — с новым offer придёт новый answer.
      if (!call.connectTimeout) startConnectWatchdog();
    });
  }

  // Пересогласование на стороне принимающего: звонящий перезапустил ICE.
  if (call.role === 'callee' && data.offer) {
    applyRenegotiation(data).catch((error) => {
      console.warn('Не удалось применить новый SDP Offer:', error);
      // Повторим при следующем событии звонка; если offer так и не встанет,
      // сторож соединения завершит звонок сам.
      if (!call.connectTimeout) startConnectWatchdog();
    });
  }

  if (data.status === Calls.CALL_STATUS.ACCEPTED) {
    // Статус accepted приходит отдельным обновлением и может опередить ответ
    // или отставать от него — сторож соединения ставим ровно один раз.
    clearRingTimeout();
    stopRingback();
    if (call.status !== 'connected') {
      setCallStatus('connecting');
      if (!call.connectTimeout) startConnectWatchdog();
    }
  } else if (data.status === Calls.CALL_STATUS.DECLINED) {
    endCall('Вызов отклонён', Calls.CALL_STATUS.DECLINED, false);
  } else if (data.status === Calls.CALL_STATUS.MISSED) {
    endCall('Нет ответа', Calls.CALL_STATUS.MISSED, false);
  } else if (data.status === Calls.CALL_STATUS.ENDED) {
    endCall('Звонок завершён', Calls.CALL_STATUS.ENDED, false);
  }
}

/** Закрыть соединение и остановить все треки. */
function closePeerConnection() {
  clearConnectTimers();
  if (call.pc) {
    try {
      call.pc.close();
    } catch (error) {
      // соединение уже закрыто
    }
    call.pc = null;
  }
  stopStream(call.localStream);
  call.localStream = null;
  call.videoSender = null;
  call.remoteStream = null;
  call.remotePlaybackStream = null;
  call.remoteAudioPlaybackStream = null;
  call.remoteVideoPlaybackStream = null;
  call.remoteVideoTrack = null;
  dom.callRemoteVideo.srcObject = null;
  dom.callRemoteVideo.pause?.();
  if (dom.callRemoteAudio) {
    dom.callRemoteAudio.srcObject = null;
    dom.callRemoteAudio.pause?.();
  }
  dom.callLocalVideo.srcObject = null;
}

/**
 * Завершить звонок локально и (по умолчанию) сообщить второй стороне.
 */
function endCall(text = '', status = Calls.CALL_STATUS.ENDED, notifyRemote = true) {
  if (!call.active || call.ending) return;
  call.ending = true;

  const info = {
    callId: call.callId,
    peerUid: call.peerUid,
    calleeUid: call.role === 'caller' ? call.peerUid : state.user?.uid,
  };

  clearCallSubscriptions();
  clearRingTimeout();
  stopDuration();
  stopCallAudio();
  if (info.callId) Calls.cancelCallDisconnect(info.callId, info.calleeUid).catch(() => {});
  if (notifyRemote && info.callId) {
    Calls.finishCall({ callId: info.callId, calleeUid: info.calleeUid, status }).catch(() => {});
  }
  closePeerConnection();
  resetCallObject();
  resetCallUi();
  updateCallButtons();

  if (info.callId) {
    // Даём второй стороне увидеть финальный статус, затем убираем ветку.
    window.setTimeout(() => {
      Calls.cleanupCall(info.callId, info.calleeUid).catch(() => {});
    }, 5000);
  }
  if (text) toast(text);
}

/* ============================================================
 *  Кнопки в шапке личного чата
 * ============================================================ */

/** Показать кнопки звонка только в личном чате и заблокировать при занятости. */
export function updateCallButtons() {
  if (!dom.callAudioBtn || !dom.callVideoBtn) return;
  const chat = state.chats.get(state.activeChatId) || null;
  const peerUid = getPrivatePeerUid(chat);
  const visible = Boolean(
    state.user
    && chat?.type === 'private'
    && peerUid
    && !state.blocked.has(peerUid)
    && !dom.messengerScreen.classList.contains('hidden'),
  );
  const busy = call.active || Boolean(incoming);

  dom.callAudioBtn.classList.toggle('hidden', !visible);
  dom.callVideoBtn.classList.toggle('hidden', !visible);
  dom.callAudioBtn.disabled = busy;
  dom.callVideoBtn.disabled = busy;
  dom.callAudioBtn.setAttribute('aria-disabled', busy ? 'true' : 'false');
  dom.callVideoBtn.setAttribute('aria-disabled', busy ? 'true' : 'false');
}

/* ============================================================
 *  Исходящий звонок
 * ============================================================ */

async function startCall(type) {
  if (!state.user || !requireConnection()) return;
  if (call.active || incoming) {
    toast('Сначала завершите текущий звонок', 'error');
    return;
  }
  if (typeof window.RTCPeerConnection !== 'function' || !navigator.mediaDevices?.getUserMedia) {
    toast('Браузер не поддерживает звонки', 'error');
    return;
  }

  const chat = state.chats.get(state.activeChatId) || null;
  const peerUid = getPrivatePeerUid(chat);
  if (!peerUid) {
    toast('Звонки доступны только в личных чатах', 'error');
    return;
  }
  if (state.blocked.has(peerUid)) {
    toast('Пользователь в чёрном списке', 'error');
    return;
  }

  const uid = state.user.uid;
  const callId = Calls.createCallId();
  call.active = true;
  call.callId = callId;
  call.peerUid = peerUid;
  call.type = type === Calls.CALL_TYPE_VIDEO ? Calls.CALL_TYPE_VIDEO : Calls.CALL_TYPE_AUDIO;
  call.role = 'caller';
  call.status = Calls.CALL_STATUS.RINGING;
  call.ending = false;
  // Экран телефона не должен погаснуть, пока идёт дозвон и разговор.
  requestCallWakeLock();
  updateCallButtons();

  let stream;
  try {
    stream = await openLocalMedia(call.type);
  } catch (error) {
    resetCallObject();
    resetCallUi();
    updateCallButtons();
    toast(error.message || 'Не удалось получить доступ к микрофону', 'error');
    return;
  }

  if (!call.active || call.callId !== callId) {
    stopStream(stream);
    return;
  }

  call.localStream = stream;
  call.cameraOn = call.type === Calls.CALL_TYPE_VIDEO;
  call.muted = false;
  attachLocalPreview(call.cameraOn ? stream : null);

  try {
    call.iceServers = await Calls.loadIceServers();
    if (!call.active || call.ending || call.callId !== callId) return;
    call.pc = createPeerConnection();
    attachLocalTracks(call.pc, stream);

    const offer = await call.pc.createOffer();
    await call.pc.setLocalDescription(offer);

    await Calls.createCall({ callId, callerUid: uid, calleeUid: peerUid, type: call.type });
    await Calls.writeOffer(callId, call.pc.localDescription, uid);
    // Ветка звонка готова: теперь можно писать накопленные кандидаты и
    // подписываться на кандидаты собеседника. Подписка до создания ветки
    // получала отказ правил базы и больше не восстанавливалась — из-за
    // этого звонки и не соединялись.
    call.signalingReady = true;
    flushOutgoingCandidates();
    subscribeRemoteCandidates();
    // Без этой отметки собеседник не узнает, что камера включена,
    // и не покажет видео.
    Calls.setCameraState(callId, uid, call.cameraOn).catch(() => {});

    addCallSubscription(Calls.subscribeToCall(callId, handleCallData));
    addCallSubscription(Calls.setupCallDisconnect({ callId, calleeUid: peerUid }));

    showCallWidget();
    setCallStatus(Calls.CALL_STATUS.RINGING);
    renderCallInfo();
    prepareAudioOutput().catch(() => {});
    hydrateUsers([peerUid]).then(() => {
      if (call.active && call.callId === callId) renderCallInfo();
    }).catch(() => {});
    startRingback();

    // Таймаут дозвона: если не ответили — «пропущен» и очистка.
    call.ringTimeout = window.setTimeout(() => {
      if (!call.active || call.callId !== callId || call.status !== Calls.CALL_STATUS.RINGING) return;
      endCall('Нет ответа', Calls.CALL_STATUS.MISSED, true);
    }, Calls.CALL_RING_TIMEOUT * 1000);
  } catch (error) {
    console.error('Не удалось начать звонок:', error);
    endCall('Не удалось начать звонок', Calls.CALL_STATUS.ENDED, true);
  }
}

/* ============================================================
 *  Входящий звонок
 * ============================================================ */

function renderIncomingCard() {
  if (!incoming) return;
  const profile = Chat.getCachedUserProfile(incoming.callerUid);
  const name = getProfileName(profile) || 'Пользователь';
  dom.callIncomingName.textContent = name;
  dom.callIncomingType.textContent = incoming.type === Calls.CALL_TYPE_VIDEO ? 'Видеозвонок' : 'Аудиозвонок';
  applyProfileAvatar(dom.callIncomingAvatar, profile, incoming.callerUid);
}

function hideIncomingCall() {
  stopIncomingRing();
  if (incoming?.timeout) window.clearTimeout(incoming.timeout);
  incoming?.callUnsub?.();
  incoming = null;
  dom.callIncomingOverlay.classList.add('hidden');
  updateCallButtons();
}

function showIncomingCall(entry) {
  const type = entry.type === Calls.CALL_TYPE_VIDEO ? Calls.CALL_TYPE_VIDEO : Calls.CALL_TYPE_AUDIO;
  incoming = {
    callId: entry.callId,
    callerUid: entry.callerUid,
    type,
    accepting: false,
    callUnsub: null,
    timeout: null,
  };

  incoming.callUnsub = Calls.subscribeToCall(incoming.callId, (data) => {
    if (!incoming || incoming.accepting) return;
    if (!data) {
      hideIncomingCall();
      return;
    }
    if (data.status === Calls.CALL_STATUS.ACCEPTED) {
      hideIncomingCall(); // приняли в другой вкладке
      return;
    }
    if (data.status === Calls.CALL_STATUS.DECLINED) {
      hideIncomingCall();
      return;
    }
    if (data.status === Calls.CALL_STATUS.ENDED) {
      hideIncomingCall();
      toast('Звонок отменён');
      return;
    }
    if (data.status === Calls.CALL_STATUS.MISSED) {
      hideIncomingCall();
      toast('Пропущенный звонок');
    }
  });

  // Если звонящий пропал без onDisconnect (правила ещё не опубликованы),
  // окно не должно висеть вечно.
  incoming.timeout = window.setTimeout(() => {
    if (incoming?.callId === entry.callId) declineIncoming(true);
  }, (Calls.CALL_RING_TIMEOUT + 7) * 1000);

  renderIncomingCard();
  dom.callIncomingOverlay.classList.remove('hidden');
  startIncomingRing();
  updateCallButtons();

  hydrateUsers([entry.callerUid]).then(() => {
    if (incoming?.callId === entry.callId) renderIncomingCard();
  }).catch(() => {});
}

function handleIncomingMap(map) {
  if (!state.user) return;
  const uid = state.user.uid;

  const entries = Object.entries(map || {})
    .map(([callId, value]) => ({ callId: value?.callId || callId, ...(value || {}) }))
    .filter((entry) => entry.status === Calls.CALL_STATUS.RINGING && entry.callerUid && entry.callerUid !== uid);

  if (!entries.length) {
    if (incoming) hideIncomingCall();
    return;
  }

  // Входящий пришёл во время другого звонка — вежливо отклоняем.
  if (call.active) {
    for (const entry of entries) {
      Calls.finishCall({ callId: entry.callId, calleeUid: uid, status: Calls.CALL_STATUS.DECLINED }).catch(() => {});
      window.setTimeout(() => Calls.cleanupCall(entry.callId, uid).catch(() => {}), 5000);
    }
    return;
  }

  // Звонящий в моём чёрном списке — не показываем и отклоняем молча.
  const allowed = entries.filter((entry) => !state.blocked.has(entry.callerUid));
  for (const entry of entries) {
    if (state.blocked.has(entry.callerUid)) {
      Calls.finishCall({ callId: entry.callId, calleeUid: uid, status: Calls.CALL_STATUS.DECLINED }).catch(() => {});
      window.setTimeout(() => Calls.cleanupCall(entry.callId, uid).catch(() => {}), 5000);
    }
  }
  if (!allowed.length) {
    if (incoming) hideIncomingCall();
    return;
  }

  const sorted = allowed.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
  const entry = sorted[0];

  // Старое входящее (например, после падения вкладки) не показываем.
  if (entry.createdAt && Date.now() - Number(entry.createdAt) > 60000) {
    Calls.cleanupCall(entry.callId, uid).catch(() => {});
    if (incoming?.callId === entry.callId) hideIncomingCall();
    return;
  }

  if (incoming?.callId === entry.callId) return;

  // Другой звонок уже висит — отклоняем его и показываем новый.
  if (incoming) {
    const old = incoming;
    hideIncomingCall();
    Calls.finishCall({ callId: old.callId, calleeUid: uid, status: Calls.CALL_STATUS.DECLINED }).catch(() => {});
  }

  showIncomingCall(entry);
}

async function acceptIncoming() {
  if (!incoming || call.active) return;
  const info = { ...incoming };
  const uid = state.user?.uid;
  if (!uid) return;

  incoming.accepting = true;
  stopIncomingRing();

  // Offer пишется сразу после ветки звонка: даём ему пару мгновений,
  // чтобы принять звонок не раньше, чем придут SDP-данные.
  let data = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      data = await Calls.getCall(info.callId);
    } catch (error) {
      console.error('Не удалось прочитать входящий звонок:', error);
      data = null;
    }
    if (data?.offer?.sdp) break;
    if (!data || data.status !== Calls.CALL_STATUS.RINGING) break;
    await new Promise((resolve) => window.setTimeout(resolve, 300));
  }

  if (!data || data.status !== Calls.CALL_STATUS.RINGING || !data.offer?.sdp) {
    hideIncomingCall();
    toast('Звонок уже завершён', 'error');
    return;
  }

  let stream;
  try {
    stream = await openLocalMedia(info.type);
  } catch (error) {
    hideIncomingCall();
    Calls.finishCall({ callId: info.callId, calleeUid: uid, status: Calls.CALL_STATUS.DECLINED }).catch(() => {});
    window.setTimeout(() => Calls.cleanupCall(info.callId, uid).catch(() => {}), 5000);
    toast(error.message || 'Не удалось получить доступ к микрофону', 'error');
    return;
  }

  // Пока браузер спрашивал доступ к микрофону, звонящий мог отменить вызов.
  try {
    const fresh = await Calls.getCall(info.callId);
    if (!fresh || fresh.status !== Calls.CALL_STATUS.RINGING) {
      stopStream(stream);
      hideIncomingCall();
      toast('Звонок уже завершён', 'error');
      return;
    }
  } catch (error) {
    console.warn('Не удалось перепроверить входящий звонок:', error);
  }

  hideIncomingCall();
  call.active = true;
  call.callId = info.callId;
  call.peerUid = info.callerUid;
  call.type = info.type;
  call.role = 'callee';
  call.status = 'connecting';
  call.ending = false;
  // Экран телефона не должен погаснуть во время разговора.
  requestCallWakeLock();
  call.localStream = stream;
  call.cameraOn = info.type === Calls.CALL_TYPE_VIDEO;
  call.muted = false;
  call.peerCameraOn = data.camera?.[info.callerUid] === true;
  attachLocalPreview(call.cameraOn ? stream : null);
  updateCallButtons();

  try {
    call.iceServers = await Calls.loadIceServers();
    if (!call.active || call.ending || call.callId !== info.callId) return;
    call.pc = createPeerConnection();
    await call.pc.setRemoteDescription({ type: 'offer', sdp: data.offer.sdp });
    attachLocalTracks(call.pc, stream);
    call.remoteDescriptionSet = true;
    call.appliedOfferSdp = data.offer.sdp;
    subscribeRemoteCandidates();
    flushPendingCandidates();

    const answer = await call.pc.createAnswer();
    await call.pc.setLocalDescription(answer);
    await Calls.writeAnswer(info.callId, call.pc.localDescription, uid);
    call.signalingReady = true;
    flushOutgoingCandidates();
    await Calls.updateCallStatus(info.callId, Calls.CALL_STATUS.ACCEPTED);
    Calls.setCameraState(info.callId, uid, call.cameraOn).catch(() => {});
    Calls.removeIncomingCall(uid, info.callId).catch(() => {});

    addCallSubscription(Calls.subscribeToCall(info.callId, handleCallData));
    addCallSubscription(Calls.setupCallDisconnect({ callId: info.callId, calleeUid: uid }));

    showCallWidget();
    setCallStatus('connecting');
    startConnectWatchdog();
    renderCallInfo();
    prepareAudioOutput().catch(() => {});
    hydrateUsers([info.callerUid]).then(() => {
      if (call.active && call.callId === info.callId) renderCallInfo();
    }).catch(() => {});
  } catch (error) {
    console.error('Не удалось принять звонок:', error);
    endCall('Не удалось принять звонок', Calls.CALL_STATUS.ENDED, true);
  }
}

function declineIncoming(auto = false) {
  if (!incoming) return;
  const info = { ...incoming };
  const uid = state.user?.uid;
  hideIncomingCall();
  Calls.finishCall({ callId: info.callId, calleeUid: uid, status: Calls.CALL_STATUS.DECLINED }).catch(() => {});
  window.setTimeout(() => Calls.cleanupCall(info.callId, uid).catch(() => {}), 5000);
  if (!auto) toast('Вызов отклонён');
}

/* ============================================================
 *  Управление активным звонком
 * ============================================================ */

function toggleMute() {
  if (!call.active || !call.localStream) return;
  const audioTrack = call.localStream.getAudioTracks()[0];
  if (!audioTrack) return;
  audioTrack.enabled = !audioTrack.enabled;
  call.muted = !audioTrack.enabled;
  renderMuteButton();
}

async function toggleCamera() {
  if (!call.active || !call.pc) return;

  if (call.cameraOn) {
    if (call.videoSender) {
      await call.videoSender.replaceTrack(null).catch(() => {});
    }
    for (const track of call.localStream?.getVideoTracks() || []) {
      track.stop();
      call.localStream.removeTrack(track);
    }
    call.cameraOn = false;
    attachLocalPreview(null);
    renderCameraButton();
    Calls.setCameraState(call.callId, state.user?.uid, false).catch(() => {});
    return;
  }

  try {
    const media = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
    });
    const track = media.getVideoTracks()[0];
    if (!track || !call.videoSender) {
      stopStream(media);
      toast('Не удалось включить камеру', 'error');
      return;
    }
    await call.videoSender.replaceTrack(track);
    if (!call.localStream) call.localStream = new MediaStream();
    call.localStream.addTrack(track);
    call.cameraOn = true;
    attachLocalPreview(call.localStream);
    renderCameraButton();
    Calls.setCameraState(call.callId, state.user?.uid, true).catch(() => {});
  } catch (error) {
    console.error('Не удалось включить камеру:', error);
    toast(mediaErrorMessage(error), 'error');
  }
}

/* ============================================================
 *  Громкая связь / выбор выхода звука
 * ============================================================ */

/** Все доступные выходы звука. */
async function listAudioOutputs() {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((device) => device.kind === 'audiooutput' && device.deviceId);
  } catch (error) {
    return [];
  }
}

/** Направить звук собеседника в выбранное устройство. */
async function applyAudioSink(deviceId) {
  const media = dom.callRemoteVideo;
  if (!media || typeof media.setSinkId !== 'function') return false;
  try {
    await media.setSinkId(deviceId || '');
    applyRemoteStream();
    return true;
  } catch (error) {
    console.warn('Не удалось переключить выход звука:', error);
    return false;
  }
}

/**
 * При старте выбираем динамик, если браузер сообщает конкретный выход.
 * На мобильных наличие setSinkId само по себе ничего не гарантирует: Chrome
 * может не предоставлять через него ни разговорный, ни громкий динамик.
 */
async function prepareAudioOutput() {
  const callId = call.callId;
  const mobile = isMobileDevice();
  call.audioOutputMode = mobile ? 'element' : (canSelectAudioOutput() ? 'sink' : 'element');
  call.speakerSinkId = '';
  call.earpieceSinkId = '';

  if (canSelectAudioOutput()) {
    const outputs = await listAudioOutputs();
    if (!call.active || call.callId !== callId) return;

    const speaker = findSpeakerOutput(outputs);
    const earpiece = findEarpieceOutput(outputs);
    call.speakerSinkId = speaker?.deviceId || '';
    call.earpieceSinkId = earpiece?.deviceId || '';

    // На телефоне используем sink только если список подтверждает, что
    // браузеру доступны реальные маршруты для текущего положения кнопки.
    // Иначе оставляем переключение <video>/<audio>, а не делаем вид, что
    // setSinkId сменил динамик.
    const hasMobileSink = call.speakerOn ? (speaker || earpiece) : earpiece;
    if (!mobile || hasMobileSink) call.audioOutputMode = 'sink';

    if (call.audioOutputMode === 'sink') {
      const deviceId = call.speakerOn ? call.speakerSinkId : call.earpieceSinkId;
      const applied = await applyAudioSink(deviceId);
      if (!applied && mobile) {
        call.audioOutputMode = 'element';
        applyRemoteStream();
      }
    } else {
      applyRemoteStream();
    }
  } else {
    applyRemoteStream();
  }
  renderSpeakerButton();
}

/** Переключить громкую связь: динамик ↔ трубка/наушники. */
async function toggleSpeaker() {
  if (!call.active) return;
  const mobile = isMobileDevice();
  const speakerOn = !call.speakerOn;
  const canRestoreKnownSpeaker = speakerOn && canSelectAudioOutput() && Boolean(call.speakerSinkId);

  if (!mobile && !canSelectAudioOutput()) {
    toast('Переключение звука недоступно на этом устройстве', 'error');
    return;
  }

  if (usesAudioSinkRouting() || canRestoreKnownSpeaker) {
    call.audioOutputMode = 'sink';
    const outputs = await listAudioOutputs();
    if (!call.active) return;

    const speaker = findSpeakerOutput(outputs);
    const earpiece = findEarpieceOutput(outputs);
    if (speaker?.deviceId) call.speakerSinkId = speaker.deviceId;
    if (earpiece?.deviceId) call.earpieceSinkId = earpiece.deviceId;

    if (!speakerOn) {
      if (call.earpieceSinkId) {
        const applied = await applyAudioSink(call.earpieceSinkId);
        if (applied) {
          call.speakerOn = false;
          renderSpeakerButton();
          toast('Громкая связь выключена');
          return;
        }
      }

      // На некоторых браузерах выходы скрыты от enumerateDevices, но
      // пользователь всё ещё может выбрать гарнитуру вручную.
      if (navigator.mediaDevices?.selectAudioOutput) {
        try {
          const chosen = await navigator.mediaDevices.selectAudioOutput();
          if (!call.active) return;
          if (await applyAudioSink(chosen.deviceId)) {
            call.earpieceSinkId = chosen.deviceId;
            call.speakerOn = false;
            renderSpeakerButton();
            toast('Громкая связь выключена');
            return;
          }
        } catch (error) {
          // Пользователь закрыл выбор устройства — оставляем текущий маршрут.
          return;
        }
      }
    } else {
      // Пустой id означает системный выход; на Android он может быть
      // единственным способом вернуться с трубки на динамик.
      const deviceId = call.speakerSinkId || '';
      if (await applyAudioSink(deviceId)) {
        call.speakerOn = true;
        renderSpeakerButton();
        toast('Громкая связь включена');
        return;
      }
    }
  }

  if (!mobile) {
    toast('Не удалось переключить выход звука на этом устройстве', 'error');
    return;
  }
  if (!speakerOn && remoteVideoLive() && !dom.callRemoteAudio) {
    toast('Переключение звука недоступно в видеозвонке');
    return;
  }

  // Если Android Chrome объявил setSinkId, но не предоставил маршрут либо
  // отклонил его, пробуем штатное переключение элементов воспроизведения.
  call.audioOutputMode = 'element';
  call.speakerOn = speakerOn;
  applyRemoteStream();
  renderSpeakerButton();
  toast(call.speakerOn ? 'Громкая связь включена' : 'Громкая связь выключена');
}

function toggleMinimize() {
  if (!call.active) return;
  call.minimized = !call.minimized;
  dom.callWidget.classList.toggle('minimized', call.minimized);
  const label = call.minimized ? 'Развернуть' : 'Свернуть';
  dom.callMinimizeBtn.title = label;
  dom.callMinimizeBtn.setAttribute('aria-label', label);
}

/* ============================================================
 *  Подписки и запуск
 * ============================================================ */

/** Подписка на входящие звонки после входа. */
export function startCallSubscriptions(uid) {
  if (!uid) return;
  if (incomingUid === uid && incomingSubscription) return;
  incomingUid = uid;
  incomingSubscription?.();
  incomingSubscription = Calls.subscribeToIncomingCalls(
    uid,
    handleIncomingMap,
    (error) => console.error('Не удалось подписаться на входящие звонки:', error),
  );
}

/** Снять подписки и завершить активный звонок (выход из аккаунта). */
export function stopCallSubscriptions() {
  incomingUid = null;
  incomingSubscription?.();
  incomingSubscription = null;
  // Не оставляем звонящего ждать: висящий входящий вежливо отклоняем.
  if (incoming) {
    const info = { ...incoming };
    const uid = state.user?.uid;
    hideIncomingCall();
    Calls.finishCall({ callId: info.callId, calleeUid: uid, status: Calls.CALL_STATUS.DECLINED }).catch(() => {});
    window.setTimeout(() => Calls.cleanupCall(info.callId, uid).catch(() => {}), 5000);
  }
  if (call.active) endCall('', Calls.CALL_STATUS.ENDED, true);
  resetCallUi();
  updateCallButtons();
}

/** Навесить обработчики интерфейса звонков. */
export function initCalls() {
  if (!dom.callAudioBtn) return;

  dom.callAudioBtn.addEventListener('click', () => startCall(Calls.CALL_TYPE_AUDIO));
  dom.callVideoBtn.addEventListener('click', () => startCall(Calls.CALL_TYPE_VIDEO));
  dom.callAcceptBtn.addEventListener('click', acceptIncoming);
  dom.callDeclineBtn.addEventListener('click', () => declineIncoming(false));
  dom.callHangupBtn.addEventListener('click', () => endCall('Звонок завершён', Calls.CALL_STATUS.ENDED, true));
  dom.callMuteBtn.addEventListener('click', toggleMute);
  dom.callCameraBtn.addEventListener('click', toggleCamera);
  dom.callSpeakerBtn?.addEventListener('click', toggleSpeaker);
  dom.callMinimizeBtn.addEventListener('click', toggleMinimize);

  // Клик по свёрнутому окну разворачивает его.
  dom.callWidgetHead.addEventListener('click', (event) => {
    if (!call.minimized || event.target.closest('#call-minimize-btn')) return;
    toggleMinimize();
  });

  // Браузеры не дают запускать звук до первого действия пользователя.
  // Слушаем постоянно: на iOS одного первого касания мало, если поток
  // пришёл позже, — тогда звук надо запускать уже во время звонка.
  document.addEventListener('pointerdown', () => {
    ensureAudioContext();
    if (call.active && remotePlaybackPaused()) resumeRemotePlayback();
  }, { capture: true });

  // Браузер сам снимает блокировку экрана, когда вкладка уходит в фон:
  // возвращаем её, пока звонок продолжается.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && wakeLockWanted) requestCallWakeLock();
  });

  resetCallUi();
  updateCallButtons();
}
