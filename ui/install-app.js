import { dom } from './dom.js?v=26.12.21.01';
import { toast } from './utils.js?v=26.12.21.01';

/**
 * Кнопка «Установить приложение» в настройках
 */

let installEvent = null; // отложенное предложение браузера установить приложение

/** Открыто ли приложение уже установленным, в своём окне. */
function isInstalled() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

/** iPhone и iPad предложения не присылают: приложение добавляют из меню Safari. */
const isIos = 'standalone' in navigator;

function renderInstallButton() {
  dom.prefsInstallBtn.classList.toggle('hidden', isInstalled() || !(installEvent || isIos));
}

async function installClick() {
  if (!installEvent) {
    toast('Нажмите «Поделиться» и выберите «На экран „Домой“»');
    return;
  }
  // Предложением можно воспользоваться только один раз.
  const event = installEvent;
  installEvent = null;
  try {
    await event.prompt();
    await event.userChoice;
  } catch (error) {
    console.warn('Не удалось показать установку:', error);
  }
  renderInstallButton();
}

// Событие может прийти до init-функций, поэтому ловим его при загрузке модуля.
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault(); // свою кнопку показываем вместо всплывающей плашки браузера
  installEvent = event;
  renderInstallButton();
});
window.addEventListener('appinstalled', () => {
  installEvent = null;
  renderInstallButton();
  toast('Beacon установлен', 'success');
});

/** Навесить обработчики интерфейса этого модуля. */
export function initInstallApp() {
  dom.prefsInstallBtn.addEventListener('click', installClick);
  window.matchMedia('(display-mode: standalone)').addEventListener('change', renderInstallButton);
  renderInstallButton();
}
