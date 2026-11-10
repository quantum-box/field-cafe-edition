//! Forward tenant-scoped appearance settings using the signed-in user's token.
use crate::gateway::{resolve_credentials, ApiError, AppState};
use axum::{
    extract::State,
    http::{HeaderMap, Method},
    Json,
};
use serde_json::Value;
const PATH: &str = "/v1/field/order-entry-points/appearance";
pub async fn get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    Ok(Json(
        state
            .field
            .request(Method::GET, PATH, credentials.as_field(), None)
            .await?,
    ))
}
pub async fn put(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    Ok(Json(
        state
            .field
            .request(Method::PUT, PATH, credentials.as_field(), Some(body))
            .await?,
    ))
}
