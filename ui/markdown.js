import MarkdownIt from '../vendor/markdown-it-15.0.3.esm.min.js?v=26.12.19.01';
import markdownItFootnote from '../vendor/markdown-it-footnote-4.0.0.esm.js?v=26.12.19.01';
import DOMPurify from '../vendor/dompurify-3.5.0.es.js?v=26.12.19.01';
import katex from '../vendor/katex-0.19.1/katex.esm.js?v=26.12.19.01';

/**
 * Рендер Markdown в сообщениях.
 *
 * Markdown-it обеспечивает CommonMark/GFM, а DOMPurify — второй рубеж
 * санитизации. Raw HTML поддерживается по GitHub-подобному сценарию, но только
 * для безопасного allowlist-тега/атрибута; скрипты, обработчики событий,
 * iframe, SVG/MathML, формы и произвольные стили запрещены.
 */

const SAFE_TAGS = [
  'a', 'abbr', 'b', 'blockquote', 'br', 'center', 'cite', 'code', 'dd', 'del', 'details',
  'div', 'dl', 'dt', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins',
  'kbd', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's', 'samp', 'section', 'small', 'span',
  'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead',
  'tr', 'u', 'ul', 'var', 'wbr',
];

const SAFE_ATTRIBUTES = [
  'align', 'alt', 'aria-checked', 'aria-label', 'class', 'colspan', 'height', 'href', 'id',
  'open', 'rel', 'role', 'rowspan', 'scope', 'src', 'start', 'target', 'title', 'width',
];

const SAFE_MARKDOWN_CLASSES = new Set([
  'footnote-backref', 'footnote-item', 'footnote-ref', 'footnotes', 'footnotes-list',
  'footnotes-sep', 'is-checked', 'markdown-alert', 'markdown-alert-caution',
  'markdown-alert-important', 'markdown-alert-note', 'markdown-alert-title',
  'markdown-alert-tip', 'markdown-alert-warning', 'markdown-task-checkbox',
  'markdown-task-list', 'markdown-task-list-item',
  'markdown-latex', 'markdown-latex-inline', 'markdown-latex-block',
  'markdown-latex-rendered', 'markdown-latex-error',
]);
const LANGUAGE_CLASS_REGEX = /^language-[A-Za-z0-9_+.-]{1,40}$/;

const SANITIZE_OPTIONS = {
  ALLOWED_TAGS: SAFE_TAGS,
  ALLOWED_ATTR: SAFE_ATTRIBUTES,
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: true,
  RETURN_DOM_FRAGMENT: true,
};

// KaTeX генерирует собственный HTML после основной санитизации Markdown.
// SVG нужен для растягиваемых разделителей и корней, поэтому он разрешён
// только здесь, а не в HTML, присланном пользователем. MathML не включаем:
// HTML-вывод с доступной подписью проще и предсказуемее для санитайзера.
const LATEX_SANITIZE_OPTIONS = {
  ALLOWED_TAGS: ['span', 'svg', 'path', 'line'],
  ALLOWED_ATTR: [
    'class', 'aria-hidden', 'style', 'xmlns', 'width', 'height', 'viewBox',
    'preserveAspectRatio', 'd', 'x1', 'x2', 'y1', 'y2', 'stroke-width',
  ],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: true,
  RETURN_DOM_FRAGMENT: true,
};

const MAX_LATEX_SOURCE_LENGTH = 2000;
const MAX_LATEX_FORMULAS_PER_MESSAGE = 20;

const MENTION_REGEX = /[@#][A-Za-z0-9_А-Яа-яЁё]{2,32}/g;
// Верхняя граница числа картинок в одном сообщении (см. app_config в базе).
const MAX_MARKDOWN_IMAGES_DEFAULT = 3;
let maxMarkdownImages = MAX_MARKDOWN_IMAGES_DEFAULT;

/**
 * Задать лимит картинок на сообщение (из /app_config.maxMarkdownImages).
 * @param {number} value
 */
export function setMarkdownImageLimit(value) {
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit < 0) return;
  maxMarkdownImages = Math.floor(limit);
}
// Глубина вложенных цитат: дальше разметка перестаёт читаться и только
// нагружает рендер, поэтому лишние уровни схлопываем до текста.
const MAX_QUOTE_DEPTH = 3;
const URL_CONTROL_REGEX = /[\u0000-\u0020\u007f\\]/;
const HTTP_URL_REGEX = /^https?:\/\/[^/?#\\\s]+(?:[/?#][^\\\s]*)?$/i;
const MAILTO_URL_REGEX = /^mailto:[^\s<>"'`]+$/i;
const GITHUB_ALERT_TITLES = {
  NOTE: 'Note',
  TIP: 'Tip',
  IMPORTANT: 'Important',
  WARNING: 'Warning',
  CAUTION: 'Caution',
};

/** Не загружать картинки с локальных имён/IP: они могут указывать на LAN. */
function isLocalImageHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (
    !host.includes('.')
    || ['localhost', 'local', 'internal', 'lan', 'home', 'home.arpa', 'test', 'invalid'].includes(host)
    || /\.(?:localhost|local|internal|lan|home|home\.arpa|test|invalid)$/.test(host)
  ) return true;
  // Для inline-картинок запрещаем IP-литералы, включая IPv6 и нестандартные
  // числовые записи, нормализованные URL-парсером. Обычные DNS-хосты остаются.
  if (/^\[[0-9a-f:.]+\]$/i.test(host) || /^\d+(?:\.\d+)*$/.test(host)) return true;
  return false;
}

/**
 * Разрешать только HTTP(S), mailto и относительные URL текущего origin.
 * Не принимаем protocol-relative и активные схемы; относительные пути нужны
 * для содержимого README вроде `![логотип](icon.png)`.
 */
function safeMarkdownUrl(value, { image = false } = {}) {
  const raw = String(value || '').trim();
  if (!raw || raw.startsWith('#') || URL_CONTROL_REGEX.test(raw)) return null;

  const isHttp = HTTP_URL_REGEX.test(raw);
  const isMailto = !image && MAILTO_URL_REGEX.test(raw);
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw);
  const isRelative = !isHttp && !isMailto && !hasScheme && !raw.startsWith('//');
  if (!isHttp && !isMailto && !isRelative) return null;

  try {
    const url = isRelative
      ? new URL(raw, window.location.href)
      : new URL(raw);
    if (url.username || url.password) return null;
    if (isMailto) return url.protocol === 'mailto:' && url.pathname ? url.href : null;
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname) return null;

    if (isRelative) {
      // Не позволяем относительной на вид ссылке уйти на другой origin.
      return url.origin === window.location.origin ? url.href : null;
    }

    // Внешние изображения — только HTTPS и публичные доменные имена. Относительные
    // same-origin-ассеты разрешены и в локальном HTTP-предпросмотре.
    if (image && (url.protocol !== 'https:' || isLocalImageHost(url.hostname))) return null;
    return url.href;
  } catch (error) {
    return null;
  }
}

/** Добавить CSS-класс к токену Markdown-it, не затирая другие классы. */
function addTokenClass(token, className) {
  const classes = String(token.attrGet('class') || '').split(/\s+/).filter(Boolean);
  if (!classes.includes(className)) classes.push(className);
  token.attrSet('class', classes.join(' '));
}

/** Проверить, что разделитель не экранирован нечётным числом бэкслэшей. */
function isEscapedDelimiter(source, index) {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && source[cursor] === '\\'; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

/** Найти конец code span, чтобы не искать закрывающий делимитер внутри него. */
function markdownCodeSpanEnd(source, start) {
  let ticks = 0;
  while (source[start + ticks] === '`') ticks += 1;
  if (!ticks) return -1;

  let cursor = start + ticks;
  while (cursor < source.length) {
    if (source[cursor] !== '`') {
      cursor += 1;
      continue;
    }
    let closingTicks = 0;
    while (source[cursor + closingTicks] === '`') closingTicks += 1;
    if (closingTicks === ticks) return cursor + closingTicks;
    cursor += closingTicks;
  }
  return -1;
}

/**
 * Найти закрывающий делимитер LaTeX. Code span между открывающим и
 * закрывающим делимитерами отменяет распознавание: иначе доллары внутри
 * `` `код` `` могли бы съесть часть сообщения.
 */
function findLatexClosing(source, start, delimiter, allowNewline, limit = source.length) {
  let cursor = start;
  while (cursor < limit) {
    if (!allowNewline && (source[cursor] === '\n' || source[cursor] === '\r')) return -1;
    if (source[cursor] === '`') {
      if (markdownCodeSpanEnd(source, cursor) >= 0) return -1;
    }
    if (source.startsWith(delimiter, cursor) && !isEscapedDelimiter(source, cursor)) {
      // Одиночный $ не должен закрывать формулу на одной из $$.
      if (delimiter === '$' && (source[cursor + 1] === '$' || source[cursor - 1] === '$')) {
        cursor += 1;
        continue;
      }
      return cursor;
    }
    cursor += 1;
  }
  return -1;
}

function markdownLineIndent(line) {
  return (/^[ \t]*/.exec(line) || [''])[0].replace(/\t/g, '    ').length;
}

/** Проверить, что строка является продолжением списка, а не root display-блоком. */
function isInsideMarkdownList(source, lineStart, start) {
  const currentIndent = markdownLineIndent(source.slice(lineStart, start));
  if (!currentIndent) return false;
  const previousLines = source.slice(0, lineStart).split(/\r\n|\r|\n/);
  for (let index = previousLines.length - 1; index >= 0; index -= 1) {
    const line = previousLines[index];
    if (!line.trim()) continue;
    const indent = markdownLineIndent(line);
    if (indent >= currentIndent) continue;
    if (/^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/.test(line)) return true;
    // Обычный текст с меньшим отступом завершает список; выше него искать
    // список уже не нужно, даже если там раньше был другой пункт.
    if (!indent) return false;
  }
  return false;
}

/**
 * $$...$$ считается отдельным блоком только на отдельной строке вне списка
 * или когда формула содержит перевод строки. В тексте, списке, ячейке таблицы
 * и жирном фрагменте двойные доллары означают обычную inline-формулу.
 */
function isLatexDisplayDelimiter(source, start, contentEnd, delimiter) {
  if (delimiter === '\\[') return true;
  if (delimiter !== '$$') return false;
  if (/[\r\n]/.test(source.slice(start + delimiter.length, contentEnd))) return true;

  const lineStart = Math.max(
    source.lastIndexOf('\n', start - 1),
    source.lastIndexOf('\r', start - 1),
  ) + 1;
  let lineEnd = source.length;
  for (let cursor = contentEnd + delimiter.length; cursor < source.length; cursor += 1) {
    if (source[cursor] === '\n' || source[cursor] === '\r') {
      lineEnd = cursor;
      break;
    }
  }
  const before = source.slice(lineStart, start);
  const after = source.slice(contentEnd + delimiter.length, lineEnd);
  if (!/^[ \t]*$/.test(before) || !/^[ \t]*$/.test(after)) return false;
  if (/^(?: {4,}|\t)/.test(before) || isInsideMarkdownList(source, lineStart, start)) return false;
  return true;
}

/** Не искать формулы внутри raw HTML-тега или autolink. */
function markdownHtmlTagEnd(source, start) {
  if (source[start] !== '<' || !/[A-Za-z!/?]/.test(source[start + 1] || '')) return -1;
  let quote = null;
  for (let cursor = start + 1; cursor < source.length; cursor += 1) {
    const character = source[cursor];
    if (character === '\n' || character === '\r') return -1;
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '>') return cursor + 1;
  }
  return -1;
}

/** Не искать формулы в destination/title inline-ссылки. */
function markdownLinkDestinationEnd(source, start) {
  if (source[start] !== ']' || source[start + 1] !== '(') return -1;
  let depth = 0;
  let quote = null;
  for (let cursor = start + 2; cursor < source.length; cursor += 1) {
    const character = source[cursor];
    if (character === '\\') {
      cursor += 1;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '(') depth += 1;
    if (character === ')') {
      if (depth === 0) return cursor + 1;
      depth -= 1;
    }
    if (character === '\n' || character === '\r') return -1;
  }
  return -1;
}

/** Не маскировать alt и destination Markdown-изображения. */
function markdownImageEnd(source, start) {
  if (source[start] !== '!' || source[start + 1] !== '[') return -1;
  let depth = 0;
  for (let cursor = start + 2; cursor < source.length; cursor += 1) {
    const character = source[cursor];
    if (character === '\\') {
      cursor += 1;
      continue;
    }
    if (character === '[') depth += 1;
    if (character !== ']') continue;
    if (depth) {
      depth -= 1;
      continue;
    }
    const destinationEnd = markdownLinkDestinationEnd(source, cursor);
    return destinationEnd >= 0 ? destinationEnd : cursor + 1;
  }
  return -1;
}

/** Reference-определение целиком принадлежит Markdown, а не тексту сообщения. */
function markdownReferenceDefinitionEnd(source, start) {
  if (start !== 0 && source[start - 1] !== '\n' && source[start - 1] !== '\r') return -1;
  let lineEnd = start;
  while (lineEnd < source.length && source[lineEnd] !== '\n' && source[lineEnd] !== '\r') lineEnd += 1;
  return /^ {0,3}\[[^\]]+\]:/.test(source.slice(start, lineEnd)) ? lineEnd : -1;
}

function markdownLineOffsets(source) {
  const offsets = [0];
  for (let cursor = 0; cursor < source.length; cursor += 1) {
    if (source[cursor] === '\r' && source[cursor + 1] === '\n') cursor += 1;
    if (source[cursor] === '\r' || source[cursor] === '\n') offsets.push(cursor + 1);
  }
  return offsets;
}

/**
 * Диапазоны block-level кода и raw HTML по токенам Markdown. Они нужны только
 * для сообщений с indented code/fenced code/HTML; обычный текст не парсится дважды.
 */
function markdownProtectedRanges(source) {
  const hasIndentedCode = /(?:^|[\r\n])[ \t]*(?:>[ \t]*)*(?: {4,}|\t)/.test(source);
  const hasHtmlBlock = /(?:^|[\r\n])[ \t]*(?:(?:>|[-+*]|\d{1,9}[.)])[ \t]*)*</.test(source);
  if (!hasIndentedCode && !/```|~~~/.test(source) && !hasHtmlBlock) return [];
  const offsets = markdownLineOffsets(source);
  const ranges = [];
  for (const token of markdown.parse(source, {})) {
    if (!token.map || !['code_block', 'fence', 'html_block'].includes(token.type)) continue;
    const start = offsets[token.map[0]] ?? source.length;
    const end = offsets[token.map[1]] ?? source.length;
    if (end > start) ranges.push({ start, end });
  }
  return ranges.sort((a, b) => a.start - b.start);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Заменить формулы на плейсхолдеры из букв и цифр до запуска Markdown.
 * Так `*`, `_`, `|`, `<`, переводы строк и обратные слэши внутри TeX не
 * попадают в разбор списков, таблиц, emphasis и HTML. Код и URL не маскируем.
 */
function maskLatex(source, docId) {
  let prefix = `BEACONLATEX${docId}X`;
  while (source.includes(prefix)) prefix += 'X';
  const formulas = [];
  const protectedRanges = markdownProtectedRanges(source);
  let protectedIndex = 0;
  let result = '';
  let copiedThrough = 0;
  let cursor = 0;

  while (cursor < source.length) {
    while (protectedIndex < protectedRanges.length && protectedRanges[protectedIndex].end <= cursor) {
      protectedIndex += 1;
    }
    if (protectedIndex < protectedRanges.length) {
      const range = protectedRanges[protectedIndex];
      if (cursor >= range.start && cursor < range.end) {
        cursor = range.end;
        protectedIndex += 1;
        continue;
      }
    }
    const protectedStart = protectedRanges[protectedIndex]?.start ?? source.length;
    const imageEnd = markdownImageEnd(source, cursor);
    if (imageEnd >= 0) {
      cursor = imageEnd;
      continue;
    }
    const referenceEnd = markdownReferenceDefinitionEnd(source, cursor);
    if (referenceEnd >= 0) {
      cursor = referenceEnd;
      continue;
    }
    if (source[cursor] === '`') {
      const codeEnd = markdownCodeSpanEnd(source, cursor);
      if (codeEnd >= 0) {
        cursor = codeEnd;
        continue;
      }
    }
    const htmlEnd = markdownHtmlTagEnd(source, cursor);
    if (htmlEnd >= 0) {
      cursor = htmlEnd;
      continue;
    }
    const linkEnd = markdownLinkDestinationEnd(source, cursor);
    if (linkEnd >= 0) {
      cursor = linkEnd;
      continue;
    }

    let delimiter = null;
    let closing = null;
    let allowNewline = false;
    if (source[cursor] === '$' && !isEscapedDelimiter(source, cursor)) {
      if (source.startsWith('$$', cursor)) {
        delimiter = '$$';
        closing = '$$';
        allowNewline = true;
      } else if (source[cursor + 1] !== '$') {
        delimiter = '$';
        closing = '$';
      }
    } else if (source[cursor] === '\\' && !isEscapedDelimiter(source, cursor)) {
      if (source.startsWith('\\(', cursor)) {
        delimiter = '\\(';
        closing = '\\)';
      } else if (source.startsWith('\\[', cursor)) {
        delimiter = '\\[';
        closing = '\\]';
        allowNewline = true;
      }
    }
    if (!delimiter) {
      cursor += 1;
      continue;
    }

    const contentStart = cursor + delimiter.length;
    if (delimiter === '$' && /\s/.test(source[contentStart] || '')) {
      cursor += 1;
      continue;
    }
    const contentEnd = findLatexClosing(source, contentStart, closing, allowNewline, protectedStart);
    const content = contentEnd >= 0 ? source.slice(contentStart, contentEnd) : '';
    let valid = contentEnd >= 0 && Boolean(content.trim());

    // Не интерпретируем доллары в ценах как формулу: пробелы у границ и цифра
    // сразу после закрывающего $ запрещены для одиночного inline-делимитера.
    if (valid && delimiter === '$') {
      valid = !/^\s|\s$/.test(content) && !/[0-9]/.test(source[contentEnd + 1] || '');
    }

    if (!valid) {
      if (delimiter === '$') {
        const numericPair = contentEnd >= 0
          && (/\d/.test(content) || /[0-9]/.test(source[contentEnd + 1] || ''));
        // Невалидную числовую пару вроде $5 and $6 не разбираем заново со
        // второго доллара: иначе он может захватить доллары из следующего
        // предложения. Обычный текст с долларами при этом не поглощается.
        cursor = numericPair ? contentEnd + 1 : cursor + 1;
      } else if (delimiter === '$$') {
        // Не даём второй $ в не закрытом $$ начать новую формулу.
        cursor = contentStart;
      } else {
        cursor += 1;
      }
      continue;
    }

    const token = `${prefix}${formulas.length}END`;
    formulas.push({
      token,
      content,
      raw: source.slice(cursor, contentEnd + delimiter.length),
      displayMode: isLatexDisplayDelimiter(source, cursor, contentEnd, delimiter),
    });
    result += source.slice(copiedThrough, cursor) + token;
    copiedThrough = contentEnd + delimiter.length;
    cursor = copiedThrough;
  }

  return { source: result + source.slice(copiedThrough), formulas };
}

/** Вернуть плейсхолдеры в текстовые узлы уже очищенного Markdown-DOM. */
function restoreLatexPlaceholders(root, formulas) {
  if (!formulas.length) return;
  const byToken = new Map(formulas.map((formula) => [formula.token, formula]));
  const tokenPattern = new RegExp(formulas.map((formula) => escapeRegExp(formula.token)).join('|'), 'g');
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) {
    tokenPattern.lastIndex = 0;
    if (tokenPattern.test(walker.currentNode.nodeValue || '')) nodes.push(walker.currentNode);
  }

  for (const node of nodes) {
    const text = node.nodeValue || '';
    const parts = [];
    let cursor = 0;
    let match;
    tokenPattern.lastIndex = 0;
    while ((match = tokenPattern.exec(text)) !== null) {
      const formula = byToken.get(match[0]);
      if (!formula) continue;
      if (match.index > cursor) parts.push(document.createTextNode(text.slice(cursor, match.index)));
      if (node.parentElement?.closest('pre, code')) {
        // Indented code и raw <pre> не проходят inline-разбор Markdown.
        // Возвращаем исходный TeX текстом, а не создаём KaTeX внутри кода.
        parts.push(document.createTextNode(formula.raw));
      } else {
        const placeholder = document.createElement('span');
        placeholder.className = `markdown-latex ${formula.displayMode ? 'markdown-latex-block' : 'markdown-latex-inline'}`;
        placeholder.textContent = formula.content;
        parts.push(placeholder);
      }
      cursor = match.index + match[0].length;
    }
    if (cursor < text.length) parts.push(document.createTextNode(text.slice(cursor)));
    if (parts.length) node.replaceWith(...parts);
  }
}

/** GitHub Alerts: [!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION]. */
function enhanceGitHubAlerts(state) {
  const tokens = state.tokens;
  const alertPattern = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+([^\r\n]*))?(?:\r?\n|$)/i;

  for (let index = 0; index < tokens.length; index += 1) {
    const open = tokens[index];
    if (open.type !== 'blockquote_open') continue;

    let closeIndex = -1;
    let inlineIndex = -1;
    let nestedQuotes = 0;
    for (let next = index + 1; next < tokens.length; next += 1) {
      const candidate = tokens[next];
      if (candidate.type === 'blockquote_open') {
        nestedQuotes += 1;
        continue;
      }
      if (candidate.type === 'blockquote_close') {
        if (nestedQuotes === 0) {
          closeIndex = next;
          break;
        }
        nestedQuotes -= 1;
        continue;
      }
      if (inlineIndex < 0 && nestedQuotes === 0 && candidate.type === 'inline') {
        inlineIndex = next;
      }
    }
    if (closeIndex < 0 || inlineIndex < 0) continue;

    const inline = tokens[inlineIndex];
    const marker = alertPattern.exec(inline.content);
    if (!marker) continue;

    const type = marker[1].toLowerCase();
    const title = marker[2]?.trim() || GITHUB_ALERT_TITLES[marker[1].toUpperCase()];
    const body = inline.content.slice(marker[0].length);
    inline.content = body;
    inline.children = [];
    state.md.inline.parse(body, state.md, state.env, inline.children);

    // Если заголовок занимал весь первый абзац, убираем пустой <p>.
    if (!body.trim()) {
      if (tokens[inlineIndex - 1]?.type === 'paragraph_open') tokens[inlineIndex - 1].hidden = true;
      if (tokens[inlineIndex + 1]?.type === 'paragraph_close') tokens[inlineIndex + 1].hidden = true;
    }

    open.meta = { ...(open.meta || {}), markdownAlert: type };
    tokens[closeIndex].meta = { ...(tokens[closeIndex].meta || {}), markdownAlert: type };

    const titleToken = new state.Token('beacon_alert_title', 'p', 0);
    titleToken.meta = { type, title };
    tokens.splice(index + 1, 0, titleToken);
  }
}

/**
 * Расширения GFM: чек-листы и безопасное выравнивание таблиц.
 * Markdown-it выдаёт для таблиц style-атрибуты; меняем их на ограниченный
 * align, чтобы не разрешать произвольный inline CSS в санитайзере.
 */
function enhanceGfmTokens(state) {
  enhanceGitHubAlerts(state);
  const tokens = state.tokens;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];

    if (token.type === 'th_open' || token.type === 'td_open') {
      const style = token.attrGet('style') || '';
      const align = /^text-align:(left|center|right)$/i.exec(style);
      if (align) {
        token.attrSet('align', align[1].toLowerCase());
        token.attrs = (token.attrs || []).filter(([name]) => name !== 'style');
      }
    }

    if (token.type !== 'list_item_open') continue;

    // Ищем первый абзац самого пункта, не заходя во вложенный список.
    let inline = null;
    for (let next = index + 1; next < tokens.length; next += 1) {
      const candidate = tokens[next];
      if (candidate.type === 'list_item_open' || candidate.type === 'list_item_close') break;
      if (candidate.type === 'inline') {
        inline = candidate;
        break;
      }
    }
    if (!inline) continue;

    const marker = /^\[([ xX])\][ \t]+/.exec(inline.content);
    if (!marker || !Array.isArray(inline.children)) continue;

    const checked = marker[1].toLowerCase() === 'x';
    inline.content = inline.content.slice(marker[0].length);

    // Префикс в дереве inline-токенов обычно является началом первого text;
    // удаляем его, сохраняя последующие emphasis/link/code-токены как есть.
    const firstTextIndex = inline.children.findIndex((child) => child.type === 'text' && child.content);
    if (firstTextIndex >= 0) {
      const firstText = inline.children[firstTextIndex];
      if (firstText.content.startsWith(marker[0])) {
        firstText.content = firstText.content.slice(marker[0].length);
        if (!firstText.content) inline.children.splice(firstTextIndex, 1);
      }
    }

    const checkbox = new state.Token('beacon_task_checkbox', 'input', 0);
    checkbox.meta = { checked };
    inline.children.unshift(checkbox);

    addTokenClass(token, 'markdown-task-list-item');
    let nestedListDepth = 0;
    for (let parent = index - 1; parent >= 0; parent -= 1) {
      const parentType = tokens[parent].type;
      if (parentType === 'bullet_list_close' || parentType === 'ordered_list_close') {
        nestedListDepth += 1;
      } else if (parentType === 'bullet_list_open' || parentType === 'ordered_list_open') {
        if (nestedListDepth === 0) {
          addTokenClass(tokens[parent], 'markdown-task-list');
          break;
        }
        nestedListDepth -= 1;
      }
    }
  }
}

const markdown = new MarkdownIt({
  html: true,
  linkify: true,
  breaks: true,
  typographer: false,
  xhtmlOut: false,
});
markdown.use(markdownItFootnote);

// Сохраняем прежнюю авто-ссылку для www.example.com, но сразу переводим её
// на HTTPS. linkify-it по умолчанию автоматически распознаёт только схемы.
markdown.linkify.add('www.', {
  validate(text, position, self) {
    const validator = self.re.get_http_validator();
    validator.lastIndex = 0;
    const match = validator.exec(`//${text.slice(position)}`);
    return match ? match[0].length - 2 : 0;
  },
  normalize(match) {
    match.url = `https://${match.text}`;
  },
});

// Не полагаться только на санитайзер: Markdown-it тоже блокирует небезопасные
// схемы до генерации HTML. Отдельно проверяем src картинок после разбора.
markdown.validateLink = (url) => Boolean(safeMarkdownUrl(url));
markdown.core.ruler.after('inline', 'beacon_gfm_enhancements', enhanceGfmTokens);
markdown.renderer.rules.beacon_task_checkbox = (tokens, index) => {
  const checked = Boolean(tokens[index].meta?.checked);
  const label = checked ? 'Отмечено' : 'Не отмечено';
  const stateClass = checked ? ' is-checked' : '';
  const glyph = checked ? '☑' : '☐';
  return `<span class="markdown-task-checkbox${stateClass}" role="img" aria-label="${label}" title="${label}">${glyph}</span> `;
};
markdown.renderer.rules.blockquote_open = (tokens, index, options, env, renderer) => {
  const type = tokens[index].meta?.markdownAlert;
  if (!type) return renderer.renderToken(tokens, index, options);
  return `<div class="markdown-alert markdown-alert-${type}">\n`;
};
markdown.renderer.rules.blockquote_close = (tokens, index, options, env, renderer) => (
  tokens[index].meta?.markdownAlert
    ? '</div>\n'
    : renderer.renderToken(tokens, index, options)
);
markdown.renderer.rules.beacon_alert_title = (tokens, index) => {
  const title = markdown.utils.escapeHtml(tokens[index].meta?.title || '');
  return `<p class="markdown-alert-title">${title}</p>\n`;
};

const LATEX_STYLE_PROPERTIES = new Set([
  'background-color', 'border-bottom-width', 'border-color', 'border-left-width',
  'border-right-width', 'border-right-style', 'border-style', 'border-top-width',
  'border-width', 'bottom', 'color', 'height', 'left', 'margin', 'margin-left',
  'margin-right', 'margin-top', 'min-width', 'padding-left', 'position',
  'text-shadow', 'top', 'vertical-align', 'width',
]);
const LATEX_LENGTH_RE = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:em|px)?$/;
const LATEX_COLOR_RE = /^(?:#[a-f0-9]{3,4}|#[a-f0-9]{6}|#[a-f0-9]{8}|[a-z]+)$/i;
const LATEX_BORDER_STYLE_RE = /^(?:none|solid|dashed|dotted)$/;

/** Оставить только числовые/layout-свойства, которые генерирует KaTeX. */
function sanitizeLatexStyles(fragment) {
  for (const element of fragment.querySelectorAll('*')) {
    if (!element.hasAttribute('style')) continue;
    const safeDeclarations = [];
    for (const declaration of element.getAttribute('style').split(';')) {
      const separator = declaration.indexOf(':');
      if (separator < 0) continue;
      const property = declaration.slice(0, separator).trim().toLowerCase();
      const value = declaration.slice(separator + 1).trim();
      if (!LATEX_STYLE_PROPERTIES.has(property) || !value) continue;

      let valid = value.split(/\s+/).every((part) => LATEX_LENGTH_RE.test(part));
      if (property === 'position') valid = value === 'relative';
      else if (property.includes('color')) valid = LATEX_COLOR_RE.test(value);
      else if (property.startsWith('border') && property.endsWith('style')) {
        valid = LATEX_BORDER_STYLE_RE.test(value);
      }
      if (valid) safeDeclarations.push(`${property}:${value}`);
    }
    if (safeDeclarations.length) element.setAttribute('style', `${safeDeclarations.join(';')};`);
    else element.removeAttribute('style');
  }
}

/** Заменить безопасные placeholder'ы на отрендеренные и повторно очищенные формулы. */
function renderLatexPlaceholders(root) {
  const placeholders = Array.from(root.querySelectorAll('.markdown-latex'));
  let processed = 0;

  for (const placeholder of placeholders) {
    processed += 1;
    const source = placeholder.textContent || '';
    const displayMode = placeholder.classList.contains('markdown-latex-block');
    if (processed > MAX_LATEX_FORMULAS_PER_MESSAGE || source.length > MAX_LATEX_SOURCE_LENGTH) {
      placeholder.classList.add('markdown-latex-error');
      placeholder.setAttribute('title', 'Слишком много формул или формула слишком большая');
      continue;
    }

    try {
      const rendered = katex.renderToString(source, {
        displayMode,
        output: 'html',
        throwOnError: true,
        strict: 'ignore',
        // Не разрешаем \href, \includegraphics и HTML-расширения:
        // они могут создавать ссылки, изображения или произвольные атрибуты.
        trust: () => { throw new Error('Untrusted LaTeX command'); },
        maxSize: 100,
        maxExpand: 100,
      });
      const formula = DOMPurify.sanitize(rendered, LATEX_SANITIZE_OPTIONS);
      if (!formula || formula.nodeType !== Node.DOCUMENT_FRAGMENT_NODE || !formula.childNodes.length) {
        throw new Error('Empty KaTeX output');
      }
      sanitizeLatexStyles(formula);
      placeholder.textContent = '';
      placeholder.append(formula);
      placeholder.classList.add('markdown-latex-rendered');
      // HTML-вывод KaTeX помечен aria-hidden, а aria-label даёт экранному
      // читалке понятный текст формулы вместо набора отдельных символов.
      placeholder.setAttribute('role', 'math');
      placeholder.setAttribute('aria-label', source);
    } catch (error) {
      // Исходный TeX остаётся видимым, а остальное сообщение продолжает
      // отрисовываться даже при ошибке в одной формуле.
      placeholder.textContent = source;
      placeholder.classList.add('markdown-latex-error');
      placeholder.setAttribute('title', 'Не удалось отрисовать LaTeX-формулу');
    }
  }
}

/** Отфильтровать HTML-атрибуты, которые не нужны Markdown или footnote-плагину. */
function filterSanitizedFragment(fragment, docId) {
  const idPrefix = `-${docId}-`;
  for (const element of fragment.querySelectorAll('*')) {
    if (element.hasAttribute('class')) {
      const classes = Array.from(element.classList).filter((className) => (
        SAFE_MARKDOWN_CLASSES.has(className) || LANGUAGE_CLASS_REGEX.test(className)
      ));
      if (classes.length) element.className = classes.join(' ');
      else element.removeAttribute('class');
    }

    if (element.hasAttribute('id')) {
      const id = element.id;
      const footnoteNumber = id.slice(id.indexOf(idPrefix) + idPrefix.length);
      const footnoteRef = id.startsWith(`fnref${idPrefix}`)
        && /^\d+(?::\d+)?$/.test(footnoteNumber)
        && element.tagName === 'A'
        && Boolean(element.closest('.footnote-ref'));
      const footnoteItem = id.startsWith(`fn${idPrefix}`)
        && /^\d+(?::\d+)?$/.test(footnoteNumber)
        && element.tagName === 'LI'
        && element.classList.contains('footnote-item');
      if (!footnoteRef && !footnoteItem) element.removeAttribute('id');
    }

    if (element.hasAttribute('align')) {
      const align = element.getAttribute('align').toLowerCase();
      if (['left', 'center', 'right'].includes(align)) element.setAttribute('align', align);
      else element.removeAttribute('align');
    }

    if (element.hasAttribute('open') && element.tagName !== 'DETAILS') element.removeAttribute('open');
    if (element.hasAttribute('scope') && !['row', 'col', 'rowgroup', 'colgroup'].includes(element.getAttribute('scope').toLowerCase())) {
      element.removeAttribute('scope');
    }

    for (const dimension of ['colspan', 'rowspan', 'start', 'width', 'height']) {
      if (!element.hasAttribute(dimension)) continue;
      const value = element.getAttribute(dimension);
      const limit = dimension === 'width' || dimension === 'height'
        ? 4096
        : dimension === 'colspan' || dimension === 'rowspan' ? 100 : 1000000;
      const minimum = dimension === 'start' ? 0 : 1;
      const appliesToElement = (dimension === 'width' || dimension === 'height')
        ? element.tagName === 'IMG'
        : (dimension === 'colspan' || dimension === 'rowspan')
          ? element.tagName === 'TD' || element.tagName === 'TH'
          : element.tagName === 'OL';
      if (!appliesToElement || !/^\d{1,7}$/.test(value) || Number(value) < minimum || Number(value) > limit) {
        element.removeAttribute(dimension);
      } else {
        element.setAttribute(dimension, String(Number(value)));
      }
    }
  }
}

/** Удалить ссылку-обёртку, оставив безопасное содержимое. */
function unwrap(element) {
  const parent = element.parentNode;
  if (!parent) return;
  while (element.firstChild) parent.insertBefore(element.firstChild, element);
  element.remove();
}

/** Внешние ссылки открываются отдельно и не передают Referer/opener. */
function decorateExternalLink(link, safeUrl) {
  link.setAttribute('href', safeUrl);
  link.classList.add('msg-link', 'msg-url');

  if (safeUrl.startsWith('mailto:')) {
    link.removeAttribute('target');
    link.removeAttribute('rel');
    link.removeAttribute('referrerpolicy');
    return;
  }

  link.setAttribute('target', '_blank');
  link.setAttribute('rel', 'noopener noreferrer nofollow ugc');
  link.setAttribute('referrerpolicy', 'no-referrer');
}

/** Разрешить только якоря, у которых цель реально находится в этом сообщении. */
function safeInternalAnchor(root, href) {
  const match = /^#([A-Za-z][A-Za-z0-9_.:-]{0,120})$/.exec(String(href || ''));
  if (!match) return false;
  return Array.from(root.querySelectorAll('[id]')).some((element) => element.id === match[1]);
}

function decorateInternalLink(link, href, root) {
  link.setAttribute('href', href);
  link.classList.add('msg-link', 'markdown-internal-link');
  link.removeAttribute('target');
  link.removeAttribute('rel');
  link.removeAttribute('referrerpolicy');
  link.addEventListener('click', (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const targetId = href.slice(1);
    const target = Array.from(root.querySelectorAll('[id]')).find((element) => element.id === targetId);
    target?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
}

/** Разрешить ссылки и картинки уже после очистки Markdown-HTML. */
function secureRenderedLinks(root) {
  for (const link of root.querySelectorAll('a')) {
    const href = link.getAttribute('href');
    let safeUrl = safeMarkdownUrl(href);
    if (!safeUrl && safeInternalAnchor(root, href)) {
      decorateInternalLink(link, href, root);
      continue;
    }
    if (!safeUrl) {
      unwrap(link);
      continue;
    }

    // Поведение прежнего рендера: голый www.example.com открывается по HTTPS.
    if (/^http:\/\/www\./i.test(safeUrl) && link.textContent.trim().toLowerCase().startsWith('www.')) {
      safeUrl = safeUrl.replace(/^http:/i, 'https:');
    }
    decorateExternalLink(link, safeUrl);
  }

  for (const image of root.querySelectorAll('img')) {
    const safeUrl = safeMarkdownUrl(image.getAttribute('src'), { image: true });
    if (!safeUrl) {
      const fallback = document.createElement('span');
      fallback.className = 'markdown-image-blocked';
      fallback.textContent = image.getAttribute('alt') || 'Изображение заблокировано: нужна HTTPS-ссылка';
      image.replaceWith(fallback);
      continue;
    }

    image.setAttribute('src', safeUrl);
    image.classList.add('markdown-image');
    image.setAttribute('loading', 'lazy');
    image.setAttribute('decoding', 'async');
    image.setAttribute('referrerpolicy', 'no-referrer');
    image.setAttribute('draggable', 'false');

    // Как в GitHub, клик по картинке открывает исходный файл. Не создаём
    // вложенные ссылки, если автор уже обернул изображение ссылкой в Markdown.
    if (!image.parentElement?.closest('a')) {
      const link = document.createElement('a');
      link.classList.add('markdown-image-link');
      decorateExternalLink(link, safeUrl);
      image.replaceWith(link);
      link.append(image);
    }
  }

  // Лимит на число картинок в одном сообщении: каждая картинка — это запрос
  // к внешнему хосту, поэтому сотня картинок в одном сообщении недопустима.
  // Лишние заменяем ссылкой, чтобы текст сообщения оставался доступным.
  const images = Array.from(root.querySelectorAll('img'));
  if (images.length > maxMarkdownImages) {
    const fallback = document.createElement('span');
    fallback.className = 'markdown-image-blocked';
    fallback.textContent = `Слишком много изображений: показаны первые ${maxMarkdownImages}`;
    images[maxMarkdownImages].replaceWith(fallback);
    for (const image of images.slice(maxMarkdownImages + 1)) {
      const link = image.closest('a') || image;
      link.remove();
    }
  }
}

/** Заменить обычные @упоминания и #хэштеги на безопасные UI-кнопки. */
function decorateMentions(root, onMention) {
  if (typeof onMention !== 'function') return;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !MENTION_REGEX.test(node.nodeValue)) {
        MENTION_REGEX.lastIndex = 0;
        return NodeFilter.FILTER_REJECT;
      }
      MENTION_REGEX.lastIndex = 0;
      if (node.parentElement?.closest('a, code, pre, button, input, .markdown-latex')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);

  for (const node of textNodes) {
    const text = node.nodeValue;
    const parts = [];
    let cursor = 0;
    MENTION_REGEX.lastIndex = 0;
    let match;

    while ((match = MENTION_REGEX.exec(text)) !== null) {
      if (match.index > cursor) parts.push(document.createTextNode(text.slice(cursor, match.index)));
      const token = match[0];
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'msg-link msg-mention';
      button.textContent = token;
      button.setAttribute('aria-label', `Открыть ${token}`);
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        onMention(token);
      });
      parts.push(button);
      cursor = match.index + token.length;
    }

    if (cursor < text.length) parts.push(document.createTextNode(text.slice(cursor)));
    if (parts.length) node.replaceWith(...parts);
  }
}

/**
 * Схлопнуть цитаты глубже MAX_QUOTE_DEPTH.
 *
 * Обходим от самых глубоких к внешним: разметка внутренних уровней уже
 * упрощена, поэтому внешний уровень можно безопасно развернуть.
 */
function limitQuoteDepth(root) {
  const quotes = Array.from(root.querySelectorAll('blockquote')).reverse();
  for (const quote of quotes) {
    let depth = 0;
    for (let parent = quote.parentElement; parent; parent = parent.parentElement) {
      if (parent.tagName === 'BLOCKQUOTE') depth += 1;
    }
    if (depth < MAX_QUOTE_DEPTH) continue;
    const marker = document.createElement('span');
    marker.className = 'markdown-quote-flattened';
    marker.textContent = '…';
    quote.replaceWith(marker, ...quote.childNodes);
  }
}

/** Последовательный ID делает якоря сносок уникальными между сообщениями. */
let markdownRenderSequence = 0;

/**
 * Собрать безопасный DOM сообщения из Markdown.
 *
 * Параметр onMention передаёт существующую навигацию Beacon для @имён и
 * #хэштегов; в блоках кода и уже созданных ссылках эти токены не меняются.
 */
export function renderMessageMarkdown(value, onMention) {
  const source = String(value || '');
  const body = document.createElement('div');
  body.className = 'bubble-text markdown-body';

  let fragment;
  let docId;
  let masked;
  try {
    docId = `m${++markdownRenderSequence}`;
    masked = maskLatex(source, docId);
    const rendered = markdown.render(masked.source, { docId });
    fragment = DOMPurify.sanitize(rendered, SANITIZE_OPTIONS);
  } catch (error) {
    // При ошибке парсера/DOMPurify показываем исходный текст, а не HTML.
    body.textContent = source;
    return body;
  }

  if (!fragment || fragment.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) {
    body.textContent = source;
    return body;
  }

  try {
    filterSanitizedFragment(fragment, docId);
    restoreLatexPlaceholders(fragment, masked.formulas);
    renderLatexPlaceholders(fragment);
  } catch (error) {
    body.textContent = source;
    return body;
  }

  body.append(fragment);
  limitQuoteDepth(body);
  secureRenderedLinks(body);
  decorateMentions(body, onMention);
  return body;
}
