//! Staff-only operations for membership reception. Field remains the source of truth.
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DogMatchesRequest {
    names: Vec<String>,
}

/// セルフ受付には、本人が入力した愛犬の照合結果だけを返す。
pub async fn dog_matches(
    state: State<AppState>,
    headers: HeaderMap,
    id: Path<String>,
    Json(input): Json<DogMatchesRequest>,
) -> Result<Json<Vec<MembershipSubject>>, ApiError> {
    let Json(view) = customer(state, headers, id).await?;
    Ok(Json(matching_dogs(view.subjects, &input.names)))
}

fn matching_dogs(subjects: Vec<MembershipSubject>, names: &[String]) -> Vec<MembershipSubject> {
    use crate::receptions::name_key;
    subjects
        .into_iter()
        .filter(|dog| {
            !dog.archived
                && dog.subject_type == "dog"
                && names
                    .iter()
                    .any(|name| !name.trim().is_empty() && name_key(name) == name_key(&dog.name))
        })
        .collect()
}

#[cfg(test)]
#[test]
fn only_entered_active_dogs_are_returned() {
    let dogs = ["こむぎ", "モカ", "こむぎ", "こむぎ"]
        .into_iter()
        .enumerate()
        .map(|(i, name)| MembershipSubject {
            id: i.to_string(),
            name: name.to_owned(),
            subject_type: if i == 3 { "cat" } else { "dog" }.to_owned(),
            archived: i == 2,
        })
        .collect();
    let matched = matching_dogs(dogs, &["こむぎ ".to_owned()]);
    assert_eq!(matched.len(), 1);
    assert_eq!(matched[0].id, "0");
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewCredentialRequest {
    pub expected_updated_at: String,
    pub issued_on: Option<String>,
    pub expires_on: String,
}

pub async fn review_credential(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((customer_id, credential_id)): Path<(String, String)>,
    Json(input): Json<ReviewCredentialRequest>,
) -> Result<Json<MembershipView>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    if !state.config.field_credential_update_verified {
        return Err(ApiError::not_configured(
            "証明書の更新は現在利用できません。",
        ));
    }
    if !customer_id.starts_with("cus_")
        || [&customer_id, &credential_id].iter().any(|id| {
            id.is_empty()
                || id.len() > 64
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
        || input.expected_updated_at.is_empty()
        || input.expected_updated_at.len() > 64
        || input.expires_on.trim().is_empty()
    {
        return Err(ApiError::bad_request(
            "証明書の入力内容を確認してください。",
        ));
    }
    crate::reception_definition::validate_date(input.issued_on.as_deref())
        .map_err(ApiError::bad_request)?;
    crate::reception_definition::validate_date(Some(&input.expires_on))
        .map_err(ApiError::bad_request)?;
    let path = format!("/v1/erp/membership/customers/{customer_id}");
    let view: MembershipView = state
        .field
        .request(Method::GET, &path, credentials.as_field(), None)
        .await?;
    let credential = view
        .credentials
        .iter()
        .find(|item| item.id == credential_id && !item.archived)
        .ok_or_else(|| ApiError::not_found("証明書が見つかりません。"))?;
    let subjects: Vec<&str> = credential.subject_id.as_deref().into_iter().collect();
    if subjects.iter().any(|id| {
        !view
            .subjects
            .iter()
            .any(|subject| subject.id == *id && !subject.archived)
    }) {
        return Err(ApiError::conflict(
            "対象の愛犬の情報が変わりました。再読み込みしてください。",
        ));
    }
    // Reject edits made since this staff member opened the certificate.
    if credential.updated_at.as_deref() != Some(input.expected_updated_at.as_str()) {
        return Err(ApiError::conflict(
            "証明書の内容が変わりました。再読み込みしてください。",
        ));
    }
    let _: serde_json::Value = state.field.request(Method::PUT,
        &format!("/v1/erp/membership/credentials/{credential_id}"), credentials.as_field(),
        Some(serde_json::json!({ "issuedOn": input.issued_on, "expiresOn": input.expires_on, "verified": true }))
    ).await?;
    Ok(Json(
        state
            .field
            .request(Method::GET, &path, credentials.as_field(), None)
            .await?,
    ))
}
