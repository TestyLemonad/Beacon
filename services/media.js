import { auth } from '../firebase-config.js?v=26.12.02.04';
import { apiUrl } from '../push-config.js?v=26.12.02.04';
import { storageBaseUrls, MAX_ATTACHMENT_SIZE } from '../media-config.js?v=26.12.02.04';

let cachedPolicy = null;
let cachedPolicyAt = 0;
const POLICY_TTL_MS = 30_000;

/** Получить актуальную политику медиафайлов с сервера в реальном времени. */
export async function fetchMediaPolicy() {
  const now = Date.now();
  if (cachedPolicy && now - cachedPolicyAt < POLICY_TTL_MS) {
    return cachedPolicy;
  }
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
      cachedPolicyAt = now;
      return cachedPolicy;
    }
  } catch { /* fallback to server-side validation on presign-upload */ }
  return cachedPolicy || { maxFileSize: MAX_ATTACHMENT_SIZE, blockedExtensions: new Set() };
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
 * Загрузить файл в Cloud.ru через presigned PUT URL и вернуть объект attachment для RTDB.
 */
export async function uploadAttachment(chatId, file, { compress = true, onProgress } = {}) {
  const user = auth.currentUser;
  if (!user) throw new Error('Необходима авторизация');
  if (!chatId) throw new Error('Не выбран чат');

  const policy = await fetchMediaPolicy();
  validateAttachmentFile(file, policy);

  const originalName = (file.name || 'file').slice(0, 255);
  const prepared = compress && isCompressibleImage(file)
    ? await compressImageToWebp(file, 1920, 0.82)
    : file;

  validateAttachmentFile(prepared, policy);

  const contentType = prepared.type || 'application/octet-stream';
  const idToken = await user.getIdToken();
  if (typeof idToken !== 'string' || !idToken.trim()) {
    throw new Error('Firebase не вернул ID token');
  }

  const presignResp = await fetch(apiUrl('/api/presign-upload'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({
      chatId,
      fileName: prepared.name || originalName,
      contentType,
      fileSize: prepared.size,
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!presignResp.ok) {
    const errText = await presignResp.text().catch(() => '');
    throw new Error(errText || `Ошибка сервера загрузки (HTTP ${presignResp.status})`);
  }

  const { uploadUrl, path, storage } = await presignResp.json();
  if (!uploadUrl || !path || !storage) {
    throw new Error('Сервер вернул некорректный ответ presign-upload');
  }

  // Прямой PUT в Cloud.ru S3 (файлы не идут через сервер) с прогрессом через XMLHttpRequest.
  await new Promise((resolve, reject) => {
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
    xhr.send(prepared);
  });

  return {
    storage,
    path,
    name: originalName,
    size: prepared.size,
    mime: contentType,
  };
}
