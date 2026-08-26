//! Contract-level checks for the public QR/kiosk boundary.
//!
//! These tests intentionally use a lazy invalid database URL for routes that
//! should be rejected before touching storage.  Database-backed session and
//! checkout scenarios belong in the MySQL/TiDB integration job.

use axum::{
    body::Body,
    http::{header, Request, StatusCode},
    Router,
};
use field_cafe_edition::{
    app,
    config::{PublicOrderEntryMode, PublicOrderEntryPointConfig, RuntimeConfig},
    db,
    field::FieldClient,
    AppState,
};
use http_body_util::BodyExt;
use serde_json::Value;
use tower::ServiceExt;

const PUBLIC_TOKEN: &str = "qr-token-for-contract-test-1234";

fn test_app() -> Router {
    let mut config = RuntimeConfig::for_store(
        "http://127.0.0.1:1".to_owned(),
        "tn_server_value".to_owned(),
        "server-store-token".to_owned(),
    );
    config.public_order_entry_points = vec![PublicOrderEntryPointConfig {
        id: "entry-table-12".to_owned(),
        public_token: PUBLIC_TOKEN.to_owned(),
        tenant_id: "tn_entry_tenant".to_owned(),
        store_id: "store_main".to_owned(),
        table_id: Some("table_12".to_owned()),
        store_name: Some("Field Cafe".to_owned()),
        table_name: Some("12番テーブル".to_owned()),
        mode: PublicOrderEntryMode::Qr,
        enabled: true,
        idle_timeout_secs: 0,
        idle_warning_secs: 30,
        session_ttl_secs: 3600,
    }];
    let field = FieldClient::new(config.field_api_base_url.clone()).expect("Field client");
    let pool = db::lazy("mysql://root@127.0.0.1:1/field_cafe").expect("lazy pool");
    app(AppState::new(config, field, pool))
}

async fn json(response: axum::response::Response) -> (StatusCode, Value) {
    let status = response.status();
    let body = response
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes();
    let json = serde_json::from_slice(&body).unwrap_or(Value::Null);
    (status, json)
}

#[tokio::test]
async fn invalid_token_is_rejected_without_disclosing_entry_configuration() {
    let response = test_app()
        .oneshot(
            Request::builder()
                .uri("/v1/public/order-entry-points/not-the-token")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    let (status, body) = json(response).await;

    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"], "not_found");
    assert!(body["message"].as_str().unwrap().contains("見つからない"));
    assert!(!body.to_string().contains("tn_entry_tenant"));
    assert!(!body.to_string().contains("store_main"));
}

#[tokio::test]
async fn bootstrap_returns_display_context_but_never_server_context() {
    let response = test_app()
        .oneshot(
            Request::builder()
                .uri(format!("/v1/public/order-entry-points/{PUBLIC_TOKEN}"))
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    let (status, body) = json(response).await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["storeName"], "Field Cafe");
    assert_eq!(body["tableName"], "12番テーブル");
    assert_eq!(body["entryMode"], "qr");
    assert!(body.get("tenantId").is_none());
    assert!(body.get("storeId").is_none());
    assert!(body.get("publicToken").is_none());
}

#[tokio::test]
async fn public_routes_require_their_session_and_do_not_use_staff_bearer_fallback() {
    let response = test_app()
        .oneshot(
            Request::builder()
                .uri("/v1/public/order-sessions/current/menu")
                .header(header::AUTHORIZATION, "Bearer staff-token")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    let (status, body) = json(response).await;

    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "unauthorized");
}

#[tokio::test]
async fn state_changing_public_requests_reject_cross_origin_without_touching_field() {
    let response = test_app()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/public/order-sessions")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::ORIGIN, "https://evil.example")
                .header(header::HOST, "cafe.example")
                .body(Body::from(format!(r#"{{"publicToken":"{PUBLIC_TOKEN}"}}"#)))
                .expect("request"),
        )
        .await
        .expect("response");
    let (status, body) = json(response).await;

    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"], "forbidden");
}

#[tokio::test]
async fn order_body_cannot_supply_server_derived_context() {
    let response = test_app()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/public/order-sessions/current/orders")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::ORIGIN, "http://localhost:8080")
                .header("Idempotency-Key", "contract-key")
                .body(Body::from(
                    r#"{"customerName":"山田","tenantId":"evil-tenant","storeId":"evil-store","tableNumber":"999","channel":"staff","items":[{"productId":"pd_latte","quantity":1}]}"#,
                ))
                .expect("request"),
        )
        .await
        .expect("response");
    let (status, _) = json(response).await;

    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
}
