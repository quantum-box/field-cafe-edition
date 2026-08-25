//! 受付と顧客管理の統合テスト。
//!
//! お客さま本体は TACHYON Field にあるため、Field の代役を立てて動かす。
//! 代役の挙動は `tachyon-field.openapi.yaml` の `/v1/storekit/customers` に
//! 合わせてある——とくに「候補を返すだけで名寄せはしない」点は、このアプリの
//! 判断を試すうえで欠かせない。
//!
//! 愛犬と来場受付は MySQL に保存するので、`FIELD_CAFE_TEST_DATABASE_URL` を
//! 設定して実行する。未設定のときは各テストが理由を表示してスキップする
//! （CI では必ず設定する）。
//!
//! ```bash
//! mise run db:up
//! FIELD_CAFE_TEST_DATABASE_URL=mysql://root:fieldcafe@127.0.0.1:13306/field_cafe cargo test
//! ```

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
};

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, Request, StatusCode},
    routing::get,
    Json, Router,
};
use field_cafe_edition::{app, config::RuntimeConfig, db, field::FieldClient, AppState};
use http_body_util::BodyExt;
use serde_json::{json, Map, Value};
use tokio::net::TcpListener;
use tower::ServiceExt;

const OPERATOR_ID: &str = "tn_01hjjn348rn3t49zz6hvmfq67p";
const STORE_TOKEN: &str = "store-token";

// ── TACHYON Field の代役 ────────────────────────────────────────────────

#[derive(Clone, Default)]
struct FieldStub {
    customers: Arc<Mutex<Vec<Value>>>,
}

impl FieldStub {
    fn all(&self) -> Vec<Value> {
        self.customers.lock().expect("stub lock").clone()
    }

    fn count(&self) -> usize {
        self.all().len()
    }
}

fn digits(value: &str) -> String {
    value.chars().filter(char::is_ascii_digit).collect()
}

fn text(customer: &Value, key: &str) -> String {
    customer[key].as_str().unwrap_or_default().to_owned()
}

async fn stub_list(
    State(stub): State<FieldStub>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let items: Vec<Value> = stub
        .all()
        .into_iter()
        .filter(|customer| match query.get("email") {
            // メールは完全一致。
            Some(email) => text(customer, "email") == *email,
            None => true,
        })
        .filter(|customer| match query.get("phone") {
            // 区切り文字は両側で無視して部分一致。
            Some(phone) => digits(&text(customer, "phone")).contains(&digits(phone)),
            None => true,
        })
        .filter(|customer| match query.get("name") {
            // 表示名とふりがなのどちらかに部分一致。
            Some(name) => {
                text(customer, "name").contains(name) || text(customer, "name_kana").contains(name)
            }
            None => true,
        })
        .collect();

    Json(json!({
        "items": items,
        "limit": 100,
        "offset": 0,
        "has_more": false,
    }))
}

async fn stub_create(State(stub): State<FieldStub>, Json(body): Json<Value>) -> Json<Value> {
    let mut customers = stub.customers.lock().expect("stub lock");
    let customer = json!({
        "id": format!("cus_{}", customers.len() + 1),
        "name": body["name"],
        "name_kana": body.get("name_kana").cloned().unwrap_or(Value::Null),
        "phone": body.get("phone").cloned().unwrap_or(Value::Null),
        // Field は未登録のメールを空文字で返す。
        "email": body.get("email").and_then(Value::as_str).unwrap_or_default(),
    });
    customers.push(customer.clone());
    Json(customer)
}

async fn stub_get(
    State(stub): State<FieldStub>,
    Path(customer_id): Path<String>,
) -> Result<Json<Value>, StatusCode> {
    stub.all()
        .into_iter()
        .find(|customer| text(customer, "id") == customer_id)
        .map(Json)
        .ok_or(StatusCode::NOT_FOUND)
}

/// Field の更新は、送られた項目だけを差し替える。
async fn stub_update(
    State(stub): State<FieldStub>,
    Path(customer_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    let mut customers = stub.customers.lock().expect("stub lock");
    let customer = customers
        .iter_mut()
        .find(|customer| text(customer, "id") == customer_id)
        .ok_or(StatusCode::NOT_FOUND)?;

    let patch = body.as_object().cloned().unwrap_or_else(Map::new);
    for (key, value) in patch {
        customer[key] = value;
    }
    Ok(Json(customer.clone()))
}

async fn start_field_stub() -> (SocketAddr, FieldStub) {
    let stub = FieldStub::default();
    let router = Router::new()
        .route("/v1/storekit/customers", get(stub_list).post(stub_create))
        .route(
            "/v1/storekit/customers/{customer_id}",
            get(stub_get).post(stub_update),
        )
        .with_state(stub.clone());

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("the stub should bind an ephemeral port");
    let address = listener.local_addr().expect("the port should be readable");
    tokio::spawn(async move {
        axum::serve(listener, router).await.expect("stub served");
    });

    (address, stub)
}

// ── テスト用のアプリ ────────────────────────────────────────────────────

struct TestApp {
    router: Router,
    field: FieldStub,
}

impl TestApp {
    async fn request(&self, request: Request<Body>) -> (StatusCode, Value) {
        let response = self.router.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let json = if body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&body).unwrap_or(Value::Null)
        };
        (status, json)
    }

    async fn get(&self, uri: &str) -> (StatusCode, Value) {
        self.request(Request::get(uri).body(Body::empty()).unwrap())
            .await
    }

    async fn post_reception(&self, payload: &Value) -> (StatusCode, Value) {
        self.request(
            Request::post("/v1/receptions")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(payload.to_string()))
                .unwrap(),
        )
        .await
    }
}

/// テストごとに専用のデータベースを作り直し、Field の代役を1つ立てる。
async fn setup(name: &str) -> Option<TestApp> {
    let Ok(base_url) = std::env::var("FIELD_CAFE_TEST_DATABASE_URL") else {
        eprintln!(
            "skipping {name}: FIELD_CAFE_TEST_DATABASE_URL が未設定です（tests/api.rs 冒頭の手順を参照）"
        );
        return None;
    };

    let server_url = base_url
        .rsplit_once('/')
        .map(|(server, _database)| server.to_owned())
        .unwrap_or(base_url);
    let database = format!("field_cafe_test_{name}");

    let admin = db::connect(&format!("{server_url}/")).await.unwrap();
    sqlx::query(&format!("DROP DATABASE IF EXISTS `{database}`"))
        .execute(&admin)
        .await
        .unwrap();
    sqlx::query(&format!(
        "CREATE DATABASE `{database}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
    ))
    .execute(&admin)
    .await
    .unwrap();
    admin.close().await;

    let pool = db::connect(&format!("{server_url}/{database}"))
        .await
        .unwrap();
    db::migrate(&pool).await.unwrap();

    let (field_address, field) = start_field_stub().await;
    let state = AppState::new(
        RuntimeConfig::for_store(
            format!("http://{field_address}"),
            OPERATOR_ID.to_owned(),
            STORE_TOKEN.to_owned(),
        ),
        FieldClient::new(format!("http://{field_address}")).expect("client should build"),
        pool,
    );

    Some(TestApp {
        router: app(state),
        field,
    })
}

macro_rules! test_app {
    ($name:literal) => {
        match setup($name).await {
            Some(app) => app,
            None => return,
        }
    };
}

fn reception(phone: &str, dogs: usize) -> Value {
    let dogs = (0..dogs)
        .map(|index| {
            json!({
                "name": format!("モカ{index}"),
                "breed": "トイプードル",
                "ageYears": 3,
                "sex": "female"
            })
        })
        .collect::<Vec<_>>();

    json!({
        "owner": {
            "name": "山田 花子",
            "nameKana": "ヤマダ ハナコ",
            "phone": phone,
            "email": "hanako@example.com"
        },
        "dogs": dogs,
        "confirmedRules": ["vaccination", "health", "supervision", "manners"]
    })
}

// ── 受付 ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn health_reports_that_the_database_is_reachable() {
    let app = test_app!("health");

    let (status, body) = app.get("/healthz").await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["status"], "ok");
    assert_eq!(body["service"], "field-cafe-api");
    assert_eq!(body["database"], "ok");
}

#[tokio::test]
async fn reception_form_publishes_the_courses_and_rules_the_ui_renders() {
    let app = test_app!("reception_form");

    let (status, body) = app.get("/v1/reception-form").await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["courses"][0]["dogCount"], 1);
    assert_eq!(body["courses"][0]["amount"], 1_600);
    assert_eq!(body["courses"][1]["dogCount"], 2);
    assert_eq!(body["courses"][1]["amount"], 2_600);
    assert_eq!(body["rules"].as_array().unwrap().len(), 4);
    assert_eq!(body["rules"][0]["id"], "vaccination");
    assert_eq!(
        body["limits"]["dogAgeYears"],
        json!({ "min": 0, "max": 30 })
    );
    assert_eq!(
        body["limits"]["phoneDigits"],
        json!({ "min": 10, "max": 11 })
    );
}

#[tokio::test]
async fn accepts_one_dog_and_issues_the_first_number_of_the_day() {
    let app = test_app!("one_dog");

    let (status, body) = app.post_reception(&reception("090-1111-0001", 1)).await;

    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(body["status"], "accepted");
    assert_eq!(body["receptionNumber"], "RCP-0001");
    assert_eq!(body["dogCount"], 1);
    assert_eq!(body["totalAmount"], 1_600);
    assert_eq!(body["customer"]["name"], "山田 花子");
    assert_eq!(body["dogs"][0]["name"], "モカ0");
}

#[tokio::test]
async fn registers_the_guest_in_the_field_customer_ledger() {
    let app = test_app!("field_ledger");

    let (_, body) = app.post_reception(&reception("090-1111-0002", 1)).await;

    let customers = app.field.all();
    assert_eq!(customers.len(), 1, "Field に1件だけ登録される");
    assert_eq!(customers[0]["name"], "山田 花子");
    assert_eq!(customers[0]["name_kana"], "ヤマダ ハナコ");
    assert_eq!(customers[0]["phone"], "090-1111-0002");
    assert_eq!(customers[0]["email"], "hanako@example.com");
    // 受付が持つのは Field の顧客 ID だけで、台帳の複製ではない。
    assert_eq!(body["customer"]["customerId"], customers[0]["id"]);
}

#[tokio::test]
async fn numbers_receptions_sequentially_within_the_business_day() {
    let app = test_app!("sequential_numbers");

    let (_, first) = app.post_reception(&reception("090-2222-0001", 1)).await;
    let (_, second) = app.post_reception(&reception("090-2222-0002", 2)).await;

    assert_eq!(first["receptionNumber"], "RCP-0001");
    assert_eq!(second["receptionNumber"], "RCP-0002");
    assert_eq!(second["totalAmount"], 2_600);
}

#[tokio::test]
async fn stores_the_reception_so_it_can_be_read_back() {
    let app = test_app!("read_back");

    let (_, created) = app.post_reception(&reception("090-3333-0001", 2)).await;
    let (status, body) = app.get("/v1/receptions").await;

    assert_eq!(status, StatusCode::OK);
    let listed = &body["receptions"][0];
    assert_eq!(listed["receptionId"], created["receptionId"]);
    assert_eq!(listed["receptionNumber"], "RCP-0001");
    assert_eq!(listed["totalAmount"], 2_600);
    assert_eq!(listed["customer"]["phone"], "090-3333-0001");
    assert_eq!(listed["dogs"].as_array().unwrap().len(), 2);
    assert_eq!(listed["dogs"][0]["breed"], "トイプードル");
    assert_eq!(
        listed["confirmedRules"],
        json!(["vaccination", "health", "supervision", "manners"])
    );
}

// ── Field の顧客台帳との突き合わせ ──────────────────────────────────────

#[tokio::test]
async fn reuses_the_field_customer_when_the_same_guest_returns() {
    let app = test_app!("returning_guest");

    app.post_reception(&reception("090-4444-0001", 1)).await;
    // ハイフンの有無が違っても同じお客さまとして扱う。
    app.post_reception(&reception("09044440001", 1)).await;

    assert_eq!(app.field.count(), 1, "Field に重複登録しない");

    let (status, body) = app.get("/v1/customers").await;
    assert_eq!(status, StatusCode::OK);
    let customers = body["customers"].as_array().unwrap();
    assert_eq!(customers.len(), 1);
    assert_eq!(customers[0]["visitCount"], 2);
    assert_eq!(customers[0]["totalAmount"], 3_200);
    // 同じ名前の愛犬は重複登録しない。
    assert_eq!(customers[0]["dogs"].as_array().unwrap().len(), 1);
}

/// Field は「候補」を返すだけで名寄せしない。世帯で電話番号を共有する二人を
/// ひとりにまとめてしまわないこと。
#[tokio::test]
async fn keeps_two_people_sharing_a_phone_number_apart() {
    let app = test_app!("household_phone");

    app.post_reception(&reception("090-5555-0001", 1)).await;
    let mut partner = reception("090-5555-0001", 1);
    partner["owner"]["name"] = json!("山田 太郎");
    partner["owner"]["nameKana"] = json!("ヤマダ タロウ");
    app.post_reception(&partner).await;

    assert_eq!(app.field.count(), 2, "別のお客さまとして登録する");

    let (_, body) = app.get("/v1/customers").await;
    assert_eq!(body["customers"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn matches_a_returning_guest_who_spaced_their_name_differently() {
    let app = test_app!("name_spacing");

    app.post_reception(&reception("090-5555-1234", 1)).await;
    let mut again = reception("090-5555-1234", 1);
    again["owner"]["name"] = json!("山田花子");
    app.post_reception(&again).await;

    assert_eq!(app.field.count(), 1);
}

#[tokio::test]
async fn never_clears_a_ledger_entry_by_leaving_a_field_blank() {
    let app = test_app!("keeps_optional");

    app.post_reception(&reception("090-4444-1234", 1)).await;
    let mut second = reception("090-4444-1234", 1);
    second["owner"]["email"] = Value::Null;
    app.post_reception(&second).await;

    let customers = app.field.all();
    assert_eq!(customers.len(), 1);
    assert_eq!(customers[0]["email"], "hanako@example.com");
}

// ── 顧客管理 ────────────────────────────────────────────────────────────

#[tokio::test]
async fn searches_customers_by_name_kana_and_phone() {
    let app = test_app!("search");

    app.post_reception(&reception("090-5555-0002", 1)).await;

    for query in ["山田", "ヤマダ", "5555", "090-5555-0002"] {
        let (status, body) = app.get(&format!("/v1/customers?query={query}")).await;
        assert_eq!(status, StatusCode::OK, "query={query}");
        assert_eq!(
            body["customers"].as_array().unwrap().len(),
            1,
            "query={query} で見つからない"
        );
    }

    let (_, body) = app.get("/v1/customers?query=該当なし").await;
    assert!(body["customers"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn returns_a_customer_with_their_dogs_and_visit_history() {
    let app = test_app!("customer_detail");

    let (_, created) = app.post_reception(&reception("090-6666-0001", 2)).await;
    let customer_id = created["customer"]["customerId"].as_str().unwrap();

    let (status, body) = app.get(&format!("/v1/customers/{customer_id}")).await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["customerId"], customer_id);
    assert_eq!(body["nameKana"], "ヤマダ ハナコ");
    assert_eq!(body["visitCount"], 1);
    assert_eq!(body["dogs"].as_array().unwrap().len(), 2);
    assert_eq!(body["receptions"][0]["receptionNumber"], "RCP-0001");
}

#[tokio::test]
async fn reports_a_missing_customer_in_japanese() {
    let app = test_app!("customer_missing");

    let (status, body) = app.get("/v1/customers/cus_missing").await;

    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"], "not_found");
    assert_eq!(body["message"], "該当する顧客が見つかりませんでした。");
}

#[tokio::test]
async fn summarises_today_for_the_staff_screen() {
    let app = test_app!("dashboard");

    app.post_reception(&reception("090-7777-0001", 1)).await;
    app.post_reception(&reception("090-7777-0002", 2)).await;
    // 同じ方の2回目は、来場者数としては1名のまま。
    app.post_reception(&reception("090-7777-0001", 1)).await;

    let (status, body) = app.get("/v1/dashboard").await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["today"]["receptionCount"], 3);
    assert_eq!(body["today"]["dogCount"], 4);
    assert_eq!(body["today"]["totalAmount"], 5_800);
    assert_eq!(body["today"]["guestCount"], 2);
    assert_eq!(body["today"]["firstVisitCount"], 2);
}

#[tokio::test]
async fn filters_receptions_by_customer() {
    let app = test_app!("filter_by_customer");

    let (_, first) = app.post_reception(&reception("090-8888-0001", 1)).await;
    app.post_reception(&reception("090-8888-0002", 1)).await;
    let customer_id = first["customer"]["customerId"].as_str().unwrap();

    let (_, body) = app
        .get(&format!("/v1/receptions?customerId={customer_id}"))
        .await;

    let receptions = body["receptions"].as_array().unwrap();
    assert_eq!(receptions.len(), 1);
    assert_eq!(receptions[0]["customer"]["customerId"], customer_id);
}

#[tokio::test]
async fn rejects_a_limit_outside_the_supported_range() {
    let app = test_app!("limit_range");

    let (status, body) = app.get("/v1/receptions?limit=1000").await;

    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "invalid_request");
    assert_eq!(body["message"], "limit は200以下で指定してください。");
}

// ── 受付の検証 ──────────────────────────────────────────────────────────

#[tokio::test]
async fn rejects_dog_counts_that_are_not_on_the_price_list() {
    let app = test_app!("dog_count");

    for count in [0, 3] {
        let (status, body) = app.post_reception(&reception("090-9999-0001", count)).await;

        assert_eq!(status, StatusCode::BAD_REQUEST, "count={count}");
        assert_eq!(body["error"], "invalid_reception");
        assert_eq!(
            body["message"],
            "ご利用いただけるのは愛犬1〜2頭です。頭数を選び直してください。"
        );
    }
}

#[tokio::test]
async fn rejects_incomplete_owner_details_in_japanese() {
    let app = test_app!("owner_details");

    let cases = [
        ("name", json!("   "), "お名前を入力してください。"),
        ("nameKana", json!(""), "ふりがなを入力してください。"),
        ("phone", json!("  "), "電話番号を入力してください。"),
        (
            "phone",
            json!("0120"),
            "電話番号は市外局番からの10桁または11桁を、数字とハイフンで入力してください。",
        ),
        (
            "email",
            json!("not-an-email"),
            "メールアドレスの形式をご確認ください。",
        ),
    ];

    for (field, value, expected) in cases {
        let mut payload = reception("090-1010-0001", 1);
        payload["owner"][field] = value.clone();

        let (status, body) = app.post_reception(&payload).await;

        assert_eq!(status, StatusCode::BAD_REQUEST, "field={field}");
        assert_eq!(body["message"], expected, "field={field}");
    }
}

#[tokio::test]
async fn rejects_incomplete_dog_details_in_japanese() {
    let app = test_app!("dog_details");

    let cases = [
        (
            "name",
            json!(" "),
            "2頭目の愛犬のお名前を入力してください。",
        ),
        ("breed", json!(""), "2頭目の犬種を入力してください。"),
        (
            "ageYears",
            json!(300),
            "2頭目の年齢は0〜30歳の範囲で入力してください。",
        ),
        (
            "ageYears",
            json!(-1),
            "2頭目の年齢は0〜30歳の範囲で入力してください。",
        ),
        ("sex", json!("unknown"), "2頭目の性別を選択してください。"),
        ("sex", json!(""), "2頭目の性別を選択してください。"),
    ];

    for (field, value, expected) in cases {
        let mut payload = reception("090-1111-1111", 2);
        payload["dogs"][1][field] = value.clone();

        let (status, body) = app.post_reception(&payload).await;

        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "field={field} value={value}"
        );
        assert_eq!(body["message"], expected, "field={field} value={value}");
    }
}

#[tokio::test]
async fn never_leaks_the_internal_deserialisation_error_to_the_guest() {
    let app = test_app!("no_leak");

    let (status, body) = app
        .request(
            Request::post("/v1/receptions")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{\"owner\":{}}"))
                .unwrap(),
        )
        .await;

    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        body["message"],
        "受付内容を読み取れませんでした。入力内容をご確認ください。"
    );
    assert!(
        !body["message"].as_str().unwrap().contains("deserialize"),
        "内部エラーが露出している"
    );
}

#[tokio::test]
async fn requires_every_rule_rather_than_a_count() {
    let app = test_app!("rules");

    let cases = [
        (
            json!(["vaccination", "health", "supervision"]),
            "ご利用前の確認事項をすべてご確認ください。",
        ),
        (
            json!(["vaccination", "vaccination", "vaccination", "vaccination"]),
            "ご利用前の確認事項をすべてご確認ください。",
        ),
        (
            json!(["x", "x", "x", "x"]),
            "ご利用前の確認事項の内容が正しくありません。最初の画面からやり直してください。",
        ),
    ];

    for (confirmed, expected) in cases {
        let mut payload = reception("090-1212-0001", 1);
        payload["confirmedRules"] = confirmed.clone();

        let (status, body) = app.post_reception(&payload).await;

        assert_eq!(status, StatusCode::BAD_REQUEST, "rules={confirmed}");
        assert_eq!(body["message"], expected, "rules={confirmed}");
    }
}

/// 検証は Field へ問い合わせる前に行う。断る受付で台帳を汚さない。
#[tokio::test]
async fn writes_nothing_anywhere_when_the_reception_is_rejected() {
    let app = test_app!("no_partial_write");

    let mut payload = reception("090-1313-0001", 1);
    payload["dogs"][0]["ageYears"] = json!(300);
    app.post_reception(&payload).await;

    let (_, receptions) = app.get("/v1/receptions").await;

    assert_eq!(app.field.count(), 0, "Field に顧客を作らない");
    assert!(receptions["receptions"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn cors_allows_the_desktop_and_browser_origins() {
    let app = test_app!("cors");

    let (status, _) = app
        .request(
            Request::builder()
                .method("OPTIONS")
                .uri("/v1/receptions")
                .header(header::ORIGIN, "http://127.0.0.1:5173")
                .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "content-type")
                .body(Body::empty())
                .unwrap(),
        )
        .await;

    assert_eq!(status, StatusCode::OK);
}
