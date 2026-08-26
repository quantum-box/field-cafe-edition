//! End-to-end checks against a stand-in for TACHYON Field.
//!
//! The wire shapes here are copied from `tachyon-field.openapi.yaml` (StoreKit
//! and Order Products). Field itself needs a tenant, a bearer and a database,
//! so these cases pin the two things this app can get wrong on its own: the
//! request it sends upstream, and what it makes of the answer.

use std::net::SocketAddr;

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use field_cafe_edition::{
    app,
    config::{PublicOrderEntryMode, PublicOrderEntryPointConfig, RuntimeConfig},
    db,
    field::FieldClient,
    AppState,
};
use serde_json::{json, Value};
use tokio::{net::TcpListener, sync::mpsc};

const OPERATOR_ID: &str = "tn_01hjjn348rn3t49zz6hvmfq67p";
const STORE_TOKEN: &str = "store-token";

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
}

async fn start_field_stub() -> (SocketAddr, mpsc::UnboundedReceiver<SeenRequest>) {
    let (seen, received) = mpsc::unbounded_channel();
    let router = Router::new()
        .route("/v1/storekit/products", get(stub_products))
        .route("/v1/storekit/categories", get(stub_categories))
        .route("/v1/storekit/carts", post(stub_create_cart))
        .route("/v1/storekit/carts/{cart_id}/items", post(stub_add_item))
        .route("/v1/storekit/checkout_sessions", post(stub_checkout))
        .route("/v1/storekit/orders", get(stub_orders))
        .route(
            "/v1/storekit/orders/{order_id}/{action}",
            post(stub_advance),
        )
        .route(
            "/v1/order/products",
            get(stub_menu_items).post(stub_create_menu_item),
        )
        .with_state(StubState { seen });

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("the stub should bind an ephemeral port");
    let address = listener.local_addr().expect("the port should be readable");
    tokio::spawn(async move {
        axum::serve(listener, router).await.expect("stub served");
    });

    (address, received)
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

async fn stub_categories(State(state): State<StubState>, headers: HeaderMap) -> Json<Value> {
    record(&state, &headers, "/v1/storekit/categories", Value::Null);
    Json(json!([
        { "id": "cat_food", "name": "フード", "slug": "food", "sort_order": 2 },
        { "id": "cat_drink", "name": "ドリンク", "slug": "drink", "sort_order": 1 }
    ]))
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

async fn stub_checkout(
    State(state): State<StubState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    record(&state, &headers, "/v1/storekit/checkout_sessions", body);
    Json(order_json("placed"))
}

async fn stub_orders(State(state): State<StubState>, headers: HeaderMap) -> Json<Value> {
    record(&state, &headers, "/v1/storekit/orders", Value::Null);
    Json(json!({
        "items": [order_json("placed"), order_json("picked_up")],
        "limit": 50,
        "offset": 0,
        "has_more": false
    }))
}

async fn stub_advance(
    State(state): State<StubState>,
    headers: HeaderMap,
    Path((order_id, action)): Path<(String, String)>,
) -> Json<Value> {
    record(
        &state,
        &headers,
        &format!("/v1/storekit/orders/{order_id}/{action}"),
        Value::Null,
    );
    Json(order_json("ready"))
}

async fn stub_menu_items(State(state): State<StubState>, headers: HeaderMap) -> Json<Value> {
    record(&state, &headers, "/v1/order/products", Value::Null);
    Json(json!({
        "items": [
            menu_item_json("prod_latte", "カフェラテ", "PUBLIC"),
            menu_item_json("prod_tart", "季節のタルト", "PRIVATE")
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
        Json(menu_item_json("prod_new", "本日のコーヒー", "PUBLIC")),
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

fn menu_item_json(id: &str, name: &str, publication_status: &str) -> Value {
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
        "imageFileIds": [],
        "imageStorageKeys": [],
        "createdAt": "2026-08-01T00:00:00Z",
        "updatedAt": "2026-08-01T00:00:00Z"
    })
}

async fn call(address: SocketAddr, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
    let state = AppState::new(
        RuntimeConfig::for_store(
            format!("http://{address}"),
            OPERATOR_ID.to_owned(),
            STORE_TOKEN.to_owned(),
        ),
        FieldClient::new(format!("http://{address}")).expect("client should build"),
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
    let mut request = client.request(
        method.parse().expect("a valid method"),
        format!("http://{app_address}{path}"),
    );
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.expect("the app should answer");
    let status = response.status().as_u16();
    let body = response.json::<Value>().await.unwrap_or(Value::Null);
    (status, body)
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
            "items": [{ "productId": "pd_latte", "quantity": 1 }]
        })),
    )
    .await;

    assert_eq!(status, 201);
    assert_eq!(body["orderId"], "co_placed");
    assert_eq!(body["totalAmount"], 560);
    assert_eq!(body["tableNumber"], "12");
    assert_eq!(body["channel"], "self");
    assert_eq!(body["items"][0]["name"], "カフェラテ");

    let cart = seen.recv().await.expect("the cart call");
    assert_eq!(cart.path, "/v1/storekit/carts");
    // A guest has no Field identity, so the store's own token stands in, and
    // the tenant always travels in x-operator-id.
    assert_eq!(cart.authorization.as_deref(), Some("Bearer store-token"));
    assert_eq!(cart.operator_id.as_deref(), Some(OPERATOR_ID));
    assert_eq!(cart.body["session_id"], "session-1");

    let item = seen.recv().await.expect("the item call");
    assert_eq!(item.path, "/v1/storekit/carts/cart_1/items");
    assert_eq!(item.body["product_id"], "pd_latte");
    assert_eq!(item.body["quantity"], 1);

    let checkout = seen.recv().await.expect("the checkout call");
    assert_eq!(checkout.path, "/v1/storekit/checkout_sessions");
    assert_eq!(checkout.body["cart_id"], "cart_1");
    // Paid at the counter and handed over there: no payment provider, and the
    // pickup lifecycle is what the kitchen works through.
    assert_eq!(checkout.body["payment_method"], "in_store");
    assert_eq!(checkout.body["fulfillment_method"], "pickup");
    assert_eq!(checkout.body["sales_channel_detail"], "self/table:12");
}

#[tokio::test]
async fn a_staff_bearer_is_forwarded_instead_of_the_store_token() {
    let (field, mut seen) = start_field_stub().await;
    let state = AppState::new(
        RuntimeConfig::for_store(
            format!("http://{field}"),
            OPERATOR_ID.to_owned(),
            STORE_TOKEN.to_owned(),
        ),
        FieldClient::new(format!("http://{field}")).expect("client should build"),
        db::lazy("mysql://root@127.0.0.1:1/field_cafe").expect("pool should build"),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let app_address = listener.local_addr().expect("port");
    tokio::spawn(async move {
        axum::serve(listener, app(state)).await.expect("app served");
    });

    let response = reqwest::Client::new()
        .get(format!("http://{app_address}/v1/menu"))
        .header("authorization", "Bearer staff-token")
        .send()
        .await
        .expect("the app should answer");

    assert_eq!(response.status(), 200);
    let call = seen.recv().await.expect("an upstream call");
    assert_eq!(call.authorization.as_deref(), Some("Bearer staff-token"));
}

#[tokio::test]
async fn the_counter_queue_hides_orders_it_has_finished() {
    let (field, _seen) = start_field_stub().await;

    let (status, open) = call(field, "GET", "/v1/orders", None).await;
    assert_eq!(status, 200);
    assert_eq!(open["orders"].as_array().expect("orders").len(), 1);
    assert_eq!(open["orders"][0]["status"], "placed");

    let (_, all) = call(field, "GET", "/v1/orders?scope=all", None).await;
    assert_eq!(all["orders"].as_array().expect("orders").len(), 2);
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
    // The storefront publishes a product under this name, so it is orderable.
    assert_eq!(latte["orderable"], true);

    let tart = &body["items"][1];
    assert_eq!(tart["published"], false);
    // Registered in the ERP master only: Field's storefront catalogue is a
    // separate store with its own ids, so nothing links the two yet.
    assert_eq!(tart["orderable"], false);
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

    let call = seen.recv().await.expect("the create call");
    assert_eq!(call.path, "/v1/order/products");
    assert_eq!(call.body["status"], "ACTIVE");
    assert_eq!(call.body["publicationStatus"], "PUBLIC");
    assert_eq!(call.body["listPrice"], 480);
    assert_eq!(call.body["billingCycle"], "ONE_TIME");
}

#[tokio::test]
async fn a_public_order_replays_the_first_checkout_for_the_same_idempotency_key() {
    let Ok(base_url) = std::env::var("FIELD_CAFE_TEST_DATABASE_URL") else {
        eprintln!("skipping public idempotency integration: FIELD_CAFE_TEST_DATABASE_URL is unset");
        return;
    };
    let server_url = base_url
        .rsplit_once('/')
        .map(|(server, _)| server.to_owned())
        .unwrap_or(base_url);
    let database = "field_cafe_test_public_order_idempotency";
    let admin = db::connect(&format!("{server_url}/"))
        .await
        .expect("database admin connection");
    sqlx::query(&format!("DROP DATABASE IF EXISTS `{database}`"))
        .execute(&admin)
        .await
        .expect("old public-order test database removed");
    sqlx::query(&format!(
        "CREATE DATABASE `{database}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
    ))
    .execute(&admin)
    .await
    .expect("public-order test database created");
    admin.close().await;

    let pool = db::connect(&format!("{server_url}/{database}"))
        .await
        .expect("public-order test database connection");
    db::migrate(&pool).await.expect("public-order schema");
    let (field, mut seen) = start_field_stub().await;
    let public_token = "public-order-idempotency-token-1234";
    let mut config = RuntimeConfig::for_store(
        format!("http://{field}"),
        OPERATOR_ID.to_owned(),
        STORE_TOKEN.to_owned(),
    );
    config.public_order_entry_points = vec![PublicOrderEntryPointConfig {
        id: "entry-table-12".to_owned(),
        public_token: public_token.to_owned(),
        tenant_id: OPERATOR_ID.to_owned(),
        store_id: "store-main".to_owned(),
        table_id: Some("12".to_owned()),
        store_name: Some("Field Cafe".to_owned()),
        table_name: Some("12番テーブル".to_owned()),
        mode: PublicOrderEntryMode::Qr,
        enabled: true,
        idle_timeout_secs: 90,
        idle_warning_secs: 30,
        session_ttl_secs: 3600,
    }];
    let state = AppState::new(
        config,
        FieldClient::new(format!("http://{field}")).expect("client should build"),
        pool.clone(),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("app bind");
    let app_address = listener.local_addr().expect("app address");
    tokio::spawn(async move {
        axum::serve(listener, app(state)).await.expect("app served");
    });

    let client = reqwest::Client::new();
    let origin = format!("http://{app_address}");
    let session = client
        .post(format!("{origin}/v1/public/order-sessions"))
        .header("origin", &origin)
        .json(&json!({ "publicToken": public_token }))
        .send()
        .await
        .expect("session response");
    assert_eq!(session.status(), StatusCode::CREATED);
    let cookie = session
        .headers()
        .get("set-cookie")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .expect("session cookie")
        .to_owned();

    let order_body = json!({
        "customerName": "山田",
        "items": [{ "productId": "pd_latte", "quantity": 1 }]
    });
    for _ in 0..2 {
        let response = client
            .post(format!("{origin}/v1/public/order-sessions/current/orders"))
            .header("origin", &origin)
            .header("cookie", &cookie)
            .header("idempotency-key", "same-public-order-key")
            .json(&order_body)
            .send()
            .await
            .expect("order response");
        assert_eq!(response.status(), StatusCode::CREATED);
        let body = response.json::<Value>().await.expect("order JSON");
        assert_eq!(body["orderId"], "co_placed");
    }

    assert_eq!(
        seen.recv().await.expect("cart request").path,
        "/v1/storekit/carts"
    );
    assert_eq!(
        seen.recv().await.expect("item request").path,
        "/v1/storekit/carts/cart_1/items"
    );
    assert_eq!(
        seen.recv().await.expect("checkout request").path,
        "/v1/storekit/checkout_sessions"
    );
    assert!(seen.try_recv().is_err(), "replay must not call Field again");
    pool.close().await;
}
