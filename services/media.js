import { auth } from '../firebase-config.js?v=26.12.09.01';
import { apiUrl } from '../push-config.js?v=26.12.09.01';
import { storageBaseUrls, MAX_ATTACHMENT_SIZE, MAX_ATTACHMENTS_PER_MESSAGE } from '../media-config.js?v=26.12.09.01';

let cachedPolicy = null;
let cachedPolicyAt = 0;
const POLICY_TTL_MS = 30_000;

/** Пауза между одиночными presign-запросами: сервер пускает не чаще раза в 2 с. */
const PRESIGN_SINGLE_INTERVAL_MS = 2_200;
/** Сколько файлов загружаем в S3 одновременно. */
const UPLOAD_CONCURRENCY = 3;

let policyRequest = null;

/** Получить актуальную политику медиафайлов с сервера в реальном времени. */
export async function fetchMediaPolicy() {
  const now = Date.now();
  if (cachedPolicy && now - cachedPolicyAt < POLICY_TTL_MS) {
    return cachedPolicy;
  }
  // Параллельные вызовы (выбор файла, вставка, перетаскивание) делят
  // один запрос, чтобы не дёргать сервер пачкой.
  if (policyRequest) return policyRequest;
  policyRequest = requestMediaPolicy(now).finally(() => { policyRequest = null; });
  return policyRequest;
}

async function requestMediaPolicy(now) {
  try {
    const user = auth.currentUser;
    if (!user) throw new Error('Необходима авторизация для загрузки медиа');
    const token = await user.getIdToken();
    if (typeof token !== 'string' || !token.trim()) {
      throw new Error('Firebase не вернул ID token');
    }
    const resp = await fetch(apiUrl('/api/media-policy'), {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    if (resp.ok) {
      const data = await resp.json();
      cachedPolicy = {
        maxFileSize: Number(data?.maxFileSize) || MAX_ATTACHMENT_SIZE,
        blockedExtensions: new Set((data?.blockedExtensions || []).map(s => String(s).toLowerCase())),
      };
      cachedPolicyAt = Date.now();
      return cachedPolicy;
    }
  } catch { /* fallback to server-side validation on presign-upload */ }
  return cachedPolicy || { maxFileSize: MAX_ATTACHMENT_SIZE, blockedExtensions: new Set() };
}

/**
 * Привести вложение сообщения к списку.
 * Новые сообщения-альбомы хранят массив `attachments`, старые — один объект
 * `attachment`; если есть массив, одиночное поле игнорируется (страховка от
 * сообщений переходного периода).
 */
export function normalizeAttachments(source) {
  if (!source) return [];
  if (Array.isArray(source)) return source.filter(isValidAttachment);
  if (Array.isArray(source.attachments)) return source.attachments.filter(isValidAttachment);
  return isValidAttachment(source.attachment) ? [source.attachment] : [];
}

/** Вложение с достаточными для показа полями. */
export function isValidAttachment(attachment) {
  return Boolean(attachment && attachment.storage && attachment.path);
}

/** MIME-тип вложения строчными буквами ('' — если его нет). */
function attachmentMime(attachment) {
  return String(attachment?.mime || '').toLowerCase();
}

/** Это изображение? */
export function isImageAttachment(attachment) {
  return attachmentMime(attachment).startsWith('image/');
}

/** Это видео? */
export function isVideoAttachment(attachment) {
  return attachmentMime(attachment).startsWith('video/');
}

/** Склонение для подписи альбома. */
function pluralRu(count, forms) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return forms[0];
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1];
  return forms[2];
}

/**
 * Короткая подпись списка вложений для превью чата и цитат:
 * «📷 Фото», «📷 4 фото», «📎 3 файла», «🎬 Видео».
 */
export function attachmentsPreviewText(source) {
  const items = normalizeAttachments(source);
  if (!items.length) return '';
  const images = items.filter(isImageAttachment).length;
  const videos = items.filter(isVideoAttachment).length;
  const others = items.length - images - videos;

  if (items.length === 1) {
    const mime = attachmentMime(items[0]);
    if (mime.startsWith('image/')) return '📷 Фото';
    if (mime.startsWith('audio/')) return '🎵 Аудио';
    if (mime.startsWith('video/')) return '🎬 Видео';
    return `📎 ${items[0].name || 'Файл'}`;
  }
  if (images === items.length) return `📷 ${items.length} ${pluralRu(items.length, ['фото', 'фото', 'фото'])}`;
  if (videos === items.length) return `🎬 ${items.length} ${pluralRu(items.length, ['видео', 'видео', 'видео'])}`;
  if (others === items.length) return `📎 ${items.length} ${pluralRu(items.length, ['файл', 'файла', 'файлов'])}`;
  return `📎 ${items.length} ${pluralRu(items.length, ['вложение', 'вложения', 'вложений'])}`;
}

/**
 * Построить публичный URL медиафайла по объекту attachment ({ storage, path }).
 * Не привязывает сообщения в БД к конкретному домену хранилища.
 */
export function resolveAttachmentUrl(attachment) {
  if (!attachment || !attachment.storage || !attachment.path) return '';
  const base = storageBaseUrls[attachment.storage];
  if (!base) return '';
  const cleanBase = String(base).replace(/\/+$/, '');
  const cleanPath = String(attachment.path).replace(/^\/+/, '');
  return `${cleanBase}/${cleanPath}`;
}

/** Форматировать размер файла для отображения в UI (Б / КБ / МБ). */
export function formatFileSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024) return `${size} Б`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1).replace(/\.0$/, '')} КБ`;
  return `${(size / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, '')} МБ`;
}

/** Можно ли сжимать файл на клиенте в WebP через Canvas. */
export function isCompressibleImage(file) {
  if (!file || !file.type) return false;
  const mime = file.type.toLowerCase();
  return mime.startsWith('image/') && mime !== 'image/gif' && mime !== 'image/svg+xml';
}

/**
 * Сжать изображение на клиенте в WebP через Canvas API
 * (ограничение максимальной стороны до 1920px, качество ~0.82).
 */
export async function compressImageToWebp(file, maxSide = 1920, quality = 0.82) {
  if (!isCompressibleImage(file)) return file;

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Не удалось декодировать изображение'));
      el.src = objectUrl;
    });

    let width = img.naturalWidth || img.width;
    let height = img.naturalHeight || img.height;
    if (!width || !height) return file;

    if (width > maxSide || height > maxSide) {
      const scale = maxSide / Math.max(width, height);
      width = Math.max(1, Math.round(width * scale));
      height = Math.max(1, Math.round(height * scale));
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(img, 0, 0, width, height);

    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', quality));
    if (!blob || blob.type !== 'image/webp') return file;
    // Если сжатие не уменьшило файл и он уже вписывался в лимит сторон — оставляем оригинал.
    if (blob.size >= file.size && width === (img.naturalWidth || img.width)) return file;

    const baseName = (file.name || 'image').replace(/\.[^.]+$/, '');
    return new File([blob], `${baseName}.webp`, { type: 'image/webp' });
  } catch {
    return file;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** Проверить файл на клиентские ограничения перед запросом presigned URL. */
export function validateAttachmentFile(file, policy = cachedPolicy) {
  if (!file) throw new Error('Файл не выбран');
  if (file.size <= 0) throw new Error('Файл пустой');
  const limit = policy?.maxFileSize || MAX_ATTACHMENT_SIZE;
  if (file.size > limit) {
    throw new Error(`Файл слишком большой (максимум ${formatFileSize(limit)})`);
  }
  const ext = (file.name || '').includes('.')
    ? file.name.split('.').pop().trim().toLowerCase()
    : '';
  if (ext && policy?.blockedExtensions?.has(ext)) {
    throw new Error(`Файлы типа .${ext} запрещены к отправке`);
  }
}

/**
 * Проверить набор файлов: количество, пустые и лишние файлы.
 * Возвращает только пригодные файлы и человекочитаемые причины отказа.
 */
export function checkAttachmentBatch(files, policy = cachedPolicy) {
  const list = [...(files || [])].filter(Boolean);
  if (!list.length) throw new Error('Файл не выбран');
  if (list.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(`За одно сообщение можно отправить не больше ${MAX_ATTACHMENTS_PER_MESSAGE} файлов`);
  }
  const accepted = [];
  const rejected = [];
  for (const file of list) {
    try {
      validateAttachmentFile(file, policy);
      accepted.push(file);
    } catch (error) {
      rejected.push({ file, error: error.message || 'Файл не подходит для отправки' });
    }
  }
  return { accepted, rejected };
}

/** Пауза. */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Выполнить асинхронную задачу по списку с ограничением параллельности. */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/** Запросить presigned URL одним пакетом (новый API). */
async function presignBatch(chatId, items, idToken) {
  const resp = await fetch(apiUrl('/api/presign-upload'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({
      chatId,
      files: items.map(item => ({
        fileName: item.name,
        contentType: item.type,
        fileSize: item.size,
      })),
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    const error = new Error(errText || `Ошибка сервера загрузки (HTTP ${resp.status})`);
    error.status = resp.status;
    throw error;
  }
  const data = await resp.json();
  const uploads = Array.isArray(data?.uploads) ? data.uploads : null;
  if (!uploads || uploads.length !== items.length) {
    const error = new Error('Сервер вернул некорректный ответ presign-upload');
    error.status = 502;
    throw error;
  }
  for (const upload of uploads) {
    if (!upload?.uploadUrl || !upload?.path || !upload?.storage) {
      const error = new Error('Сервер вернул некорректный ответ presign-upload');
      error.status = 502;
      throw error;
    }
  }
  return uploads;
}

/** Старый одиночный presign — запасной путь, если сервер ещё не обновлён. */
async function presignSingle(chatId, item, idToken, { retry = true } = {}) {
  const resp = await fetch(apiUrl('/api/presign-upload'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({
      chatId,
      fileName: item.name,
      contentType: item.type,
      fileSize: item.size,
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (resp.status === 429 && retry) {
    // Сервер пускает presign не чаще раза в 2 с — подождём и повторим.
    await sleep(PRESIGN_SINGLE_INTERVAL_MS + 600);
    return presignSingle(chatId, item, idToken, { retry: false });
  }
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(errText || `Ошибка сервера загрузки (HTTP ${resp.status})`);
  }
  const { uploadUrl, path, storage } = await resp.json();
  if (!uploadUrl || !path || !storage) {
    throw new Error('Сервер вернул некорректный ответ presign-upload');
  }
  return { uploadUrl, path, storage };
}

/** Прямой PUT в S3 с прогрессом через XMLHttpRequest. */
function putToStorage(uploadUrl, blob, contentType, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl, true);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && typeof onProgress === 'function') {
        onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        if (typeof onProgress === 'function') onProgress(100);
        resolve();
      } else {
        reject(new Error(`Ошибка загрузки в хранилище (HTTP ${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error('Сетевая ошибка при загрузке файла (проверьте CORS бакета)'));
    xhr.ontimeout = () => reject(new Error('Превышено время ожидания загрузки файла'));
    xhr.send(blob);
  });
}

/**
 * Загрузить несколько файлов и вернуть вложения для RTDB.
 *
 * Файлы сжимаются (по желанию), получают presigned URL пакетом (сервер
 * ограничивает число файлов и размер каждого), затем параллельно уходят
 * напрямую в хранилище. Прогресс общий (по байтам) и по каждому файлу.
 *
 * @param {string} chatId
 * @param {File[]} files
 * @param {{ compress?: boolean,
 *           onProgress?: (percent: number) => void,
 *           onFileProgress?: (index: number, percent: number) => void }} options
 * @returns {Promise<Array<{ attachment?: object, error?: Error }>>} результат по каждому файлу
 */
export async function uploadAttachments(chatId, files, { compress = true, onProgress, onFileProgress } = {}) {
  const user = auth.currentUser;
  if (!user) throw new Error('Необходима авторизация');
  if (!chatId) throw new Error('Не выбран чат');

  const list = [...(files || [])].filter(Boolean);
  if (!list.length) throw new Error('Файл не выбран');
  if (list.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(`За одно сообщение можно отправить не больше ${MAX_ATTACHMENTS_PER_MESSAGE} файлов`);
  }

  const policy = await fetchMediaPolicy();
  // Готовим файлы: проверка и сжатие изображений.
  const prepared = await mapLimit(list, UPLOAD_CONCURRENCY, async (file, index) => {
    try {
      validateAttachmentFile(file, policy);
      const next = compress && isCompressibleImage(file)
        ? await compressImageToWebp(file, 1920, 0.82)
        : file;
      validateAttachmentFile(next, policy);
      return {
        index,
        original: file,
        file: next,
        name: (next.name || file.name || 'file').slice(0, 255),
        type: next.type || 'application/octet-stream',
        size: next.size,
      };
    } catch (error) {
      return { index, original: file, error };
    }
  });

  const ready = prepared.filter(item => !item.error);
  const results = prepared.map(item => (item.error ? { index: item.index, error: item.error } : { index: item.index }));

  if (!ready.length) {
    return results;
  }

  const idToken = await user.getIdToken();
  if (typeof idToken !== 'string' || !idToken.trim()) {
    throw new Error('Firebase не вернул ID token');
  }

  // Один пакетный запрос на весь альбом; старый сервер поймёт только
  // одиночный формат, поэтому для него есть запасной путь.
  let uploads;
  try {
    uploads = await presignBatch(chatId, ready, idToken);
  } catch (batchError) {
    // Отказ в доступе и ошибки авторизации повторять бессмысленно.
    if (batchError.status === 401 || batchError.status === 403) throw batchError;
    // Старый сервер не знает про `files` (или у него меньше лимита тела) —
    // запрашиваем по одному. 429 сам ждёт и повторяет внутри presignSingle.
    if (batchError.status === 429) await sleep(PRESIGN_SINGLE_INTERVAL_MS);
    uploads = [];
    for (const item of ready) {
      uploads.push(await presignSingle(chatId, item, idToken));
    }
  }

  // Общий прогресс считаем по байтам, чтобы большой файл давал больший вклад.
  const totalBytes = ready.reduce((sum, item) => sum + Math.max(1, item.size), 0);
  const loadedBytes = new Array(ready.length).fill(0);
  const reportProgress = () => {
    const loaded = loadedBytes.reduce((sum, value) => sum + value, 0);
    if (typeof onProgress === 'function') {
      onProgress(Math.min(100, Math.round((loaded / totalBytes) * 100)));
    }
  };

  await mapLimit(ready, UPLOAD_CONCURRENCY, async (item, position) => {
    const upload = uploads[position];
    const result = results[item.index];
    try {
      await putToStorage(upload.uploadUrl, item.file, item.type, (percent) => {
        loadedBytes[position] = (item.size * percent) / 100;
        reportProgress();
        if (typeof onFileProgress === 'function') onFileProgress(item.index, percent);
      });
      result.attachment = {
        storage: upload.storage,
        path: upload.path,
        name: item.name,
        size: item.size,
        mime: item.type,
      };
    } catch (error) {
      result.error = error;
    }
  });

  if (typeof onProgress === 'function') onProgress(100);
  return results;
}

/**
 * Загрузить один файл (совместимость с прежним вызовом).
 * @returns {Promise<object>} объект attachment для RTDB
 */
export async function uploadAttachment(chatId, file, { compress = true, onProgress } = {}) {
  const [result] = await uploadAttachments(chatId, [file], { compress, onProgress });
  if (result?.error) throw result.error;
  if (!result?.attachment) throw new Error('Не удалось загрузить файл');
  return result.attachment;
}
