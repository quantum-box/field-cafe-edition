//! Counter state and audit stay in Field; this API forwards the current staff identity.
use crate::{
    gateway::{resolve_credentials, ApiError},
    AppState,
};
use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    Json,
};
use chrono::NaiveDate;
use reqwest::Method;
use serde::Deserialize;
use serde_json::Value;

fn validate_order_id(id: &str) -> Result<(), ApiError> {
    if !id.starts_with("co_")
        || id.len() > 64
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    {
        return Err(ApiError::bad_request("注文IDが不正です"));
    }
    Ok(())
}

pub async fn inspect(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    validate_order_id(&id)?;
    let credentials = resolve_credentials(&state, &headers).await?;
    Ok(Json(
        state
            .field
            .request(
                Method::GET,
                &format!("/v1/storekit/orders/{id}/counter"),
                credentials.as_field(),
                None,
            )
            .await?,
    ))
}
async fn command(
    state: AppState,
    headers: HeaderMap,
    id: String,
    body: Value,
    action: &str,
) -> Result<Json<Value>, ApiError> {
    validate_order_id(&id)?;
    let credentials = resolve_credentials(&state, &headers).await?;
    Ok(Json(
        state
            .field
            .request(
                Method::POST,
                &format!("/v1/storekit/orders/{id}/{action}"),
                credentials.as_field(),
                Some(body),
            )
            .await?,
    ))
}
macro_rules! handler {
    ($name:ident,$action:literal) => {
        pub async fn $name(
            State(state): State<AppState>,
            headers: HeaderMap,
            Path(id): Path<String>,
            Json(body): Json<Value>,
        ) -> Result<Json<Value>, ApiError> {
            command(state, headers, id, body, $action).await
        }
    };
}
/// 数量の訂正と、メニューの追加（追加注文）。追加する品目はメニューの ID で届くので、
/// 注文を出すときと同じく Field のカート用の商品 ID に直してから渡す。
pub async fn amend(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(mut body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    validate_order_id(&id)?;
    if let Some(additions) = body.get_mut("additions").and_then(Value::as_array_mut) {
        let credentials = resolve_credentials(&state, &headers).await?;
        for addition in additions {
            let Some(product_id) = addition["productId"].as_str() else {
                return Err(ApiError::bad_request("追加する商品が不正です"));
            };
            let product_id =
                crate::menu::cart_product_id(&state, credentials.as_field(), product_id).await?;
            addition["productId"] = Value::String(product_id);
        }
    }
    command(state, headers, id, body, "amend").await
}
handler!(pay, "counter-payment");
handler!(refund, "counter-refund");
handler!(void_payment, "counter-payment-void");
// 未会計の注文全体への手動の値引き（円か %）。0 か空なら値引きを外す。
handler!(discount, "counter-discount");
#[derive(Deserialize)]
pub struct DayQuery {
    pub date: NaiveDate,
    #[serde(default)]
    pub store_id: String,
}
pub async fn day(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<DayQuery>,
) -> Result<Json<Value>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    if !query
        .store_id
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || c == b'_')
    {
        return Err(ApiError::bad_request("店舗IDが不正です"));
    }
    Ok(Json(
        state
            .field
            .request(
                Method::GET,
                &format!(
                    "/v1/storekit/counter-day?date={}&store_id={}",
                    query.date, query.store_id
                ),
                credentials.as_field(),
                None,
            )
            .await?,
    ))
}
pub async fn close(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    Ok(Json(
        state
            .field
            .request(
                Method::POST,
                "/v1/storekit/counter-day/close",
                credentials.as_field(),
                Some(body),
            )
            .await?,
    ))
}

pub async fn orders(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let orders = state
        .field
        .all_counter_orders(credentials.as_field())
        .await?;
    Ok(Json(
        serde_json::json!({"orders": orders.into_iter().map(crate::orders::into_order_response).collect::<Vec<_>>()}),
    ))
}

#[derive(Deserialize)]
pub struct DiscountQuery {
    #[serde(default)]
    store_id: String,
}

async fn discount_catalog(
    state: AppState,
    headers: HeaderMap,
    q: DiscountQuery,
    body: Option<Value>,
) -> Result<Json<Value>, ApiError> {
    if q.store_id.len() > 64
        || !q
            .store_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err(ApiError::bad_request("店舗を選び直してください"));
    }
    let credentials = resolve_credentials(&state, &headers).await?;
    let method = if body.is_some() {
        Method::PUT
    } else {
        Method::GET
    };
    let path = format!("/v1/storekit/counter-discounts?store_id={}", q.store_id);
    Ok(Json(
        state
            .field
            .request(method, &path, credentials.as_field(), body)
            .await?,
    ))
}
pub async fn discounts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DiscountQuery>,
) -> Result<Json<Value>, ApiError> {
    discount_catalog(state, headers, q, None).await
}
pub async fn save_discount(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DiscountQuery>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    discount_catalog(state, headers, q, Some(body)).await
}
