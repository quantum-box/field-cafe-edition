//! Staff-only customer assignment for existing Field orders.
use crate::{
    field::FieldCredentials,
    gateway::{resolve_credentials, ApiError, AppState},
};
use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    Json,
};
use reqwest::Method;
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Assignment {
    #[serde(alias = "customer_id")]
    pub customer_id: Option<String>,
    pub version: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignRequest {
    #[serde(deserialize_with = "required_nullable")]
    pub confirmed_reception_id: Option<u64>,
    pub expected_version: u64,
    pub request_key: String,
}
fn required_nullable<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<u64>, D::Error> {
    Option::<u64>::deserialize(deserializer)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub id: u64,
    #[serde(alias = "request_key")]
    pub request_key: String,
    #[serde(alias = "expected_version")]
    pub expected_version: u64,
    #[serde(alias = "result_version")]
    pub result_version: u64,
    #[serde(alias = "previous_customer_id")]
    pub previous_customer_id: Option<String>,
    #[serde(alias = "customer_id")]
    pub customer_id: Option<String>,
    #[serde(alias = "actor_id")]
    pub actor_id: String,
    pub changed: bool,
    #[serde(alias = "created_at")]
    pub created_at: String,
}
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub items: Vec<Change>,
    #[serde(alias = "has_more")]
    pub has_more: bool,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryQuery {
    pub before_id: Option<u64>,
    pub limit: Option<u32>,
}

fn path(order_id: &str) -> Result<String, ApiError> {
    if !order_id.starts_with("co_")
        || order_id.len() > 64
        || !order_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    {
        return Err(ApiError::bad_request("注文を確認できません。"));
    }
    Ok(format!("/v1/storekit/orders/{order_id}/customer"))
}

pub async fn get_assignment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(order_id): Path<String>,
) -> Result<Json<Assignment>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let assignment = state
        .field
        .request(Method::GET, &path(&order_id)?, credentials.as_field(), None)
        .await?;
    Ok(Json(assignment))
}

pub async fn history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(order_id): Path<String>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<History>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let limit = query.limit.unwrap_or(50);
    if limit == 0 || limit > 200 {
        return Err(ApiError::bad_request("履歴の件数を確認してください。"));
    }
    let mut endpoint = format!("{}-history?limit={limit}", path(&order_id)?);
    if let Some(before) = query.before_id {
        endpoint.push_str(&format!("&before_id={before}"));
    }
    let history = state
        .field
        .request(Method::GET, &endpoint, credentials.as_field(), None)
        .await?;
    Ok(Json(history))
}

async fn confirmed_customer(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    tenant_id: &str,
    reception_id: Option<u64>,
) -> Result<Option<String>, ApiError> {
    let Some(reception_id) = reception_id else {
        return Ok(None);
    };
    let id: Option<String> = sqlx::query_scalar(
        "SELECT field_customer_id FROM receptions WHERE tenant_id = ? AND id = ? AND field_usage_request IS NULL",
    )
    .bind(tenant_id)
    .bind(reception_id)
    .fetch_optional(&state.pool)
    .await?;
    let id = id.ok_or_else(|| ApiError::bad_request("選択した受付を確認できません。"))?;
    if state.field.get_customer(credentials, &id).await?.id != id {
        return Err(ApiError::bad_request("選択した顧客を確認できません。"));
    }
    Ok(Some(id))
}

pub async fn assign(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(order_id): Path<String>,
    Json(request): Json<AssignRequest>,
) -> Result<Json<Change>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let endpoint = path(&order_id)?;
    if request.request_key.is_empty()
        || request.request_key.len() > 128
        || !request
            .request_key
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'-' | b'_'))
    {
        return Err(ApiError::bad_request("操作キーを確認してください。"));
    }
    let customer_id = confirmed_customer(
        &state,
        credentials.as_field(),
        credentials.tenant_id(),
        request.confirmed_reception_id,
    )
    .await?;
    let result = state.field.request(Method::PUT, &endpoint, credentials.as_field(), Some(serde_json::json!({
        "customer_id": customer_id, "expected_version": request.expected_version, "request_key": request.request_key,
    }))).await.map_err(|error| match error {
        crate::field::FieldError::Conflict(_) => ApiError::conflict("顧客の設定が変わったか操作キーが一致しません。状況を確認し直してください。"),
        other => other.into(),
    })?;
    Ok(Json(result))
}
