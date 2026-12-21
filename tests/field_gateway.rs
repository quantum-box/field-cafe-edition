//! End-to-end checks against a stand-in for TACHYON Field.
//!
//! The wire shapes here are copied from `tachyon-field.openapi.yaml` (StoreKit
//! and Order Products). Field itself needs a tenant, a bearer and a database,
//! so these cases pin the two things this app can get wrong on its own: the
//! request it sends upstream, and what it makes of the answer.

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, Mutex},
};

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use field_cafe_edition::{
    app, auth::TachyonAuth, config::RuntimeConfig, db, field::FieldClient, AppState,
};
use serde_json::{json, Value};
use tokio::{net::TcpListener, sync::mpsc};

const OPERATOR_ID: &str = "tn_01hjjn348rn3t49zz6hvmfq67p";

/// One upstream call as the stub saw it.
#[derive(Debug, Clone)]
struct SeenRequest {
    path: String,
    authorization: Option<String>,
    operator_id: Option<String>,
    body: Value,
}

#[derive(Clone)]
struct StubState {
    seen: mpsc::UnboundedSender<SeenRequest>,
    orders: Arc<Mutex<HashMap<String, String>>>,
}

async fn start_field_stub() -> (SocketAddr, mpsc::UnboundedReceiver<SeenRequest>) {
    let (seen, received) = mpsc::unbounded_channel();
    let router = Router::new()
        .route("/v1/erp/membership/plans", get(stub_membership_plans))
        .route(
            "/v1/erp/membership/credentials/{id}",
            axum::routing::put(stub_review_registration),
        )
        .route(
            "/v1/erp/membership/customers/{customer_id}",
            get(stub_membership_customer),
        )
        .route("/v1/storekit/products", get(stub_products))
        .route(
            "/v1/public/storefront/{tenant_id}/products",
            get(stub_public_products),
        )
        .route(
            "/v1/storekit/products/{product_id}/selections",
            get(stub_selections),
        )
        .route("/v1/storekit/categories", get(stub_categories))
        .route(
            "/v1/order/product-categories/{slug}",
            axum::routing::put(stub_put_category),
        )
        .route("/v1/storekit/carts", post(stub_create_cart))
        .route("/v1/storekit/carts/{cart_id}/items", post(stub_add_item))
        .route("/v1/storekit/carts/{cart_id}/clear", post(stub_clear_cart))
        .route("/v1/storekit/checkout_sessions", post(stub_checkout))
        .route("/v1/storekit/orders", get(stub_orders))
        .route("/v1/storekit/orders/{id}/board-served", post(stub_serve))
        .route("/v1/storekit/orders/{id}/counter", get(stub_counter_get))
        .route("/v1/storekit/orders/{id}/amend", post(stub_counter_post))
        .route(
            "/v1/storekit/orders/{id}/counter-payment",
            post(stub_counter_post),
        )
        .route(
            "/v1/storekit/orders/{id}/counter-refund",
            post(stub_counter_post),
        )
        .route(
            "/v1/storekit/orders/{id}/counter-discount",
            post(stub_counter_post),
        )
        .route(
            "/v1/storekit/counter-discounts",
            get(stub_counter_get).put(stub_counter_post),
        )
        .route("/v1/storekit/counter-day", get(stub_counter_get))
        .route("/v1/storekit/counter-day/close", post(stub_counter_post))
        .route("/v1/storekit/orders/{order_id}", get(stub_order))
        .route(
            "/v1/storekit/checkout_sessions/{order_id}/{action}",
            post(stub_advance),
        )
        .route(
            "/v1/storekit/orders/{order_id}/{action}",
            post(stub_advance),
        )
        .route(
            "/v1/field/order-entry-points/stores",
            get(stub_physical_stores),
        )
        .route(
            "/v1/field/order-entry-points/stores/{store_id}/ordering-settings",
            get(stub_ordering_settings_get).put(stub_ordering_settings_put),
        )
        .route(
            "/v1/field/order-entry-points/products/{product_id}/availability",
            get(stub_availability_get).put(stub_availability_put),
        )
        .route(
            "/v1/field/order-entry-points",
            get(stub_table_qrs).post(stub_create_table_qr),
        )
        .route(
            "/v1/order/products",
            get(stub_menu_items).post(stub_create_menu_item),
        )
        .route("/v1/order/products/{product_id}", get(stub_menu_item))
        .route(
            "/v1/order/products/{product_id}/images/{action}",
            post(stub_product_image),
        )
        .route("/v1/field/ocr/product/draft", post(stub_menu_ocr))
        .route(
            "/v1/order/products/{product_id}/option-groups",
            get(stub_option_groups),
        )
        .with_state(StubState {
            seen,
            orders: Arc::default(),
        });

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("the stub should bind an ephemeral port");
    let address = listener.local_addr().expect("the port should be readable");
    tokio::spawn(async move {
        axum::serve(listener, router).await.expect("stub served");
    });

    (address, received)
}

async fn stub_menu_ocr(
    State(state): State<StubState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Json<Value> {
    let text = String::from_utf8_lossy(&body).into_owned();
    record(
        &state,
        &headers,
        "/v1/field/ocr/product/draft",
        json!({
            "content_type": headers.get("content-type").and_then(|v| v.to_str().ok()),
            "has_photo": text.contains("PHOTO-BYTES") && text.contains("name=\"file\""),
            "has_items_schema": text.contains("name=\"schema\"") && text.contains("\"itemFields\""),
        }),
    );
    Json(json!({
        "fields": { "items": [
            { "name": "カフェラテ", "price": "550", "category": "ドリンク", "description": null },
            { "name": null, "price": "100", "category": null, "description": null }
        ]},
        "warnings": [],
        "manualApprovalRequired": true
    }))
}

fn record(state: &StubState, headers: &HeaderMap, path: &str, body: Value) {
    let _ = state.seen.send(SeenRequest {
        path: path.to_owned(),
        authorization: headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned),
        operator_id: headers
            .get("x-operator-id")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned),
        body,
    });
}

async fn stub_physical_stores(State(state): State<StubState>, headers: HeaderMap) -> Json<Value> {
    record(
        &state,
        &headers,
        "/v1/field/order-entry-points/stores",
        Value::Null,
    );
    Json(json!([{"id": "bst_test", "name": "本店", "private_note": "must-not-leak"}]))
}

async fn stub_ordering_settings_get(
    State(state): State<StubState>,
    headers: HeaderMap,
) -> Json<Value> {
    record(
        &state,
        &headers,
        "/v1/field/order-entry-points/stores/bst_test/ordering-settings",
        Value::Null,
    );
    Json(json!({"paused": true, "timezone": "Asia/Tokyo", "intervals": [], "revision": 2}))
}

async fn stub_availability_get(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    record(
        &state,
        &headers,
        &format!("/v1/field/order-entry-points/products/{id}/availability"),
        Value::Null,
    );
    Json(json!({"sold_out": false}))
}

async fn stub_availability_put(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    record(
        &state,
        &headers,
        &format!("/v1/field/order-entry-points/products/{id}/availability"),
        body.clone(),
    );
    Json(body)
}

async fn stub_ordering_settings_put(
    State(state): State<StubState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    record(
        &state,
        &headers,
        "/v1/field/order-entry-points/stores/bst_test/ordering-settings",
        body,
    );
    Json(json!({"paused": true, "timezone": "Asia/Tokyo", "intervals": [], "revision": 3}))
}

async fn stub_table_qrs(State(state): State<StubState>, headers: HeaderMap) -> Json<Value> {
    record(
        &state,
        &headers,
        "/v1/field/order-entry-points",
        Value::Null,
    );
    Json(json!([
        {"id":"poe_test", "store_name":"本店", "table_name":"窓際", "table_number":"5", "mode":"qr", "enabled":true, "public_token":"must-not-leak"},
        {"id":"poe_kiosk", "store_name":"本店", "table_name":null, "table_number":null, "mode":"kiosk", "enabled":true}
    ]))
}
async fn stub_create_table_qr(
    State(state): State<StubState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    record(&state, &headers, "/v1/field/order-entry-points", body);
    (
        StatusCode::CREATED,
        Json(
            json!({"id":"poe_new", "store_id":"bst_test", "store_name":"本店", "table_name":"窓際", "table_number":"5", "mode":"qr", "enabled":true, "public_token":"one-time-token"}),
        ),
    )
}

async fn stub_products(State(state): State<StubState>, headers: HeaderMap) -> Json<Value> {
    record(&state, &headers, "/v1/storekit/products", Value::Null);
    Json(json!({
        "items": [{
            "id": "pd_latte",
            "name": "internal-latte",
            "publication_name": "カフェラテ",
            "description": "浅煎りのラテ",
            "kind": "STOCK",
            "list_price": 560,
            "billing_cycle": "ONE_TIME",
            "image_ids": [],
            "category_id": "cat_drink"
        }],
        "limit": 100,
        "offset": 0,
        "has_more": false
    }))
}

/// Field's public listing: the only one that says whether stock allows an order.
async fn stub_public_products() -> Json<Value> {
    Json(json!({
        "items": [{ "id": "pd_latte", "name": "internal-latte", "orderable": false }],
        "limit": 100,
        "offset": 0,
        "has_more": false
    }))
}

async fn stub_categories(State(state): State<StubState>, headers: HeaderMap) -> Json<Value> {
    record(&state, &headers, "/v1/storekit/categories", Value::Null);
    Json(json!([
        { "id": "cat_food", "name": "フード", "slug": "food", "sort_order": 2 },
        { "id": "cat_drink", "name": "ドリンク", "slug": "drink", "sort_order": 1 }
    ]))
}

async fn stub_put_category(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path(slug): Path<String>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    record(
        &state,
        &headers,
        &format!("/v1/order/product-categories/{slug}"),
        body.clone(),
    );
    (
        StatusCode::CREATED,
        Json(
            json!({ "id": "cat_new", "name": body["name"], "slug": slug, "sort_order": body["sortOrder"] }),
        ),
    )
}

async fn stub_create_cart(
    State(state): State<StubState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    record(&state, &headers, "/v1/storekit/carts", body);
    Json(cart_json())
}

async fn stub_add_item(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path(cart_id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    record(
        &state,
        &headers,
        &format!("/v1/storekit/carts/{cart_id}/items"),
        body,
    );
    Json(cart_json())
}

async fn stub_clear_cart(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path(cart_id): Path<String>,
) -> Json<Value> {
    record(
        &state,
        &headers,
        &format!("/v1/storekit/carts/{cart_id}/clear"),
        Value::Null,
    );
    Json(json!({"ok":true}))
}

async fn stub_checkout(
    State(state): State<StubState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let revision = body["counter_discount"]["revision"].as_u64();
    record(&state, &headers, "/v1/storekit/checkout_sessions", body);
    match revision {
        Some(2) => (
            StatusCode::CONFLICT,
            Json(json!({"message":"stale discount"})),
        ),
        Some(3) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({"message":"unknown result"})),
        ),
        _ => (StatusCode::OK, Json(order_json("placed"))),
    }
}

fn serving_parts() -> Value {
    json!({
        "oi_added": [
            {"id": "main", "name": "ボロネーゼ", "served": false},
            {"id": "oio_bread", "name": "パン", "served": true}
        ]
    })
}

async fn stub_serve(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path(order_id): Path<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    record(
        &state,
        &headers,
        &format!("/v1/storekit/orders/{order_id}/board-served"),
        body,
    );
    Json(json!({ "servedItemIds": ["oi_1"], "servingParts": serving_parts() }))
}

async fn stub_orders(
    State(state): State<StubState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Json<Value> {
    // The query string is what a delta poll is made of, so keep it.
    record(&state, &headers, "/v1/storekit/orders", json!(query));
    Json(json!({
        "items": [order_json("placed"), order_json("picked_up")],
        "limit": 50,
        "offset": 0,
        "has_more": false
    }))
}

async fn stub_option_groups(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path(product_id): Path<String>,
) -> Json<Value> {
    record(
        &state,
        &headers,
        &format!("/v1/order/products/{product_id}/option-groups"),
        Value::Null,
    );
    Json(
        json!([{"id":"opg_milk","name":"ミルク","selectionType":"single","minSelect":1,"maxSelect":1,"status":"ACTIVE","options":[{"id":"opo_oat","name":"オーツミルク","priceDelta":80,"currency":"JPY","status":"ACTIVE"}]}]),
    )
}

async fn stub_selections(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path(product_id): Path<String>,
) -> Json<Value> {
    record(
        &state,
        &headers,
        &format!("/v1/storekit/products/{product_id}/selections"),
        Value::Null,
    );
    Json(json!({
        "product_id": product_id,
        "variants": [
            { "id": "var_l", "code": "L", "name": "Lサイズ", "price_delta_nanodollar": 80_000_000i64 }
        ],
        "option_groups": [{
            "id": "grp_milk",
            "name": "ミルク",
            "selection_type": "single",
            "required": true,
            "min_select": 1,
            "max_select": 1,
            "sort_order": 0,
            "options": [
                { "id": "opt_cow", "name": "牛乳", "price_delta_nanodollar": 0, "sort_order": 0 },
                { "id": "opt_oat", "name": "オーツミルク", "price_delta_nanodollar": 80_000_000i64, "sort_order": 1 }
            ]
        }]
    }))
}

async fn stub_menu_item(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path(product_id): Path<String>,
) -> (StatusCode, Json<Value>) {
    record(
        &state,
        &headers,
        &format!("/v1/order/products/{product_id}"),
        Value::Null,
    );
    match product_id.as_str() {
        "prod_latte" => (
            StatusCode::OK,
            Json(menu_item_json(
                "prod_latte",
                "カフェラテ",
                "PUBLIC",
                Some("pd_latte"),
            )),
        ),
        "prod_tart" => (
            StatusCode::OK,
            Json(menu_item_json("prod_tart", "季節のタルト", "PRIVATE", None)),
        ),
        _ => (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": "Product not found" })),
        ),
    }
}

async fn stub_advance(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path((order_id, action)): Path<(String, String)>,
) -> (StatusCode, Json<Value>) {
    let resource = if action == "confirm" {
        "checkout_sessions"
    } else {
        "orders"
    };
    record(
        &state,
        &headers,
        &format!("/v1/storekit/{resource}/{order_id}/{action}"),
        Value::Null,
    );
    if order_id == "co_rejected" {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"message": "not permitted"})),
        );
    }
    let status = match action.as_str() {
        "confirm" => "confirmed",
        "prepare" => "preparing",
        "ready" => "ready",
        "pickup" => "picked_up",
        "cancel" => "cancelled",
        _ => panic!("unexpected action"),
    };
    state
        .orders
        .lock()
        .unwrap()
        .insert(order_id, status.to_owned());
    // Cancellation's real Field contract is an acknowledgement. Keep an
    // order-shaped response too, so both lifecycle response shapes are covered.
    let body = if action == "cancel" {
        json!({"ok": true})
    } else {
        order_json(status)
    };
    (StatusCode::OK, Json(body))
}

async fn stub_order(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path(order_id): Path<String>,
) -> (StatusCode, Json<Value>) {
    record(
        &state,
        &headers,
        &format!("/v1/storekit/orders/{order_id}"),
        Value::Null,
    );
    if order_id == "co_readback_failure" {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"message": "read unavailable"})),
        );
    }
    let orders = state.orders.lock().unwrap();
    let mut body = order_json(
        orders
            .get(&order_id)
            .expect("mutation happened before readback"),
    );
    body["id"] = json!(order_id);
    (StatusCode::OK, Json(body))
}

async fn stub_menu_items(State(state): State<StubState>, headers: HeaderMap) -> Json<Value> {
    record(&state, &headers, "/v1/order/products", Value::Null);
    Json(json!({
        "items": [
            menu_item_json("prod_latte", "カフェラテ", "PUBLIC", Some("pd_latte")),
            menu_item_json("prod_tart", "季節のタルト", "PRIVATE", None),
            // Published before Field projected the master: no link yet.
            menu_item_json("prod_soup", "本日のスープ", "PUBLIC", None)
        ],
        "totalCount": 2,
        "limit": 100,
        "offset": 0,
        "hasNextPage": false
    }))
}

async fn stub_create_menu_item(
    State(state): State<StubState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    record(&state, &headers, "/v1/order/products", body);
    (
        StatusCode::CREATED,
        Json(menu_item_json(
            "prod_new",
            "本日のコーヒー",
            "PUBLIC",
            Some("pd_new"),
        )),
    )
}

fn cart_json() -> Value {
    json!({
        "id": "cart_1",
        "tenant_id": OPERATOR_ID,
        "status": "active",
        "items": [],
        "created_at": "2026-08-25T01:00:00Z",
        "updated_at": "2026-08-25T01:00:00Z"
    })
}

fn order_json(status: &str) -> Value {
    json!({
        "id": format!("co_{status}"),
        "order_number": format!("SK-reference-{status}"),
        "tenant_id": OPERATOR_ID,
        "status": status,
        "payment_status": "unpaid",
        "sales_channel": "physical_store",
        "sales_channel_detail": "self/table:12",
        "customer_name": "山田",
        "subtotal_nanodollar": 560_000_000i64,
        "discount_nanodollar": 0,
        "shipping_fee_nanodollar": 0,
        "total_nanodollar": 560_000_000i64,
        "created_at": "2026-08-25T01:00:00Z",
        "updated_at": "2026-08-25T01:00:00Z",
        "items": [{
            "id": "oi_1",
            "product_id": "pd_latte",
            "product_name": "カフェラテ",
            "quantity": 1,
            "unit_price_nanodollar": 560_000_000i64,
            "subtotal_nanodollar": 560_000_000i64
        }]
    })
}

fn menu_item_json(
    id: &str,
    name: &str,
    publication_status: &str,
    storefront_product_id: Option<&str>,
) -> Value {
    json!({
        "id": id,
        "tenantId": OPERATOR_ID,
        "name": name,
        "status": "ACTIVE",
        "kind": "STOCK",
        "billingCycle": "ONE_TIME",
        "listPrice": 560,
        "category": "ドリンク",
        "tags": [],
        "publicationStatus": publication_status,
        // Written back by Field once the row is projected (tachyonfield#1143).
        "storefrontProductId": storefront_product_id,
        "imageFileIds": [],
        "imageStorageKeys": [],
        "createdAt": "2026-08-01T00:00:00Z",
        "updatedAt": "2026-08-01T00:00:00Z"
    })
}

/// TACHYON プラットフォームの代役。`OPERATOR_ID` を名乗ることだけを許す。
async fn start_auth_stub() -> SocketAddr {
    let router = Router::new().route(
        "/v1/auth/operators/by-user",
        get(|| async { Json(json!([{ "id": OPERATOR_ID }])) }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("port");
    tokio::spawn(async move {
        axum::serve(listener, router)
            .await
            .expect("auth stub served");
    });
    address
}

/// スタッフとして送るための、検証を通るヘッダ。
fn staff_headers(request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    request
        .header("authorization", "Bearer staff-token")
        .header("x-operator-id", OPERATOR_ID)
}

async fn call(address: SocketAddr, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
    call_with_review(address, method, path, body, false).await
}

async fn call_with_review(
    address: SocketAddr,
    method: &str,
    path: &str,
    body: Option<Value>,
    enabled: bool,
) -> (u16, Value) {
    let auth_address = start_auth_stub().await;
    let mut config = RuntimeConfig::for_upstreams(
        format!("http://{address}"),
        format!("http://{auth_address}"),
    );
    config.field_credential_update_verified = enabled;
    config.field_existing_credential_verified = enabled;
    config.field_membership_replay_verified = enabled;
    let state = AppState::new(
        config,
        FieldClient::new(format!("http://{address}")).expect("client should build"),
        TachyonAuth::new(format!("http://{auth_address}")).expect("auth client should build"),
        // メニューと注文は Field だけを使うので、データベースへは接続しない。
        db::lazy("mysql://root@127.0.0.1:1/field_cafe").expect("pool should build"),
    );

    // Driving the router through a real socket keeps the test honest about
    // method, path and body encoding.
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("the app should bind");
    let app_address = listener.local_addr().expect("port");
    tokio::spawn(async move {
        axum::serve(listener, app(state)).await.expect("app served");
    });

    let client = reqwest::Client::new();
    let mut request = staff_headers(client.request(
        method.parse().expect("a valid method"),
        format!("http://{app_address}{path}"),
    ));
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.expect("the app should answer");
    let status = response.status().as_u16();
    let body = response.json::<Value>().await.unwrap_or(Value::Null);
    (status, body)
}

#[tokio::test]
async fn table_qrs_require_staff_and_only_creation_returns_the_token() {
    let (field, mut seen) = start_field_stub().await;
    let (status, body) = call(field, "GET", "/v1/table-qrs", None).await;
    assert_eq!(status, 200);
    assert_eq!(body.as_array().unwrap().len(), 1);
    assert_eq!(body[0]["tableName"], "窓際");
    assert!(body[0].get("publicToken").is_none());
    let list = seen.recv().await.unwrap();
    assert_eq!(list.authorization.as_deref(), Some("Bearer staff-token"));
    assert_eq!(list.operator_id.as_deref(), Some(OPERATOR_ID));
    let (status, body) = call(
        field,
        "POST",
        "/v1/table-qrs",
        Some(json!({"storeId":"bst_test", "tableName":"窓際", "tableNumber":"5"})),
    )
    .await;
    assert_eq!(status, 201);
    assert_eq!(body["publicToken"], "one-time-token");
    assert_eq!(body["storeId"], "bst_test");
    let stores = seen.recv().await.unwrap();
    assert_eq!(stores.path, "/v1/field/order-entry-points/stores");
    assert_eq!(stores.operator_id.as_deref(), Some(OPERATOR_ID));
    let created = seen.recv().await.unwrap();
    assert_eq!(created.body["mode"], "qr");
    assert_eq!(created.body["table_number"], "5");
    assert_eq!(created.body["store_id"], "bst_test");
    assert_eq!(created.body["store_name"], "本店");
    assert_eq!(created.body["require_store_ordering_settings"], true);
    let (status, body) = call(field, "GET", "/v1/order-stores", None).await;
    assert_eq!(status, 200);
    assert_eq!(body[0]["id"], "bst_test");
    assert!(body[0].get("private_note").is_none());
    seen.recv().await.unwrap();
    let (status, _) = call(
        field,
        "POST",
        "/v1/table-qrs",
        Some(json!({"storeId":"bst_foreign", "tableName":"窓際", "tableNumber":"5"})),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(
        seen.recv().await.unwrap().path,
        "/v1/field/order-entry-points/stores"
    );
    assert!(seen.try_recv().is_err());
}

#[tokio::test]
async fn product_availability_forwards_staff_tenant_and_translates_the_contract() {
    let (field, mut seen) = start_field_stub().await;
    let path = "/v1/menu/products/pd_latte/availability";
    let (status, body) = call(field, "GET", path, None).await;
    assert_eq!(status, 200);
    assert_eq!(body["soldOut"], false);
    let read = seen.recv().await.unwrap();
    assert_eq!(
        read.path,
        "/v1/field/order-entry-points/products/pd_latte/availability"
    );
    assert_eq!(read.authorization.as_deref(), Some("Bearer staff-token"));
    assert_eq!(read.operator_id.as_deref(), Some(OPERATOR_ID));
    let (status, body) = call(field, "PUT", path, Some(json!({"soldOut": true}))).await;
    assert_eq!(status, 200);
    assert_eq!(body["soldOut"], true);
    let write = seen.recv().await.unwrap();
    assert_eq!(write.body, json!({"sold_out": true}));
    assert_eq!(write.operator_id.as_deref(), Some(OPERATOR_ID));
}

#[tokio::test]
async fn ordering_settings_forward_staff_identity_and_revision() {
    let (field, mut seen) = start_field_stub().await;
    let path = "/v1/order-stores/bst_test/ordering-settings";
    let (status, body) = call(field, "GET", path, None).await;
    assert_eq!(status, 200);
    assert_eq!(body["revision"], 2);
    let read = seen.recv().await.unwrap();
    assert_eq!(read.authorization.as_deref(), Some("Bearer staff-token"));
    assert_eq!(read.operator_id.as_deref(), Some(OPERATOR_ID));
    let (status, body) = call(field, "PUT", path, Some(json!({"paused": true, "timezone": "Asia/Tokyo", "intervals": [], "expected_revision": 2}))).await;
    assert_eq!(status, 200);
    assert_eq!(body["revision"], 3);
    let write = seen.recv().await.unwrap();
    assert_eq!(
        write.path,
        "/v1/field/order-entry-points/stores/bst_test/ordering-settings"
    );
    assert_eq!(write.body["expected_revision"], 2);
    assert_eq!(write.operator_id.as_deref(), Some(OPERATOR_ID));
}

#[tokio::test]
async fn anonymous_physical_store_requests_never_reach_field() {
    let (field, mut seen) = start_field_stub().await;
    let auth_address = start_auth_stub().await;
    let state = AppState::new(
        RuntimeConfig::for_upstreams(format!("http://{field}"), format!("http://{auth_address}")),
        FieldClient::new(format!("http://{field}")).expect("client should build"),
        TachyonAuth::new(format!("http://{auth_address}")).expect("auth client should build"),
        db::lazy("mysql://root@127.0.0.1:1/field_cafe").expect("pool should build"),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let app_address = listener.local_addr().expect("port");
    tokio::spawn(async move {
        axum::serve(listener, app(state)).await.expect("app served");
    });

    for path in [
        "/v1/order-stores",
        "/v1/table-qrs",
        "/v1/order-stores/bst_test/ordering-settings",
    ] {
        let response = reqwest::Client::new()
            .get(format!("http://{app_address}{path}"))
            .send()
            .await
            .expect("the app should answer");
        assert_eq!(response.status(), 401, "{path}");
        assert!(seen.try_recv().is_err(), "Field must not have been called");
    }
}

#[tokio::test]
async fn a_guest_reads_the_menu_field_publishes() {
    let (field, _seen) = start_field_stub().await;

    let (status, body) = call(field, "GET", "/v1/menu", None).await;

    assert_eq!(status, 200);
    // Categories arrive in the order Field sorts them for a storefront.
    assert_eq!(body["categories"][0]["name"], "ドリンク");
    assert_eq!(body["categories"][1]["name"], "フード");
    // The guest sees the publication name, never the internal one.
    assert_eq!(body["items"][0]["name"], "カフェラテ");
    assert_eq!(body["items"][0]["price"], 560);
    assert_eq!(body["items"][0]["categoryId"], "cat_drink");
    // Field counts this item's stock and has none: the menu says so up front.
    assert_eq!(body["items"][0]["orderable"], false);
}

#[tokio::test]
async fn a_self_order_becomes_a_field_cart_then_a_checkout() {
    let (field, mut seen) = start_field_stub().await;

    let (status, body) = call(
        field,
        "POST",
        "/v1/orders",
        Some(json!({
            "sessionId": "session-1",
            "channel": "self",
            "tableNumber": "12",
            "customerName": "山田",
            "items": [{
                "productId": "pd_latte",
                "quantity": 1,
                "variantId": "var_l",
                "optionIds": ["opt_oat"],
                "note": "氷少なめ"
            }]
        })),
    )
    .await;

    assert_eq!(status, 201);
    assert_eq!(body["orderId"], "co_placed");
    assert_eq!(body["orderNumber"], "SK-reference-placed");
    assert_eq!(body["totalAmount"], 560);
    assert_eq!(body["tableNumber"], "12");
    assert_eq!(body["channel"], "self");
    assert_eq!(body["items"][0]["name"], "カフェラテ");
    assert_eq!(body["updatedAt"], "2026-08-25T01:00:00Z");

    let cart = seen.recv().await.expect("the cart call");
    assert_eq!(cart.path, "/v1/storekit/carts");
    // Staff order entry travels as the person who keyed it in. There is no
    // store token behind this app any more, and the店舗 is the one the caller
    // was confirmed to belong to, not one they merely named.
    assert_eq!(cart.authorization.as_deref(), Some("Bearer staff-token"));
    assert_eq!(cart.operator_id.as_deref(), Some(OPERATOR_ID));
    assert_eq!(cart.body["session_id"], "session-1");

    let item = seen.recv().await.expect("the item call");
    assert_eq!(item.path, "/v1/storekit/carts/cart_1/items");
    assert_eq!(item.body["product_id"], "pd_latte");
    assert_eq!(item.body["quantity"], 1);
    // Choices travel as ids and a note; Field prices them (tachyonfield#1137).
    assert_eq!(item.body["variant_id"], "var_l");
    assert_eq!(item.body["option_ids"], json!(["opt_oat"]));
    assert_eq!(item.body["note"], "氷少なめ");

    let checkout = seen.recv().await.expect("the checkout call");
    assert_eq!(checkout.path, "/v1/storekit/checkout_sessions");
    assert_eq!(checkout.body["cart_id"], "cart_1");
    // Paid at the counter and handed over there: no payment provider, and the
    // pickup lifecycle is what the kitchen works through.
    assert_eq!(checkout.body["payment_method"], "in_store");
    assert_eq!(checkout.body["fulfillment_method"], "pickup");
    // The route rides in the detail; the seat goes to Field's own column
    // (tachyonfield#1138) instead of being folded in as `self/table:12`.
    assert_eq!(checkout.body["sales_channel_detail"], "self");
    assert_eq!(checkout.body["table_number"], "12");
}

#[tokio::test]
async fn guest_counts_ride_on_the_field_checkout_only_when_entered() {
    for (counts, expected) in [
        (
            json!([{ "gender": "female", "ageBand": "30s", "count": 2 }]),
            json!([{ "gender": "female", "age_band": "30s", "count": 2 }]),
        ),
        (json!([]), Value::Null),
    ] {
        let (field, mut seen) = start_field_stub().await;
        let (status, _) = call(
            field,
            "POST",
            "/v1/orders",
            Some(json!({
                "sessionId": "staff-session", "channel": "staff", "fulfillmentMethod": "dine_in",
                "guestCounts": counts, "items": [{"productId":"pd_latte", "quantity":1}]
            })),
        )
        .await;
        assert_eq!(status, 201);
        let _cart = seen.recv().await.expect("the cart call");
        let _item = seen.recv().await.expect("the item call");
        let checkout = seen.recv().await.expect("the checkout call");
        assert_eq!(checkout.body["guest_counts"], expected);
    }
}

#[tokio::test]
async fn staff_orders_send_formal_channel_and_selected_fulfillment() {
    for (method, expected_table) in [("dine_in", json!("12")), ("pickup", Value::Null)] {
        let (field, mut seen) = start_field_stub().await;
        let (status, _) = call(
            field,
            "POST",
            "/v1/orders",
            Some(json!({
                "sessionId": "staff-session", "channel": "staff", "fulfillmentMethod": method,
                "tableNumber": "12", "items": [{"productId":"pd_latte", "quantity":1}]
            })),
        )
        .await;
        assert_eq!(status, 201);
        seen.recv().await.expect("cart");
        seen.recv().await.expect("item");
        let checkout = seen.recv().await.expect("checkout");
        assert_eq!(checkout.body["order_entry_mode"], "staff");
        assert_eq!(checkout.body["sales_channel_detail"], Value::Null);
        assert_eq!(checkout.body["fulfillment_method"], method);
        assert_eq!(checkout.body["table_number"], expected_table);
    }
}

#[tokio::test]
async fn staff_orders_carry_the_chosen_store_after_checking_it_is_this_tenants() {
    let (field, mut seen) = start_field_stub().await;
    let (status, _) = call(
        field,
        "POST",
        "/v1/orders",
        Some(json!({
            "sessionId": "staff-session", "channel": "staff", "fulfillmentMethod": "dine_in",
            "storeId": "bst_test", "items": [{"productId":"pd_latte", "quantity":1}]
        })),
    )
    .await;
    assert_eq!(status, 201);
    assert_eq!(
        seen.recv().await.expect("stores").path,
        "/v1/field/order-entry-points/stores"
    );
    seen.recv().await.expect("cart");
    seen.recv().await.expect("item");
    let checkout = seen.recv().await.expect("checkout");
    assert_eq!(checkout.body["store_id"], "bst_test");
}

#[tokio::test]
async fn an_order_naming_an_unknown_store_or_coming_from_a_guest_is_refused() {
    for (channel, store) in [("staff", "bst_other"), ("self", "bst_test")] {
        let (field, mut seen) = start_field_stub().await;
        let (status, _) = call(
            field,
            "POST",
            "/v1/orders",
            Some(json!({
                "sessionId": "s", "channel": channel, "storeId": store,
                "items": [{"productId":"pd_latte", "quantity":1}]
            })),
        )
        .await;
        assert_eq!(status, 400, "{channel} {store}");
        while let Ok(call) = seen.try_recv() {
            assert_ne!(
                call.path, "/v1/storekit/carts",
                "no cart for a refused order"
            );
        }
    }
}

#[tokio::test]
async fn older_staff_clients_keep_their_table_and_legacy_attribution() {
    let (field, mut seen) = start_field_stub().await;
    let (status, _) = call(
        field,
        "POST",
        "/v1/orders",
        Some(json!({
            "sessionId": "staff-session", "channel": "staff", "tableNumber": "12",
            "items": [{"productId":"pd_latte", "quantity":1}]
        })),
    )
    .await;
    assert_eq!(status, 201);
    seen.recv().await.unwrap();
    seen.recv().await.unwrap();
    let checkout = seen.recv().await.unwrap();
    assert_eq!(checkout.body["order_entry_mode"], Value::Null);
    assert_eq!(checkout.body["sales_channel_detail"], "staff");
    assert_eq!(checkout.body["table_number"], "12");
}

/// The caller's own bearer is what Field sees. There is no store token behind
/// this app any more, so an order is always attributable to the person who
/// keyed it in.
#[tokio::test]
async fn the_caller_bearer_is_what_field_sees() {
    let (field, mut seen) = start_field_stub().await;
    let auth_address = start_auth_stub().await;
    let state = AppState::new(
        RuntimeConfig::for_upstreams(format!("http://{field}"), format!("http://{auth_address}")),
        FieldClient::new(format!("http://{field}")).expect("client should build"),
        TachyonAuth::new(format!("http://{auth_address}")).expect("auth client should build"),
        db::lazy("mysql://root@127.0.0.1:1/field_cafe").expect("pool should build"),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let app_address = listener.local_addr().expect("port");
    tokio::spawn(async move {
        axum::serve(listener, app(state)).await.expect("app served");
    });

    let response =
        staff_headers(reqwest::Client::new().get(format!("http://{app_address}/v1/menu")))
            .send()
            .await
            .expect("the app should answer");

    assert_eq!(response.status(), 200);
    let call = seen.recv().await.expect("an upstream call");
    assert_eq!(call.authorization.as_deref(), Some("Bearer staff-token"));
    assert_eq!(call.operator_id.as_deref(), Some(OPERATOR_ID));
}

/// A staff route without a caller does not reach Field at all.
#[tokio::test]
async fn an_anonymous_request_is_refused_before_field_is_asked() {
    let (field, mut seen) = start_field_stub().await;
    let auth_address = start_auth_stub().await;
    let state = AppState::new(
        RuntimeConfig::for_upstreams(format!("http://{field}"), format!("http://{auth_address}")),
        FieldClient::new(format!("http://{field}")).expect("client should build"),
        TachyonAuth::new(format!("http://{auth_address}")).expect("auth client should build"),
        db::lazy("mysql://root@127.0.0.1:1/field_cafe").expect("pool should build"),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let app_address = listener.local_addr().expect("port");
    tokio::spawn(async move {
        axum::serve(listener, app(state)).await.expect("app served");
    });

    for path in [
        "/v1/menu",
        "/v1/reception-membership/plans",
        "/v1/reception-membership/customers/cus_test",
    ] {
        let response = reqwest::Client::new()
            .get(format!("http://{app_address}{path}"))
            .send()
            .await
            .expect("the app should answer");
        assert_eq!(response.status(), 401, "{path}");
    }
    assert!(seen.try_recv().is_err(), "Field must not have been called");
}

/// Naming a店舗 the caller does not belong to is refused, and again Field is
/// never asked. The stub only vouches for `OPERATOR_ID`.
#[tokio::test]
async fn acting_as_someone_elses_store_is_refused() {
    let (field, mut seen) = start_field_stub().await;
    let auth_address = start_auth_stub().await;
    let state = AppState::new(
        RuntimeConfig::for_upstreams(format!("http://{field}"), format!("http://{auth_address}")),
        FieldClient::new(format!("http://{field}")).expect("client should build"),
        TachyonAuth::new(format!("http://{auth_address}")).expect("auth client should build"),
        db::lazy("mysql://root@127.0.0.1:1/field_cafe").expect("pool should build"),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let app_address = listener.local_addr().expect("port");
    tokio::spawn(async move {
        axum::serve(listener, app(state)).await.expect("app served");
    });

    for path in [
        "/v1/menu",
        "/v1/reception-membership/plans",
        "/v1/reception-membership/customers/cus_test",
    ] {
        let response = reqwest::Client::new()
            .get(format!("http://{app_address}{path}"))
            .header("authorization", "Bearer staff-token")
            .header("x-operator-id", "tn_01someoneelsesstore00000000")
            .send()
            .await
            .expect("the app should answer");
        assert_eq!(response.status(), 403, "{path}");
    }
    assert!(seen.try_recv().is_err(), "Field must not have been called");
}

#[tokio::test]
async fn the_counter_queue_hides_orders_it_has_finished() {
    let (field, _seen) = start_field_stub().await;

    let (status, open) = call(field, "GET", "/v1/orders", None).await;
    assert_eq!(status, 200);
    assert_eq!(open["orders"].as_array().expect("orders").len(), 1);
    assert_eq!(open["orders"][0]["status"], "placed");
    assert_eq!(open["orders"][0]["orderNumber"], "SK-reference-placed");

    let (_, all) = call(field, "GET", "/v1/orders?scope=all", None).await;
    assert_eq!(all["orders"].as_array().expect("orders").len(), 2);
}

/// 新しい順の 1 ページ目が昨日までの注文で埋まり、それより前の注文は「変わった注文」の
/// 読み取りにだけ出てくる Field。`positions_ok` が false なら「出した」の記録を返さない。
async fn start_busy_field_stub(positions_ok: bool) -> SocketAddr {
    let order = |id: &str, status: &str, days_ago: i64, items: &[&str]| {
        let mut order = order_json(status);
        let at = chrono::Utc::now() - chrono::Duration::days(days_ago);
        order["id"] = json!(id);
        order["created_at"] = json!(at.to_rfc3339());
        let line = order["items"][0].clone();
        order["items"] = items
            .iter()
            .map(|item| {
                let mut line = line.clone();
                line["id"] = json!(item);
                line
            })
            .collect();
        order
    };
    let newest: Vec<Value> = (0..100)
        .map(|index| order(&format!("co_y{index}"), "picked_up", 2, &["oi_1"]))
        .collect();
    let changed = vec![
        order("co_added", "picked_up", 9, &["oi_1", "oi_added"]),
        order("co_paid", "picked_up", 8, &["oi_1"]),
        order("co_cancelled", "cancelled", 8, &["oi_1"]),
        order("co_waiting", "ready", 7, &["oi_1"]),
        // 新しい順の一覧にもある注文は、1 回だけ出す。
        newest[0].clone(),
    ];
    let router = Router::new()
        .route(
            "/v1/storekit/orders",
            get(
                move |Query(query): Query<HashMap<String, String>>| async move {
                    let items = match query.get("updated_after") {
                        Some(since) => {
                            let since = chrono::DateTime::parse_from_rfc3339(since)
                                .expect("Field reads the bound as RFC 3339");
                            let age = chrono::Utc::now() - since.to_utc();
                            assert!(
                                age >= chrono::Duration::days(1) && age < chrono::Duration::days(3)
                            );
                            changed
                        }
                        None => newest,
                    };
                    Json(json!({ "items": items, "limit": 100, "offset": 0, "has_more": true }))
                },
            ),
        )
        .route(
            "/v1/storekit/order-board/positions",
            get(
                move |Query(query): Query<HashMap<String, String>>| async move {
                    let served: HashMap<&str, [&str; 1]> = query["orderIds"]
                        .split(',')
                        .map(|id| (id, ["oi_1"]))
                        .collect();
                    let status = if positions_ok {
                        StatusCode::OK
                    } else {
                        StatusCode::INTERNAL_SERVER_ERROR
                    };
                    (status, Json(json!({ "positions": {}, "served": served, "servingParts": serving_parts() })))
                },
            ),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a free port");
    let address = listener.local_addr().expect("the port should be readable");
    tokio::spawn(async move {
        axum::serve(listener, router).await.expect("stub served");
    });
    address
}

/// 何日も前にお渡しした注文でも、足した品目が残っていれば一覧に出る。
#[tokio::test]
async fn an_old_order_with_an_added_item_comes_back_to_the_board() {
    let ids = |body: &Value| -> Vec<String> {
        body["orders"]
            .as_array()
            .expect("orders")
            .iter()
            .map(|order| order["orderId"].as_str().expect("an id").to_owned())
            .collect()
    };
    let field = start_busy_field_stub(true).await;
    for path in ["/v1/orders?scope=today", "/v1/orders"] {
        let (status, body) = call(field, "GET", path, None).await;
        assert_eq!(status, 200, "{path}");
        assert_eq!(ids(&body), ["co_waiting", "co_added"], "{path}");
        assert_eq!(body["orders"][0]["servingParts"], json!({}));
        assert_eq!(body["orders"][1]["servingParts"], serving_parts());
        assert_eq!(
            body["orders"][1]["servedItemIds"],
            json!(["oi_1"]),
            "{path}"
        );
    }

    // 「出した」の記録を読めないときに、終わった注文を並べない。
    let field = start_busy_field_stub(false).await;
    let (status, body) = call(field, "GET", "/v1/orders?scope=today", None).await;
    assert_eq!(status, 200);
    assert_eq!(ids(&body), ["co_waiting"]);
    assert_eq!(body["orders"][0]["servingUnavailable"], true);
}

#[tokio::test]
async fn staff_checks_only_the_selected_part_with_the_callers_credentials() {
    let (field, mut seen) = start_field_stub().await;
    for request in [
        json!({"itemId": "oi_added", "partId": "oio_bread", "served": true}),
        json!({"itemId": "oi_added", "partId": "included:前菜", "served": false}),
        json!({"itemId": "oi_1", "served": true}),
    ] {
        let (status, body) = call(
            field,
            "POST",
            "/v1/orders/co_placed/board-served",
            Some(request.clone()),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body["servedItemIds"], json!(["oi_1"]));
        assert_eq!(body["servingParts"], serving_parts());
        let upstream = seen.recv().await.unwrap();
        assert_eq!(upstream.path, "/v1/storekit/orders/co_placed/board-served");
        assert_eq!(
            upstream.authorization.as_deref(),
            Some("Bearer staff-token")
        );
        assert_eq!(upstream.operator_id.as_deref(), Some(OPERATOR_ID));
        assert_eq!(upstream.body, request);
    }
    let (status, _) = call(
        field,
        "POST",
        "/v1/orders/co_placed/board-served",
        Some(json!({"itemId": "oi_1", "partId": "", "served": true})),
    )
    .await;
    assert_eq!(status, 400);
    assert!(seen.try_recv().is_err());
}

#[tokio::test]
async fn marking_an_order_ready_calls_the_field_lifecycle_route() {
    let (field, mut seen) = start_field_stub().await;

    let (status, body) = call(field, "POST", "/v1/orders/co_placed/ready", None).await;

    assert_eq!(status, 200);
    assert_eq!(body["status"], "ready");
    let call = seen.recv().await.expect("the lifecycle call");
    assert_eq!(call.path, "/v1/storekit/orders/co_placed/ready");
}

#[tokio::test]
async fn the_menu_screen_says_which_items_a_guest_can_actually_order() {
    let (field, _seen) = start_field_stub().await;

    let (status, body) = call(field, "GET", "/v1/menu/items", None).await;

    assert_eq!(status, 200);
    let latte = &body["items"][0];
    assert_eq!(latte["name"], "カフェラテ");
    assert_eq!(latte["published"], true);
    // Field projected this row into the storefront and wrote the id back, so
    // it is orderable — by id, never by name.
    assert_eq!(latte["orderable"], true);
    assert_eq!(latte["storefrontProductId"], "pd_latte");

    let tart = &body["items"][1];
    assert_eq!(tart["published"], false);
    assert_eq!(tart["orderable"], false);

    // Published, but saved before Field projected the master: one more save
    // links it. Until then the screen must not pretend it is on the menu.
    let soup = &body["items"][2];
    assert_eq!(soup["published"], true);
    assert_eq!(soup["orderable"], false);
    assert_eq!(soup["storefrontProductId"], Value::Null);
}

/// The editor reads ERP identities even when the product is not published.
#[tokio::test]
async fn the_menu_screen_reads_editable_erp_choices() {
    let (field, mut seen) = start_field_stub().await;
    let (status, body) = call(field, "GET", "/v1/menu/items/prod_tart/selections", None).await;
    assert_eq!(status, 200);
    assert_eq!(body[0]["id"], "opg_milk");
    assert_eq!(body[0]["options"][0]["id"], "opo_oat");
    assert_eq!(body[0]["options"][0]["priceDelta"], 80);
    let call = seen.recv().await.expect("the ERP choices read");
    assert_eq!(call.path, "/v1/order/products/prod_tart/option-groups");
    assert!(call.authorization.is_some());
    assert_eq!(call.operator_id.as_deref(), Some(OPERATOR_ID));
}

/// The order screens ask by storefront id, the one the cart will send back.
#[tokio::test]
async fn an_order_screen_reads_choices_by_storefront_id() {
    let (field, mut seen) = start_field_stub().await;

    let (status, body) = call(field, "GET", "/v1/menu/selections/pd_latte", None).await;

    assert_eq!(status, 200);
    assert_eq!(body["optionGroups"][0]["selectionType"], "single");
    assert_eq!(body["optionGroups"][0]["options"][0]["id"], "opt_cow");
    let call = seen.recv().await.expect("the selections read");
    assert_eq!(call.path, "/v1/storekit/products/pd_latte/selections");
}

/// Toppings are registered through the same master write as the item, in
/// Field's `optionGroups` shape.
#[tokio::test]
async fn saving_choices_sends_them_with_the_master_row() {
    let (field, mut seen) = start_field_stub().await;

    let (status, _) = call(
        field,
        "POST",
        "/v1/menu/items",
        Some(json!({
            "name": "カフェラテ",
            "price": 560,
            "published": true,
            "optionGroups": [{
                "name": "ミルク",
                "selectionType": "single",
                "required": true,
                "options": [
                    { "name": "牛乳", "priceDelta": 0 },
                    { "name": "オーツミルク", "priceDelta": 80 }
                ]
            }]
        })),
    )
    .await;

    assert_eq!(status, 201);
    let call = seen.recv().await.expect("the create call");
    let group = &call.body["optionGroups"][0];
    assert_eq!(group["name"], "ミルク");
    assert_eq!(group["minSelect"], 1);
    assert_eq!(group["maxSelect"], 1);
    assert_eq!(group["options"][1]["priceDelta"], 80);
}

/// A delta poll hands Field the cursor and keeps closed orders in the answer,
/// because a poll that dropped them could never tell the counter to.
#[tokio::test]
async fn the_counter_polls_for_changes_since_its_cursor() {
    let (field, mut seen) = start_field_stub().await;

    let (status, body) = call(
        field,
        "GET",
        "/v1/orders?updatedAfter=2026-08-25T01%3A00%3A00Z",
        None,
    )
    .await;

    assert_eq!(status, 200);
    let orders = body["orders"].as_array().expect("orders");
    assert_eq!(orders.len(), 2);
    assert_eq!(orders[1]["status"], "picked_up");
    assert_eq!(orders[0]["updatedAt"], "2026-08-25T01:00:00Z");

    let list = seen.recv().await.expect("the list call");
    assert_eq!(list.path, "/v1/storekit/orders");
    assert_eq!(list.body["updated_after"], "2026-08-25T01:00:00Z");
    assert_eq!(list.body["limit"], "50");

    let (status, _) = call(field, "GET", "/v1/orders?updatedAfter=yesterday", None).await;
    assert_eq!(status, 400);
}

#[tokio::test]
async fn adding_a_menu_item_sends_fields_two_storefront_switches() {
    let (field, mut seen) = start_field_stub().await;

    let (status, body) = call(
        field,
        "POST",
        "/v1/menu/items",
        Some(json!({
            "name": "本日のコーヒー",
            "price": 480,
            "category": "ドリンク",
            "published": true
        })),
    )
    .await;

    assert_eq!(status, 201);
    assert_eq!(body["id"], "prod_new");

    // メニュー管理のカテゴリ名を、お客さまの画面が分ける店頭の分類に揃える。
    let lookup = seen.recv().await.expect("the category lookup");
    assert_eq!(lookup.path, "/v1/storekit/categories");
    let call = seen.recv().await.expect("the create call");
    assert_eq!(call.path, "/v1/order/products");
    assert_eq!(call.body["categoryId"], "cat_drink");
    assert_eq!(call.body["status"], "ACTIVE");
    assert_eq!(call.body["publicationStatus"], "PUBLIC");
    assert_eq!(call.body["listPrice"], 480);
    // Field は publishable な形でなければ PUBLIC を受け付けない。
    assert_eq!(call.body["kind"], "PRODUCT");
    assert_eq!(call.body["billingCycle"], "ONCE");
}

#[tokio::test]
async fn a_new_menu_category_is_created_on_the_storefront_once() {
    let (field, mut seen) = start_field_stub().await;

    let (status, _) = call(
        field,
        "POST",
        "/v1/menu/items",
        Some(json!({ "name": "いちごタルト", "price": 600, "category": " スイーツ ", "published": true })),
    )
    .await;
    assert_eq!(status, 201);

    assert_eq!(
        seen.recv().await.expect("lookup").path,
        "/v1/storekit/categories"
    );
    let created = seen.recv().await.expect("the category");
    assert!(created
        .path
        .starts_with("/v1/order/product-categories/cafe-menu-"));
    assert_eq!(created.body["name"], "スイーツ");
    // 既存の分類（最大 2）の後ろに並ぶ。
    assert_eq!(created.body["sortOrder"], 3);
    let item = seen.recv().await.expect("the create call");
    assert_eq!(item.body["categoryId"], "cat_new");
}

/// ブラウザから使うコンソール（ADR-0005）は、どの店舗として操作するかを
/// `x-operator-id` で送る。preflight がこのヘッダを許さないと、業務経路が
/// 1本も通らない——サインインと店舗一覧だけはこのヘッダを付けないので、
/// 「サインインはできるのにメニューが追加できない」という形で現れる。
#[tokio::test]
async fn the_console_may_name_its_store_on_a_cross_origin_request() {
    let (field, _seen) = start_field_stub().await;
    let auth = start_auth_stub().await;
    let state = AppState::new(
        RuntimeConfig::for_upstreams(format!("http://{field}"), format!("http://{auth}")),
        FieldClient::new(format!("http://{field}")).expect("client should build"),
        TachyonAuth::new(format!("http://{auth}")).expect("auth client should build"),
        db::lazy("mysql://root@127.0.0.1:1/field_cafe").expect("pool should build"),
    );

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("the app should bind");
    let app_address = listener.local_addr().expect("port");
    tokio::spawn(async move {
        axum::serve(listener, app(state)).await.expect("app served");
    });

    let response = reqwest::Client::new()
        .request(
            reqwest::Method::OPTIONS,
            format!("http://{app_address}/v1/order-stores/sto_test/ordering-settings"),
        )
        .header("origin", "http://127.0.0.1:5173")
        .header("access-control-request-method", "PUT")
        .header(
            "access-control-request-headers",
            "authorization,content-type,x-operator-id",
        )
        .send()
        .await
        .expect("the app should answer the preflight");

    assert_eq!(response.status().as_u16(), 200);
    let methods = response
        .headers()
        .get("access-control-allow-methods")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    assert!(
        methods.split(',').any(|method| method.trim() == "PUT"),
        "PUT preflight must be allowed, got {methods}"
    );
    let allowed = response
        .headers()
        .get("access-control-allow-headers")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    assert!(
        allowed
            .split(',')
            .any(|name| name.trim() == "x-operator-id"),
        "preflight should allow x-operator-id, got {allowed}"
    );
}

#[tokio::test]
async fn successful_lifecycle_actions_return_the_canonical_order() {
    for (action, expected) in [
        ("confirm", "confirmed"),
        ("prepare", "preparing"),
        ("ready", "ready"),
        ("pickup", "picked_up"),
        ("cancel", "cancelled"),
    ] {
        let (field, mut seen) = start_field_stub().await;
        let (status, body) =
            call(field, "POST", &format!("/v1/orders/co_test/{action}"), None).await;
        assert_eq!(status, 200, "{action}: {body}");
        assert_eq!(body["orderId"], "co_test");
        assert_eq!(body["status"], expected);
        let resource = if action == "confirm" {
            "checkout_sessions"
        } else {
            "orders"
        };
        let mutation = seen.recv().await.unwrap();
        assert_eq!(
            mutation.path,
            format!("/v1/storekit/{resource}/co_test/{action}")
        );
        let readback = seen.recv().await.unwrap();
        assert_eq!(readback.path, "/v1/storekit/orders/co_test");
        assert_eq!(readback.authorization, mutation.authorization);
        assert_eq!(readback.operator_id, mutation.operator_id);
        assert!(seen.try_recv().is_err());
    }
}

#[tokio::test]
async fn rejected_order_actions_do_not_fetch_or_report_success() {
    let (field, mut seen) = start_field_stub().await;
    let (status, _) = call(field, "POST", "/v1/orders/co_rejected/cancel", None).await;
    assert_eq!(status, 403);
    assert_eq!(
        seen.recv().await.unwrap().path,
        "/v1/storekit/orders/co_rejected/cancel"
    );
    assert!(seen.try_recv().is_err());
}

#[tokio::test]
async fn readback_failure_does_not_replay_a_successful_order_action() {
    let (field, mut seen) = start_field_stub().await;
    let (status, _) = call(field, "POST", "/v1/orders/co_readback_failure/cancel", None).await;
    assert_eq!(status, 502);
    assert_eq!(
        seen.recv().await.unwrap().path,
        "/v1/storekit/orders/co_readback_failure/cancel"
    );
    assert_eq!(
        seen.recv().await.unwrap().path,
        "/v1/storekit/orders/co_readback_failure"
    );
    assert!(seen.try_recv().is_err());
}

async fn stub_membership_plans(State(state): State<StubState>, headers: HeaderMap) -> Json<Value> {
    record(&state, &headers, "/v1/erp/membership/plans", Value::Null);
    Json(json!({"items":[
        {"id":"mpl_active", "name":"会員", "description":null, "active":true, "feeJpy":1000},
        {"id":"mpl_old", "name":"旧プラン", "description":null, "active":false}
    ]}))
}
async fn stub_membership_customer(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Json<Value> {
    record(
        &state,
        &headers,
        &format!("/v1/erp/membership/customers/{id}"),
        Value::Null,
    );
    Json(
        json!({"customer":{"id":id}, "activePlan":{"id":"mpl_active", "name":"会員", "description":null, "active":true},
            "subjects":[{"id":"csj_dog", "subjectType":"dog", "name":"ポチ", "archived":false}],
            "credentials":[{"id":"cred_1", "subjectId":"csj_dog", "kind":"vaccine", "label":"混合ワクチン", "issuedOn":"2026-01-01", "expiresOn":"2027-01-01", "verifiedAt":null, "updatedAt":"2026-11-10T00:00:00Z", "archived":false, "note":"private"}]
        }),
    )
}

#[tokio::test]
async fn staff_reads_active_membership_plans_and_existing_credentials_from_field() {
    let (field, mut seen) = start_field_stub().await;
    let (status, plans) = call(field, "GET", "/v1/reception-membership/plans", None).await;
    assert_eq!(status, 200);
    assert_eq!(plans["items"].as_array().unwrap().len(), 1);
    assert_eq!(plans["items"][0]["id"], "mpl_active");
    assert!(plans["items"][0].get("feeJpy").is_none());
    let first = seen.recv().await.unwrap();
    assert!(first.authorization.is_some());
    assert_eq!(first.operator_id.as_deref(), Some(OPERATOR_ID));
    let (status, view) = call(
        field,
        "GET",
        "/v1/reception-membership/customers/cus_test",
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(view["activePlan"]["id"], "mpl_active");
    assert_eq!(view["subjects"][0]["name"], "ポチ");
    assert_eq!(view["credentials"][0]["expiresOn"], "2027-01-01");
    assert!(view["credentials"][0].get("note").is_none());
    let second = seen.recv().await.unwrap();
    assert_eq!(second.path, "/v1/erp/membership/customers/cus_test");
    assert_eq!(second.operator_id, first.operator_id);
    let (status, _) = call(
        field,
        "GET",
        "/v1/reception-membership/customers/invalid",
        None,
    )
    .await;
    assert_eq!(status, 400);
    assert!(seen.try_recv().is_err());
}

/// A photo goes to Field's OCR as the caller, with the menu schema, and
/// comes back as candidates; nothing is written to the product master.
#[tokio::test]
async fn a_menu_photo_is_read_by_field_ocr_as_the_staff_member() {
    let (field, mut seen) = start_field_stub().await;
    let auth_address = start_auth_stub().await;
    let state = AppState::new(
        RuntimeConfig::for_upstreams(format!("http://{field}"), format!("http://{auth_address}")),
        FieldClient::new(format!("http://{field}")).expect("client should build"),
        TachyonAuth::new(format!("http://{auth_address}")).expect("auth client should build"),
        db::lazy("mysql://root@127.0.0.1:1/field_cafe").expect("pool should build"),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let app_address = listener.local_addr().expect("port");
    tokio::spawn(async move {
        axum::serve(listener, app(state)).await.expect("app served");
    });
    let client = reqwest::Client::new();

    // Larger than the app-wide 64 KiB limit, so the route's own limit is what admits it.
    let mut photo = b"PHOTO-BYTES".to_vec();
    photo.resize(200 * 1024, 0);
    let response = staff_headers(client.post(format!("http://{app_address}/v1/menu/extract")))
        .header("content-type", "image/jpeg")
        .body(photo)
        .send()
        .await
        .expect("the app should answer");
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.expect("json");
    assert_eq!(
        body,
        json!({ "candidates": [
            { "name": "カフェラテ", "price": 550, "category": "ドリンク", "description": null }
        ]})
    );
    let call = seen.recv().await.expect("an upstream call");
    assert_eq!(call.path, "/v1/field/ocr/product/draft");
    assert_eq!(call.authorization.as_deref(), Some("Bearer staff-token"));
    assert_eq!(call.operator_id.as_deref(), Some(OPERATOR_ID));
    assert!(call.body["content_type"]
        .as_str()
        .is_some_and(|value| value.starts_with("multipart/form-data")));
    assert_eq!(call.body["has_photo"], true);
    assert_eq!(call.body["has_items_schema"], true);

    let rejected = staff_headers(client.post(format!("http://{app_address}/v1/menu/extract")))
        .header("content-type", "application/pdf")
        .body("x")
        .send()
        .await
        .expect("the app should answer");
    assert_eq!(rejected.status(), 400);
}

async fn stub_counter_get(
    State(state): State<StubState>,
    headers: HeaderMap,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
) -> Json<Value> {
    record(&state, &headers, uri.path(), Value::Null);
    Json(json!({"version":7}))
}
async fn stub_counter_post(
    State(state): State<StubState>,
    headers: HeaderMap,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
    Json(body): Json<Value>,
) -> Json<Value> {
    record(&state, &headers, uri.path(), body);
    Json(json!({"version":8,"change":1000000}))
}
#[tokio::test]
async fn counter_operations_forward_staff_identity_and_the_exact_retry_body() {
    let (field, mut seen) = start_field_stub().await;
    let input = json!({"requestKey":"fixed-request","expectedVersion":7,"amount":600000000,"method":"cash","reason":"received"});
    for action in ["amend", "counter-payment", "counter-refund"] {
        let (status, body) = call(
            field,
            "POST",
            &format!("/v1/orders/co_test/{action}"),
            Some(input.clone()),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body["version"], 8);
        let upstream = seen.recv().await.unwrap();
        assert_eq!(upstream.body, input);
        assert_eq!(
            upstream.path,
            format!("/v1/storekit/orders/co_test/{action}")
        );
        assert_eq!(
            upstream.authorization.as_deref(),
            Some("Bearer staff-token")
        );
        assert_eq!(upstream.operator_id.as_deref(), Some(OPERATOR_ID));
    }
    let (status, _) = call(
        field,
        "GET",
        "/v1/counter/day?date=2026-11-05&store_id=sto_test",
        None,
    )
    .await;
    assert_eq!(status, 200);
    let upstream = seen.recv().await.unwrap();
    assert_eq!(upstream.path, "/v1/storekit/counter-day");
}

#[tokio::test]
async fn counter_discount_forwards_the_exact_body_with_staff_identity() {
    let (field, mut seen) = start_field_stub().await;
    for input in [
        json!({"requestKey":"discount-yen","expectedVersion":7,"reason":"値引き","discountYen":100}),
        json!({"requestKey":"discount-pct","expectedVersion":7,"reason":"値引き","discountPercent":10}),
        json!({"requestKey":"discount-off","expectedVersion":7,"reason":"値引きを外す"}),
    ] {
        let (status, body) = call(
            field,
            "POST",
            "/v1/orders/co_test/counter-discount",
            Some(input.clone()),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body["version"], 8);
        let upstream = seen.recv().await.unwrap();
        assert_eq!(
            upstream.path,
            "/v1/storekit/orders/co_test/counter-discount"
        );
        assert_eq!(upstream.body, input);
        assert_eq!(
            upstream.authorization.as_deref(),
            Some("Bearer staff-token")
        );
        assert_eq!(upstream.operator_id.as_deref(), Some(OPERATOR_ID));
    }
    let (status, _) = call(
        field,
        "POST",
        "/v1/orders/not-an-order/counter-discount",
        Some(json!({"requestKey":"x","expectedVersion":1,"reason":"値引き","discountYen":100})),
    )
    .await;
    assert_eq!(status, 400);
}

#[tokio::test]
async fn amendment_forwards_added_menu_items_with_cart_product_ids() {
    let (field, mut seen) = start_field_stub().await;
    // 公開している商品はカート用の ID（pd_…）でメニューに出るので、そのまま渡る。
    let input = json!({
        "requestKey": "add-on",
        "expectedVersion": 3,
        "amount": 0,
        "reason": "追加注文",
        "items": [],
        "additions": [{"productId": "pd_latte", "quantity": 2, "optionIds": ["opt_ice"]}],
    });
    let (status, _) = call(
        field,
        "POST",
        "/v1/orders/co_test/amend",
        Some(input.clone()),
    )
    .await;
    assert_eq!(status, 200);
    let upstream = seen.recv().await.unwrap();
    assert_eq!(upstream.path, "/v1/storekit/orders/co_test/amend");
    assert_eq!(upstream.body, input);

    let broken = json!({
        "requestKey": "add-on-2",
        "expectedVersion": 3,
        "amount": 0,
        "reason": "追加注文",
        "additions": [{"quantity": 1}],
    });
    let (status, _) = call(field, "POST", "/v1/orders/co_test/amend", Some(broken)).await;
    assert_eq!(status, 400);
}

async fn stub_review_registration(
    State(state): State<StubState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    record(
        &state,
        &headers,
        "/v1/erp/membership/credentials/cred_1",
        body,
    );
    Json(json!({"id":"cred_1"}))
}

#[tokio::test]
async fn staff_review_checks_version_and_customer_before_updating_only_dates() {
    let (field, mut seen) = start_field_stub().await;
    let path = "/v1/reception-membership/customers/cus_test/credentials/cred_1/review";
    let input = json!({"expectedUpdatedAt":"2026-11-10T00:00:00Z", "issuedOn":"2026-11-10", "expiresOn":"2027-11-10"});
    assert_eq!(
        call_with_review(field, "POST", path, Some(input.clone()), false)
            .await
            .0,
        503
    );
    assert!(seen.try_recv().is_err());
    assert_eq!(
        call_with_review(field, "POST", path, Some(input.clone()), true)
            .await
            .0,
        200
    );
    assert_eq!(
        seen.recv().await.unwrap().path,
        "/v1/erp/membership/customers/cus_test"
    );
    let write = seen.recv().await.unwrap();
    assert_eq!(write.operator_id.as_deref(), Some(OPERATOR_ID));
    assert_eq!(write.path, "/v1/erp/membership/credentials/cred_1");
    assert_eq!(
        write.body,
        json!({"issuedOn":"2026-11-10", "expiresOn":"2027-11-10", "verified":true})
    );
    assert_eq!(
        seen.recv().await.unwrap().path,
        "/v1/erp/membership/customers/cus_test"
    );
    let mut invalid = input.clone();
    invalid["expiresOn"] = json!("2027-02-30");
    assert_eq!(
        call_with_review(field, "POST", path, Some(invalid), true)
            .await
            .0,
        400
    );
    assert!(seen.try_recv().is_err());
    let unknown = path.replace("cred_1", "cred_other_customer");
    assert_eq!(
        call_with_review(field, "POST", &unknown, Some(input.clone()), true)
            .await
            .0,
        404
    );
    seen.recv().await.unwrap();
    assert!(seen.try_recv().is_err());
    let mut stale = input;
    stale["expectedUpdatedAt"] = json!("stale");
    assert_eq!(
        call_with_review(field, "POST", path, Some(stale), true)
            .await
            .0,
        409
    );
    seen.recv().await.unwrap();
    assert!(seen.try_recv().is_err());
}

async fn stub_product_image(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path((product_id, action)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Json<Value> {
    record(
        &state,
        &headers,
        &format!("/v1/order/products/{product_id}/images/{action}"),
        body,
    );
    if action == "upload-url" {
        return Json(
            json!({"uploadUrl":"https://storage.example/upload", "storageKey":"photo-key", "expiresAt":"2026-11-10T12:00:00Z"}),
        );
    }
    let mut item = menu_item_json(&product_id, "カフェラテ", "PUBLIC", Some("pd_latte"));
    item["imageUrls"] = json!(["https://field.example/latte.jpg"]);
    Json(item)
}

#[tokio::test]
async fn product_photo_upload_and_confirmation_forward_the_staff_identity() {
    let (field, mut seen) = start_field_stub().await;
    let (status, upload) = call(
        field,
        "POST",
        "/v1/menu/items/prod_latte/images/upload-url",
        Some(json!({"contentType":"image/jpeg", "size":5})),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(upload["storageKey"], "photo-key");
    let request = seen.recv().await.unwrap();
    assert_eq!(request.authorization.as_deref(), Some("Bearer staff-token"));
    assert_eq!(request.operator_id.as_deref(), Some(OPERATOR_ID));
    assert_eq!(request.body, json!({"contentType":"image/jpeg", "size":5}));
    let (status, item) = call(
        field,
        "POST",
        "/v1/menu/items/prod_latte/images/confirm",
        Some(json!({"storageKey":"photo-key"})),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(item["imageUrls"][0], "https://field.example/latte.jpg");
    let request = seen.recv().await.unwrap();
    assert_eq!(
        request.body,
        json!({"storageKey":"photo-key", "primary":true})
    );
    assert_eq!(request.authorization.as_deref(), Some("Bearer staff-token"));
}

#[tokio::test]
async fn product_photo_rejects_unsupported_type_and_size_before_field() {
    let (field, mut seen) = start_field_stub().await;
    for input in [
        json!({"contentType":"application/pdf", "size":5}),
        json!({"contentType":"image/jpeg", "size":10485761}),
        json!({"contentType":"image/jpeg", "size":0}),
    ] {
        let (status, _) = call(
            field,
            "POST",
            "/v1/menu/items/prod_latte/images/upload-url",
            Some(input),
        )
        .await;
        assert_eq!(status, 400);
    }
    assert!(seen.try_recv().is_err());
}

#[tokio::test]
async fn registered_discount_uses_staff_identity_and_does_not_create_a_cart_item() {
    let (field, mut seen) = start_field_stub().await;
    for method in ["GET", "PUT"] {
        let body = (method == "PUT").then(|| json!({"name":"ラテ割","value":10}));
        let (status, _) = call(
            field,
            method,
            "/v1/menu/discounts?store_id=sto_main",
            body.clone(),
        )
        .await;
        assert_eq!(status, 200);
        let call = seen.recv().await.unwrap();
        assert_eq!(call.path, "/v1/storekit/counter-discounts");
        assert_eq!(call.authorization.as_deref(), Some("Bearer staff-token"));
        assert_eq!(call.operator_id.as_deref(), Some(OPERATOR_ID));
        if let Some(body) = body {
            assert_eq!(call.body, body);
        }
    }
    let discount = json!({"id":"discount_latte","revision":1,"requestKey":"request","subtotalYen":500,"discountYen":50});
    let mut input = json!({"sessionId":"staff-session","channel":"staff","fulfillmentMethod":"pickup",
        "items":[{"productId":"pd_latte","quantity":1}],"counterDiscount":discount});
    let (status, _) = call(field, "POST", "/v1/orders", Some(input.clone())).await;
    assert_eq!(status, 201);
    seen.recv().await.unwrap();
    let line = seen.recv().await.unwrap();
    assert_eq!(line.body["product_id"], "pd_latte");
    let checkout = seen.recv().await.unwrap();
    assert_eq!(checkout.body["counter_discount"], discount);
    assert!(checkout.body.get("coupon_code").is_none());
    for revision in [2, 3] {
        input["counterDiscount"]["revision"] = json!(revision);
        let (status, _) = call(field, "POST", "/v1/orders", Some(input.clone())).await;
        assert!(status >= 400);
        let cart = seen.recv().await.unwrap();
        assert_ne!(cart.body["session_id"], "staff-session");
        seen.recv().await.unwrap();
        seen.recv().await.unwrap();
        if revision == 2 {
            let cleared = seen.recv().await.unwrap();
            assert_eq!(cleared.path, "/v1/storekit/carts/cart_1/clear");
        }
        assert!(seen.try_recv().is_err());
    }
    input["confirmedReceptionId"] = json!(1);
    assert_eq!(
        call(field, "POST", "/v1/orders", Some(input.clone()))
            .await
            .0,
        400
    );
    input["confirmedReceptionId"] = Value::Null;
    input["channel"] = json!("kiosk");
    assert_eq!(call(field, "POST", "/v1/orders", Some(input)).await.0, 400);
    assert!(seen.try_recv().is_err());
}
