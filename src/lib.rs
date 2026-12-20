//! HTTP surface of the Field Cafe API.
//!
//! The app is a thin front for TACHYON Field. Anything two TACHYON apps would
//! otherwise each implement — the menu, carts, consumer orders, the customer
//! ledger — lives in Field and is reached through [`field::FieldClient`]. What
//! stays here is what only this cafe has: the shape of its screens, the dog run
//! reception, and the encodings Field has no field for yet.
//!
//! ドッグランの受付そのもの（愛犬と来場履歴）は Field に対応する概念がないため、
//! このアプリが MySQL へ保存する。ただし来場したお客さま本体は保存せず、
//! Field の顧客台帳を参照する。
//!
//! 認証を要求しないのは `/healthz`（と同じ中身の `/health`）と `/v1/public/*` だけである。後者は
//! スマートフォンからの事前受付（ADR-0004）で、URL のテナントが実在するかを
//! Field に確かめるだけで、Field の台帳にも自前の `receptions` にも書かない。

pub mod auth;
pub mod clock;
pub mod config;
pub mod counter;
pub mod credential_photo;
pub mod customers;
pub mod dashboard;
pub mod db;
pub mod field;
pub mod gateway;
pub mod limits;
pub mod member_number_reception;
pub mod menu;
pub mod menu_categories;
pub mod option_presets;
pub mod order_appearance;
pub mod order_board;
pub mod order_customers;
pub mod order_details;
pub mod orders;
pub mod postal_address;
pub mod pre_receptions;
pub mod pricing;
pub mod reception_definition;
pub mod reception_membership;
pub mod receptions;
pub mod recommendations;
pub mod records;
pub mod rules;
pub mod table_qr;

use std::time::Duration;

use axum::{
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
    Json, Router,
};
use serde::Serialize;
use tower_http::{
    cors::CorsLayer,
    trace::{DefaultOnResponse, TraceLayer},
};
use tracing::Level;

pub use gateway::AppState;

use crate::{
    gateway::{resolve_credentials, ApiError},
    limits::{Limits, LIMITS},
    pricing::Course,
    rules::Rule,
};

#[derive(Debug, Serialize)]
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
    pub field_consent_items: Vec<field::MembershipConsentItem>,
    #[serde(flatten)]
    pub definition: reception_definition::ReceptionDefinition,
    pub limits: Limits,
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
        .route(
            "/v1/order-appearance",
            get(order_appearance::get).put(order_appearance::put),
        )
        // Tachyon の配備は既定で `/health` を疎通確認に叩く（ADR-0002 追記）。中身は同じ。
        .route("/health", get(health))
        // Field consent definitions require the same staff credentials as registration.
        .route("/v1/reception-form", get(reception_form))
        .route(
            "/v1/reception-membership/plans",
            get(reception_membership::plans),
        )
        .route(
            "/v1/reception-membership/customers/{customer_id}",
            get(reception_membership::customer),
        )
        .route(
            "/v1/reception-membership/customers/{customer_id}/dog-matches",
            post(reception_membership::dog_matches),
        )
        .route(
            "/v1/reception-membership/customers/{customer_id}/credentials/{credential_id}/review",
            post(reception_membership::review_credential),
        )
        .route("/v1/postal-code-addresses", get(postal_address::search))
        .route(
            "/v1/receptions",
            post(receptions::create_reception).get(receptions::list_receptions),
        )
        .route(
            "/v1/receptions/validate",
            post(receptions::validate_before_review),
        )
        // 名簿を取り込む前の店が、紙の受付表と同じく会員ナンバーだけで受付する。
        .route(
            "/v1/receptions/member-number",
            post(member_number_reception::create),
        )
        .route(
            "/v1/receptions/field-direct",
            get(receptions::list_field_direct_receptions),
        )
        .route(
            "/v1/receptions/customer-names",
            post(customers::lookup_reception_names),
        )
        .route(
            "/v1/receptions/customer-lookup",
            post(customers::lookup_reception_customer),
        )
        // Field の顧客台帳に、このアプリが持つ愛犬と来場履歴を重ねて返す。
        .route("/v1/customers", get(customers::list_customers))
        .route("/v1/customers/{customer_id}", get(customers::get_customer))
        // 店舗を選ぶ前に呼ぶ唯一のスタッフ経路。bearer だけで足りる。
        .route("/v1/session", get(auth::session))
        .route("/v1/dashboard", get(dashboard::dashboard))
        // ── 事前受付（ADR-0004）───────────────────────────────────────
        // 匿名。URL の店舗が実在するかを Field に聞き、内容と受付コードを預かる。
        .route(
            "/v1/public/reception/{tenant_id}",
            get(pre_receptions::public_reception),
        )
        .route(
            "/v1/public/reception/{tenant_id}/pre-receptions",
            post(pre_receptions::create_pre_reception),
        )
        // サインイン済み。受付コードを入力した店頭端末が、ここで受付にする。
        .route(
            "/v1/pre-receptions",
            get(pre_receptions::list_pre_receptions).post(pre_receptions::stage_staff_reception),
        )
        .route(
            "/v1/pre-receptions/{code}",
            get(pre_receptions::get_pre_reception),
        )
        .route(
            "/v1/pre-receptions/{code}/result",
            get(pre_receptions::get_pre_reception_result),
        )
        .route(
            "/v1/pre-receptions/{code}/confirm",
            post(pre_receptions::confirm_pre_reception),
        )
        .route(
            "/v1/pre-receptions/{code}/recover",
            post(pre_receptions::recover_pre_reception),
        )
        .route(
            "/v1/reception-credentials/extract",
            post(credential_photo::extract)
                .layer(DefaultBodyLimit::max(menu::MENU_PHOTO_MAX_BYTES)),
        )
        // What a guest sees on their phone, and what a staff member taps.
        .route("/v1/menu", get(menu::get_menu))
        // Sizes and toppings behind one item, read when it is tapped.
        .route(
            "/v1/menu/selections/{product_id}",
            get(menu::get_product_selections),
        )
        // The manager's view of the same menu, plus its ERP master edits.
        .route("/v1/menu/recommendations", post(recommendations::recommend))
        .route(
            "/v1/menu/categories",
            get(menu_categories::list_categories).put(menu_categories::put_categories),
        )
        // 何品にも同じ選択肢を当てる「選択肢セット」。置き場は Field。
        .route(
            "/v1/menu/option-presets",
            get(option_presets::list_option_presets).post(option_presets::create_option_preset),
        )
        .route(
            "/v1/menu/option-presets/{preset_id}",
            patch(option_presets::update_option_preset)
                .delete(option_presets::delete_option_preset),
        )
        .route("/v1/menu/items", get(menu::list_menu_items))
        .route("/v1/menu/items", post(menu::create_menu_item))
        .route(
            "/v1/menu/extract",
            post(menu::extract_menu_items).layer(DefaultBodyLimit::max(menu::MENU_PHOTO_MAX_BYTES)),
        )
        .route(
            "/v1/menu/products/{product_id}/availability",
            get(menu::get_product_availability).put(menu::put_product_availability),
        )
        .route(
            "/v1/menu/items/{item_id}/images/upload-url",
            post(menu::create_image_upload_url),
        )
        .route(
            "/v1/menu/items/{item_id}/images/confirm",
            post(menu::confirm_image_upload),
        )
        .route("/v1/menu/items/{item_id}", patch(menu::update_menu_item))
        .route("/v1/menu/items/{item_id}", delete(menu::delete_menu_item))
        .route(
            "/v1/menu/items/{item_id}/selections",
            get(menu::get_menu_item_selections),
        )
        .route(
            "/v1/menu/items/{item_id}/variants",
            get(menu::get_menu_item_variants),
        )
        .route("/v1/order-stores", get(table_qr::list_physical_stores))
        .route(
            "/v1/order-stores/{store_id}/ordering-settings",
            get(table_qr::get_ordering_settings).put(table_qr::put_ordering_settings),
        )
        .route("/v1/table-qrs", get(table_qr::list).post(table_qr::create))
        .route("/v1/table-qrs/resolve", post(table_qr::resolve))
        .route(
            "/v1/table-qrs/{id}/sync-context",
            post(table_qr::sync_context),
        )
        .route(
            "/v1/table-qrs/{id}/maintenance",
            post(table_qr::maintenance),
        )
        .route("/v1/counter/orders", get(counter::orders))
        .route(
            "/v1/menu/discounts",
            get(counter::discounts).put(counter::save_discount),
        )
        .route("/v1/counter/day", get(counter::day))
        .route("/v1/counter/close", post(counter::close))
        .route("/v1/orders/{order_id}/counter", get(counter::inspect))
        .route("/v1/orders/{order_id}/amend", post(counter::amend))
        .route("/v1/orders/{order_id}/counter-payment", post(counter::pay))
        // 押し間違えた会計を取り消して、未会計に戻す。
        .route(
            "/v1/orders/{order_id}/counter-payment-void",
            post(counter::void_payment),
        )
        .route(
            "/v1/orders/{order_id}/counter-refund",
            post(counter::refund),
        )
        // 未会計の注文全体を値引きする（円か %）。
        .route(
            "/v1/orders/{order_id}/counter-discount",
            post(counter::discount),
        )
        .route(
            "/v1/order-board",
            get(order_board::get_settings).put(order_board::put_settings),
        )
        .route(
            "/v1/orders/{order_id}/board-advance",
            post(order_board::advance),
        )
        // 押し間違えた段階を戻す。
        .route("/v1/orders/{order_id}/board-back", post(order_board::back))
        .route(
            "/v1/orders/{order_id}/board-served",
            post(order_board::serve),
        )
        // 確定したあとの注文に、テーブル番号・来店・客層を入れ直す。
        .route(
            "/v1/orders/{order_id}/details",
            get(order_details::get).put(order_details::put),
        )
        .route("/v1/orders", get(orders::list_orders))
        .route("/v1/orders", post(orders::place_order))
        .route("/v1/orders/{order_id}", get(orders::get_order))
        .route(
            "/v1/orders/{order_id}/customer",
            get(order_customers::get_assignment).put(order_customers::assign),
        )
        .route(
            "/v1/orders/{order_id}/customer-history",
            get(order_customers::history),
        )
        .route(
            "/v1/orders/{order_id}/{transition}",
            post(orders::advance_order),
        )
        .layer(
            CorsLayer::new()
                .allow_origin(allowed_origins)
                .allow_credentials(true)
                .allow_methods([
                    Method::GET,
                    Method::POST,
                    Method::PUT,
                    Method::PATCH,
                    Method::DELETE,
                    Method::OPTIONS,
                ])
                .allow_headers([
                    header::AUTHORIZATION,
                    header::CONTENT_TYPE,
                    header::ORIGIN,
                    header::COOKIE,
                    HeaderName::from_static("idempotency-key"),
                    // どの店舗として操作するかは要求ごとのヘッダで来る
                    // （ADR-0003）。ここに無いと、ブラウザは preflight の
                    // 時点で全ての業務経路を落とす——サインインと店舗一覧
                    // だけがこのヘッダを付けないので、画面は「サインインは
                    // できるのに何も読めない・保存できない」ように見える。
                    HeaderName::from_static("x-operator-id"),
                ]),
        )
        // A reception carries a handful of dogs and a name. Nothing this API
        // accepts is large, and a malformed body should not be read to the end.
        .layer(DefaultBodyLimit::max(64 * 1024))
        .layer(
            TraceLayer::new_for_http()
                .make_span_with(|request: &Request<_>| {
                    tracing::info_span!(
                        "http_request",
                        method = %request.method(),
                        path = request.uri().path(),
                    )
                })
                .on_response(DefaultOnResponse::new().level(Level::INFO)),
        )
        .with_state(state)
}

/// 死活確認が接続待ちで長引かないようにする上限。接続を待ち続けるより、
/// 「受付できます」を早く取り下げる方を優先する。
const HEALTH_TIMEOUT: Duration = Duration::from_secs(3);

/// 受付を実際に登録できるかどうかを返す。受付は愛犬と来場履歴の保存を伴うため、
/// データベースへ到達できない間は端末に「受付できます」と表示させない。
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

/// Cafe course guidance and current Field consent definitions for the acting store.
/// Field failures are propagated rather than rendering an incomplete consent form.
async fn reception_form(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<ReceptionFormResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let field_consent_items = state
        .field
        .membership_consent_items(credentials.as_field())
        .await?;

    let definition = reception_definition::load(&state.field, credentials.as_field()).await?;
    definition
        .check_supported()
        .map_err(ApiError::invalid_reception)?;
    Ok(Json(ReceptionFormResponse {
        courses: pricing::courses_at(state.config.now()),
        // Field に確認事項がある店舗では、同じ内容を二度聞かないよう固定の確認事項を出さない。
        rules: if field_consent_items.is_empty() {
            &rules::RULES
        } else {
            &[]
        },
        field_consent_items,
        definition,
        limits: LIMITS,
    }))
}
