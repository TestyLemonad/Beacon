/**
 * Beacon — точка входа UI.
 *
 * Раньше весь интерфейс жил в этом файле одним модулем. Теперь он разложен
 * по папке ui/: состояние, DOM-ссылки, утилиты и экраны. Здесь только
 * подключение модулей и запуск обработчиков в том же порядке, что и раньше.
 */

import { startAppWorker } from './services/app-worker.js?v=26.12.21.01';
import { initAccess } from './ui/access.js?v=26.12.21.01';
import { initAdminTarget } from './ui/admin-target.js?v=26.12.21.01';
import { initAdminUsernames } from './ui/admin-usernames.js?v=26.12.21.01';
import { initAuthScreen } from './ui/auth-screen.js?v=26.12.21.01';
import { initChatList } from './ui/chat-list.js?v=26.12.21.01';
import { initChatListMenu } from './ui/chat-list-menu.js?v=26.12.21.01';
import { initChatMenu } from './ui/chat-menu.js?v=26.12.21.01';
import { initChatSettings } from './ui/chat-settings.js?v=26.12.21.01';
import { initChatView } from './ui/chat-view.js?v=26.12.21.01';
import { initCalls } from './ui/calls.js?v=26.12.21.01';
import { initComposer } from './ui/composer.js?v=26.12.21.01';
import { initConnectionBar } from './ui/connection-bar.js?v=26.12.21.01';
import { initExtras } from './ui/extras.js?v=26.12.21.01';
import { initHotkeys } from './ui/hotkeys.js?v=26.12.21.01';
import { initInstallApp } from './ui/install-app.js?v=26.12.21.01';
import { initMessageMenu } from './ui/message-menu.js?v=26.12.21.01';
import { initNewChat } from './ui/new-chat.js?v=26.12.21.01';
import { initPrefs } from './ui/prefs.js?v=26.12.21.01';
import { initProfileModal } from './ui/profile-modal.js?v=26.12.21.01';
import { initSearch } from './ui/search.js?v=26.12.21.01';
import { initStatusAdmin } from './ui/status-admin.js?v=26.12.21.01';
import { startRouter } from './ui/router.js?v=26.12.21.01';

/**
 * Держать высоту экрана по видимой области.
 *
 * На мобильных экранная клавиатура не меняет layout viewport: страница просто
 * прокручивается к полю ввода, и шапка уезжает за верхний край. Берём высоту
 * из visualViewport (она уменьшается вместе с клавиатурой) и возвращаем
 * страницу в начало — шапка остаётся на месте, поле ввода видно.
 */
function initViewportHeight() {
  const root = document.documentElement;
  let frame = 0;

  const apply = () => {
    frame = 0;
    const height = window.visualViewport?.height || window.innerHeight;
    if (height > 0) root.style.setProperty('--app-height', `${Math.round(height)}px`);
    // Клавиатура закрывает жестовую полосу iPhone: отступ под неё над клавиатурой не нужен.
    root.classList.toggle('keyboard-open', window.innerHeight - height > 120);
    if (window.scrollY !== 0) window.scrollTo(0, 0);
  };

  const schedule = () => {
    if (frame) return;
    frame = window.requestAnimationFrame(apply);
  };

  apply();
  window.addEventListener('resize', schedule);
  window.addEventListener('orientationchange', schedule);
  window.visualViewport?.addEventListener('resize', schedule);
  window.visualViewport?.addEventListener('scroll', schedule);
}

// --- Обработчики интерфейса ---
// Порядок повторяет прежний файл: экраны входа, чаты, настройки, меню и лента.

initViewportHeight();
initAuthScreen();
initStatusAdmin();
initChatList();
initAccess();
initPrefs();
initAdminTarget();
initAdminUsernames();
initChatListMenu();
initExtras();
initNewChat();
initProfileModal();
initSearch();
initChatSettings();
initHotkeys();
initComposer();
initChatView();
initCalls();
initChatMenu();
initMessageMenu();
initConnectionBar();
initInstallApp();

// --- Маршрутизация по состоянию авторизации ---
startRouter();

// --- Запуск без сети ---
// После загрузки страницы: сохранение файлов не должно спорить с ней за сеть.
if (document.readyState === 'complete') startAppWorker();
else window.addEventListener('load', startAppWorker, { once: true });
