// Базовые URL хранилищ медиафайлов (резолвер в services/media.js).
// В базе хранится только короткий ключ storage ("s3" или "ghp") и относительный path,
// поэтому при переносе старых файлов на GitHub Pages достаточно сменить storage на "ghp".
export const storageBaseUrls = {
  // Публичный path-style URL бакета Cloud.ru Evolution Object Storage.
  s3: 'https://s3.cloud.ru/testy-beacon',
  // Задел под будущую миграцию архивных файлов на статический домен (GitHub Pages).
  ghp: 'https://media.testylemonad.ru',
};

export const MAX_ATTACHMENT_SIZE = 52_428_800; // 50 МБ
