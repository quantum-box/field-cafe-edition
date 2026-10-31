//! Staff-only provisioning of Field table entry points.
use crate::gateway::{resolve_credentials, ApiError, AppState};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::json;

const ENTRY_POINTS: &str = "/v1/field/order-entry-points";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateTableQr {
    pub store_id: String,
    pub table_name: String,
    pub table_number: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct TableQr {
    pub id: String,
    #[serde(default)]
    pub store_id: Option<String>,
    pub store_name: String,
    pub table_name: Option<String>,
    pub table_number: Option<String>,
    pub mode: String,
    pub enabled: bool,
    #[serde(default)]
    pub require_store_ordering_settings: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct CreatedTableQr {
    #[serde(flatten)]
    pub entry: TableQr,
    pub public_token: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct PhysicalStore {
    pub id: String,
    pub name: String,
}

const PHYSICAL_STORES: &str = "/v1/field/order-entry-points/stores";

fn settings_path(store_id: &str) -> Result<String, ApiError> {
    if store_id.is_empty()
        || store_id.len() > 34
        || !store_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(ApiError::bad_request("店舗 ID が正しくありません。"));
    }
    Ok(format!("{PHYSICAL_STORES}/{store_id}/ordering-settings"))
}

pub async fn get_ordering_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(store_id): Path<String>,
) -> Result<Json<Option<serde_json::Value>>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let path = settings_path(&store_id)?;
    match state
        .field
        .request(Method::GET, &path, credentials.as_field(), None)
        .await
    {
        Ok(value) => Ok(Json(Some(value))),
        Err(crate::field::FieldError::NotFound(_)) => Ok(Json(None)),
        Err(error) => Err(error.into()),
    }
}

pub async fn put_ordering_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(store_id): Path<String>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let path = settings_path(&store_id)?;
    let value = state
        .field
        .request(Method::PUT, &path, credentials.as_field(), Some(body))
        .await?;
    Ok(Json(value))
}

pub async fn list_physical_stores(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<PhysicalStore>>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let stores = state
        .field
        .request(Method::GET, PHYSICAL_STORES, credentials.as_field(), None)
        .await?;
    Ok(Json(stores))
}

pub async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<TableQr>>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let entries: Vec<TableQr> = state
        .field
        .request(Method::GET, ENTRY_POINTS, credentials.as_field(), None)
        .await?;
    Ok(Json(
        entries
            .into_iter()
            .filter(|entry| entry.mode == "qr")
            .collect(),
    ))
}

pub async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<CreateTableQr>,
) -> Result<(StatusCode, Json<CreatedTableQr>), ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    if input.store_id.trim().is_empty()
        || input.table_name.trim().is_empty()
        || input.table_number.trim().is_empty()
    {
        return Err(ApiError::bad_request(
            "店舗名・卓名・卓番号を入力してください",
        ));
    }
    let stores: Vec<PhysicalStore> = state
        .field
        .request(Method::GET, PHYSICAL_STORES, credentials.as_field(), None)
        .await?;
    let store = stores
        .into_iter()
        .find(|store| store.id == input.store_id)
        .ok_or_else(|| {
            ApiError::bad_request("選択した店舗を確認できません。店舗を選び直してください。")
        })?;
    let entry = state
        .field
        .request(
            Method::POST,
            ENTRY_POINTS,
            credentials.as_field(),
            Some(json!({
                "store_id": store.id, "store_name": store.name, "table_name": input.table_name.trim(),
                "table_number": input.table_number.trim(), "mode": "qr", "require_store_ordering_settings": true
            })),
        )
        .await?;
    Ok((StatusCode::CREATED, Json(entry)))
}
