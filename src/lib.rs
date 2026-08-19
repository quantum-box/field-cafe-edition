use std::sync::atomic::{AtomicU64, Ordering};

use axum::{
    extract::{rejection::JsonRejection, Json},
    http::{header, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Router,
};
use serde::{Deserialize, Serialize};
use tower_http::{
    cors::CorsLayer,
    trace::{DefaultMakeSpan, DefaultOnResponse, TraceLayer},
};
use tracing::Level;

#[derive(Debug, Serialize)]
pub struct HealthResponse {
    pub status: &'static str,
    pub service: &'static str,
}

const ONE_DOG_AMOUNT: u32 = 1_600;
const TWO_DOG_AMOUNT: u32 = 2_600;
const REQUIRED_RULE_COUNT: usize = 4;

/// Reception records are intentionally process-local for this first vertical
/// slice. There is no database or file persistence behind this counter.
static NEXT_RECEPTION_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceptionRequest {
    pub owner: Owner,
    pub dogs: Vec<Dog>,
    pub confirmed_rules: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Owner {
    pub name: String,
    pub name_kana: String,
    pub phone: String,
    pub email: Option<String>,
    pub address: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Dog {
    pub name: String,
    pub breed: String,
    pub age_years: u8,
    pub sex: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceptionResponse {
    pub reception_id: u64,
    pub status: &'static str,
    pub dog_count: usize,
    pub total_amount: u32,
}

#[derive(Debug, Serialize)]
struct ErrorResponse {
    error: &'static str,
    message: String,
}

pub fn app() -> Router {
    let allowed_origins = [
        HeaderValue::from_static("http://127.0.0.1:5173"),
        HeaderValue::from_static("http://localhost:5173"),
        HeaderValue::from_static("http://tauri.localhost"),
        HeaderValue::from_static("tauri://localhost"),
    ];

    Router::new()
        .route("/healthz", get(health))
        .route("/v1/receptions", post(create_reception))
        .layer(
            CorsLayer::new()
                .allow_origin(allowed_origins)
                .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
                .allow_headers([header::CONTENT_TYPE]),
        )
        .layer(
            TraceLayer::new_for_http()
                .make_span_with(DefaultMakeSpan::new().include_headers(false))
                .on_response(DefaultOnResponse::new().level(Level::INFO)),
        )
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        service: "field-cafe-api",
    })
}

async fn create_reception(payload: Result<Json<ReceptionRequest>, JsonRejection>) -> Response {
    let request = match payload {
        Ok(Json(request)) => request,
        Err(rejection) => {
            return invalid_reception(format!("invalid JSON request: {rejection}"));
        }
    };

    if let Err(message) = validate_reception(&request) {
        return invalid_reception(message);
    }

    let dog_count = request.dogs.len();
    let total_amount = match dog_count {
        1 => ONE_DOG_AMOUNT,
        2 => TWO_DOG_AMOUNT,
        _ => unreachable!("validate_reception accepts only one or two dogs"),
    };
    let reception_id = NEXT_RECEPTION_ID.fetch_add(1, Ordering::Relaxed);

    (
        StatusCode::CREATED,
        Json(ReceptionResponse {
            reception_id,
            status: "accepted",
            dog_count,
            total_amount,
        }),
    )
        .into_response()
}

fn validate_reception(request: &ReceptionRequest) -> Result<(), String> {
    match request.dogs.len() {
        1 | 2 => {}
        count => {
            return Err(format!(
                "dogs must contain 1 or 2 entries (received {count})"
            ))
        }
    }

    if request.owner.name.trim().is_empty() {
        return Err("owner.name must not be empty".to_owned());
    }
    if request.owner.phone.trim().is_empty() {
        return Err("owner.phone must not be empty".to_owned());
    }
    if request.confirmed_rules.len() < REQUIRED_RULE_COUNT {
        return Err(format!(
            "confirmedRules must contain at least {REQUIRED_RULE_COUNT} entries"
        ));
    }

    Ok(())
}

fn invalid_reception(message: impl Into<String>) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(ErrorResponse {
            error: "invalid_reception",
            message: message.into(),
        }),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Body,
        http::{header, Request, StatusCode},
    };
    use http_body_util::BodyExt;
    use serde_json::json;
    use tower::ServiceExt;

    #[tokio::test]
    async fn health_reports_the_service_status() {
        let response = app()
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
        let response = app()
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
        let response = app()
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
            let response = app()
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

        let response = app()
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

        let response = app()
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

        let response = app()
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
        let response = app()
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
}
