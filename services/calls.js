/**
 * Beacon — сервис звонков (сигналинг WebRTC через Realtime Database).
 *
 * Отдельного бэкенда нет: обмен SDP и ICE-кандидатами идёт через RTDB,
 * а медиа — напрямую между браузерами по WebRTC.
 *
 * Структура узлов:
 *
 *   /calls/$callId
 *     callerUid, calleeUid       uid участников
 *     type                       'audio' | 'video'
 *     status                     'ringing' | 'accepted' | 'declined' | 'ended' | 'missed'
 *     offer                      { type: 'offer', sdp, from }
 *     answer                     { type: 'answer', sdp, from }
 *     callerCandidates/$pushId   ICE-кандидаты звонящего
 *     calleeCandidates/$pushId   ICE-кандидаты принимающего
 *     camera/$uid                true | false — включена ли камера у участника
 *     createdAt                  serverTimestamp()
 *     acceptedAt, endedAt        serverTimestamp()
 *
 *   /incoming_calls/$calleeUid/$callId
 *     { callId, callerUid, calleeUid, type, status, createdAt }
 *
 * Служебные данные звонка (SDP и ICE) удаляются сразу после завершения,
 * а сама ветка /calls/$callId — с небольшой задержкой, чтобы вторая сторона
 * успела увидеть финальный статус.
 */
import {
  ref,
  get,
  set,
  update,
  push,
  remove,
  onValue,
  onChildAdded,
  onDisconnect,
  serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/13.0.0/firebase-database.js';
import { db } from '../firebase-config.js?v=26.12.11.01';

/** Типы звонка. */
export const CALL_TYPE_AUDIO = 'audio';
export const CALL_TYPE_VIDEO = 'video';

/** Статусы звонка. */
export const CALL_STATUS = Object.freeze({
  RINGING: 'ringing',
  ACCEPTED: 'accepted',
  DECLINED: 'declined',
  ENDED: 'ended',
  MISSED: 'missed',
});

/** Сколько секунд звоним, пока собеседник не ответил. */
export const CALL_RING_TIMEOUT = 38;

/**
 * STUN помогает браузерам узнать свой внешний адрес. Этого достаточно,
 * когда хотя бы у одной стороны «белый» IP и NAT не слишком строгий.
 * Google и Cloudflare в части сетей (мобильный интернет, некоторые
 * провайдеры) недоступны, поэтому третий сервер — запасной.
 */
const STUN_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: ['stun:stun.cloudflare.com:3478'] },
  { urls: ['stun:relay1.expressturn.com:3478'] },
];

/**
 * TURN-релей — единственный способ соединить звонок между разными сетями,
 * когда обе стороны за «серым» IP (мобильный интернет, CGNAT, гостевой
 * или корпоративный Wi-Fi): напрямую до такой сети не достучаться,
 * и весь трафик идёт через релей.
 *
 * Как включить (карта не нужна):
 *   1. Зарегистрироваться на expressturn.com — бесплатный тариф,
 *      только email.
 *   2. В личном кабинете скопировать username и credential (пароль).
 *   3. Вписать их в поля ниже и выложить файлы на сайт.
 *
 * Пока строки пустые, TURN не используется и звонки идут напрямую —
 * внутри одной сети это работает, между разными сетями часто нет.
 * Вместо ExpressTURN подойдёт любой TURN-сервис: достаточно заменить
 * urls и данные доступа.
 */
const TURN_SERVER = {
  urls: [
    'turn:relay1.expressturn.com:3478?transport=udp',
    'turn:relay1.expressturn.com:3478?transport=tcp',
  ],
  username: '',
  credential: '',
};

/**
 * Единая точка правды: этот список уходит в RTCPeerConnection.
 * TURN подключается сам, как только в нём появятся логин и пароль.
 */
export const ICE_SERVERS = TURN_SERVER.username && TURN_SERVER.credential
  ? [...STUN_SERVERS, TURN_SERVER]
  : STUN_SERVERS;

/** Привести тип звонка к допустимому значению. */
function normalizeType(type) {
  return type === CALL_TYPE_VIDEO ? CALL_TYPE_VIDEO : CALL_TYPE_AUDIO;
}

/** Новый id звонка (ключ push в /calls). */
export function createCallId() {
  return push(ref(db, 'calls')).key;
}

/**
 * Создать звонок и входящее оповещение.
 * Сначала пишется сама ветка звонка, затем — /incoming_calls/$calleeUid.
 * Если входящее записать не удалось (например, правила ещё не опубликованы),
 * ветка звонка удаляется, чтобы не оставлять «висящий» вызов.
 */
export async function createCall({ callId, callerUid, calleeUid, type }) {
  if (!callId || !callerUid || !calleeUid) throw new Error('Некорректные участники звонка');
  const callType = normalizeType(type);

  try {
    await set(ref(db, `calls/${callId}`), {
      callerUid,
      calleeUid,
      type: callType,
      status: CALL_STATUS.RINGING,
      createdAt: serverTimestamp(),
      camera: { [callerUid]: callType === CALL_TYPE_VIDEO },
    });

    await set(ref(db, `incoming_calls/${calleeUid}/${callId}`), {
      callId,
      callerUid,
      calleeUid,
      type: callType,
      status: CALL_STATUS.RINGING,
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    await remove(ref(db, `calls/${callId}`)).catch(() => {});
    throw error;
  }
}

/** Записать SDP Offer звонящего. */
export async function writeOffer(callId, description, fromUid = '') {
  await set(ref(db, `calls/${callId}/offer`), {
    type: 'offer',
    sdp: description.sdp,
    from: fromUid || '',
  });
}

/** Записать SDP Answer принимающего. */
export async function writeAnswer(callId, description, fromUid = '') {
  await set(ref(db, `calls/${callId}/answer`), {
    type: 'answer',
    sdp: description.sdp,
    from: fromUid || '',
  });
}

/** Обновить статус звонка и отметку времени. */
export async function updateCallStatus(callId, status) {
  const payload = { status };
  if (status === CALL_STATUS.ACCEPTED) payload.acceptedAt = serverTimestamp();
  if (status === CALL_STATUS.ENDED || status === CALL_STATUS.DECLINED || status === CALL_STATUS.MISSED) {
    payload.endedAt = serverTimestamp();
  }
  await update(ref(db, `calls/${callId}`), payload);
}

/** Состояние камеры участника: /calls/$callId/camera/$uid. */
export async function setCameraState(callId, uid, enabled) {
  if (!callId || !uid) return;
  await set(ref(db, `calls/${callId}/camera/${uid}`), Boolean(enabled));
}

/** Прочитать звонок один раз. */
export async function getCall(callId) {
  const snapshot = await get(ref(db, `calls/${callId}`));
  return snapshot.val() || null;
}

/** Подписка на данные звонка. */
export function subscribeToCall(callId, onChange, onError = null) {
  return onValue(
    ref(db, `calls/${callId}`),
    (snapshot) => onChange(snapshot.val() || null),
    (error) => {
      console.error(`Ошибка подписки на звонок ${callId}:`, error);
      if (onError) onError(error);
    },
  );
}

/**
 * Подписка на входящие звонки пользователя.
 * @param {(map: object) => void} onChange — карта callId -> данные
 */
export function subscribeToIncomingCalls(uid, onChange, onError = null) {
  return onValue(
    ref(db, `incoming_calls/${uid}`),
    (snapshot) => onChange(snapshot.val() || {}),
    (error) => {
      console.error('Ошибка подписки на входящие звонки:', error);
      if (onError) onError(error);
    },
  );
}

/** Удалить входящее оповещение конкретного звонка. */
export async function removeIncomingCall(calleeUid, callId) {
  if (!calleeUid || !callId) return;
  await remove(ref(db, `incoming_calls/${calleeUid}/${callId}`));
}

/**
 * Подписка на ICE-кандидаты второй стороны.
 * onChildAdded сразу отдаёт уже накопленные кандидаты и затем новые.
 */
export function subscribeToCandidates(callId, side, onCandidate, onError = null) {
  const path = side === 'callerCandidates' ? 'callerCandidates' : 'calleeCandidates';
  return onChildAdded(
    ref(db, `calls/${callId}/${path}`),
    (snapshot) => {
      const candidate = snapshot.val();
      if (candidate) onCandidate(candidate);
    },
    (error) => {
      console.error(`Ошибка подписки на ICE-кандидаты ${path}:`, error);
      if (onError) onError(error);
    },
  );
}

/**
 * Отправить свой ICE-кандидат.
 * В правилах базы у кандидата допустимы только строковые поля и числовой
 * sdpMLineIndex, поэтому пустые (null) поля не отправляем: иначе запись
 * будет отклонена и кандидат потеряется.
 */
export async function sendCandidate(callId, side, candidate) {
  if (!callId || !candidate) return;
  const path = side === 'callerCandidates' ? 'callerCandidates' : 'calleeCandidates';
  const raw = typeof candidate.toJSON === 'function' ? candidate.toJSON() : candidate;
  if (typeof raw?.candidate !== 'string' || !raw.candidate) return;
  const payload = { candidate: raw.candidate };
  if (typeof raw.sdpMid === 'string' && raw.sdpMid) payload.sdpMid = raw.sdpMid;
  if (Number.isInteger(raw.sdpMLineIndex) && raw.sdpMLineIndex >= 0) payload.sdpMLineIndex = raw.sdpMLineIndex;
  if (typeof raw.usernameFragment === 'string' && raw.usernameFragment) payload.usernameFragment = raw.usernameFragment;
  await push(ref(db, `calls/${callId}/${path}`), payload);
}

/**
 * Завершить звонок: финальный статус, очистка SDP/ICE и входящего оповещения.
 * Саму ветку звонка удаляет cleanupCall() с задержкой — обе стороны должны
 * успеть получить финальный статус.
 */
export async function finishCall({ callId, calleeUid, status = CALL_STATUS.ENDED }) {
  if (!callId) return;
  await cancelCallDisconnect(callId, calleeUid).catch(() => {});
  await updateCallStatus(callId, status).catch(() => {});
  await clearSignaling(callId).catch(() => {});
  if (calleeUid) await removeIncomingCall(calleeUid, callId).catch(() => {});
}

/** Удалить временные SDP/ICE-данные звонка. */
export async function clearSignaling(callId) {
  if (!callId) return;
  await Promise.allSettled(
    ['offer', 'answer', 'callerCandidates', 'calleeCandidates']
      .map((key) => remove(ref(db, `calls/${callId}/${key}`))),
  );
}

/** Полностью удалить ветку звонка и входящее оповещение. */
export async function cleanupCall(callId, calleeUid) {
  if (!callId) return;
  await remove(ref(db, `calls/${callId}`)).catch(() => {});
  if (calleeUid) await removeIncomingCall(calleeUid, callId).catch(() => {});
}

/**
 * Защита от зависаний: при закрытии вкладки или потере интернета
 * звонок помечается завершённым, а сигнальные данные удаляются.
 * @returns {() => void} функция отписки от .info/connected
 */
export function setupCallDisconnect({ callId, calleeUid }) {
  if (!callId || !calleeUid) return () => {};
  const callRef = ref(db, `calls/${callId}`);
  const incomingRef = ref(db, `incoming_calls/${calleeUid}/${callId}`);
  const signalRefs = ['offer', 'answer', 'callerCandidates', 'calleeCandidates']
    .map((key) => ref(db, `calls/${callId}/${key}`));

  return onValue(
    ref(db, '.info/connected'),
    (snapshot) => {
      if (snapshot.val() !== true) return;
      onDisconnect(callRef)
        .update({ status: CALL_STATUS.ENDED, endedAt: serverTimestamp() })
        .catch((error) => console.warn('Не удалось настроить onDisconnect звонка:', error));
      onDisconnect(incomingRef)
        .remove()
        .catch((error) => console.warn('Не удалось настроить onDisconnect входящего:', error));
      for (const signalRef of signalRefs) {
        onDisconnect(signalRef)
          .remove()
          .catch((error) => console.warn('Не удалось настроить onDisconnect сигналинга:', error));
      }
    },
    (error) => console.warn('Ошибка подписки на .info/connected для звонка:', error),
  );
}

/** Снять обработчики onDisconnect после нормального завершения звонка. */
export async function cancelCallDisconnect(callId, calleeUid) {
  if (!callId) return;
  const refs = [
    ref(db, `calls/${callId}`),
    ref(db, `calls/${callId}/offer`),
    ref(db, `calls/${callId}/answer`),
    ref(db, `calls/${callId}/callerCandidates`),
    ref(db, `calls/${callId}/calleeCandidates`),
  ];
  if (calleeUid) refs.push(ref(db, `incoming_calls/${calleeUid}/${callId}`));
  await Promise.allSettled(refs.map((item) => onDisconnect(item).cancel()));
}
