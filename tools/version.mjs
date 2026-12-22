#!/usr/bin/env node
/**
 * Единая точка правки версии сборки.
 *
 * Версия календарная: ГГ.ММ.ДД.НН — год, месяц, день и номер сборки за этот день
 * (например, 26.11.22.01 — первая сборка 22 ноября 2026 года).
 *
 * Скрипт проставляет версию во все локальные ссылки `?v=` в HTML, статических
 * и динамических импортах. Ссылкам без версии (новый модуль, новый ассет)
 * дописывает её сам, поэтому вручную искать и править ничего не нужно.
 *
 * Использование:
 *   node tools/version.mjs                 — версия на сегодня, номер дня +1
 *   node tools/version.mjs --set 26.11.22.01 — задать версию явно
 *   node tools/version.mjs --check         — только проверка, без записи
 *   node tools/version.mjs --help          — эта справка
 *
 * Текущая версия хранится в version.json — это единственный источник правды.
 */

import { readFile, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION_FILE = path.join(ROOT, 'version.json');

/** Формат версии: ГГ.ММ.ДД.НН. */
const VERSION_RE = /^\d{2}\.\d{2}\.\d{2}\.\d{2}$/;
/** Уже проставленный параметр версии. */
const TOKEN_RE = /\?v=[A-Za-z0-9][A-Za-z0-9.-]*/g;

/** Каталоги, которые не трогаем: чужой код, зависимости и сам инструмент. */
const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'tools', '.idea', '.vscode', 'dist']);
const EXTS = new Set(['.html', '.js', '.mjs', '.css']);
const ASSET_EXT_RE = /\.(?:js|mjs|css|json)$/i;
/**
 * Манифест версии не получает: Chrome на Android узнаёт установленное приложение
 * по адресу манифеста и с новым адресом перестаёт его обновлять.
 */
const MANIFEST_RE = /(?:^|\/)manifest\.json$/;

const argv = process.argv.slice(2);
const wantHelp = argv.includes('--help') || argv.includes('-h');
const checkOnly = argv.includes('--check');
const setIndex = argv.indexOf('--set');
const setValue = setIndex >= 0 ? argv[setIndex + 1] : null;

const pad2 = (n) => String(n).padStart(2, '0');

/** Префикс сегодняшней даты в формате ГГ.ММ.ДД. */
function todayPrefix(now = new Date()) {
  return `${pad2(now.getFullYear() % 100)}.${pad2(now.getMonth() + 1)}.${pad2(now.getDate())}`;
}

/** Следующая версия: тот же день — номер +1, новый день — .01. */
function nextVersion(current) {
  const today = todayPrefix();
  if (current && current.startsWith(`${today}.`)) {
    const dayNumber = Number(current.slice(today.length + 1));
    if (Number.isFinite(dayNumber)) return `${today}.${pad2(Math.min(dayNumber + 1, 99))}`;
  }
  return `${today}.01`;
}

async function readCurrentVersion() {
  try {
    const data = JSON.parse(await readFile(VERSION_FILE, 'utf8'));
    if (typeof data.version === 'string' && VERSION_RE.test(data.version)) return data.version;
  } catch {
    /* файла ещё нет или он битый — считаем, что версии нет */
  }
  return null;
}

/** Имена из .gitignore: локальные доступы, форки и прочее не трогаем. */
async function readIgnoredNames() {
  const names = new Set();
  try {
    const raw = await readFile(path.join(ROOT, '.gitignore'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const value = line.trim().replace(/^\/+/, '').replace(/\/+$/, '');
      if (!value || value.startsWith('#') || value.includes('/') || value.includes('*')) continue;
      names.add(value);
    }
  } catch {
    /* .gitignore нет — обходим всё */
  }
  return names;
}

/** Все файлы, где могут встречаться ссылки на локальные ассеты. */
async function collectFiles(dir = ROOT, ignored, acc = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name) || ignored.has(entry.name)) continue;
    if (entry.isDirectory()) {
      await collectFiles(path.join(dir, entry.name), ignored, acc);
      continue;
    }
    if (!EXTS.has(path.extname(entry.name).toLowerCase())) continue;
    if (entry.name.endsWith('.min.js')) continue;
    acc.push(path.join(dir, entry.name));
  }
  return acc;
}

const rel = (file) => path.relative(ROOT, file).replace(/\\/g, '/');

/** Локальная ссылка: без схемы (http:, data:, mailto:), без // и без #. */
function isLocalUrl(url) {
  if (!url || url.startsWith('#') || url.startsWith('//')) return false;
  return !/^[a-z][a-z0-9+.-]*:/i.test(url);
}

/** Дописывает `?v=` ссылкам без версии. Возвращает текст и список дописанных. */
function addMissingVersions(text, version, isHtml) {
  const added = [];

  if (isHtml) {
    text = text.replace(/(\b(?:href|src)=)(["'])([^"'\s]+)\2/g, (match, attr, quote, url) => {
      if (!isLocalUrl(url) || url.includes('?') || !ASSET_EXT_RE.test(url) || MANIFEST_RE.test(url)) return match;
      added.push(url);
      return `${attr}${quote}${url}?v=${version}${quote}`;
    });
    return { text, added };
  }

  text = text.replace(
    /(\b(?:from|import)\s*(?:\(\s*)?)(["'])([^"'\n]+)\2/g,
    (match, head, quote, spec) => {
      if (!/^\.{1,2}\//.test(spec) || spec.includes('?') || spec.includes('#') || !spec.endsWith('.js')) {
        return match;
      }
      added.push(spec);
      return `${head}${quote}${spec}?v=${version}${quote}`;
    },
  );

  // Запросы данных: fetch('./файл.json').
  text = text.replace(/(\bfetch\s*\(\s*)(["'])([^"'\n]+)\2/g, (match, head, quote, spec) => {
    if (!/^\.{1,2}\//.test(spec) || spec.includes('?') || spec.includes('#') || !ASSET_EXT_RE.test(spec)) {
      return match;
    }
    added.push(spec);
    return `${head}${quote}${spec}?v=${version}${quote}`;
  });

  return { text, added };
}

/** Ставит текущую версию вместо любых прежних значений `?v=`. */
function replaceVersions(text, version) {
  let count = 0;
  const next = text.replace(TOKEN_RE, () => {
    count += 1;
    return `?v=${version}`;
  });
  return { text: next, count };
}

function printHelp() {
  console.log(
    [
      'Календарная версия статических ассетов Beacon.',
      '',
      '  node tools/version.mjs                  версия на сегодня, номер дня +1',
      '  node tools/version.mjs --set 26.11.22.01  задать версию явно',
      '  node tools/version.mjs --check          проверить, ничего не менять',
      '',
      'Формат: ГГ.ММ.ДД.НН. Источник правды — version.json.',
    ].join('\n'),
  );
}

async function main() {
  if (wantHelp) {
    printHelp();
    return;
  }

  if (setValue !== null && !VERSION_RE.test(setValue)) {
    console.error(`Неверная версия «${setValue}». Нужен формат ГГ.ММ.ДД.НН, например 26.11.22.01.`);
    process.exitCode = 1;
    return;
  }

  const current = await readCurrentVersion();
  const version = setValue ?? (checkOnly ? current : nextVersion(current));

  if (!version) {
    console.error('Нет version.json с корректной версией. Укажите её: node tools/version.mjs --set 26.11.22.01');
    process.exitCode = 1;
    return;
  }

  const files = await collectFiles(ROOT, await readIgnoredNames());
  const mismatched = [];
  const missing = [];
  const changed = [];
  let totalLinks = 0;

  for (const file of files) {
    const before = await readFile(file, 'utf8');
    const isHtml = file.endsWith('.html');

    if (checkOnly) {
      for (const match of before.matchAll(TOKEN_RE)) {
        totalLinks += 1;
        if (match[0].slice(3) !== version) mismatched.push(`${rel(file)}: ${match[0]}`);
      }
      for (const url of addMissingVersions(before, version, isHtml).added) {
        missing.push(`${rel(file)}: ${url}`);
      }
      continue;
    }

    let { text, count } = replaceVersions(before, version);
    const added = addMissingVersions(text, version, isHtml);
    text = added.text;
    totalLinks += count;

    if (text !== before) {
      await writeFile(file, text, 'utf8');
      changed.push({ file: rel(file), added: added.added.length, count });
    }
    for (const url of added.added) missing.push(`${rel(file)}: ${url}`);
  }

  if (checkOnly) {
    if (!mismatched.length && !missing.length) {
      console.log(`Версия ${version} согласована во всех файлах (ссылок: ${totalLinks}).`);
      return;
    }
    if (mismatched.length) {
      console.error(`Версия ${version}, но найдены другие значения (${mismatched.length}):`);
      for (const line of mismatched) console.error(`  ${line}`);
    }
    if (missing.length) {
      console.error(`Ссылки без ?v= (${missing.length}) — исправит обычный запуск скрипта:`);
      for (const line of missing) console.error(`  ${line}`);
    }
    process.exitCode = 1;
    return;
  }

  const versionChanged = current !== version;
  if (versionChanged || !current) {
    await writeFile(VERSION_FILE, `${JSON.stringify({ version }, null, 2)}\n`, 'utf8');
  }

  const addedCount = changed.reduce((sum, item) => sum + item.added, 0);

  console.log(`Версия: ${current ?? '—'} → ${version}${versionChanged ? '' : ' (без изменений)'}`);
  console.log(`Файлов затронуто: ${changed.length}`);
  console.log(`Ссылок обновлено: ${totalLinks}`);
  console.log(`Ссылок без версии дописано: ${addedCount}`);
  if (addedCount) {
    for (const line of missing) console.log(`  ${line}`);
  }
}

await main();
