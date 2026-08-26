//! Public QR and kiosk ordering boundary.
//!
//! This module is deliberately separate from the staff/legacy order handlers.
//! A public request is authenticated by a short-lived, server-created session
//! cookie and an entry point provisioned by configuration.  It never accepts a
//! tenant, store, table, channel, or session id from the browser.

use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{Duration as ChronoDuration, NaiveDateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::FromRow;
use uuid::Uuid;

use crate::{
    config::{PublicOrderEntryMode, PublicOrderEntryPointConfig},
    field::{CheckoutInput, Order},
    gateway::{resolve_public_credentials, ApiError, AppState},
    menu::MenuResponse,
    orders::{self, OrderChannel, OrderResponse},
};

pub const SESSION_COOKIE_NAME: &str = "__Host-field_order_session";
const MAX_PUBLIC_TOKEN_LENGTH: usize = 512;
const MAX_IDEMPOTENCY_KEY_LENGTH: usize = 128;
const MAX_CUSTOMER_NAME_LENGTH: usize = 100;
const MAX_ORDER_ITEMS: usize = 50;
const MAX_ITEM_QUANTITY: u32 = 99;
const MAX_TOTAL_QUANTITY: u32 = 200;
const SESSION_ID_LENGTH: usize = 32;

/// Hashes a public token before doing an entry-point lookup.  The digest is
/// also what configuration validation uses for duplicate detection.
pub fn hash_public_token(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicOrderEntryPointResponse {
    pub store_name: String,
    pub table_name: Option<String>,
    pub entry_mode: String,
    pub idle_timeout_secs: u64,
    pub idle_warning_secs: u64,
    pub session_ttl_secs: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct StartPublicOrderSessionRequest {
    pub public_token: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartPublicOrderSessionResponse {
    #[serde(flatten)]
    pub entry_point: PublicOrderEntryPointResponse,
    pub expires_at: String,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct PublicPlaceOrderRequest {
    pub customer_name: Option<String>,
    pub items: Vec<PublicPlaceOrderItem>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct PublicPlaceOrderItem {
    pub product_id: String,
    pub quantity: u32,
}

#[derive(Debug, FromRow)]
struct PublicOrderSessionRow {
    id: String,
    entry_point_id: String,
    field_cart_id: Option<String>,
    state: String,
    order_id: Option<String>,
    expires_at: NaiveDateTime,
    last_seen_at: NaiveDateTime,
}

#[derive(Debug, FromRow)]
struct IdempotencyRow {
    request_hash: String,
    state: String,
    status_code: Option<u16>,
    response_json: Option<String>,
}

#[derive(Debug)]
struct PublicContext {
    session: PublicOrderSessionRow,
    entry_point: PublicOrderEntryPointConfig,
}

/// `GET /v1/public/order-entry-points/{publicToken}`.  This endpoint exposes
/// only display/runtime settings; tenant IDs and Field credentials stay on the
/// server.
pub async fn get_entry_point(
    State(state): State<AppState>,
    Path(public_token): Path<String>,
) -> Result<Json<PublicOrderEntryPointResponse>, ApiError> {
    let entry = find_public_entry(&state, &public_token)
        .ok_or_else(|| ApiError::not_found("注文ページが見つからないか、現在利用できません"))?;

    Ok(Json(entry_response(entry)))
}

/// `POST /v1/public/order-sessions`.  A successful response sets a Secure,
/// HttpOnly, SameSite=Lax host-only cookie.  The session ID is intentionally
/// not returned in JSON.
pub async fn start_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<StartPublicOrderSessionRequest>,
) -> Result<
    (
        StatusCode,
        [(header::HeaderName, HeaderValue); 1],
        Json<StartPublicOrderSessionResponse>,
    ),
    ApiError,
> {
    verify_same_origin(&state, &headers)?;
    validate_public_token(&request.public_token)?;
    let entry = find_public_entry(&state, &request.public_token)
        .ok_or_else(|| ApiError::not_found("注文ページが見つからないか、現在利用できません"))?;

    let now = now();
    if let Some(session_id) = cookie_session_id(&headers)? {
        if let Some(session) = load_session(&state, &session_id).await? {
            let is_current_entry = session.entry_point_id == entry.id;
            let is_reusable_state =
                matches!(session.state.as_str(), "active" | "submitting" | "placed");
            let is_live = session.expires_at > now;
            let is_idle = entry.mode == PublicOrderEntryMode::Kiosk
                && entry.idle_timeout_secs > 0
                && now - session.last_seen_at
                    >= ChronoDuration::seconds(
                        entry
                            .idle_timeout_secs
                            .saturating_add(entry.idle_warning_secs) as i64,
                    );
            if is_current_entry && is_reusable_state && is_live && !is_idle {
                let remaining_secs = (session.expires_at - now).num_seconds().max(1) as u64;
                let cookie = session_cookie(&session.id, remaining_secs);
                let cookie_header = HeaderValue::from_str(&cookie)
                    .map_err(|error| ApiError::internal(anyhow::anyhow!(error)))?;
                return Ok((
                    StatusCode::OK,
                    [(header::SET_COOKIE, cookie_header)],
                    Json(StartPublicOrderSessionResponse {
                        entry_point: entry_response(entry),
                        expires_at: session.expires_at.and_utc().to_rfc3339(),
                    }),
                ));
            }
            if is_current_entry && session.state == "unknown" && is_live {
                return Err(ApiError::conflict(
                    "直前の注文結果を確認できません。再注文せずスタッフへお声がけください",
                ));
            }
        }
    }

    let session_id = new_session_id();
    let expires_at = now + ChronoDuration::seconds(entry.session_ttl_secs as i64);
    sqlx::query(
        "INSERT INTO public_order_sessions
         (id, entry_point_id, field_cart_id, state, order_id, expires_at, last_seen_at, created_at)
         VALUES (?, ?, NULL, 'active', NULL, ?, ?, ?)",
    )
    .bind(&session_id)
    .bind(&entry.id)
    .bind(expires_at)
    .bind(now)
    .bind(now)
    .execute(&state.pool)
    .await
    .map_err(ApiError::from)?;

    let cookie = session_cookie(&session_id, entry.session_ttl_secs);
    let cookie_header = HeaderValue::from_str(&cookie)
        .map_err(|error| ApiError::internal(anyhow::anyhow!(error)))?;
    Ok((
        StatusCode::CREATED,
        [(header::SET_COOKIE, cookie_header)],
        Json(StartPublicOrderSessionResponse {
            entry_point: entry_response(entry),
            expires_at: expires_at.and_utc().to_rfc3339(),
        }),
    ))
}

/// `GET /v1/public/order-sessions/current/menu`.
pub async fn current_menu(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<MenuResponse>, ApiError> {
    let context = current_context(&state, &headers).await?;
    let credentials = resolve_public_credentials(&state, &context.entry_point.tenant_id)?;
    crate::menu::get_menu_with_credentials(&state, credentials).await
}

/// `POST /v1/public/order-sessions/current/orders`.
pub async fn place_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<PublicPlaceOrderRequest>,
) -> Result<(StatusCode, Json<OrderResponse>), ApiError> {
    verify_same_origin(&state, &headers)?;
    let idempotency_key = idempotency_key(&headers)?;
    validate_public_order(&request)?;
    let request_hash = hash_request(&request)?;
    let mut context = current_context(&state, &headers).await?;

    if let Some(existing) = load_idempotency(&state, &context.session.id, &idempotency_key).await? {
        if existing.request_hash != request_hash {
            return Err(ApiError::conflict(
                "同じ Idempotency-Key に別の注文内容は指定できません",
            ));
        }
        return replay_idempotency(existing);
    }

    if context.session.state != "active" {
        return Err(ApiError::conflict(
            "この注文セッションはすでに完了しています。追加注文を開始してください",
        ));
    }

    claim_idempotency(
        &state,
        &context.session.id,
        &idempotency_key,
        &request_hash,
        context.session.expires_at,
    )
    .await?;
    set_session_state(&state, &context.session.id, "submitting", None, None).await?;
    context.session.state = "submitting".to_owned();

    let result = place_in_field(&state, &context, &request).await;
    let order = match result {
        Ok(order) => order,
        Err(error) => {
            // Keep the idempotency row as a failed record.  A retry with the
            // same key cannot accidentally create a second checkout; a new
            // explicit session is required after an unknown upstream result.
            let _ = mark_idempotency_failed(&state, &context.session.id, &idempotency_key).await;
            let _ = set_session_state(&state, &context.session.id, "unknown", None, None).await;
            return Err(error);
        }
    };

    let response = orders::into_order_response(order);
    let response_json = serde_json::to_string(&response)
        .map_err(|error| ApiError::internal(anyhow::anyhow!(error)))?;
    let mut transaction = state.pool.begin().await.map_err(ApiError::from)?;
    sqlx::query(
        "UPDATE public_order_sessions
         SET state = 'placed', order_id = ?, last_seen_at = ?
         WHERE id = ?",
    )
    .bind(&response.order_id)
    .bind(now())
    .bind(&context.session.id)
    .execute(&mut *transaction)
    .await
    .map_err(ApiError::from)?;
    sqlx::query(
        "UPDATE public_order_idempotency
         SET state = 'completed', status_code = 201, response_json = ?, order_id = ?, updated_at = ?
         WHERE session_id = ? AND idempotency_key = ?",
    )
    .bind(&response_json)
    .bind(&response.order_id)
    .bind(now())
    .bind(&context.session.id)
    .bind(&idempotency_key)
    .execute(&mut *transaction)
    .await
    .map_err(ApiError::from)?;
    transaction.commit().await.map_err(ApiError::from)?;

    Ok((StatusCode::CREATED, Json(response)))
}

/// `GET /v1/public/order-sessions/current/order`.
pub async fn current_order(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<OrderResponse>, ApiError> {
    let context = current_context(&state, &headers).await?;
    let order_id =
        context.session.order_id.as_deref().ok_or_else(|| {
            ApiError::not_found("この注文セッションには確定済みの注文がありません")
        })?;
    let credentials = resolve_public_credentials(&state, &context.entry_point.tenant_id)?;
    let order = state
        .field
        .get_order(credentials.as_field(), order_id)
        .await?;
    Ok(Json(orders::into_order_response(order)))
}

/// `POST /v1/public/order-sessions/current/reset`.  Reset is idempotent from
/// the browser's perspective and always clears the host cookie.
pub async fn reset_session(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    verify_same_origin(&state, &headers)?;
    if let Some(session_id) = cookie_session_id(&headers)? {
        if let Some(session) = load_session(&state, &session_id).await? {
            let _ = expire_session(&state, &session.id).await;
        }
    }

    let mut response = StatusCode::NO_CONTENT.into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_static(
            "__Host-field_order_session=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax",
        ),
    );
    Ok(response)
}

fn find_public_entry<'a>(
    state: &'a AppState,
    public_token: &str,
) -> Option<&'a PublicOrderEntryPointConfig> {
    if public_token.is_empty() || public_token.len() > MAX_PUBLIC_TOKEN_LENGTH {
        return None;
    }
    state.config.public_order_entry_point(public_token)
}

fn entry_response(entry: &PublicOrderEntryPointConfig) -> PublicOrderEntryPointResponse {
    PublicOrderEntryPointResponse {
        store_name: entry
            .store_name
            .clone()
            .unwrap_or_else(|| entry.store_id.clone()),
        table_name: entry.table_name.clone(),
        entry_mode: entry.mode.as_str().to_owned(),
        idle_timeout_secs: entry.idle_timeout_secs,
        idle_warning_secs: entry.idle_warning_secs,
        session_ttl_secs: entry.session_ttl_secs,
    }
}

fn new_session_id() -> String {
    // UUID v4 uses the operating system CSPRNG.  `simple` avoids punctuation
    // and keeps the cookie value within the strict session-id alphabet.
    Uuid::new_v4().simple().to_string()
}

fn now() -> NaiveDateTime {
    Utc::now().naive_utc()
}

fn session_cookie(session_id: &str, max_age_secs: u64) -> String {
    format!(
        "{SESSION_COOKIE_NAME}={session_id}; Max-Age={max_age_secs}; Path=/; Secure; HttpOnly; SameSite=Lax"
    )
}

fn validate_public_token(token: &str) -> Result<(), ApiError> {
    if token.is_empty()
        || token.len() > MAX_PUBLIC_TOKEN_LENGTH
        || token
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
    {
        return Err(ApiError::not_found(
            "注文ページが見つからないか、現在利用できません",
        ));
    }
    Ok(())
}

fn idempotency_key(headers: &HeaderMap) -> Result<String, ApiError> {
    let value = headers
        .get("Idempotency-Key")
        .ok_or_else(|| ApiError::bad_request("Idempotency-Key ヘッダーが必要です"))?;
    let key = value
        .to_str()
        .map(str::trim)
        .map_err(|_| ApiError::bad_request("Idempotency-Key ヘッダーが不正です"))?;
    if key.is_empty()
        || key.len() > MAX_IDEMPOTENCY_KEY_LENGTH
        || key
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
    {
        return Err(ApiError::bad_request(
            "Idempotency-Key は空白を含まない1〜128文字で指定してください",
        ));
    }
    Ok(key.to_owned())
}

fn validate_public_order(request: &PublicPlaceOrderRequest) -> Result<(), ApiError> {
    if request.items.is_empty() || request.items.len() > MAX_ORDER_ITEMS {
        return Err(ApiError::bad_request(format!(
            "商品は1〜{MAX_ORDER_ITEMS}件で指定してください"
        )));
    }
    let mut total_quantity = 0u32;
    for item in &request.items {
        if item.product_id.trim().is_empty()
            || item.product_id.len() > 128
            || item.product_id.chars().any(char::is_control)
        {
            return Err(ApiError::bad_request("productId が不正です"));
        }
        if item.quantity == 0 || item.quantity > MAX_ITEM_QUANTITY {
            return Err(ApiError::bad_request(format!(
                "数量は1〜{MAX_ITEM_QUANTITY}で指定してください"
            )));
        }
        total_quantity = total_quantity
            .checked_add(item.quantity)
            .ok_or_else(|| ApiError::bad_request("商品の数量が多すぎます"))?;
    }
    if total_quantity > MAX_TOTAL_QUANTITY {
        return Err(ApiError::bad_request(format!(
            "商品の合計数量は{MAX_TOTAL_QUANTITY}以下で指定してください"
        )));
    }
    if let Some(name) = request.customer_name.as_deref() {
        if name.chars().count() > MAX_CUSTOMER_NAME_LENGTH || name.chars().any(char::is_control) {
            return Err(ApiError::bad_request(format!(
                "呼出名は{MAX_CUSTOMER_NAME_LENGTH}文字以内で指定してください"
            )));
        }
    }
    Ok(())
}

fn hash_request(request: &PublicPlaceOrderRequest) -> Result<String, ApiError> {
    let encoded =
        serde_json::to_vec(request).map_err(|error| ApiError::internal(anyhow::anyhow!(error)))?;
    Ok(hash_public_token(
        std::str::from_utf8(&encoded).unwrap_or_default(),
    ))
}

fn replay_idempotency(
    existing: IdempotencyRow,
) -> Result<(StatusCode, Json<OrderResponse>), ApiError> {
    match existing.state.as_str() {
        "completed" => {
            let response_json = existing.response_json.ok_or_else(|| {
                ApiError::internal(anyhow::anyhow!(
                    "completed idempotency record has no response"
                ))
            })?;
            let response: OrderResponse = serde_json::from_str(&response_json)
                .map_err(|error| ApiError::internal(anyhow::anyhow!(error)))?;
            let status = StatusCode::from_u16(existing.status_code.unwrap_or(201))
                .unwrap_or(StatusCode::CREATED);
            Ok((status, Json(response)))
        }
        "processing" => Err(ApiError::conflict(
            "同じ注文を処理中です。しばらくして再確認してください",
        )),
        "failed" => Err(ApiError::conflict(
            "同じ注文キーの処理は失敗済みです。新しい注文セッションを開始してください",
        )),
        _ => Err(ApiError::internal(anyhow::anyhow!(
            "unknown public order idempotency state"
        ))),
    }
}

async fn current_context(state: &AppState, headers: &HeaderMap) -> Result<PublicContext, ApiError> {
    let session_id = cookie_session_id(headers)?.ok_or_else(|| {
        ApiError::unauthorized("注文セッションがありません。QRコードから注文を開始してください")
    })?;
    let session = load_session(state, &session_id).await?.ok_or_else(|| {
        ApiError::unauthorized("注文セッションがありません。もう一度開始してください")
    })?;
    let entry = state
        .config
        .public_order_entry_points
        .iter()
        .find(|entry| entry.id == session.entry_point_id && entry.enabled && entry.mode.is_public())
        .cloned()
        .ok_or_else(|| ApiError::gone("この注文ページは現在利用できません"))?;

    let current_time = now();
    let expired_by_ttl = session.expires_at <= current_time;
    let idle_timeout = entry.mode == PublicOrderEntryMode::Kiosk
        && entry.idle_timeout_secs > 0
        && current_time - session.last_seen_at
            >= ChronoDuration::seconds(
                entry
                    .idle_timeout_secs
                    .saturating_add(entry.idle_warning_secs) as i64,
            );
    if session.state == "expired" || expired_by_ttl || idle_timeout {
        let _ = expire_session(state, &session.id).await;
        return Err(ApiError::gone("注文セッションの有効期限が切れました"));
    }
    if session.state != "active" && session.state != "submitting" && session.state != "placed" {
        return Err(ApiError::gone("注文セッションの有効期限が切れました"));
    }
    sqlx::query("UPDATE public_order_sessions SET last_seen_at = ? WHERE id = ?")
        .bind(current_time)
        .bind(&session.id)
        .execute(&state.pool)
        .await
        .map_err(ApiError::from)?;

    Ok(PublicContext {
        session,
        entry_point: entry,
    })
}

async fn load_session(
    state: &AppState,
    session_id: &str,
) -> Result<Option<PublicOrderSessionRow>, ApiError> {
    if session_id.len() != SESSION_ID_LENGTH
        || session_id
            .chars()
            .any(|character| !character.is_ascii_hexdigit())
    {
        return Ok(None);
    }
    sqlx::query_as::<_, PublicOrderSessionRow>(
        "SELECT id, entry_point_id, field_cart_id, state, order_id, expires_at, last_seen_at
         FROM public_order_sessions WHERE id = ?",
    )
    .bind(session_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::from)
}

fn cookie_session_id(headers: &HeaderMap) -> Result<Option<String>, ApiError> {
    let Some(cookie) = headers.get(header::COOKIE) else {
        return Ok(None);
    };
    let cookie = cookie
        .to_str()
        .map_err(|_| ApiError::unauthorized("注文セッションCookieが不正です"))?;
    for part in cookie.split(';') {
        let Some((name, value)) = part.trim().split_once('=') else {
            continue;
        };
        if name == SESSION_COOKIE_NAME {
            let value = value.trim();
            if value.is_empty() {
                return Ok(None);
            }
            return Ok(Some(value.to_owned()));
        }
    }
    Ok(None)
}

async fn load_idempotency(
    state: &AppState,
    session_id: &str,
    key: &str,
) -> Result<Option<IdempotencyRow>, ApiError> {
    sqlx::query_as::<_, IdempotencyRow>(
        "SELECT request_hash, state, status_code, response_json
         FROM public_order_idempotency
         WHERE session_id = ? AND idempotency_key = ? AND expires_at > ?",
    )
    .bind(session_id)
    .bind(key)
    .bind(now())
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::from)
}

async fn claim_idempotency(
    state: &AppState,
    session_id: &str,
    key: &str,
    request_hash: &str,
    expires_at: NaiveDateTime,
) -> Result<(), ApiError> {
    let current_time = now();
    let result = sqlx::query(
        "INSERT INTO public_order_idempotency
         (session_id, idempotency_key, request_hash, state, status_code, response_json, order_id, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, 'processing', NULL, NULL, NULL, ?, ?, ?)",
    )
    .bind(session_id)
    .bind(key)
    .bind(request_hash)
    .bind(expires_at)
    .bind(current_time)
    .bind(current_time)
    .execute(&state.pool)
    .await;
    match result {
        Ok(_) => Ok(()),
        Err(error) if crate::db::is_duplicate_entry(&error) => {
            let existing = load_idempotency(state, session_id, key)
                .await?
                .ok_or_else(|| {
                    ApiError::conflict("同じ注文を処理中です。しばらくして再試行してください")
                })?;
            if existing.request_hash != request_hash {
                return Err(ApiError::conflict(
                    "同じ Idempotency-Key に別の注文内容は指定できません",
                ));
            }
            Err(ApiError::conflict(
                "同じ注文を処理中です。しばらくして再確認してください",
            ))
        }
        Err(error) => Err(ApiError::from(error)),
    }
}

async fn mark_idempotency_failed(
    state: &AppState,
    session_id: &str,
    key: &str,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE public_order_idempotency SET state = 'failed', updated_at = ?
         WHERE session_id = ? AND idempotency_key = ?",
    )
    .bind(now())
    .bind(session_id)
    .bind(key)
    .execute(&state.pool)
    .await
    .map(|_| ())
    .map_err(ApiError::from)
}

async fn set_session_state(
    state: &AppState,
    session_id: &str,
    state_name: &str,
    order_id: Option<&str>,
    field_cart_id: Option<&str>,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE public_order_sessions
         SET state = ?, order_id = COALESCE(?, order_id), field_cart_id = COALESCE(?, field_cart_id), last_seen_at = ?
         WHERE id = ?",
    )
    .bind(state_name)
    .bind(order_id)
    .bind(field_cart_id)
    .bind(now())
    .bind(session_id)
    .execute(&state.pool)
    .await
    .map(|_| ())
    .map_err(ApiError::from)
}

/// Expiry/reset removes the order response and cart reference associated with
/// the browser session. The Field order itself remains the system of record,
/// but a later browser request cannot recover the old order through this
/// cookie.
async fn expire_session(state: &AppState, session_id: &str) -> Result<(), ApiError> {
    let mut transaction = state.pool.begin().await.map_err(ApiError::from)?;
    sqlx::query("DELETE FROM public_order_idempotency WHERE session_id = ?")
        .bind(session_id)
        .execute(&mut *transaction)
        .await
        .map_err(ApiError::from)?;
    sqlx::query(
        "UPDATE public_order_sessions
         SET state = 'expired', field_cart_id = NULL, order_id = NULL, last_seen_at = ?
         WHERE id = ?",
    )
    .bind(now())
    .bind(session_id)
    .execute(&mut *transaction)
    .await
    .map_err(ApiError::from)?;
    transaction.commit().await.map_err(ApiError::from)
}

async fn place_in_field(
    state: &AppState,
    context: &PublicContext,
    request: &PublicPlaceOrderRequest,
) -> Result<Order, ApiError> {
    let credentials = resolve_public_credentials(state, &context.entry_point.tenant_id)?;
    let field = credentials.as_field();
    let cart = match context.session.field_cart_id.as_deref() {
        Some(cart_id) => crate::field::Cart {
            id: cart_id.to_owned(),
        },
        None => {
            let cart = state.field.create_cart(field, &context.session.id).await?;
            set_session_state(
                state,
                &context.session.id,
                "submitting",
                None,
                Some(&cart.id),
            )
            .await?;
            cart
        }
    };
    for item in &request.items {
        state
            .field
            .add_cart_item(field, &cart.id, &item.product_id, item.quantity)
            .await?;
    }

    let channel = match context.entry_point.mode {
        PublicOrderEntryMode::Qr => OrderChannel::SelfOrder,
        PublicOrderEntryMode::Kiosk => OrderChannel::Kiosk,
        PublicOrderEntryMode::Staff => {
            return Err(ApiError::forbidden(
                "スタッフ用エントリーポイントは公開注文に使えません",
            ));
        }
    };
    let customer_name = request
        .customer_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty());
    let channel_detail =
        orders::encode_channel_detail(channel, context.entry_point.table_id.as_deref());
    state
        .field
        .checkout(
            field,
            &CheckoutInput {
                cart_id: &cart.id,
                customer_name,
                sales_channel_detail: Some(&channel_detail),
            },
        )
        .await
        .map_err(ApiError::from)
}

fn verify_same_origin(state: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    let origin = headers
        .get(header::ORIGIN)
        .ok_or_else(|| ApiError::forbidden("同一オリジンからの注文操作だけ受け付けます"))?
        .to_str()
        .map_err(|_| ApiError::forbidden("Origin ヘッダーが不正です"))?;
    if origin == "null" {
        return Err(ApiError::forbidden(
            "同一オリジンからの注文操作だけ受け付けます",
        ));
    }

    let configured_match = state
        .config
        .allowed_origins()
        .ok()
        .into_iter()
        .flatten()
        .any(|allowed| allowed.to_str().ok() == Some(origin));
    let host_match = headers
        .get(header::HOST)
        .and_then(|host| host.to_str().ok())
        .map(|host| origin == format!("http://{host}") || origin == format!("https://{host}"))
        .unwrap_or(false);
    if configured_match || host_match {
        Ok(())
    } else {
        Err(ApiError::forbidden(
            "同一オリジンからの注文操作だけ受け付けます",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_tokens_without_returning_the_clear_value() {
        let digest = hash_public_token("a-secure-public-token-1234");
        assert_eq!(digest.len(), 64);
        assert_ne!(digest, "a-secure-public-token-1234");
        assert_eq!(digest, hash_public_token("a-secure-public-token-1234"));
    }

    #[test]
    fn validates_public_order_limits() {
        let valid = PublicPlaceOrderRequest {
            customer_name: Some("山田".to_owned()),
            items: vec![PublicPlaceOrderItem {
                product_id: "pd_latte".to_owned(),
                quantity: 2,
            }],
        };
        assert!(validate_public_order(&valid).is_ok());

        let zero = PublicPlaceOrderRequest {
            items: vec![PublicPlaceOrderItem {
                product_id: "pd_latte".to_owned(),
                quantity: 0,
            }],
            customer_name: None,
        };
        assert!(validate_public_order(&zero).is_err());
    }

    #[test]
    fn cookie_has_host_only_security_attributes() {
        let cookie = session_cookie("0123456789abcdef0123456789abcdef", 3600);
        assert!(cookie.starts_with("__Host-field_order_session="));
        assert!(cookie.contains("Path=/"));
        assert!(cookie.contains("Secure"));
        assert!(cookie.contains("HttpOnly"));
        assert!(cookie.contains("SameSite=Lax"));
        assert!(!cookie.contains("Domain="));
    }
}
