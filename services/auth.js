import { disablePush } from './push.js?v=26.12.21.01';
/**
 * Beacon — сервис авторизации.
 *
 * Firebase Auth используется только как «паспорт»:
 *  - Email/Password или Google (Google даёт только email и подтверждение входа);
 *  - профиль (юзернейм, имя, фамилия, био) пользователь заполняет сам —
 *    см. onboarding и редактирование профиля в app.js.
 *
 * В /users/$uid здесь создаётся только базовый узел { createdAt }, остальные
 * поля пишет services/chat.js (updateUserProfile). Email аккаунта лежит
 * отдельно, в /user_emails/$uid: его читает только сам пользователь и root.
 */
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithCredential,
  linkWithPopup,
  linkWithCredential,
  unlink,
  updatePassword,
  sendPasswordResetEmail,
  reauthenticateWithCredential,
  EmailAuthProvider,
  GoogleAuthProvider,
  signOut,
  deleteUser,
  onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/13.0.0/firebase-auth.js';
import { ref, get, set, update, serverTimestamp } from 'https://www.gstatic.com/firebasejs/13.0.0/firebase-database.js';
import { auth, db } from '../firebase-config.js?v=26.12.21.01';
import { apiUrl } from '../push-config.js?v=26.12.21.01';
import { hasInviteGrant } from './invites.js?v=26.12.21.01';

/** Провайдер входа через Google (только email + вход, без профиля). */
const googleProvider = new GoogleAuthProvider();

/** Текущее время в unix-секундах (формат timestamp из structure-template.json). */
const nowSeconds = () => Math.floor(Date.now() / 1000);

/**
 * Подписка на изменение состояния авторизации.
 * Управляет роутингом экранов в app.js.
 * @param {(user: object|null) => void} callback
 * @returns {() => void} функция отписки
 */
export function watchAuthState(callback) {
  return onAuthStateChanged(auth, callback);
}

/**
 * Регистрация по email/паролю.
 * Имя/юзернейм пользователь укажет отдельным шагом (onboarding).
 * @returns {Promise<object>} Firebase user
 */
export async function registerWithEmail(email, password) {
  const credential = await createUserWithEmailAndPassword(auth, String(email).trim(), password);
  return credential.user;
}

/**
 * Вход по email/паролю.
 * @returns {Promise<object>} Firebase user
 */
export async function loginWithEmail(email, password) {
  const credential = await signInWithEmailAndPassword(auth, String(email).trim(), password);
  return credential.user;
}

/** Похоже ли значение на email (для регистрации нужен именно он). */
export function isEmailAddress(value) {
  // Точную проверку делает Firebase Auth; здесь важно отличить email
  // от @username, а не отклонить необычный, но допустимый адрес.
  return /^[^\s@]+@[^\s@]+$/.test(String(value || '').trim());
}

/** Нормализовать юзернейм для входа: без «@», в нижнем регистре. */
function normalizeLoginUsername(value) {
  return String(value || '').trim().replace(/^@+/, '').toLowerCase();
}

/**
 * Найти email для входа по email или @username.
 * Email юзернейма лежит в закрытом узле /user_emails/$uid, поэтому его
 * отдаёт бэкенд (/api/login-email) — сам клиент до входа его не читает.
 * @param {string} identifier — email или @username
 * @returns {Promise<string>} email для Firebase Auth
 */
export async function resolveLoginEmail(identifier) {
  const raw = String(identifier || '').trim();
  if (!raw) throw new Error('Введите email или юзернейм');
  if (isEmailAddress(raw)) return raw.toLowerCase();

  const username = normalizeLoginUsername(raw);
  if (!/^[a-z0-9_]{3,32}$/.test(username)) {
    throw new Error('Введите email или @username (3–32 символа: a–z, 0–9, «_»)');
  }

  let response;
  try {
    response = await fetch(apiUrl(`/api/login-email?username=${encodeURIComponent(username)}`), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    console.warn('Не удалось обратиться к /api/login-email:', error);
    throw new Error('Не удалось определить почту для @username — войдите по email');
  }

  if (response.status === 404) throw new Error('Пользователь с таким юзернеймом не найден');
  if (!response.ok) throw new Error('Вход по юзернейму временно недоступен — войдите по email');

  const data = await response.json().catch(() => null);
  const email = String(data?.email || '').trim().toLowerCase();
  if (!email) throw new Error('Пользователь с таким юзернеймом не найден');
  return email;
}

/**
 * Вход по email или @username + пароль.
 * Для юзернейма сначала находим email через бэкенд, затем отдаём его
 * Firebase Auth — сам Firebase про юзернеймы не знает.
 */
export async function loginWithIdentifier(identifier, password) {
  const email = await resolveLoginEmail(identifier);
  return loginWithEmail(email, password);
}

/**
 * Отправить письмо со ссылкой для сброса пароля.
 * Письмо шлёт Firebase Auth по своему шаблону; по ссылке пользователь
 * задаёт новый пароль, не зная старого. Сброс возможен только по почте,
 * поэтому @username сначала превращаем в email.
 * @param {string} identifier — email или @username
 * @returns {Promise<string>} адрес, на который ушло письмо
 */
export async function sendPasswordReset(identifier) {
  const email = await resolveLoginEmail(identifier);
  await sendPasswordResetEmail(auth, email);
  return email;
}

/**
 * Отправить письмо для сброса пароля текущему пользователю
 * (кнопка в «Настройки → Безопасность»).
 * @returns {Promise<string>} адрес аккаунта
 */
export async function sendPasswordResetToCurrentUser() {
  const user = auth.currentUser;
  if (!user) throw new Error('Сначала войдите в аккаунт');
  const email = String(user.email || '').trim().toLowerCase();
  if (!email) throw new Error('У аккаунта нет email — письмо отправить некуда');
  await sendPasswordResetEmail(auth, email);
  return email;
}

/**
 * Вход через Google (всплывающее окно).
 * Если такой email уже занят аккаунтом с паролем
 * (auth/account-exists-with-different-credential) — не ошибка, а просьба
 * подтвердить личность: возвращаем { needsLink, email, pendingCredential },
 * чтобы app.js запросил пароль и привязал Google к существующему аккаунту.
 * @returns {Promise<{user?: object, needsLink?: boolean, email?: string, pendingCredential?: object|null}>}
 */
export async function loginWithGoogle() {
  try {
    const credential = await signInWithPopup(auth, googleProvider);
    return { user: credential.user };
  } catch (error) {
    if (error?.code === 'auth/account-exists-with-different-credential') {
      return {
        needsLink: true,
        email: error.customData?.email || '',
        pendingCredential: GoogleAuthProvider.credentialFromError(error),
      };
    }
    throw error;
  }
}

/**
 * Завершить привязку Google к существующему аккаунту: вход по паролю,
 * затем linkWithCredential с «отложенной» Google-креденшл.
 * @returns {Promise<object>} Firebase user
 */
export async function completeGoogleLink(email, password, pendingCredential) {
  if (!pendingCredential) throw new Error('Данные Google потерялись — попробуйте вход заново');
  const passwordCredential = EmailAuthProvider.credential(String(email).trim(), password);
  const userCredential = await signInWithCredential(auth, passwordCredential);
  await linkWithCredential(userCredential.user, pendingCredential);
  return userCredential.user;
}

/**
 * Список привязанных способов входа текущего пользователя.
 * @returns {string[]} например ['password', 'google.com']
 */
export function getLinkedProviders() {
  const providers = auth.currentUser?.providerData || [];
  return [...new Set(providers.map((item) => item.providerId))];
}

/**
 * Привязать Google к текущему аккаунту — входить можно будет и паролем,
 * и через Google.
 * @returns {Promise<object>} Firebase user
 */
export async function linkGoogle() {
  if (!auth.currentUser) throw new Error('Сначала войдите в аккаунт');
  const credential = await linkWithPopup(auth.currentUser, googleProvider);
  return credential.user;
}

/**
 * Привязать пароль (email) к аккаунту, созданному другим способом входа
 * (например, только через Google). После этого вход возможен любым способом.
 * @param {string} newPassword — минимум 6 символов
 * @returns {Promise<object>} Firebase user
 */
export async function linkPassword(newPassword) {
  if (!auth.currentUser) throw new Error('Сначала войдите в аккаунт');
  const email = auth.currentUser.email;
  if (!email) throw new Error('У аккаунта нет email — пароль привязать нельзя');
  const credential = EmailAuthProvider.credential(email, String(newPassword || ''));
  const result = await linkWithCredential(auth.currentUser, credential);
  return result.user;
}

/**
 * Сменить пароль текущего аккаунта. Firebase требует недавнюю
 * аутентификацию, поэтому сначала подтверждаем текущий пароль.
 * @param {string} currentPassword — текущий пароль
 * @param {string} newPassword — новый пароль (минимум 6 символов)
 * @returns {Promise<object>} Firebase user
 */
export async function changePassword(currentPassword, newPassword) {
  if (!auth.currentUser) throw new Error('Сначала войдите в аккаунт');
  const email = auth.currentUser.email;
  if (!email) throw new Error('У аккаунта нет email — пароль изменить нельзя');
  const hasPassword = auth.currentUser.providerData.some((provider) => provider.providerId === 'password');
  if (!hasPassword) throw new Error('Сначала задайте пароль в разделе «Способы входа»');

  const cleanNew = String(newPassword || '');
  if (cleanNew.length < 6) throw new Error('Пароль — минимум 6 символов');

  const credential = EmailAuthProvider.credential(email, String(currentPassword || ''));
  try {
    await reauthenticateWithCredential(auth.currentUser, credential);
  } catch (error) {
    if (error?.code === 'auth/invalid-credential' || error?.code === 'auth/wrong-password') {
      const wrong = new Error('Неверный текущий пароль');
      wrong.code = 'auth/wrong-password';
      throw wrong;
    }
    throw error;
  }

  await updatePassword(auth.currentUser, cleanNew);
  return auth.currentUser;
}

/**
 * Отвязать способ входа. Нельзя отвязать единственный оставшийся.
 * @param {string} providerId — 'password' | 'google.com'
 */
export async function unlinkProvider(providerId) {
  if (!auth.currentUser) throw new Error('Сначала войдите в аккаунт');
  const providers = getLinkedProviders();
  if (providers.length < 2) throw new Error('Это единственный способ входа — отвязать нельзя');
  if (!providers.includes(providerId)) throw new Error('Этот способ входа не привязан');
  return unlink(auth.currentUser, providerId);
}

/** Сколько ждать отключения push при выходе. */
const DISABLE_PUSH_WAIT_MS = 3000;

/** Выход из аккаунта. */
export async function logout() {
  // Без сети push-токен не удалить, а выйти нужно всё равно: воркер умолкнет
  // и так — после выхода у него нет владельца (см. push.js).
  await Promise.race([
    disablePush().catch((error) => console.warn('Не удалось отключить push:', error)),
    new Promise((resolve) => setTimeout(resolve, DISABLE_PUSH_WAIT_MS)),
  ]);
  return signOut(auth);
}

/**
 * Удалить текущий вход Firebase Auth. Данные RTDB к этому моменту уже
 * должны быть стёрты: после удаления пользователя писать в базу нельзя.
 * Firebase может потребовать недавний вход (auth/requires-recent-login).
 * @returns {Promise<void>}
 */
export async function deleteCurrentAccount() {
  if (!auth.currentUser) throw new Error('Сначала войдите в аккаунт');
  await deleteUser(auth.currentUser);
}

/**
 * Создать базовый узел /users/$uid = { createdAt }, если его ещё нет,
 * и поддерживать в актуальном состоянии закрытый узел /user_emails/$uid.
 * Остальные поля профиля намеренно не трогает — их заполняет пользователь.
 *
 * Новый аккаунт создаётся только при наличии подтверждения инвайта
 * (/user_invites/$uid). Иначе выбрасываем ошибку beacon/invite-required:
 * приложение покажет экран ввода инвайт-кода.
 *
 * @param {object} user — Firebase Auth user
 * @returns {Promise<object|null>} текущий узел пользователя
 */
export async function ensureUserRecord(user) {
  if (!user) return null;

  const userRef = ref(db, `users/${user.uid}`);
  const snapshot = await get(userRef);
  const email = (user.email || '').toLowerCase();

  if (!snapshot.exists()) {
    const invited = await hasInviteGrant(user.uid);
    if (!invited) {
      const error = new Error('Для регистрации нужен инвайт-код');
      error.code = 'beacon/invite-required';
      throw error;
    }
    const record = { createdAt: nowSeconds() };
    await set(userRef, record);
    if (email) {
      await set(ref(db, `user_emails/${user.uid}`), { email, updatedAt: serverTimestamp() });
    }
    return record;
  }

  const existing = snapshot.val() || {};
  // Удалённый аккаунт остаётся в /users только как подпись к сообщениям.
  // Не возвращаем ему email и не восстанавливаем индекс входа.
  if (existing.deleted === true) return existing;

  // Почта — в закрытом узле, индекс входа — только uid. Заодно убираем
  // legacy email из публичного профиля (правила запрещают его запись).
  const updates = {};
  if (email) updates[`user_emails/${user.uid}`] = { email, updatedAt: serverTimestamp() };
  if (existing.email) updates[`users/${user.uid}/email`] = null;
  const username = String(existing.username || '').trim().toLowerCase();
  if (username) updates[`login_index/${username}`] = { uid: user.uid };
  if (Object.keys(updates).length) {
    // Вспомогательные записи: не задерживаем из-за них восстановление сессии.
    update(ref(db), updates)
      .catch((error) => console.warn('Не удалось обновить почту и индекс входа:', error));
  }

  return existing;
}

/** Человекочитаемые сообщения об ошибках Firebase Auth. */
const AUTH_ERROR_MESSAGES = {
  'auth/email-already-in-use': 'Этот email уже зарегистрирован',
  'auth/invalid-email': 'Некорректный email',
  'auth/weak-password': 'Слишком слабый пароль (минимум 6 символов)',
  'auth/missing-password': 'Введите пароль',
  'auth/missing-email': 'Введите email',
  'auth/user-not-found': 'Пользователь не найден',
  'auth/wrong-password': 'Неверный пароль',
  'auth/invalid-credential': 'Неверный email или пароль',
  'auth/too-many-requests': 'Слишком много попыток входа. Попробуйте позже',
  'auth/network-request-failed': 'Проблема с сетью. Проверьте подключение',
  'auth/popup-closed-by-user': 'Окно входа было закрыто',
  'auth/cancelled-popup-request': 'Окно входа было закрыто',
  'auth/popup-blocked': 'Браузер заблокировал всплывающее окно',
  'auth/operation-not-allowed': 'Этот способ входа не включён в Firebase Console',
  'auth/unauthorized-domain': 'Домен не авторизован в Firebase Console',
  'auth/account-exists-with-different-credential': 'Этот email уже привязан другим способом входа',
  'auth/provider-already-linked': 'Этот способ входа уже привязан',
  'auth/credential-already-in-use': 'Этот аккаунт уже привязан к другому пользователю',
  'auth/requires-recent-login': 'Войдите заново, чтобы изменить пароль или способы входа',
};

/**
 * Преобразовать ошибку Firebase Auth в понятный текст.
 * @param {Error & {code?: string}} error
 */
export function getAuthErrorMessage(error) {
  if (!error) return 'Неизвестная ошибка';
  return AUTH_ERROR_MESSAGES[error.code] || error.message || 'Что-то пошло не так';
}
