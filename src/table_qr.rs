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

pub(crate) const PHYSICAL_STORES: &str = "/v1/field/order-entry-points/stores";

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

fn entry_path(id: &str, operation: &str) -> Result<String, ApiError> {
    if id.len() != 30
        || !id.starts_with("poe_")
        || !id[4..]
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
    {
        return Err(ApiError::bad_request("卓の情報が正しくありません。"));
    }
    Ok(format!("{ENTRY_POINTS}/{id}/{operation}"))
}

async fn staff_request(
    state: &AppState,
    headers: &HeaderMap,
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let credentials = resolve_credentials(state, headers).await?;
    let value = state
        .field
        .request(Method::POST, path, credentials.as_field(), body)
        .await?;
    Ok(Json(value))
}

pub async fn sync_context(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    staff_request(&state, &headers, &entry_path(&id, "sync-context")?, None).await
}

pub async fn maintenance(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, ApiError> {
    staff_request(
        &state,
        &headers,
        &entry_path(&id, "maintenance")?,
        Some(body),
    )
    .await
}

pub async fn resolve(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, ApiError> {
    staff_request(
        &state,
        &headers,
        &format!("{ENTRY_POINTS}/resolve"),
        Some(body),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request, routing::post, Router};
    use tower::ServiceExt;

    #[tokio::test]
    async fn staff_context_forwards_the_verified_tenants_platform() {
        let upstream = Router::new()
            .route("/v1/auth/operators/by-user", axum::routing::get(|| async {
                Json(json!([{ "id": "tn_store", "name": "Store", "platformId": "tn_storeplatform" }]))
            }))
            .route("/v1/field/order-entry-points/poe_11111111111111111111111111/sync-context", post(|headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], "Bearer staff-user");
                assert_eq!(headers["x-operator-id"], "tn_store");
                assert_eq!(headers["x-platform-id"], "tn_storeplatform");
                Json(json!({ "entry_point": { "id": "poe_11111111111111111111111111" }, "sync_key": "verified" }))
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        let state = AppState::new(
            crate::config::RuntimeConfig {
                platform_id: Some("tn_appplatform".into()),
                ..Default::default()
            },
            crate::field::FieldClient::new(base.clone()).unwrap(),
            crate::auth::TachyonAuth::new(base).unwrap(),
            crate::db::lazy("mysql://root@127.0.0.1:1/field_cafe").unwrap(),
        );
        let app = crate::app(state);
        let path = "/v1/table-qrs/poe_11111111111111111111111111/sync-context";
        let denied = app
            .clone()
            .oneshot(Request::post(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
        let response = app
            .oneshot(
                Request::post(path)
                    .header("authorization", "Bearer staff-user")
                    .header("x-operator-id", "tn_store")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        server.abort();
    }
}
