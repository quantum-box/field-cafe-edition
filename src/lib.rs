//! Field Cafe Edition の業務 API。
//!
//! - セルフ受付（`/v1/receptions`）
//! - 顧客管理（`/v1/customers`）
//! - 画面が読み込むコース・確認事項の定義（`/v1/reception-form`）

pub mod clock;
pub mod customers;
pub mod dashboard;
pub mod db;
pub mod error;
pub mod limits;
pub mod pricing;
pub mod receptions;
pub mod records;
pub mod rules;

use std::time::Duration;

use axum::{
    extract::State,
    http::{header, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Serialize;
use tower_http::{
    cors::CorsLayer,
    trace::{DefaultMakeSpan, DefaultOnResponse, TraceLayer},
};
use tracing::Level;

use crate::{
    db::Db,
    limits::{Limits, LIMITS},
    pricing::Course,
    rules::Rule,
};

#[derive(Clone)]
pub struct AppState {
    pub pool: Db,
}

impl AppState {
    pub fn new(pool: Db) -> Self {
        Self { pool }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub status: &'static str,
    pub service: &'static str,
    pub database: &'static str,
}

/// 画面が描画に使うコースと確認事項。金額も文言もサーバ側の定義が唯一の出所。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceptionFormResponse {
    pub courses: &'static [Course],
    pub rules: &'static [Rule],
    pub limits: Limits,
}

pub fn app(state: AppState) -> Router {
    let allowed_origins = [
        HeaderValue::from_static("http://127.0.0.1:5173"),
        HeaderValue::from_static("http://localhost:5173"),
        HeaderValue::from_static("http://tauri.localhost"),
        HeaderValue::from_static("tauri://localhost"),
    ];

    Router::new()
        .route("/healthz", get(health))
        .route("/v1/reception-form", get(reception_form))
        .route(
            "/v1/receptions",
            post(receptions::create_reception).get(receptions::list_receptions),
        )
        .route("/v1/customers", get(customers::list_customers))
        .route("/v1/customers/{customer_id}", get(customers::get_customer))
        .route("/v1/dashboard", get(dashboard::dashboard))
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
        .with_state(state)
}

/// 死活確認が接続待ちで長引かないようにする上限。接続を待ち続けるより、
/// 「受付できます」を早く取り下げる方を優先する。
const HEALTH_TIMEOUT: Duration = Duration::from_secs(3);

/// 受付を実際に登録できるかどうかを返す。データベースへ到達できない間は
/// 端末に「受付できます」と表示させない。
async fn health(State(state): State<AppState>) -> Response {
    let probe = tokio::time::timeout(HEALTH_TIMEOUT, sqlx::query("SELECT 1").execute(&state.pool));

    match probe.await {
        Ok(Ok(_)) => (
            StatusCode::OK,
            Json(HealthResponse {
                status: "ok",
                service: "field-cafe-api",
                database: "ok",
            }),
        )
            .into_response(),
        result => {
            match result {
                Ok(Err(error)) => {
                    tracing::error!(%error, "health check could not reach the database")
                }
                _ => tracing::error!(
                    timeout_secs = HEALTH_TIMEOUT.as_secs(),
                    "health check timed out waiting for the database"
                ),
            }
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(HealthResponse {
                    status: "degraded",
                    service: "field-cafe-api",
                    database: "unreachable",
                }),
            )
                .into_response()
        }
    }
}

async fn reception_form() -> Json<ReceptionFormResponse> {
    Json(ReceptionFormResponse {
        courses: &pricing::COURSES,
        rules: &rules::RULES,
        limits: LIMITS,
    })
}
