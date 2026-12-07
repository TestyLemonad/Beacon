// Базовые URL хранилищ медиафайлов (резолвер в services/media.js).
// В базе хранится только короткий ключ storage ("s3" или "ghp") и относительный path,
// поэтому при переносе старых файлов на GitHub Pages достаточно сменить storage на "ghp".
export const storageBaseUrls = {
  // Публичный Virtual-Hosted-Style URL бакета Cloud.ru Evolution Object Storage.
  s3: 'https://testy-beacon.s3.cloud.ru',
  // Задел под будущую миграцию архивных файлов на статический домен (GitHub Pages).
  ghp: 'https://media.testylemonad.ru',
};

export const MAX_ATTACHMENT_SIZE = 52_428_800; // 50 МБ

// Сколько файлов можно прикрепить к одному сообщению (альбом, как в Telegram).
// Значение продублировано в правилах БД (.validate узла attachments) и в
// services/chat.js; менять нужно все три места одновременно.
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
