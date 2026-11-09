//! Read reception certificate dates through Field's existing membership OCR.
use std::collections::BTreeMap;

use axum::{body::Bytes, extract::State, http::HeaderMap, Json};
use chrono::{Datelike, NaiveDate};
use serde::Serialize;
use serde_json::{json, Value};

use crate::gateway::{resolve_credentials, ApiError, AppState};

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CredentialDates {
    pub issued_on: Option<String>,
    pub expires_on: Option<String>,
    pub expiry_absent: bool,
}

pub(crate) fn ocr_schema() -> Value {
    json!([
        {"key":"issued_on", "label":"ワクチン接種日。発行日や印刷日とは区別し、和暦は西暦 YYYY-MM-DD に変換。不明なら null", "fieldType":"date"},
        {"key":"expires_on", "label":"証明書に明記された有効期限 YYYY-MM-DD。和暦は西暦に変換。推測・接種日からの計算はせず、記載なし・判読不能なら null", "fieldType":"date"},
        {"key":"expiry_status", "label":"有効期限の記載状態。証明書全体を確認でき記載がない時だけ absent。記載ありは present、画像の欠けや判読不能は unreadable", "fieldType":"select", "options":["present", "absent", "unreadable"]}
    ])
}

fn date(value: Option<&Value>) -> Option<NaiveDate> {
    let text = value?.as_str()?;
    let date = NaiveDate::parse_from_str(text, "%Y-%m-%d").ok()?;
    (date.format("%Y-%m-%d").to_string() == text && (1..=9998).contains(&date.year()))
        .then_some(date)
}

pub(crate) fn from_fields(fields: &BTreeMap<String, Value>) -> CredentialDates {
    let issued = date(fields.get("issued_on"));
    let stated_expiry = date(fields.get("expires_on"));
    let expiry_absent = fields.get("expiry_status").and_then(Value::as_str) == Some("absent")
        && fields
            .get("expires_on")
            .is_none_or(|value| value.is_null() || value.as_str() == Some(""));
    // A leap-day vaccination reaches its anniversary on February 28.
    let expiry = stated_expiry.or_else(|| {
        issued.filter(|_| expiry_absent).and_then(|day| {
            day.with_year(day.year() + 1)
                .or_else(|| NaiveDate::from_ymd_opt(day.year() + 1, 2, 28))
        })
    });
    CredentialDates {
        issued_on: issued.map(|day| day.to_string()),
        expires_on: expiry.map(|day| day.to_string()),
        expiry_absent,
    }
}

pub async fn extract(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<CredentialDates>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let content_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if !matches!(
        content_type.as_str(),
        "image/jpeg" | "image/png" | "image/webp" | "image/heic"
    ) {
        return Err(ApiError::bad_request(
            "写真は JPEG・PNG・WebP・HEIC で送ってください。",
        ));
    }
    if body.is_empty() {
        return Err(ApiError::bad_request("写真が空です。"));
    }
    Ok(Json(
        state
            .field
            .extract_credential_dates(credentials.as_field(), body.to_vec(), &content_type)
            .await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(issued: Value, expiry: Value, status: &str) -> CredentialDates {
        from_fields(&BTreeMap::from([
            ("issued_on".into(), issued),
            ("expires_on".into(), expiry),
            ("expiry_status".into(), json!(status)),
        ]))
    }

    #[test]
    fn stated_expiry_takes_precedence() {
        assert_eq!(
            read(json!("2026-11-09"), json!("2027-05-01"), "present")
                .expires_on
                .as_deref(),
            Some("2027-05-01")
        );
    }

    #[test]
    fn only_absent_expiry_defaults_to_one_year() {
        assert_eq!(
            read(json!("2026-11-09"), Value::Null, "absent")
                .expires_on
                .as_deref(),
            Some("2027-11-09")
        );
        assert_eq!(
            read(json!("2026-11-09"), Value::Null, "unreadable").expires_on,
            None
        );
        assert_eq!(read(Value::Null, Value::Null, "absent").expires_on, None);
    }

    #[test]
    fn leap_day_uses_last_day_of_february_and_invalid_dates_stay_empty() {
        assert_eq!(
            read(json!("2024-02-29"), Value::Null, "absent")
                .expires_on
                .as_deref(),
            Some("2025-02-28")
        );
        assert_eq!(
            read(json!("2026-02-30"), Value::Null, "absent").issued_on,
            None
        );
    }

    #[tokio::test]
    async fn reader_forwards_the_photo_to_membership_ocr_with_the_staff_context() {
        use axum::{routing::post, Router};
        let upstream = Router::new().route(
            "/v1/field/ocr/membership_registration/draft",
            post(|headers: HeaderMap, body: Bytes| async move {
                assert_eq!(headers["authorization"], "Bearer test-staff");
                assert_eq!(headers["x-operator-id"], "tn_test");
                let multipart = String::from_utf8_lossy(&body);
                assert!(multipart.contains("name=\"file\""));
                assert!(multipart.contains("photo-bytes"));
                assert!(multipart.contains("expiry_status"));
                Json(json!({"fields": {"issued_on":"2026-11-09", "expires_on":null, "expiry_status":"absent"}}))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        let field = crate::field::FieldClient::new(format!("http://{address}")).unwrap();
        let dates = field
            .extract_credential_dates(
                crate::field::FieldCredentials {
                    authorization: "Bearer test-staff",
                    operator_id: "tn_test",
                    platform_id: None,
                },
                b"photo-bytes".to_vec(),
                "image/jpeg",
            )
            .await
            .unwrap();
        server.abort();
        assert_eq!(dates.expires_on.as_deref(), Some("2027-11-09"));
    }

    #[tokio::test]
    async fn photo_reader_requires_a_signed_in_caller() {
        use axum::{
            body::Body,
            http::{Request, StatusCode},
        };
        use tower::ServiceExt;
        let state = AppState::new(
            crate::config::RuntimeConfig::default(),
            crate::field::FieldClient::new("http://127.0.0.1:1".into()).unwrap(),
            crate::auth::TachyonAuth::new("http://127.0.0.1:1".into()).unwrap(),
            crate::db::lazy("mysql://root@127.0.0.1:1/field_cafe").unwrap(),
        );
        let response = crate::app(state)
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/reception-credentials/extract")
                    .header("content-type", "image/jpeg")
                    .body(Body::from("photo-bytes"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
}
