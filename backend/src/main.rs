use axum::{body::Bytes, extract::{DefaultBodyLimit, State}, http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri}, routing::{get, post}, Json, Router};
use jsonwebtoken::{decode, decode_header, encode, jwk::JwkSet, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use s3::{creds::Credentials, Bucket, Region};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::{HashMap, HashSet}, env, path::PathBuf, sync::Arc, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};
use tokio::sync::{Mutex, Semaphore};
use tower_http::cors::CorsLayer;
use uuid::Uuid;

const MAX_FILE_SIZE: u64 = 52_428_800; // 50 MiB
/// Сколько файлов можно запросить одним пакетным presign (альбом сообщения).
const MAX_FILES_PER_PRESIGN: usize = 10;
const PRESIGN_EXPIRY_SECS: u32 = 300; // 5 minutes
// Вход по @username: общий темп запросов, окно и лимит на ключ (IP или username).
const LOGIN_GLOBAL_INTERVAL: Duration = Duration::from_millis(100);
const LOGIN_KEY_WINDOW: Duration = Duration::from_secs(60);
const LOGIN_USERNAME_LIMIT: usize = 6;
const LOGIN_CACHE_TTL: Duration = Duration::from_secs(60);
const LOGIN_MAP_CAP: usize = 4096; // предел числа ключей в счётчиках и кэше
// CORS Origin is the Beacon website even when the API is served through CloudPub.
const DEFAULT_ALLOWED_ORIGINS: &str =
    "https://beacon.testylemonad.ru,https://testylemonad.ru,http://localhost:8000";

type Error = (StatusCode, &'static str);
type Result<T> = std::result::Result<T, Error>;
fn upstream(_: impl std::fmt::Display) -> Error { (StatusCode::BAD_GATEWAY, "Firebase request failed") }
fn forbidden() -> Error { (StatusCode::FORBIDDEN, "Forbidden") }
fn invalid_firebase_token(reason: impl std::fmt::Display) -> Error {
    eprintln!("Firebase ID token validation failed: {reason}");
    (StatusCode::UNAUTHORIZED, "Invalid Firebase ID token")
}
fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() }
fn valid_id(s: &str) -> bool { !s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') }

/// Юзернейм Beacon: 3–32 символа a–z, 0–9 и «_» (как в правилах БД).
fn valid_username(name: &str) -> bool {
    (3..=32).contains(&name.len())
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// Простейшая проверка email: есть «@», у домена есть точка, длина до 320,
/// без пробелов и управляющих символов.
fn looks_like_email(value: &str) -> bool {
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.is_empty()
        && domain.contains('.')
        && !domain.contains('@')
        && value.len() <= 320
        && !value.bytes().any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
}

/// Значение параметра query-строки. Percent-декодирования нет намеренно:
/// юзернейм состоит из [a-z0-9_] и не кодируется.
fn query_value<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|pair| {
        let (name, value) = pair.split_once('=')?;
        (name == key).then_some(value)
    })
}

/// Ключ для лимита запросов: последний адрес из X-Forwarded-For (его добавляет
/// ближайший прокси CloudPub) либо общий ключ «local».
fn client_key(headers: &HeaderMap) -> String {
    headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next_back())
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 64)
        .unwrap_or("local")
        .to_owned()
}

/// Счётчик запросов на ключ в окне `window`: false, если лимит исчерпан.
async fn allow_in_window(
    map: &Mutex<HashMap<String, (Instant, usize)>>,
    key: &str,
    window: Duration,
    limit: usize,
) -> bool {
    let mut guard = map.lock().await;
    guard.retain(|_, (started, _)| started.elapsed() < window);
    if guard.len() >= LOGIN_MAP_CAP && !guard.contains_key(key) {
        return false;
    }
    if let Some((_, count)) = guard.get_mut(key) {
        if *count >= limit {
            return false;
        }
        *count += 1;
        return true;
    }
    guard.insert(key.to_owned(), (Instant::now(), 1));
    true
}

/// Число из окружения с границами; неверное значение заменяется значением по умолчанию.
fn env_bounded(name: &str, default: u64, min: u64, max: u64) -> u64 {
    match env::var(name).ok().and_then(|value| value.trim().parse::<u64>().ok()) {
        Some(value) if (min..=max).contains(&value) => value,
        Some(value) => {
            eprintln!("{name}={value} is out of range {min}..={max}; using {}", value.clamp(min, max));
            value.clamp(min, max)
        }
        None => default,
    }
}

/// JSON-ответ, который нельзя кэшировать (в нём почта пользователя).
fn no_store_json(value: Value) -> ([(HeaderName, &'static str); 1], Json<Value>) {
    ([(header::CACHE_CONTROL, "no-store")], Json(value))
}

fn request_token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
}

fn parse_json_body<T: serde::de::DeserializeOwned>(body: &[u8]) -> Result<T> {
    serde_json::from_slice(body).map_err(|error| {
        eprintln!("Invalid JSON API request body: {error}");
        (StatusCode::BAD_REQUEST, "Invalid JSON")
    })
}

fn build_allowed_origins(
    configured: Option<&str>,
) -> std::result::Result<Vec<HeaderValue>, header::InvalidHeaderValue> {
    let mut origins: Vec<HeaderValue> = DEFAULT_ALLOWED_ORIGINS
        .split(',')
        .map(|origin| origin.trim().parse())
        .collect::<std::result::Result<_, _>>()?;
    if let Some(configured) = configured {
        for origin in configured.split(',') {
            let origin = origin.trim().trim_end_matches('/');
            if origin.is_empty() {
                continue;
            }
            let parsed: HeaderValue = origin.parse()?;
            if !origins.contains(&parsed) {
                origins.push(parsed);
            }
        }
    }
    Ok(origins)
}

fn cors_layer(origins: Vec<HeaderValue>) -> CorsLayer {
    CorsLayer::new()
        .allow_origin(origins)
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([header::CONTENT_TYPE, header::AUTHORIZATION])
}

/// Converts Unix timestamp (seconds) to UTC (year, month 1..=12) using Howard Hinnant's civil-from-days algorithm.
fn utc_year_month(unix_secs: u64) -> (i32, u32) {
    let z = (unix_secs / 86_400) as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year as i32, m as u32)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct MediaPolicy {
    #[serde(default = "default_max_file_size")]
    max_file_size: u64,
    #[serde(default = "default_blocked_extensions")]
    blocked_extensions: Vec<String>,
    #[serde(default = "default_blocked_mime_types")]
    blocked_mime_types: Vec<String>,
}

fn default_max_file_size() -> u64 { MAX_FILE_SIZE }
fn default_blocked_extensions() -> Vec<String> {
    ["exe", "bat", "cmd", "com", "msi", "sh", "bash", "ps1", "vbs", "html", "htm", "xhtml", "svg", "swf", "scr", "pif", "dll", "jar"]
        .into_iter().map(str::to_owned).collect()
}
fn default_blocked_mime_types() -> Vec<String> {
    ["text/html", "application/xhtml+xml", "image/svg+xml", "application/x-msdownload", "application/x-msdos-program", "application/x-sh", "application/x-shellscript", "application/x-executable", "application/x-dosexec", "application/x-bat", "application/x-msi", "application/java-archive"]
        .into_iter().map(str::to_owned).collect()
}

impl Default for MediaPolicy {
    fn default() -> Self {
        Self {
            max_file_size: default_max_file_size(),
            blocked_extensions: default_blocked_extensions(),
            blocked_mime_types: default_blocked_mime_types(),
        }
    }
}

impl MediaPolicy {
    fn normalized(mut self) -> Self {
        self.max_file_size = self.max_file_size.clamp(1, MAX_FILE_SIZE);
        self.blocked_extensions = self.blocked_extensions.into_iter().map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase()).filter(|s| !s.is_empty()).collect();
        self.blocked_mime_types = self.blocked_mime_types.into_iter().map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).collect();
        self
    }
    fn is_blocked_ext(&self, ext: &str) -> bool {
        self.blocked_extensions.iter().any(|b| b == ext)
    }
    fn is_blocked_mime(&self, mime: &str) -> bool {
        let lower = mime.trim().to_ascii_lowercase();
        let base = lower.split(';').next().unwrap_or("").trim();
        if base.is_empty() || base.len() > 128 || !base.contains('/') {
            return true;
        }
        self.blocked_mime_types.iter().any(|b| base == b || base.starts_with(b))
    }
}

fn ext_from_mime(mime: &str) -> &'static str {
    let lower = mime.trim().to_ascii_lowercase();
    let base = lower.split(';').next().unwrap_or("").trim();
    match base {
        "image/webp" => "webp",
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/avif" => "avif",
        "audio/webm" => "webm",
        "audio/ogg" => "ogg",
        "audio/mpeg" => "mp3",
        "audio/mp4" => "m4a",
        "audio/wav" => "wav",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "video/quicktime" => "mov",
        "application/pdf" => "pdf",
        "application/zip" => "zip",
        "text/plain" => "txt",
        _ => "bin",
    }
}

fn sanitize_ext(file_name: &str, content_type: &str, policy: &MediaPolicy) -> Result<String> {
    if policy.is_blocked_mime(content_type) {
        return Err((StatusCode::BAD_REQUEST, "Unsupported or unsafe content type"));
    }
    let raw_ext = file_name
        .rsplit('.')
        .next()
        .filter(|_| file_name.contains('.'))
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty() && s.len() <= 10 && s.bytes().all(|b| b.is_ascii_alphanumeric()));

    if let Some(ext) = raw_ext {
        if policy.is_blocked_ext(&ext) {
            return Err((StatusCode::BAD_REQUEST, "Unsafe file extension"));
        }
        return Ok(ext);
    }
    Ok(ext_from_mime(content_type).to_owned())
}

/// Короткая подпись вложения для push-уведомления.
/// У альбома (`attachments`: массив) считаем файлы и показываем их число.
fn attachment_preview(msg: &Value) -> &'static str {
    if let Some(items) = msg["attachments"].as_array() {
        if !items.is_empty() {
            let images = items.iter().filter(|item| {
                item["mime"].as_str().is_some_and(|mime| mime.starts_with("image/"))
            }).count();
            return if images == items.len() {
                match items.len() {
                    1 => "📷 Фото",
                    2 => "📷 2 фото",
                    3 => "📷 3 фото",
                    _ => "📷 Альбом",
                }
            } else {
                "📎 Файлы"
            };
        }
    }
    let mime = msg["attachment"]["mime"].as_str().unwrap_or("");
    if mime.starts_with("image/") {
        "📷 Фото"
    } else if mime.starts_with("audio/") {
        "🎵 Аудио"
    } else if mime.starts_with("video/") {
        "🎬 Видео"
    } else if msg["attachment"].is_object() {
        "📎 Файл"
    } else {
        "Новое сообщение"
    }
}

#[derive(Deserialize)]
struct Account { project_id: String, client_email: String, private_key: String }
struct App {
    http: reqwest::Client, account: Account, key: EncodingKey, project: String, database: String,
    s3: Option<Box<Bucket>>,
    policy_path: PathBuf,
    policy_cache: Mutex<(Option<SystemTime>, MediaPolicy)>,
    oauth: Mutex<Option<(String, Instant)>>, keys: Mutex<Option<(JwkSet, Instant)>>,
    recent: Mutex<HashMap<String, Instant>>, rate: Mutex<HashMap<String, Instant>>,
    presign_rate: Mutex<HashMap<String, Instant>>,
    slots: Semaphore,
    // Настраиваемые лимиты (см. .env.example).
    rate_window: Duration,
    presign_expiry_secs: u32,
    // Вход по @username: темп, счётчики и кэш ответов.
    login_global: Mutex<Option<Instant>>,
    login_rate: Mutex<HashMap<String, (Instant, usize)>>,
    login_cache: Mutex<HashMap<String, (Option<String>, Instant)>>,
    login_limit_per_min: usize,
}
impl App {
    async fn access(&self) -> Result<String> {
        let mut cache = self.oauth.lock().await;
        if let Some((token, until)) = cache.as_ref() { if *until > Instant::now() { return Ok(token.clone()); } }
        let assertion = encode(&Header::new(Algorithm::RS256), &json!({
            "iss": self.account.client_email, "scope": "https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email",
            "aud": "https://oauth2.googleapis.com/token", "iat": now(), "exp": now() + 3600
        }), &self.key).map_err(upstream)?;
        let v: Value = self.http.post("https://oauth2.googleapis.com/token").form(&[
            ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"), ("assertion", &assertion)
        ]).send().await.map_err(upstream)?.error_for_status().map_err(upstream)?.json().await.map_err(upstream)?;
        let token = v["access_token"].as_str().ok_or_else(|| upstream("token"))?.to_owned();
        let ttl = v["expires_in"].as_u64().unwrap_or(3600).saturating_sub(60).min(3000);
        *cache = Some((token.clone(), Instant::now() + Duration::from_secs(ttl)));
        Ok(token)
    }
    async fn uid(&self, headers: &HeaderMap) -> Result<String> {
        let Some(token) = request_token(headers)
            .filter(|token| !token.trim().is_empty())
        else {
            return Err(invalid_firebase_token("token is missing or empty"));
        };
        let h = decode_header(token).map_err(|error| {
            invalid_firebase_token(format!("malformed JWT header: {error}"))
        })?;
        if h.alg != Algorithm::RS256 {
            return Err(invalid_firebase_token(format!(
                "unsupported signing algorithm {:?}",
                h.alg
            )));
        }
        let Some(kid) = h.kid else {
            return Err(invalid_firebase_token("JWT header has no key id (kid)"));
        };
        let mut cache = self.keys.lock().await;
        if cache.as_ref().is_none_or(|(_, until)| *until <= Instant::now()) {
            let response = self
                .http
                .get("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")
                .send()
                .await
                .map_err(|error| {
                    eprintln!("Firebase JWK request failed during token validation: {error}");
                    upstream(error)
                })?
                .error_for_status()
                .map_err(|error| {
                    eprintln!("Firebase JWK request returned an error: {error}");
                    upstream(error)
                })?;
            let ttl = response
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| {
                    value.split(',').find_map(|part| {
                        part.trim()
                            .strip_prefix("max-age=")?
                            .parse::<u64>()
                            .ok()
                    })
                })
                .unwrap_or(300)
                .clamp(30, 3600);
            let jwks: JwkSet = response.json().await.map_err(|error| {
                eprintln!("Failed to parse Firebase JWK set: {error}");
                upstream(error)
            })?;
            *cache = Some((jwks, Instant::now() + Duration::from_secs(ttl)));
        }
        let jwk = cache
            .as_ref()
            .unwrap()
            .0
            .find(&kid)
            .ok_or_else(|| invalid_firebase_token("no Firebase public key matches the token kid"))?;
        let key = DecodingKey::from_jwk(jwk).map_err(|error| {
            invalid_firebase_token(format!("invalid Firebase public key: {error}"))
        })?;
        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_audience(&[&self.project]);
        validation.set_issuer(&[format!("https://securetoken.google.com/{}", self.project)]);
        validation.set_required_spec_claims(&["exp", "iat", "aud", "iss", "sub"]);
        validation.leeway = 0;
        let claims = decode::<Value>(token, &key, &validation)
            .map_err(|error| {
                invalid_firebase_token(format!("signature or claims validation failed: {error}"))
            })?
            .claims;
        let uid = claims["sub"]
            .as_str()
            .filter(|uid| valid_id(uid))
            .ok_or_else(|| invalid_firebase_token("missing or invalid sub claim"))?;
        let Some(issued_at) = claims["iat"].as_u64() else {
            return Err(invalid_firebase_token("missing or invalid iat claim"));
        };
        if issued_at > now() {
            return Err(invalid_firebase_token("iat claim is in the future"));
        }
        Ok(uid.to_owned())
    }
    async fn read(&self, path: &str, token: &str) -> Result<Value> {
        let mut request = self.http.get(format!("{}/{}.json", self.database, path)).bearer_auth(token);
        if path.starts_with("fcmTokens/") { request = request.query(&[("orderBy", "\"$key\""), ("limitToFirst", "20")]); }
        let mut response = request.send().await.map_err(upstream)?.error_for_status().map_err(upstream)?;
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(upstream)? {
            if body.len() + chunk.len() > 1024 * 1024 { return Err(upstream("Database response exceeds 1 MiB")); }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&body).map_err(upstream)
    }
    async fn check_active_user(&self, uid: &str, token: &str) -> Result<()> {
        if !self.read(&format!("banned_users/{uid}"), token).await?.is_null()
            || !self.read(&format!("deleted_users/{uid}"), token).await?.is_null()
            || self.read(&format!("users/{uid}/deleted"), token).await? == true
        {
            return Err(forbidden());
        }
        Ok(())
    }
    async fn media_policy(&self) -> MediaPolicy {
        let mtime = std::fs::metadata(&self.policy_path).and_then(|m| m.modified()).ok();
        let mut cache = self.policy_cache.lock().await;
        if cache.0 == mtime {
            return cache.1.clone();
        }
        let policy = match std::fs::read_to_string(&self.policy_path) {
            Ok(raw) => match serde_json::from_str::<MediaPolicy>(&raw) {
                Ok(p) => p.normalized(),
                Err(e) => {
                    eprintln!("Invalid media policy JSON ({}): {e}", self.policy_path.display());
                    cache.1.clone()
                }
            },
            Err(_) => MediaPolicy::default(),
        };
        *cache = (mtime, policy.clone());
        policy
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Notify {
    chat_id: String,
    message_id: String,
}

/// Один файл альбома в пакетном запросе.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PresignFile {
    file_name: String,
    content_type: String,
    file_size: u64,
}

/// Тело /api/presign-upload.
///
/// Новый формат — `files: [ { fileName, contentType, fileSize } ]` (один запрос
/// на весь альбом). Старый одиночный формат с полями верхнего уровня остаётся
/// ради совместимости: клиент, который ещё не обновился, продолжает работать.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PresignRequest {
    chat_id: String,
    #[serde(default)]
    file_name: Option<String>,
    #[serde(default)]
    content_type: Option<String>,
    #[serde(default)]
    file_size: Option<u64>,
    #[serde(default)]
    files: Option<Vec<PresignFile>>,
}

impl PresignRequest {
    /// Список файлов к загрузке: пакет `files` или одно поле старого формата.
    fn into_files(self) -> Result<(String, Vec<PresignFile>)> {
        let files = match (self.files, self.file_name) {
            (Some(files), None) => files,
            (None, Some(file_name)) => vec![PresignFile {
                file_name,
                content_type: self.content_type.unwrap_or_default(),
                file_size: self.file_size.unwrap_or(0),
            }],
            _ => return Err((StatusCode::BAD_REQUEST, "Send either files or a single file")),
        };
        if files.is_empty() {
            return Err((StatusCode::BAD_REQUEST, "No files requested"));
        }
        if files.len() > MAX_FILES_PER_PRESIGN {
            return Err((StatusCode::PAYLOAD_TOO_LARGE, "Too many files in one request"));
        }
        Ok((self.chat_id, files))
    }
}

fn member(chat: &Value, uid: &str) -> bool {
    chat["owner"].as_str() == Some(uid) || ["users", "admins", "subscribers"].iter().any(|k| chat[*k][uid] == true)
}

async fn get_media_policy(
    State(s): State<Arc<App>>,
    headers: HeaderMap,
) -> Result<Json<MediaPolicy>> {
    s.uid(&headers).await?;
    Ok(Json(s.media_policy().await))
}

async fn presign_upload(
    State(s): State<Arc<App>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>> {
    let req: PresignRequest = parse_json_body(&body)?;
    let (chat_id, files) = req.into_files()?;
    let _permit = s.slots.try_acquire().map_err(|_| (StatusCode::TOO_MANY_REQUESTS, "Busy"))?;
    let Some(bucket) = s.s3.as_ref() else {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "S3 storage is not configured"));
    };
    let uid = s.uid(&headers).await?;
    if !valid_id(&chat_id) {
        return Err((StatusCode::BAD_REQUEST, "Invalid chatId"));
    }
    let policy = s.media_policy().await;
    // Проверяем весь альбом до запроса в Firebase: ни одного лишнего вызова.
    let mut extensions = Vec::with_capacity(files.len());
    for file in &files {
        if file.file_size == 0 || file.file_size > policy.max_file_size {
            return Err((StatusCode::PAYLOAD_TOO_LARGE, "File size exceeds allowed limit"));
        }
        if file.file_name.is_empty() || file.file_name.len() > 255 {
            return Err((StatusCode::BAD_REQUEST, "Invalid fileName"));
        }
        extensions.push(sanitize_ext(&file.file_name, &file.content_type, &policy)?);
    }
    // Один альбом — один запрос на пользователя, поэтому пакет не «съедает»
    // несколько окон лимита и не растягивает отправку на секунды.
    {
        let mut rate = s.presign_rate.lock().await;
        rate.retain(|_, t| t.elapsed() < s.rate_window);
        if rate.contains_key(&uid) {
            return Err((StatusCode::TOO_MANY_REQUESTS, "Try later"));
        }
        rate.insert(uid.clone(), Instant::now());
    }
    let token = s.access().await?;
    s.check_active_user(&uid, &token).await?;
    let chat = s.read(&format!("chats/{}", chat_id), &token).await?;
    if !member(&chat, &uid) {
        return Err(forbidden());
    }
    // Размер и Content-Type проверяются только по заявке клиента: presigned PUT
    // не ограничивает тело запроса. Жёсткое ограничение — на стороне хранилища
    // (bucket policy) либо переход на presigned POST с content-length-range.
    let (year, month) = utc_year_month(now());
    let mut uploads = Vec::with_capacity(files.len());
    for ext in extensions {
        let path = format!("{year:04}/{month:02}/{}.{ext}", Uuid::new_v4());
        let upload_url = bucket
            .presign_put(&path, s.presign_expiry_secs, None, None)
            .await
            .map_err(|_| (StatusCode::BAD_GATEWAY, "Failed to generate presigned URL"))?;
        uploads.push(json!({
            "uploadUrl": upload_url,
            "path": path,
            "storage": "s3"
        }));
    }
    // Ответ отдаём в двух формах сразу: `uploads` для нового клиента и
    // поля первого файла сверху — для старых сборок сайта, которые ещё
    // читают { uploadUrl, path, storage } и могут быть открыты в соседней вкладке.
    let first = uploads[0].clone();
    Ok(Json(json!({
        "uploads": uploads,
        "uploadUrl": first["uploadUrl"].clone(),
        "path": first["path"].clone(),
        "storage": first["storage"].clone(),
    })))
}

/// Email для входа по @username.
///
/// Почта лежит в закрытом /user_emails/$uid, а /login_index/$username содержит
/// только uid, поэтому до входа её отдаёт сервер. Эндпоинт без авторизации,
/// но с лимитами: общий темп, счётчик на IP (X-Forwarded-For) и на username,
/// плюс кэш ответов на минуту.
async fn login_email(
    State(s): State<Arc<App>>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<([(HeaderName, &'static str); 1], Json<Value>)> {
    let Some(username) = uri.query().and_then(|query| query_value(query, "username")) else {
        return Err((StatusCode::BAD_REQUEST, "username is required"));
    };
    if !valid_username(username) {
        return Err((StatusCode::BAD_REQUEST, "Invalid username"));
    }
    {
        let mut last = s.login_global.lock().await;
        if last.is_some_and(|at| at.elapsed() < LOGIN_GLOBAL_INTERVAL) {
            return Err((StatusCode::TOO_MANY_REQUESTS, "Try later"));
        }
        *last = Some(Instant::now());
    }
    // Если прокси не передал X-Forwarded-For, все клиенты попадают в один ключ
    // «local»: лимит для него выше, иначе общий вход по юзернеймам встанет.
    let client = client_key(&headers);
    let client_limit = if client == "local" { s.login_limit_per_min.saturating_mul(5) } else { s.login_limit_per_min };
    if !allow_in_window(&s.login_rate, &client, LOGIN_KEY_WINDOW, client_limit).await
        || !allow_in_window(&s.login_rate, &format!("u:{username}"), LOGIN_KEY_WINDOW, LOGIN_USERNAME_LIMIT).await
    {
        return Err((StatusCode::TOO_MANY_REQUESTS, "Try later"));
    }

    let cached = {
        let cache = s.login_cache.lock().await;
        cache
            .get(username)
            .filter(|(_, at)| at.elapsed() < LOGIN_CACHE_TTL)
            .map(|(email, _)| email.clone())
    };
    if let Some(cached) = cached {
        return match cached {
            Some(email) => Ok(no_store_json(json!({ "email": email }))),
            None => Err((StatusCode::NOT_FOUND, "Not found")),
        };
    }

    let token = s.access().await?;
    let record = s.read(&format!("login_index/{username}"), &token).await?;
    let uid = record["uid"].as_str().filter(|uid| valid_id(uid));
    let mut email = None;
    if let Some(uid) = uid {
        // Удалённый аккаунт по юзернейму не входит.
        if s.read(&format!("deleted_users/{uid}"), &token).await? == Value::Null {
            let stored = s.read(&format!("user_emails/{uid}/email"), &token).await?;
            // Пока идёт перенос, старые записи /login_index могут ещё содержать email.
            email = stored
                .as_str()
                .or_else(|| record["email"].as_str())
                .map(str::to_ascii_lowercase)
                .filter(|value| looks_like_email(value));
        }
    }
    {
        let mut cache = s.login_cache.lock().await;
        cache.retain(|_, (_, at)| at.elapsed() < LOGIN_CACHE_TTL);
        if cache.len() < LOGIN_MAP_CAP {
            cache.insert(username.to_owned(), (email.clone(), Instant::now()));
        }
    }
    match email {
        Some(email) => Ok(no_store_json(json!({ "email": email }))),
        None => Err((StatusCode::NOT_FOUND, "Not found")),
    }
}

async fn notify(State(s): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Result<Json<Value>> {
    let n: Notify = parse_json_body(&body)?;
    let _permit = s.slots.try_acquire().map_err(|_| (StatusCode::TOO_MANY_REQUESTS, "Busy"))?;
    let uid = s.uid(&headers).await?;
    if !valid_id(&n.chat_id) || !valid_id(&n.message_id) { return Err((StatusCode::BAD_REQUEST, "Invalid ID")); }
    {
        let mut rate = s.rate.lock().await;
        rate.retain(|_, t| t.elapsed() < s.rate_window);
        if rate.contains_key(&uid) { return Err((StatusCode::TOO_MANY_REQUESTS, "Try later")); }
        rate.insert(uid.clone(), Instant::now());
    }
    let token = s.access().await?;
    s.check_active_user(&uid, &token).await?;
    let chat = s.read(&format!("chats/{}", n.chat_id), &token).await?;
    let msg = s.read(&format!("messages/{}/{}", n.chat_id, n.message_id), &token).await?;
    if !member(&chat, &uid) || msg["sender"].as_str() != Some(&uid)
        || msg["timestamp"].as_u64().is_none_or(|t| t > now() + 30 || now().saturating_sub(t) > 300) { return Err(forbidden()); }
    let dedup = format!("{}/{}", n.chat_id, n.message_id);
    {
        let mut recent = s.recent.lock().await;
        recent.retain(|_, t| t.elapsed() < Duration::from_secs(360));
        if recent.contains_key(&dedup) { return Ok(Json(json!({"duplicate": true}))); }
        if recent.len() >= 4096 { return Err((StatusCode::TOO_MANY_REQUESTS, "Busy")); }
        recent.insert(dedup, Instant::now());
    }
    let mut recipients = HashSet::new();
    for k in ["users", "admins", "subscribers"] { if let Some(map) = chat[k].as_object() { for (id, v) in map { if v == true && valid_id(id) { recipients.insert(id.clone()); } } } }
    if let Some(owner) = chat["owner"].as_str().filter(|id| valid_id(id)) { recipients.insert(owner.to_owned()); }
    recipients.remove(&uid);
    if recipients.len() > 100 { return Err((StatusCode::PAYLOAD_TOO_LARGE, "Maximum 100 recipients")); }
    let mut sent = 0;
    let mut failed = 0;
    for recipient in recipients {
        // Удалённым и забаненным аккаунтам push не нужен: их токены могли
        // остаться в базе, а сообщения — по-прежнему приходить в личные чаты.
        if s.read(&format!("deleted_users/{recipient}"), &token).await? != Value::Null
            || s.read(&format!("banned_users/{recipient}"), &token).await? != Value::Null
        {
            continue;
        }
        let settings = s.read(&format!("user_settings/{recipient}/notifications"), &token).await?;
        let kind = match chat["type"].as_str() { Some("group") => "group", Some("channel") => "channel", _ => "private" };
        let meta = s.read(&format!("user_chat_meta/{recipient}/{}", n.chat_id), &token).await?;
        if settings["enabled"] == false || settings[kind] == false || meta["muted"] == true || meta["mutedUntil"].as_u64().unwrap_or(0) > now()
            || s.read(&format!("user_blocks/{recipient}/{uid}"), &token).await? == true { continue; }
        let tokens = s.read(&format!("fcmTokens/{recipient}"), &token).await?;
        let Some(tokens) = tokens.as_object() else { continue; };
        for (id, device) in tokens.iter().take(20) {
            if !valid_id(id) { continue; }
            let Some(fcm) = device["token"].as_str() else { continue; };
            if device["focused"] == true && device["chatId"] == n.chat_id && now().saturating_sub(device["updatedAt"].as_u64().unwrap_or(0)) < 90 { continue; }
            let preview = if settings["preview"] == false {
                "Новое сообщение"
            } else {
                match msg["text"].as_str().map(str::trim).filter(|t| !t.is_empty()) {
                    Some(text) => text,
                    None => attachment_preview(&msg),
                }
            };
            let body: String = preview.chars().take(180).collect();
            let response = s.http.post(format!("https://fcm.googleapis.com/v1/projects/{}/messages:send", s.project)).bearer_auth(&token).json(&json!({"message": {
                "token": fcm, "data": {"title": "Beacon", "body": body, "chatId": n.chat_id, "messageId": n.message_id, "uid": recipient, "silent": if settings["sound"] == false {"true"} else {"false"}},
                "webpush": {"headers": {"TTL": "300", "Urgency": "high"}}
            }})).send().await.map_err(upstream)?;
            if response.status().is_success() { sent += 1; continue; }
            failed += 1;
            let error: Value = response.json().await.map_err(upstream)?;
            let unregistered = error["error"]["details"].as_array().is_some_and(|a| a.iter().any(|d| d["@type"] == "type.googleapis.com/google.firebase.fcm.v1.FcmError" && d["errorCode"] == "UNREGISTERED"));
            if unregistered { s.http.delete(format!("{}/fcmTokens/{recipient}/{id}.json", s.database)).bearer_auth(&token).send().await.map_err(upstream)?.error_for_status().map_err(upstream)?; }
        }
    }
    Ok(Json(json!({"sent": sent, "failed": failed})))
}

fn init_s3() -> std::result::Result<Option<Box<Bucket>>, Box<dyn std::error::Error>> {
    let bucket_name = match env::var("S3_BUCKET") {
        Ok(v) if !v.trim().is_empty() => v.trim().to_owned(),
        _ => return Ok(None),
    };
    let access_key = env::var("S3_ACCESS_KEY_ID")?;
    let secret_key = env::var("S3_SECRET_ACCESS_KEY")?;
    let endpoint = env::var("S3_ENDPOINT").unwrap_or_else(|_| "https://cloud.ru".into());
    let region = env::var("S3_REGION").unwrap_or_else(|_| "ru-central-1".into());
    let creds = Credentials::new(Some(&access_key), Some(&secret_key), None, None, None)?;
    let bucket = Bucket::new(
        &bucket_name,
        Region::Custom { region, endpoint },
        creds,
    )?;
    Ok(Some(bucket))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    dotenvy::dotenv().ok();
    // The .env file is shared with the launcher, but the CloudPub token is not
    // needed by this process. Remove it before the API begins handling requests.
    env::remove_var("CLOUDPUB_TOKEN");
    env::remove_var("CLO_TOKEN");
    let raw = env::var("FIREBASE_SERVICE_ACCOUNT_JSON").or_else(|_| std::fs::read_to_string(env::var("FIREBASE_SERVICE_ACCOUNT_PATH").unwrap_or("./service-account.json".into())))?;
    let account: Account = serde_json::from_str(&raw)?;
    let project = env::var("FIREBASE_PROJECT_ID").unwrap_or("testy-beacon".into());
    if account.project_id != project { return Err("Service account project mismatch".into()); }
    let database = env::var("FIREBASE_DATABASE_URL")?.trim_end_matches('/').to_owned();
    if !database.starts_with("https://") { return Err("Database must use HTTPS".into()); }
    // These production origins stay allowed; ALLOWED_ORIGINS can only add entries.
    let configured_origins = env::var("ALLOWED_ORIGINS").ok();
    let origins = build_allowed_origins(configured_origins.as_deref())?;
    let key = EncodingKey::from_rsa_pem(account.private_key.as_bytes())?;
    let s3 = init_s3()?;
    let policy_path = PathBuf::from(env::var("MEDIA_POLICY_PATH").unwrap_or_else(|_| "./media-policy.json".into()));
    // Лимиты API: всё, что можно менять без пересборки, читается из окружения.
    let body_limit = env_bounded("API_BODY_LIMIT_BYTES", 16_384, 1024, 65_536) as usize;
    let max_concurrent = env_bounded("API_MAX_CONCURRENT", 2, 1, 32) as usize;
    let rate_window = Duration::from_secs(env_bounded("API_RATE_LIMIT_SECS", 2, 1, 60));
    let presign_expiry_secs = env_bounded("PRESIGN_EXPIRY_SECS", PRESIGN_EXPIRY_SECS as u64, 60, 3600) as u32;
    let login_limit_per_min = env_bounded("LOGIN_LOOKUP_LIMIT_PER_MIN", 20, 1, 600) as usize;
    let s = Arc::new(App {
        http: reqwest::Client::builder().timeout(Duration::from_secs(15)).pool_max_idle_per_host(2).build()?,
        account, key, project, database, s3, policy_path,
        policy_cache: Mutex::new((None, MediaPolicy::default())),
        oauth: Mutex::new(None), keys: Mutex::new(None),
        recent: Mutex::new(HashMap::new()), rate: Mutex::new(HashMap::new()),
        presign_rate: Mutex::new(HashMap::new()),
        slots: Semaphore::new(max_concurrent),
        rate_window, presign_expiry_secs,
        login_global: Mutex::new(None),
        login_rate: Mutex::new(HashMap::new()),
        login_cache: Mutex::new(HashMap::new()),
        login_limit_per_min,
    });
    // Apply CORS last so it wraps the complete stateful router, including
    // extractor rejections, handler errors, and the fallback response.
    let router = Router::new()
        .route("/health", get(|| async { Json(json!({"status":"ok"})) }))
        .route("/api/media-policy", get(get_media_policy))
        .route("/api/login-email", get(login_email))
        .route("/api/notify", post(notify))
        .route("/api/presign-upload", post(presign_upload))
        .layer(DefaultBodyLimit::max(body_limit))
        .with_state(s)
        .layer(cors_layer(origins));
    let address = format!("{}:{}", env::var("HOST").unwrap_or("127.0.0.1".into()), env::var("PORT").unwrap_or("28561".into()));
    let listener = tokio::net::TcpListener::bind(&address).await?;
    println!("Beacon API listening on {address}");
    axum::serve(listener, router).with_graceful_shutdown(async { let _ = tokio::signal::ctrl_c().await; }).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;

    #[tokio::test]
    async fn cors_wraps_error_responses() {
        let allowed_origin = "https://beacon.testylemonad.ru";
        for status in [
            StatusCode::BAD_REQUEST,
            StatusCode::UNAUTHORIZED,
            StatusCode::FORBIDDEN,
            StatusCode::INTERNAL_SERVER_ERROR,
        ] {
            let app = Router::new()
                .route("/error", get(move || async move { (status, "expected error") }))
                .layer(cors_layer(build_allowed_origins(None).unwrap()));
            let request = axum::http::Request::builder()
                .uri("/error")
                .header(header::ORIGIN, allowed_origin)
                .body(axum::body::Body::empty())
                .unwrap();
            let response = app.oneshot(request).await.unwrap();
            assert_eq!(response.status(), status);
            assert_eq!(
                response
                    .headers()
                    .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                    .and_then(|value| value.to_str().ok()),
                Some(allowed_origin),
                "missing CORS header on HTTP {status}"
            );
        }
    }

    #[test] fn cors_defaults_allow_production_and_local_origins() {
        let origins = build_allowed_origins(None).unwrap();
        assert!(origins.contains(&HeaderValue::from_static("https://beacon.testylemonad.ru")));
        assert!(origins.contains(&HeaderValue::from_static("https://testylemonad.ru")));
        assert!(origins.contains(&HeaderValue::from_static("http://localhost:8000")));
    }
    #[test] fn cors_extra_origins_cannot_replace_defaults() {
        let origins = build_allowed_origins(Some(
            "https://beacon.testylemonad.ru/,http://localhost:8000/,https://preview.example.test/",
        ))
        .unwrap();
        assert_eq!(origins.len(), 4);
        assert!(origins.contains(&HeaderValue::from_static("https://beacon.testylemonad.ru")));
        assert!(origins.contains(&HeaderValue::from_static("https://testylemonad.ru")));
        assert!(origins.contains(&HeaderValue::from_static("http://localhost:8000")));
        assert!(origins.contains(&HeaderValue::from_static("https://preview.example.test")));
    }
    #[test] fn bearer_header_is_the_only_token_source() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer header-token"),
        );
        assert_eq!(request_token(&headers), Some("header-token"));
        assert_eq!(request_token(&HeaderMap::new()), None);
    }
    #[test] fn json_body_parses_without_token_fields() {
        let request: PresignRequest = parse_json_body(
            br#"{"chatId":"chat_1","fileName":"photo.webp","contentType":"image/webp","fileSize":42}"#,
        )
        .unwrap();
        assert_eq!(request.chat_id, "chat_1");
        // Старый одиночный формат: поля верхнего уровня стали Option,
        // чтобы в том же теле мог прийти пакет `files`.
        assert_eq!(request.file_size, Some(42));
        assert_eq!(request.content_type.as_deref(), Some("image/webp"));
        assert!(request.files.is_none());

        let notify: Notify = parse_json_body(br#"{"chatId":"chat_1","messageId":"msg_1"}"#).unwrap();
        assert_eq!(notify.chat_id, "chat_1");
        assert_eq!(notify.message_id, "msg_1");
    }
    #[test] fn album_presign_accepts_batch_and_single() {
        let batch: PresignRequest = parse_json_body(
            br#"{"chatId":"chat_1","files":[{"fileName":"a.webp","contentType":"image/webp","fileSize":10},{"fileName":"b.pdf","contentType":"application/pdf","fileSize":20}]}"#,
        )
        .unwrap();
        let (chat_id, files) = batch.into_files().unwrap();
        assert_eq!(chat_id, "chat_1");
        assert_eq!(files.len(), 2);
        assert_eq!(files[1].file_name, "b.pdf");

        let single: PresignRequest = parse_json_body(
            br#"{"chatId":"chat_1","fileName":"photo.webp","contentType":"image/webp","fileSize":42}"#,
        )
        .unwrap();
        let (_, files) = single.into_files().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].file_size, 42);
    }
    #[test] fn album_presign_rejects_bad_batches() {
        for body in [
            r#"{"chatId":"chat_1"}"#.to_string(),
            r#"{"chatId":"chat_1","files":[]}"#.to_string(),
            r#"{"chatId":"chat_1","fileName":"a.webp","files":[]}"#.to_string(),
            format!(
                r#"{{"chatId":"chat_1","files":[{}]}}"#,
                vec![r#"{"fileName":"a.webp","contentType":"image/webp","fileSize":1}"#; MAX_FILES_PER_PRESIGN + 1].join(",")
            ),
        ] {
            let request: PresignRequest = parse_json_body(body.as_bytes()).unwrap();
            assert!(request.into_files().is_err(), "accepted {body}");
        }
    }
    #[tokio::test]
    async fn cors_preflight_allows_standard_json_and_authorization() {
        let app = Router::new()
            .route("/api/notify", post(|| async { StatusCode::UNAUTHORIZED }))
            .layer(cors_layer(build_allowed_origins(None).unwrap()));
        let request = axum::http::Request::builder()
            .method(Method::OPTIONS)
            .uri("/api/notify")
            .header(header::ORIGIN, "https://beacon.testylemonad.ru")
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
            .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "authorization,content-type")
            .body(axum::body::Body::empty())
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let headers = response.headers();
        assert_eq!(
            headers.get(header::ACCESS_CONTROL_ALLOW_ORIGIN).and_then(|value| value.to_str().ok()),
            Some("https://beacon.testylemonad.ru")
        );
        let methods = headers.get(header::ACCESS_CONTROL_ALLOW_METHODS).and_then(|value| value.to_str().ok()).unwrap_or("");
        for method in ["GET", "POST", "OPTIONS"] {
            assert!(methods.contains(method), "missing {method} in {methods}");
        }
        let allowed = headers.get(header::ACCESS_CONTROL_ALLOW_HEADERS).and_then(|value| value.to_str().ok()).unwrap_or("").to_ascii_lowercase();
        for name in ["content-type", "authorization"] {
            assert!(allowed.contains(name), "missing {name} in {allowed}");
        }
    }
    #[test] fn ids_reject_paths() { for id in ["", "../users", "a.b", "a/b", "a?x"] { assert!(!valid_id(id)); } assert!(valid_id("-abc_123")); }
    #[test] fn usernames_are_strict() {
        assert!(valid_username("alice_01"));
        assert!(valid_username("abc"));
        for name in ["", "ab", "Alice", "a.b", "a-b", "../x", "a/b", "юзер", "a b", "abcdefghijklmnopqrstuvwxyz0123456789"] {
            assert!(!valid_username(name), "accepted {name}");
        }
    }
    #[test] fn emails_are_sanity_checked() {
        assert!(looks_like_email("alice@example.com"));
        for value in ["", "a@b", "no-at-sign", "a b@example.com", "a\n@example.com"] {
            assert!(!looks_like_email(value), "accepted {value}");
        }
    }
    #[test] fn query_values_are_parsed() {
        assert_eq!(query_value("username=alice&x=1", "username"), Some("alice"));
        assert_eq!(query_value("x=1&username=bob", "username"), Some("bob"));
        assert_eq!(query_value("username=", "username"), Some(""));
        assert_eq!(query_value("x=1", "username"), None);
        assert_eq!(query_value("username=a&username=b", "username"), Some("a"));
    }
    #[test] fn client_key_prefers_forwarded_for() {
        let mut headers = HeaderMap::new();
        assert_eq!(client_key(&headers), "local");
        headers.insert("x-forwarded-for", HeaderValue::from_static("203.0.113.7, 10.0.0.1"));
        assert_eq!(client_key(&headers), "10.0.0.1");
        headers.insert("x-forwarded-for", HeaderValue::from_static("  "));
        assert_eq!(client_key(&headers), "local");
    }
    #[tokio::test]
    async fn login_window_limits_requests() {
        let map = Mutex::new(HashMap::new());
        let window = Duration::from_secs(60);
        assert!(allow_in_window(&map, "k", window, 2).await);
        assert!(allow_in_window(&map, "k", window, 2).await);
        assert!(!allow_in_window(&map, "k", window, 2).await);
        assert!(allow_in_window(&map, "other", window, 2).await);
        assert!(!allow_in_window(&map, "other", window, 0).await);
    }
    #[test] fn membership_requires_true() { let c = json!({"users":{"a":true,"b":false},"owner":"c"}); assert!(member(&c,"a")); assert!(member(&c,"c")); assert!(!member(&c,"b")); }
    #[test] fn utc_dates_match() {
        assert_eq!(utc_year_month(0), (1970, 1));
        assert_eq!(utc_year_month(1_796_083_200), (2026, 12));
    }
    #[test] fn blocks_dangerous_files() {
        let policy = MediaPolicy::default();
        assert!(sanitize_ext("evil.exe", "application/octet-stream", &policy).is_err());
        assert!(sanitize_ext("page.html", "text/html", &policy).is_err());
        assert!(sanitize_ext("icon.svg", "image/svg+xml", &policy).is_err());
        assert!(sanitize_ext("script.sh", "application/x-sh", &policy).is_err());
        assert_eq!(sanitize_ext("photo.webp", "image/webp", &policy).unwrap(), "webp");
        assert_eq!(sanitize_ext("noext", "application/pdf", &policy).unwrap(), "pdf");
    }
    #[test] fn previews_albums() {
        assert_eq!(
            attachment_preview(&json!({"attachments":[{"mime":"image/webp"},{"mime":"image/jpeg"}]})),
            "📷 2 фото"
        );
        assert_eq!(
            attachment_preview(&json!({"attachments":[{"mime":"image/webp"},{"mime":"application/pdf"}]})),
            "📎 Файлы"
        );
        assert_eq!(attachment_preview(&json!({"attachments":[]})), "Новое сообщение");
    }
    #[test] fn previews_attachments() {
        assert_eq!(attachment_preview(&json!({"attachment":{"mime":"image/webp"}})), "📷 Фото");
        assert_eq!(attachment_preview(&json!({"attachment":{"mime":"audio/ogg"}})), "🎵 Аудио");
        assert_eq!(attachment_preview(&json!({"attachment":{"mime":"video/mp4"}})), "🎬 Видео");
        assert_eq!(attachment_preview(&json!({"attachment":{"mime":"application/pdf"}})), "📎 Файл");
    }
}
