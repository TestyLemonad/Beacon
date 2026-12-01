// Public Web Push certificate key from Firebase Console; this is not a service-account key.
export const vapidKey =
    'BHkqq8R-s1GUAoFjX02wb-tS4wqHJnJ5MuWtclTI5hMQl5Vkcl0LBt3i1xFNwvZYulfrMNL4WDzMaO5AbRW7qqY';

// Exact public API URL shown by Tuna; apiUrl() normalizes accidental trailing/leading slashes.
export const apiBaseUrl = 'https://noble-salmon-9304.a.tuna.free';
export function apiUrl(path) {
  return `${apiBaseUrl.replace(/\/+$/, '')}/${String(path).replace(/^\/+/, '')}`;
}
