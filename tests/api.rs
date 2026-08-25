//! API の統合テスト。
//!
//! MySQL が必要なので `FIELD_CAFE_TEST_DATABASE_URL` を設定して実行する。
//! 未設定のときは各テストが理由を表示してスキップする（CI では必ず設定する）。
//!
//! ```bash
//! docker run -d --name field-cafe-mysql -e MYSQL_ROOT_PASSWORD=fieldcafe \
//!   -e MYSQL_DATABASE=field_cafe -p 13306:3306 mysql:8.4
//! FIELD_CAFE_TEST_DATABASE_URL=mysql://root:fieldcafe@127.0.0.1:13306/field_cafe cargo test
//! ```

use axum::{
    body::Body,
    http::{header, Request, StatusCode},
    Router,
};
use field_cafe_edition::{app, db, AppState};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

struct TestApp {
    router: Router,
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

/// テストごとに専用のデータベースを作り直す。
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

    Some(TestApp {
        router: app(AppState::new(pool)),
    })
}

/// テストが DB を必要とし、環境変数が無いときに早期 return するためのマクロ。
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
            "email": "hanako@example.com",
            "address": "東京都渋谷区1-2-3"
        },
        "dogs": dogs,
        "confirmedRules": ["vaccination", "health", "supervision", "manners"]
    })
}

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
    assert!(body["rules"][0]["title"]
        .as_str()
        .unwrap()
        .contains("ワクチン"));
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

#[tokio::test]
async fn matches_returning_guests_on_their_phone_number() {
    let app = test_app!("returning_guest");

    app.post_reception(&reception("090-4444-0001", 1)).await;
    // ハイフンの有無が違っても同じお客さまとして扱う。
    let mut second = reception("09044440001", 1);
    second["owner"]["address"] = json!("神奈川県横浜市4-5-6");
    app.post_reception(&second).await;

    let (status, body) = app.get("/v1/customers").await;

    assert_eq!(status, StatusCode::OK);
    let customers = body["customers"].as_array().unwrap();
    assert_eq!(customers.len(), 1);
    assert_eq!(customers[0]["visitCount"], 2);
    assert_eq!(customers[0]["totalAmount"], 3_200);
    assert_eq!(customers[0]["address"], "神奈川県横浜市4-5-6");
    // 同じ名前の愛犬は重複登録しない。
    assert_eq!(customers[0]["dogs"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn keeps_optional_details_when_a_later_reception_omits_them() {
    let app = test_app!("keeps_optional");

    app.post_reception(&reception("090-4444-1234", 1)).await;
    let mut second = reception("090-4444-1234", 1);
    second["owner"]["email"] = Value::Null;
    second["owner"]["address"] = json!("");
    app.post_reception(&second).await;

    let (_, body) = app.get("/v1/customers").await;

    assert_eq!(body["customers"][0]["email"], "hanako@example.com");
    assert_eq!(body["customers"][0]["address"], "東京都渋谷区1-2-3");
}

#[tokio::test]
async fn searches_customers_by_name_kana_and_phone() {
    let app = test_app!("search");

    app.post_reception(&reception("090-5555-0001", 1)).await;

    for query in ["山田", "ヤマダ", "5555", "090-5555-0001"] {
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
    let customer_id = created["customer"]["customerId"].as_u64().unwrap();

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

    let (status, body) = app.get("/v1/customers/999999").await;

    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"], "not_found");
    assert_eq!(body["message"], "該当する顧客が見つかりませんでした。");
}

#[tokio::test]
async fn summarises_today_for_the_staff_screen() {
    let app = test_app!("dashboard");

    app.post_reception(&reception("090-7777-0001", 1)).await;
    app.post_reception(&reception("090-7777-0002", 2)).await;

    let (status, body) = app.get("/v1/dashboard").await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["today"]["receptionCount"], 2);
    assert_eq!(body["today"]["dogCount"], 3);
    assert_eq!(body["today"]["totalAmount"], 4_200);
    assert_eq!(body["customerCount"], 2);
    assert_eq!(body["newCustomerCount"], 2);
}

#[tokio::test]
async fn filters_receptions_by_customer() {
    let app = test_app!("filter_by_customer");

    let (_, first) = app.post_reception(&reception("090-8888-0001", 1)).await;
    app.post_reception(&reception("090-8888-0002", 1)).await;
    let customer_id = first["customer"]["customerId"].as_u64().unwrap();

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
    let message = body["message"].as_str().unwrap();
    assert!(!message.contains("deserialize"), "内部エラーが露出している");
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

#[tokio::test]
async fn stores_nothing_when_the_reception_is_rejected() {
    let app = test_app!("no_partial_write");

    let mut payload = reception("090-1313-0001", 1);
    payload["dogs"][0]["ageYears"] = json!(300);
    app.post_reception(&payload).await;

    let (_, customers) = app.get("/v1/customers").await;
    let (_, receptions) = app.get("/v1/receptions").await;

    assert!(customers["customers"].as_array().unwrap().is_empty());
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
