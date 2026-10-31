//! Staff-only reads for membership reception. Field remains the source of truth.
use crate::gateway::{resolve_credentials, ApiError, AppState};
use axum::{
    extract::{Path, State},
    http::HeaderMap,
    Json,
};
use reqwest::Method;
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipPlan {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub active: bool,
}
#[derive(Debug, Deserialize, Serialize)]
pub struct PlanList {
    pub items: Vec<MembershipPlan>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipSubject {
    pub id: String,
    pub subject_type: String,
    pub name: String,
    pub archived: bool,
}
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipCredential {
    pub id: String,
    pub subject_id: Option<String>,
    pub kind: String,
    pub label: String,
    pub issued_on: Option<String>,
    pub expires_on: Option<String>,
    pub verified_at: Option<String>,
    pub archived: bool,
    #[serde(default)]
    pub updated_at: Option<String>,
}
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipView {
    pub active_plan: Option<MembershipPlan>,
    pub subjects: Vec<MembershipSubject>,
    pub credentials: Vec<MembershipCredential>,
}

pub async fn plans(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<PlanList>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let mut plans: PlanList = state
        .field
        .request(
            Method::GET,
            "/v1/erp/membership/plans",
            credentials.as_field(),
            None,
        )
        .await?;
    plans.items.retain(|plan| plan.active);
    Ok(Json(plans))
}

pub async fn customer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<MembershipView>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    if !id.starts_with("cus_")
        || id.len() > 64
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(ApiError::bad_request("顧客情報を確認できません。"));
    }
    let view = state
        .field
        .request(
            Method::GET,
            &format!("/v1/erp/membership/customers/{id}"),
            credentials.as_field(),
            None,
        )
        .await?;
    Ok(Json(view))
}
