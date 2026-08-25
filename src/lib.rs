//! HTTP surface of the Field Cafe API.
//!
//! The app is a thin front for TACHYON Field. Anything two TACHYON apps would
//! otherwise each implement — the menu, carts, consumer orders, the customer
//! ledger — lives in Field and is reached through [`field::FieldClient`]. What
//! stays here is what only this cafe has: the shape of its screens, the dog run
//! reception, and the encodings Field has no field for yet.

pub mod config;
pub mod field;
pub mod gateway;
pub mod menu;
pub mod orders;
pub mod reception;

use axum::{
    http::{header, HeaderValue, Method},
    routing::{delete, get, patch, post},
    Json, Router,
};
use serde::Serialize;
use tower_http::{
    cors::CorsLayer,
    trace::{DefaultMakeSpan, DefaultOnResponse, TraceLayer},
};
use tracing::Level;

pub use gateway::AppState;

#[derive(Debug, Serialize)]
pub struct HealthResponse {
    pub status: &'static str,
    pub service: &'static str,
}

pub fn app(state: AppState) -> Router {
    let allowed_origins = state
        .config
        .allowed_origins()
        .unwrap_or_else(|_| Vec::new());

    router_with_origins(state, allowed_origins)
}

/// Split out so startup can fail loudly on an unusable origin list while
/// [`app`] stays convenient for tests.
pub fn router_with_origins(state: AppState, allowed_origins: Vec<HeaderValue>) -> Router {
    Router::new()
        .route("/healthz", get(health))
        .route("/v1/receptions", post(reception::create_reception))
        // What a guest sees on their phone, and what a staff member taps.
        .route("/v1/menu", get(menu::get_menu))
        // The manager's view of the same menu, plus its ERP master edits.
        .route("/v1/menu/items", get(menu::list_menu_items))
        .route("/v1/menu/items", post(menu::create_menu_item))
        .route("/v1/menu/items/{item_id}", patch(menu::update_menu_item))
        .route("/v1/menu/items/{item_id}", delete(menu::delete_menu_item))
        .route("/v1/orders", get(orders::list_orders))
        .route("/v1/orders", post(orders::place_order))
        .route("/v1/orders/{order_id}", get(orders::get_order))
        .route(
            "/v1/orders/{order_id}/{transition}",
            post(orders::advance_order),
        )
        .layer(
            CorsLayer::new()
                .allow_origin(allowed_origins)
                .allow_methods([
                    Method::GET,
                    Method::POST,
                    Method::PATCH,
                    Method::DELETE,
                    Method::OPTIONS,
                ])
                .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]),
        )
        .layer(
            TraceLayer::new_for_http()
                .make_span_with(DefaultMakeSpan::new().include_headers(false))
                .on_response(DefaultOnResponse::new().level(Level::INFO)),
        )
        .with_state(state)
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        service: "field-cafe-api",
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{config::RuntimeConfig, field::FieldClient};
    use axum::{
        body::Body,
        http::{header, Request, StatusCode},
    };
    use http_body_util::BodyExt;
    use serde_json::json;
    use tower::ServiceExt;

    /// Points at a port nothing listens on: these cases never reach Field.
    fn test_state() -> AppState {
        AppState::new(
            RuntimeConfig::default(),
            FieldClient::new("http://127.0.0.1:1".to_owned()).expect("client should build"),
        )
    }

    #[tokio::test]
    async fn health_reports_the_service_status() {
        let response = app(test_state())
            .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::OK);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["status"], "ok");
        assert_eq!(json["service"], "field-cafe-api");
    }

    #[tokio::test]
    async fn accepts_one_dog_at_the_single_dog_price() {
        let response = app(test_state())
            .oneshot(
                Request::post("/v1/receptions")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(valid_request(1).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::CREATED);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(json["receptionId"].as_u64().unwrap() > 0);
        assert_eq!(json["status"], "accepted");
        assert_eq!(json["dogCount"], 1);
        assert_eq!(json["totalAmount"], 1_600);
    }

    #[tokio::test]
    async fn accepts_two_dogs_at_the_bundle_price() {
        let response = app(test_state())
            .oneshot(
                Request::post("/v1/receptions")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(valid_request(2).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::CREATED);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["dogCount"], 2);
        assert_eq!(json["totalAmount"], 2_600);
    }

    #[tokio::test]
    async fn rejects_invalid_reception_with_a_json_error() {
        for (dogs, expected_message) in [
            (0, "dogs must contain 1 or 2 entries"),
            (3, "dogs must contain 1 or 2 entries"),
        ] {
            let response = app(test_state())
                .oneshot(
                    Request::post("/v1/receptions")
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Body::from(valid_request(dogs).to_string()))
                        .unwrap(),
                )
                .await
                .unwrap();

            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            let body = response.into_body().collect().await.unwrap().to_bytes();
            let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(json["error"], "invalid_reception");
            assert!(json["message"].as_str().unwrap().contains(expected_message));
        }
    }

    #[tokio::test]
    async fn rejects_an_empty_owner_name() {
        let mut request = valid_request(1);
        request["owner"]["name"] = json!("   ");

        let response = app(test_state())
            .oneshot(
                Request::post("/v1/receptions")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(request.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["error"], "invalid_reception");
        assert!(json["message"].as_str().unwrap().contains("owner.name"));
    }

    #[tokio::test]
    async fn rejects_an_empty_owner_phone() {
        let mut request = valid_request(1);
        request["owner"]["phone"] = json!("  ");

        let response = app(test_state())
            .oneshot(
                Request::post("/v1/receptions")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(request.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["error"], "invalid_reception");
        assert!(json["message"].as_str().unwrap().contains("owner.phone"));
    }

    #[tokio::test]
    async fn rejects_fewer_than_four_confirmed_rules() {
        let mut request = valid_request(1);
        request["confirmedRules"] = json!(["rule-1", "rule-2", "rule-3"]);

        let response = app(test_state())
            .oneshot(
                Request::post("/v1/receptions")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(request.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["error"], "invalid_reception");
        assert!(json["message"].as_str().unwrap().contains("confirmedRules"));
    }

    #[tokio::test]
    async fn cors_allows_post_json_requests() {
        let response = app(test_state())
            .oneshot(
                Request::builder()
                    .method("OPTIONS")
                    .uri("/v1/receptions")
                    .header(header::ORIGIN, "http://127.0.0.1:5173")
                    .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                    .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "content-type")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .unwrap(),
            "http://127.0.0.1:5173"
        );
        assert!(response
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_METHODS)
            .unwrap()
            .to_str()
            .unwrap()
            .contains("POST"));
        assert!(response
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
            .unwrap()
            .to_str()
            .unwrap()
            .contains("content-type"));
    }

    fn valid_request(dog_count: usize) -> serde_json::Value {
        let dogs = (0..dog_count)
            .map(|index| {
                json!({
                    "name": format!("Dog {index}"),
                    "breed": "Shiba Inu",
                    "ageYears": 3,
                    "sex": "female"
                })
            })
            .collect::<Vec<_>>();

        json!({
            "owner": {
                "name": "山田 花子",
                "nameKana": "ヤマダ ハナコ",
                "phone": "090-1234-5678",
                "email": "hanako@example.com",
                "address": "東京都"
            },
            "dogs": dogs,
            "confirmedRules": ["rule-1", "rule-2", "rule-3", "rule-4"]
        })
    }

    #[tokio::test]
    async fn menu_reads_need_a_configured_tenant_before_anything_else() {
        // Without FIELD_CAFE_OPERATOR_ID there is no tenant to ask, and the
        // answer must say so rather than time out against Field.
        let response = app(test_state())
            .oneshot(Request::get("/v1/menu").body(Body::empty()).unwrap())
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["error"], "field_not_configured");
    }

    #[tokio::test]
    async fn an_empty_order_is_rejected_without_calling_field() {
        let state = AppState::new(
            RuntimeConfig {
                operator_id: Some("tn_test".to_owned()),
                store_token: Some("store-token".to_owned()),
                ..RuntimeConfig::default()
            },
            FieldClient::new("http://127.0.0.1:1".to_owned()).expect("client should build"),
        );

        let response = app(state)
            .oneshot(
                Request::post("/v1/orders")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({
                            "sessionId": "session-1",
                            "channel": "self",
                            "items": []
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["error"], "invalid_request");
    }

    #[tokio::test]
    async fn an_unknown_order_transition_never_reaches_field() {
        let state = AppState::new(
            RuntimeConfig {
                operator_id: Some("tn_test".to_owned()),
                store_token: Some("store-token".to_owned()),
                ..RuntimeConfig::default()
            },
            FieldClient::new("http://127.0.0.1:1".to_owned()).expect("client should build"),
        );

        let response = app(state)
            .oneshot(
                Request::post("/v1/orders/co_1/serve")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
}
