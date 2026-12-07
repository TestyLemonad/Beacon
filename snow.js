/**
 * Beacon — зимний снег на всех страницах.
 *
 * Снег включается, только если в корне сайта лежит файл `.snow`. Файл
 * `.nosnow` в директории страницы (или любого её родителя вплоть до корня)
 * выключает снег точечно: в этой директории и всех вложенных. Корневой
 * `.nosnow` выключает эффект на всём сайте. Зимой достаточно удалить `.snow`,
 * а к следующей зиме — просто создать его заново; сборка не меняется.
 *
 * Флаги читаются обычным fetch мимо `?v=`: файл проверяется при каждом
 * открытии страницы, поэтому включать и выключать снег можно без новой
 * версии статики. Системная настройка «уменьшить движение» намеренно
 * не учитывается — эффект работает всегда, пока включён флагами.
 *
 * Модуль самостоятельный: подключается тегом `<script type="module">`
 * на каждой странице, не зависит от Firebase и app.js и запускает себя сам.
 * Экспорт `initSnow` нужен, если когда-нибудь понадобится включить эффект
 * вручную; повторным вызовом он не дублируется.
 *
 * Снег рисуется одним лёгким canvas поверх интерфейса (класс `.snow-canvas`
 * в styles.css): он не перехватывает мышь и касания (`pointer-events: none`),
 * учитывает плотность пикселей не выше 2× и останавливается, пока вкладка
 * скрыта.
 *
 * CSS импортировать в JS нельзя: браузер грузит модули по MIME-типу
 * JavaScript и отвергает модуль, который тянет за собой .css. Поэтому
 * стили снега добавляются тегом <link> из самого кода (см. ensureStyles) —
 * именно после того, как флаги подтвердили, что снег включён.
 */

/** Скорость и размеры подобраны так, чтобы снег был заметным, но не мешал. */
const MIN_FLAKES = 40;
const MAX_FLAKES = 240;
/** Одна снежинка на столько квадратных пикселей экрана. */
const FLAKE_AREA = 14000;
/** Потолок для тач-устройств: на телефонах снега меньше, чтобы не тормозило. */
const MAX_FLAKES_TOUCH = 120;

/** Имя файла-включателя в корне сайта. */
const SNOW_FLAG = '.snow';
/** Имя файла-выключателя в директории страницы. */
const NO_SNOW_FLAG = '.nosnow';
/**
 * Адрес styles.css рядом с модулем. Версию берём у самого snow.js из `?v=`:
 * tools/version.mjs проставляет её же, поэтому кеш стилей совпадает с кешем кода.
 */
const STYLES_HREF = (() => {
  const href = new URL('./styles.css', import.meta.url);
  href.search = new URL(import.meta.url).search;
  return href.href;
})();

/** Случайное число в диапазоне [min, max). */
function rand(min, max) {
  return min + Math.random() * (max - min);
}

/**
 * Существует ли файл `name` в директории `dir` сайта.
 *
 * Файл считается существующим только при успешном ответе (2xx). GitHub Pages
 * без `.nojekyll` не раздаёт файлы, начинающиеся с точки: они отвечают 404,
 * и снег просто остаётся выключенным. Тело ответа не нужно — отменяем загрузку,
 * важен только статус.
 */
async function fileExists(dir, name) {
  try {
    const response = await fetch(new URL(name, dir), { cache: 'no-store' });
    response.body?.cancel().catch(() => {});
    return response.ok;
  } catch {
    // Сети нет или запрос заблокирован — флага тоже нет.
    return false;
  }
}

/** Директория текущей страницы: `/`, `/dashboard/`, `/a/b/`. */
function pageDir() {
  return new URL('./', window.location.href);
}

/** Директория страницы и все её родители вплоть до корня сайта. */
function ancestorDirs(dir) {
  const dirs = [];
  let current = dir;
  while (true) {
    dirs.push(current);
    if (current.pathname === '/') break;
    current = new URL('../', current);
  }
  return dirs;
}

/**
 * Разрешён ли снег на текущей странице.
 *
 * Нужен `.snow` в корне, и ни в одной директории от корня до страницы
 * не должно лежать `.nosnow`.
 */
async function snowAllowed() {
  const dirs = ancestorDirs(pageDir());
  const [snow, ...noSnow] = await Promise.all([
    fileExists(new URL('/', dirs[0].origin), SNOW_FLAG),
    ...dirs.map((dir) => fileExists(dir, NO_SNOW_FLAG)),
  ]);
  return snow && !noSnow.some(Boolean);
}

/** Новая снежинка; `spread` — заполнить весь экран при первом запуске. */
function newFlake(width, height, spread) {
  const depth = rand(0.35, 1); // 0.35 — далёкая мелкая, 1 — близкая крупная
  return {
    x: rand(-20, width + 20),
    y: spread ? rand(-height, height) : rand(-40, -8),
    radius: rand(0.9, 2.4) * depth + 0.4,
    alpha: rand(0.35, 0.9) * depth + 0.1,
    speed: rand(22, 60) * depth, // пикселей в секунду вниз
    drift: rand(5, 20), // амплитуда бокового качания
    phase: rand(0, Math.PI * 2),
    swing: rand(0.4, 1.1), // скорость качания
  };
}

/**
 * Запустить снегопад на весь экран.
 *
 * Возвращает функцию остановки: она снимает canvas и слушатели.
 * @returns {() => void}
 */
function startSnow() {
  const canvas = document.createElement('canvas');
  canvas.className = 'snow-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  document.body.append(canvas);

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.remove();
    return () => {};
  }

  let width = 0;
  let height = 0;
  /** @type {ReturnType<typeof newFlake>[]} */
  const flakes = [];
  let frame = 0;
  let lastFrame = 0;
  let running = !document.hidden;

  /** Подогнать canvas под видимую область, сохранив уже летящие снежинки. */
  function resize() {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

    const limit = window.matchMedia?.('(pointer: coarse)').matches ? MAX_FLAKES_TOUCH : MAX_FLAKES;
    const wanted = Math.max(
      MIN_FLAKES,
      Math.min(limit, Math.round((width * height) / FLAKE_AREA)),
    );
    while (flakes.length < wanted) flakes.push(newFlake(width, height, true));
    flakes.length = wanted;
    for (const flake of flakes) {
      flake.x = Math.min(flake.x, width);
      if (flake.y > height) flake.y = rand(-height, -8);
    }
  }

  /** Один кадр: сдвинуть и нарисовать снежинки. */
  function step(now) {
    frame = 0;
    if (!running) return;
    if (!lastFrame) lastFrame = now;
    // Прыжок времени ограничиваем: после скрытой вкладки снег не телепортируется.
    const dt = Math.min((now - lastFrame) / 1000, 0.05);
    lastFrame = now;

    ctx.clearRect(0, 0, width, height);
    for (const flake of flakes) {
      flake.y += flake.speed * dt;
      flake.phase += flake.swing * dt;
      flake.x += Math.sin(flake.phase) * flake.drift * dt;
      if (flake.y - flake.radius > height) {
        Object.assign(flake, newFlake(width, height, false));
      }
      ctx.beginPath();
      ctx.arc(flake.x, flake.y, flake.radius, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(255, 255, 255, ${flake.alpha})`;
      ctx.fill();
    }
    frame = window.requestAnimationFrame(step);
  }

  /** Пересобрать картину после изменения размера окна. */
  function onResize() {
    resize();
  }

  /** На скрытой вкладке анимация стоит — незачем жечь батарею в фоне. */
  function onVisibility() {
    const visible = !document.hidden;
    if (visible === running) return;
    running = visible;
    lastFrame = 0;
    if (running && !frame) frame = window.requestAnimationFrame(step);
  }

  resize();
  window.addEventListener('resize', onResize);
  document.addEventListener('visibilitychange', onVisibility);
  frame = window.requestAnimationFrame(step);

  return function stopSnow() {
    running = false;
    if (frame) window.cancelAnimationFrame(frame);
    frame = 0;
    window.removeEventListener('resize', onResize);
    document.removeEventListener('visibilitychange', onVisibility);
    canvas.remove();
  };
}

/** Подключить styles.css, если страница его ещё не подключила. */
function ensureStyles() {
  if (document.querySelector('link[data-snow-styles]') != null) return;
  // Общий файл стилей уже мог прийти с любой версией в ?v= — второй запрос
  // не нужен, поэтому сравниваем только путь.
  const existing = [...document.querySelectorAll('link[rel="stylesheet"]')].some((link) => {
    try {
      return new URL(link.href, document.baseURI).pathname.endsWith('/styles.css');
    } catch {
      return false;
    }
  });
  if (existing) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = STYLES_HREF;
  link.dataset.snowStyles = '';
  document.head.append(link);
}

let started = false;

/** Проверить флаги и, если можно, включить снег. Повторный вызов ничего не делает. */
export async function initSnow() {
  if (started) return;
  if (document.body == null) {
    await new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
  }
  if (started || !(await snowAllowed())) return;
  started = true;
  // Стили нужны только когда снег действительно включён.
  ensureStyles();
  // Маркер на <html> не даёт второй копии модуля включить снег ещё раз —
  // на случай, если страница подключит snow.js дважды.
  const root = document.documentElement;
  if (root.dataset.snow === 'on') return;
  root.dataset.snow = 'on';
  startSnow();
}

initSnow();
