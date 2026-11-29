use axum::{extract::{DefaultBodyLimit, State}, http::{header, HeaderMap, HeaderValue, Method, StatusCode}, routing::{get, post}, Json, Router};
use jsonwebtoken::{decode, decode_header, encode, jwk::JwkSet, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::{HashMap, HashSet}, env, sync::Arc, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};
use tokio::sync::{Mutex, Semaphore};
use tower_http::cors::CorsLayer;

type Error = (StatusCode, &'static str);
type Result<T> = std::result::Result<T, Error>;
fn upstream(_: impl std::fmt::Display) -> Error { (StatusCode::BAD_GATEWAY, "Firebase request failed") }
fn forbidden() -> Error { (StatusCode::FORBIDDEN, "Forbidden") }
fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() }
fn valid_id(s: &str) -> bool { !s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') }
#[derive(Deserialize)]
struct Account { project_id: String, client_email: String, private_key: String }
struct App {
    http: reqwest::Client, account: Account, key: EncodingKey, project: String, database: String,
    oauth: Mutex<Option<(String, Instant)>>, keys: Mutex<Option<(JwkSet, Instant)>>,
    recent: Mutex<HashMap<String, Instant>>, rate: Mutex<HashMap<String, Instant>>, slots: Semaphore,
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
        let unauthorized = || (StatusCode::UNAUTHORIZED, "Invalid Firebase ID token");
        let token = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).ok_or_else(unauthorized)?;
        let h = decode_header(token).map_err(|_| unauthorized())?;
        if h.alg != Algorithm::RS256 { return Err(unauthorized()); }
        let kid = h.kid.ok_or_else(unauthorized)?;
        let mut cache = self.keys.lock().await;
        if cache.as_ref().is_none_or(|(_, until)| *until <= Instant::now()) {
            let r = self.http.get("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com").send().await.map_err(upstream)?.error_for_status().map_err(upstream)?;
            let ttl = r.headers().get(header::CACHE_CONTROL).and_then(|v| v.to_str().ok()).and_then(|s| s.split(',').find_map(|p| p.trim().strip_prefix("max-age=")?.parse::<u64>().ok())).unwrap_or(300).clamp(30, 3600);
            *cache = Some((r.json().await.map_err(upstream)?, Instant::now() + Duration::from_secs(ttl)));
        }
        let jwk = cache.as_ref().unwrap().0.find(&kid).ok_or_else(unauthorized)?;
        let key = DecodingKey::from_jwk(jwk).map_err(|_| unauthorized())?;
        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_audience(&[&self.project]);
        validation.set_issuer(&[format!("https://securetoken.google.com/{}", self.project)]);
        validation.set_required_spec_claims(&["exp", "iat", "aud", "iss", "sub"]);
        validation.leeway = 0;
        let c = decode::<Value>(token, &key, &validation).map_err(|_| unauthorized())?.claims;
        let uid = c["sub"].as_str().filter(|s| valid_id(s)).ok_or_else(unauthorized)?;
        if c["iat"].as_u64().is_none_or(|t| t > now()) { return Err(unauthorized()); }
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
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Notify { chat_id: String, message_id: String }
fn member(chat: &Value, uid: &str) -> bool {
    chat["owner"].as_str() == Some(uid) || ["users", "admins", "subscribers"].iter().any(|k| chat[*k][uid] == true)
}
async fn notify(State(s): State<Arc<App>>, headers: HeaderMap, Json(n): Json<Notify>) -> Result<Json<Value>> {
    let _permit = s.slots.try_acquire().map_err(|_| (StatusCode::TOO_MANY_REQUESTS, "Busy"))?;
    let uid = s.uid(&headers).await?;
    if !valid_id(&n.chat_id) || !valid_id(&n.message_id) { return Err((StatusCode::BAD_REQUEST, "Invalid ID")); }
    {
        let mut rate = s.rate.lock().await;
        rate.retain(|_, t| t.elapsed() < Duration::from_secs(2));
        if rate.contains_key(&uid) { return Err((StatusCode::TOO_MANY_REQUESTS, "Try later")); }
        rate.insert(uid.clone(), Instant::now());
    }
    let token = s.access().await?;
    if !s.read(&format!("banned_users/{uid}"), &token).await?.is_null()
        || !s.read(&format!("deleted_users/{uid}"), &token).await?.is_null()
        || s.read(&format!("users/{uid}/deleted"), &token).await? == true { return Err(forbidden()); }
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
            let preview = if settings["preview"] == false { "Новое сообщение" } else { msg["text"].as_str().unwrap_or("Новое сообщение") };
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
#[tokio::main(flavor = "current_thread")]
async fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    dotenvy::dotenv().ok();
    let raw = env::var("FIREBASE_SERVICE_ACCOUNT_JSON").or_else(|_| std::fs::read_to_string(env::var("FIREBASE_SERVICE_ACCOUNT_PATH").unwrap_or("./service-account.json".into())))?;
    let account: Account = serde_json::from_str(&raw)?;
    let project = env::var("FIREBASE_PROJECT_ID").unwrap_or("testy-beacon".into());
    if account.project_id != project { return Err("Service account project mismatch".into()); }
    let database = env::var("FIREBASE_DATABASE_URL")?.trim_end_matches('/').to_owned();
    if !database.starts_with("https://") { return Err("Database must use HTTPS".into()); }
    let origins: Vec<HeaderValue> = env::var("ALLOWED_ORIGINS")?.split(',').map(|s| s.trim().parse()).collect::<std::result::Result<_, _>>()?;
    let key = EncodingKey::from_rsa_pem(account.private_key.as_bytes())?;
    let s = Arc::new(App { http: reqwest::Client::builder().timeout(Duration::from_secs(15)).pool_max_idle_per_host(2).build()?, account, key, project, database, oauth: Mutex::new(None), keys: Mutex::new(None), recent: Mutex::new(HashMap::new()), rate: Mutex::new(HashMap::new()), slots: Semaphore::new(2) });
    let router = Router::new().route("/health", get(|| async { Json(json!({"status":"ok"})) })).route("/api/notify", post(notify)).layer(DefaultBodyLimit::max(4096)).layer(CorsLayer::new().allow_origin(origins).allow_methods([Method::GET, Method::POST]).allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE])).with_state(s);
    let address = format!("{}:{}", env::var("HOST").unwrap_or("127.0.0.1".into()), env::var("PORT").unwrap_or("28561".into()));
    let listener = tokio::net::TcpListener::bind(&address).await?;
    println!("Beacon API listening on {address}");
    axum::serve(listener, router).with_graceful_shutdown(async { let _ = tokio::signal::ctrl_c().await; }).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn ids_reject_paths() { for id in ["", "../users", "a.b", "a/b", "a?x"] { assert!(!valid_id(id)); } assert!(valid_id("-abc_123")); }
    #[test] fn membership_requires_true() { let c = json!({"users":{"a":true,"b":false},"owner":"c"}); assert!(member(&c,"a")); assert!(member(&c,"c")); assert!(!member(&c,"b")); }
}
