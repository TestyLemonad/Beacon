// Public Web Push certificate key from Firebase Console; this is not a service-account key.
export const vapidKey =
    'BHkqq8R-s1GUAoFjX02wb-tS4wqHJnJ5MuWtclTI5hMQl5Vkcl0LBt3i1xFNwvZYulfrMNL4WDzMaO5AbRW7qqY';

// Постоянный публичный HTTPS-адрес публикации CloudPub (из личного кабинета/вывода clo publish).
// Замените плейсхолдер на свой поддомен *.cloudpub.ru, без завершающего «/».
export const apiBaseUrl = 'https://reticently-competent-schnauzer.cloudpub.ru/';
export function apiUrl(path) {
    return `${apiBaseUrl.replace(/\/+$/, '')}/${String(path).replace(/^\/+/, '')}`;
}
