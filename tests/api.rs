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
    http::{header, HeaderValue, Request, StatusCode},
    routing::{get, post},
    Json, Router,
};
use field_cafe_edition::{
    app, auth::TachyonAuth, config::RuntimeConfig, db, field::FieldClient, AppState,
};
use http_body_util::BodyExt;
use serde_json::{json, Map, Value};
use tokio::net::TcpListener;
use tower::ServiceExt;

const OPERATOR_ID: &str = "tn_01hjjn348rn3t49zz6hvmfq67p";
/// A second店舗 the same signed-in person also belongs to. One deployment
/// serves both, and neither may see the other's dogs or receptions.
const OTHER_OPERATOR_ID: &str = "tn_01other0store000000000000";

// ── TACHYON Field の代役 ────────────────────────────────────────────────

#[derive(Clone, Default)]
struct FieldStub {
    customers: Arc<Mutex<Vec<Value>>>,
    registrations: Arc<Mutex<Vec<Value>>>,
    checkouts: Arc<Mutex<Vec<Value>>>,
    omit_customer_id: Arc<Mutex<bool>>,
    assignments: Arc<Mutex<AssignmentStub>>,
    receipts: Arc<Mutex<std::collections::HashMap<String, (Value, Value)>>>,
    subjects: Arc<Mutex<std::collections::HashMap<String, Vec<Value>>>>,
    fail_membership: Arc<Mutex<bool>>,
    fail_after_membership_commit: Arc<Mutex<bool>>,
    usage_receipts: Arc<Mutex<UsageReceipts>>,
    usage_requests: Arc<Mutex<Vec<Value>>>,
    /// Field の画面で直接登録された利用受付。(店舗, 受付) の組で持つ。
    direct_usage: Arc<Mutex<Vec<(String, Value)>>>,
    drop_usage_response: Arc<Mutex<bool>>,
    allow_missing_phone: Arc<Mutex<bool>>,
    require_plan: Arc<Mutex<bool>>,
    require_credential: Arc<Mutex<bool>>,
    credentials: Arc<Mutex<std::collections::HashMap<String, Vec<Value>>>>,
    plans: Arc<Mutex<std::collections::HashMap<String, Value>>>,
    customer_custom_values: Arc<Mutex<std::collections::HashMap<String, Value>>>,
    /// 台帳への書き込みを 500 で落とす。上流の不調を再現するときに立てる。
    fail_writes: Arc<Mutex<bool>>,
}

#[derive(Default)]
struct AssignmentStub {
    customer_id: Option<String>,
    version: u64,
    changes: Vec<(Value, Value)>,
}

type UsageReceipts = std::collections::HashMap<(String, String), (Value, Value)>;

impl FieldStub {
    fn all(&self) -> Vec<Value> {
        self.customers.lock().expect("stub lock").clone()
    }

    fn count(&self) -> usize {
        self.all().len()
    }

    fn set_failing(&self, failing: bool) {
        *self.fail_writes.lock().expect("stub lock") = failing;
    }

    fn failing(&self) -> bool {
        *self.fail_writes.lock().expect("stub lock")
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

async fn stub_create(
    State(stub): State<FieldStub>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    if stub.failing() {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    }
    let mut customers = stub.customers.lock().expect("stub lock");
    let customer = json!({
        "id": format!("cus_{}", customers.len() + 1),
        "name": body["name"],
        "address": body.get("address").cloned().unwrap_or(Value::Null),
        "name_kana": body.get("name_kana").cloned().unwrap_or(Value::Null),
        "phone": body.get("phone").cloned().unwrap_or(Value::Null),
        // Field は未登録のメールを空文字で返す。
        "email": body.get("email").and_then(Value::as_str).unwrap_or_default(),
    });
    customers.push(customer.clone());
    Ok(Json(customer))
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
    if stub.failing() {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    }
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

/// 店舗の公開プロフィール。事前受付の URL が名乗る店舗が実在するかは、これで
/// 確かめる（ADR-0004）。テストで使う2店舗だけを知っている。
/// Field の公開会員登録の入力定義。もう一方の店舗だけが、お客さま自身の入力で
/// 住所を必須にしている（スタッフ入力では任意）。
async fn stub_registration_form(Path(tenant_id): Path<String>) -> Result<Json<Value>, StatusCode> {
    let address_for_guests = match tenant_id.as_str() {
        OPERATOR_ID => false,
        OTHER_OPERATOR_ID => true,
        _ => return Err(StatusCode::NOT_FOUND),
    };
    Ok(Json(json!({
        "consentItems": [],
        "receptionFields": [
            {"fieldKey": "customer_name_kana", "enabled": true, "label": "ふりがな", "requiredForSelfEntry": false},
            {"fieldKey": "customer_address", "enabled": true, "label": "ご住所", "requiredForSelfEntry": address_for_guests},
            {"fieldKey": "customer_birth_date", "enabled": !address_for_guests, "label": "生年月日", "requiredForSelfEntry": false},
            {"fieldKey": "subject_birth_date", "enabled": true, "label": "誕生日", "requiredForSelfEntry": false},
            {"fieldKey": "subject_note", "enabled": true, "label": "備考", "requiredForSelfEntry": true}
        ]
    })))
}

async fn stub_store_profile(Path(tenant_id): Path<String>) -> Result<Json<Value>, StatusCode> {
    match tenant_id.as_str() {
        OPERATOR_ID => Ok(Json(json!({ "displayName": "Bernard Square" }))),
        OTHER_OPERATOR_ID => Ok(Json(json!({ "displayName": "Other Store" }))),
        _ => Err(StatusCode::NOT_FOUND),
    }
}

async fn stub_membership_consents() -> Json<Value> {
    Json(json!({"items": []}))
}

async fn stub_membership_view(
    State(stub): State<FieldStub>,
    Path(customer_id): Path<String>,
) -> Result<Json<Value>, StatusCode> {
    let customer = stub
        .all()
        .into_iter()
        .find(|customer| customer["id"] == customer_id)
        .ok_or(StatusCode::NOT_FOUND)?;
    let subjects = stub
        .subjects
        .lock()
        .unwrap()
        .get(&customer_id)
        .cloned()
        .unwrap_or_default();
    let active_plan = stub.plans.lock().unwrap().get(&customer_id).cloned();
    let credentials = stub
        .credentials
        .lock()
        .unwrap()
        .get(&customer_id)
        .cloned()
        .unwrap_or_default();
    Ok(Json(
        json!({"customer": customer, "subjects": subjects, "activePlan": active_plan, "credentials": credentials}),
    ))
}

async fn stub_register_membership(
    State(stub): State<FieldStub>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    if *stub.require_plan.lock().unwrap()
        && body.get("planId").is_none()
        && body.get("reuseExistingPlanId").is_none()
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    if *stub.require_credential.lock().unwrap()
        && body["credentials"].as_array().is_none_or(Vec::is_empty)
        && body["reuseExistingCredentialIds"]
            .as_array()
            .is_none_or(Vec::is_empty)
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    if stub.failing() || *stub.fail_membership.lock().unwrap() {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    }
    let key = body["requestKey"].as_str().map(str::to_owned);
    if let Some(key) = key.as_ref() {
        if let Some((original, response)) = stub.receipts.lock().unwrap().get(key) {
            return if original == &body {
                Ok(Json(response.clone()))
            } else {
                Err(StatusCode::CONFLICT)
            };
        }
    }
    let customer = if let Some(id) = body["customerId"].as_str() {
        stub.all()
            .into_iter()
            .find(|customer| customer["id"] == id)
            .ok_or(StatusCode::NOT_FOUND)?
    } else {
        let input = &body["customer"];
        let address = if input["address"].is_object() {
            json!({
                "postal_code": input["address"]["postalCode"], "state": input["address"]["state"],
                "city": input["address"]["city"], "address1": input["address"]["address1"], "address2": input["address"]["address2"],
            })
        } else {
            Value::Null
        };
        stub_create(
            State(stub.clone()),
            Json(
                json!({"name": input["name"], "name_kana": input["nameKana"],
            "phone": input["phone"], "email": input["email"], "address": address}),
            ),
        )
        .await?
        .0
    };
    let id = customer["id"].as_str().unwrap().to_owned();
    if let Some(expected) = body["reuseExistingPlanId"].as_str() {
        if stub
            .plans
            .lock()
            .unwrap()
            .get(&id)
            .and_then(|plan| plan["id"].as_str())
            .is_none_or(|id| id != expected)
        {
            return Err(StatusCode::CONFLICT);
        }
    }
    if let Some(ids) = body["reuseExistingCredentialIds"].as_array() {
        let all = stub.credentials.lock().unwrap();
        let mut seen = std::collections::HashSet::new();
        if ids.is_empty()
            || ids.iter().any(|value| {
                value.as_str().is_none_or(|id_value| {
                    !seen.insert(id_value)
                        || !all.get(&id).is_some_and(|values| {
                            values
                                .iter()
                                .any(|item| item["id"] == id_value && item["archived"] == false)
                        })
                })
            })
        {
            return Err(StatusCode::CONFLICT);
        }
    }
    if let Some(updates) = body["updateExistingCredentials"].as_array() {
        let mut records = stub.credentials.lock().unwrap();
        let all = records.get_mut(&id).ok_or(StatusCode::CONFLICT)?;
        for update in updates {
            let record = all
                .iter_mut()
                .find(|value| {
                    value["id"] == update["id"]
                        && value["archived"] == false
                        && value["updatedAt"] == update["expectedUpdatedAt"]
                })
                .ok_or(StatusCode::CONFLICT)?;
            record["label"] = update["label"].clone();
            record["issuedOn"] = update["issuedOn"].clone();
            record["expiresOn"] = update["expiresOn"].clone();
            record["updatedAt"] = json!("2026-11-01T00:00:00Z");
        }
    }
    let mut stored = stub.subjects.lock().unwrap();
    let subjects = stored.entry(id.clone()).or_default();
    if let Some(ids) = body["reuseExistingSubjectIds"].as_array() {
        let mut seen = std::collections::HashSet::new();
        if ids.is_empty()
            || ids.iter().any(|id| {
                let Some(id) = id.as_str() else { return true };
                !seen.insert(id)
                    || !subjects
                        .iter()
                        .any(|subject| subject["id"] == id && subject["archived"] == false)
            })
        {
            return Err(StatusCode::CONFLICT);
        }
    }
    if let Some(plan_id) = body["planId"].as_str() {
        stub.plans.lock().unwrap().insert(
            id,
            json!({"id":plan_id,"name":"無料会員","feeJpy":0,"active":true}),
        );
    }
    for subject in body["subjects"].as_array().unwrap() {
        let mut subject = subject.clone();
        subject["id"] = json!(format!("csj_test{}", subjects.len()));
        subject["archived"] = json!(false);
        subjects.push(subject);
    }
    let response =
        json!({"customer": customer, "subjects": subjects, "registrationRequestKey": key});
    if let Some(key) = key {
        stub.receipts
            .lock()
            .unwrap()
            .insert(key, (body.clone(), response.clone()));
    }
    stub.registrations.lock().unwrap().push(body);
    if *stub.fail_after_membership_commit.lock().unwrap() {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    }
    Ok(Json(response))
}

async fn stub_assignment(State(stub): State<FieldStub>) -> Json<Value> {
    let assignment = stub.assignments.lock().unwrap();
    Json(json!({"customer_id":assignment.customer_id,"version":assignment.version}))
}

/// 台帳の利用受付を、このアプリが送った分と直接登録された分を合わせて返す。
async fn stub_list_usage_receptions(
    State(stub): State<FieldStub>,
    headers: axum::http::HeaderMap,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let tenant = headers["x-operator-id"].to_str().unwrap().to_owned();
    let bound = |key: &str| {
        chrono::DateTime::parse_from_rfc3339(&query[key]).expect("the range should be RFC 3339")
    };
    let (from, until) = (bound("receivedFrom"), bound("receivedUntil"));
    let mut items: Vec<Value> = stub
        .usage_receipts
        .lock()
        .unwrap()
        .iter()
        .filter(|((owner, _), _)| owner == &tenant)
        .map(|(_, (body, response))| {
            json!({"id":response["id"],"customerId":body["customerId"],"customerName":"Cafe の受付",
                "receivedAt":body["receivedAt"],"note":body["note"],"subjects":[]})
        })
        .collect();
    items.extend(
        stub.direct_usage
            .lock()
            .unwrap()
            .iter()
            .filter(|(owner, _)| owner == &tenant)
            .map(|(_, item)| item.clone()),
    );
    items.retain(|item| {
        let at =
            chrono::DateTime::parse_from_rfc3339(item["receivedAt"].as_str().unwrap()).unwrap();
        from <= at && at < until
    });
    let total = items.len();
    let offset: usize = query["offset"].parse().unwrap();
    let limit: usize = query["limit"].parse().unwrap();
    let page: Vec<Value> = items.into_iter().skip(offset).take(limit).collect();
    Json(json!({"items":page,"limit":limit,"offset":offset,"total":total}))
}

async fn stub_usage_reception(
    State(stub): State<FieldStub>,
    headers: axum::http::HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    let tenant = headers["x-operator-id"].to_str().unwrap().to_owned();
    assert!(!headers["authorization"].is_empty());
    let key = body["requestKey"].as_str().unwrap().to_owned();
    stub.usage_requests.lock().unwrap().push(body.clone());
    let mut receipts = stub.usage_receipts.lock().unwrap();
    if let Some((original, response)) = receipts.get(&(tenant.clone(), key.clone())) {
        return if original == &body {
            Ok(Json(response.clone()))
        } else {
            Err(StatusCode::CONFLICT)
        };
    }
    let response = json!({"id":format!("urc_{}", receipts.len() + 1)});
    receipts.insert((tenant, key), (body, response.clone()));
    if *stub.drop_usage_response.lock().unwrap() {
        return Err(StatusCode::BAD_GATEWAY);
    }
    Ok(Json(response))
}
async fn stub_assignment_history(State(stub): State<FieldStub>) -> Json<Value> {
    let assignment = stub.assignments.lock().unwrap();
    Json(
        json!({"items": assignment.changes.iter().rev().map(|(_, result)| result.clone()).collect::<Vec<_>>(), "has_more":false}),
    )
}
async fn stub_assign_customer(
    State(stub): State<FieldStub>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    let mut assignment = stub.assignments.lock().unwrap();
    if let Some((prior, result)) = assignment
        .changes
        .iter()
        .find(|(prior, _)| prior["request_key"] == body["request_key"])
    {
        return if prior == &body {
            Ok(Json(result.clone()))
        } else {
            Err(StatusCode::CONFLICT)
        };
    }
    if body["expected_version"].as_u64() != Some(assignment.version) {
        return Err(StatusCode::CONFLICT);
    }
    let previous = assignment.customer_id.clone();
    let selected = body["customer_id"].as_str().map(str::to_owned);
    let changed = previous != selected;
    if changed {
        assignment.version += 1;
        assignment.customer_id = selected.clone();
    }
    let result = json!({"id":assignment.changes.len() + 1,"request_key":body["request_key"],"expected_version":body["expected_version"],"result_version":assignment.version,"previous_customer_id":previous,"customer_id":selected,"actor_id":"staff-test","changed":changed,"created_at":"2026-10-30T00:00:00Z"});
    assignment.changes.push((body, result.clone()));
    Ok(Json(result))
}

async fn stub_cart() -> Json<Value> {
    Json(json!({"id":"cart_test"}))
}
async fn stub_checkout_order(
    State(stub): State<FieldStub>,
    Json(body): Json<Value>,
) -> Json<Value> {
    stub.checkouts.lock().unwrap().push(body.clone());
    Json(
        json!({"id":"co_test", "order_number":"SK-test", "status":"placed", "payment_status":"unpaid", "customer_name":body["customer_name"], "customer_id": if *stub.omit_customer_id.lock().unwrap() { Value::Null } else { body["customer_id"].clone() }, "sales_channel_detail":"staff", "total_nanodollar":500000000i64, "discount_nanodollar": if body["coupon_code"].is_string() { 650000000i64 } else { 0 }, "created_at":"2026-10-30T00:00:00Z", "items":[]}),
    )
}

async fn start_field_stub() -> (SocketAddr, FieldStub) {
    let stub = FieldStub::default();
    let router = Router::new()
        .route("/v1/storekit/orders/{order_id}/customer", get(stub_assignment).put(stub_assign_customer))
        .route("/v1/storekit/orders/{order_id}/customer-history", get(stub_assignment_history))
        .route("/v1/storekit/carts", post(stub_cart))
        .route("/v1/storekit/carts/{cart_id}/items", post(stub_cart))
        .route("/v1/storekit/checkout_sessions", post(stub_checkout_order))
        .route("/v1/erp/membership/reception-fields", get(|State(stub): State<FieldStub>| async move {
            let require_phone = !*stub.allow_missing_phone.lock().unwrap();
            let mut items = vec![json!({"fieldKey":"subject_name","label":"愛犬名","enabled":true,"required":true}), json!({"fieldKey":"customer_name_kana","label":"ふりがな","enabled":true,"required":true}), json!({"fieldKey":"customer_phone","label":"電話番号","enabled":true,"required":require_phone}), json!({"fieldKey":"subject_sex","label":"性別","enabled":true,"required":true})];
            if *stub.require_plan.lock().unwrap() { items.push(json!({"fieldKey":"plan","label":"会員プラン","enabled":true,"required":true})); }
            if *stub.require_credential.lock().unwrap() { items.push(json!({"fieldKey":"credential","label":"証明書","enabled":true,"required":true})); }
            Json(json!({"items": items}))
        }))
        .route("/v1/erp/membership/plans", get(|| async { Json(json!({"items":[{"id":"free-plan","name":"無料会員","feeJpy":0,"active":true},{"id":"paid-plan","name":"有料会員","feeJpy":500,"active":true}]})) }))
        .route("/v1/erp/custom-fields/definitions", get(|| async { Json(json!({"items": []})) }))
        .route("/v1/erp/custom-fields/values/consumer/{customer_id}", get(
            |State(stub): State<FieldStub>, Path(customer_id): Path<String>| async move {
                let values = stub.customer_custom_values.lock().unwrap()
                    .get(&customer_id).cloned().unwrap_or_else(|| json!({}));
                Json(json!({ "values": values }))
            }
        ))
        .route("/v1/erp/membership/subjects/{id}", axum::routing::put(|| async { Json(json!({})) }))
        .route(
            "/v1/erp/membership/consent-items",
            get(stub_membership_consents),
        )
        .route(
            "/v1/erp/membership/customers/{customer_id}",
            get(stub_membership_view),
        )
        .route(
            "/v1/erp/membership/registrations",
            post(stub_register_membership),
        )
        .route(
            "/v1/erp/usage-receptions",
            post(stub_usage_reception).get(stub_list_usage_receptions),
        )
        .route("/v1/storekit/customers", get(stub_list).post(stub_create))
        .route(
            "/v1/storekit/customers/{customer_id}",
            get(stub_get).post(stub_update),
        )
        .route(
            "/v1/public/storefront/{tenant_id}/profile",
            get(stub_store_profile),
        )
        .route(
            "/v1/public/membership/{tenant_id}/registration-form",
            get(stub_registration_form),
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

/// TACHYON プラットフォームの代役。
///
/// スタッフ経路は「この bearer はこの店舗を名乗ってよいか」を毎回問い合わせる
/// （ADR-0003）。ここでは `OPERATOR_ID` だけを許す一覧を返し、それ以外の店舗を
/// 名乗った要求が 403 になることを本物と同じ経路で確かめられるようにする。
async fn start_auth_stub() -> SocketAddr {
    let router = Router::new().route(
        "/v1/auth/operators/by-user",
        get(|| async { Json(json!([{ "id": OPERATOR_ID }, { "id": OTHER_OPERATOR_ID }])) }),
    );

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("the stub should bind an ephemeral port");
    let address = listener.local_addr().expect("the port should be readable");
    tokio::spawn(async move {
        axum::serve(listener, router).await.expect("stub served");
    });

    address
}

// ── テスト用のアプリ ────────────────────────────────────────────────────

struct TestApp {
    router: Router,
    field: FieldStub,
    pool: db::Db,
}

impl TestApp {
    /// 署名済みのスタッフとして送る。個々のテストが認証の有無を意識せずに
    /// 済むよう、明示的に上書きしていなければここで補う。
    async fn request(&self, mut request: Request<Body>) -> (StatusCode, Value) {
        let headers = request.headers_mut();
        if !headers.contains_key(header::AUTHORIZATION) {
            headers.insert(
                header::AUTHORIZATION,
                HeaderValue::from_static("Bearer test-staff-token"),
            );
        }
        if !headers.contains_key("x-operator-id") {
            headers.insert("x-operator-id", HeaderValue::from_static(OPERATOR_ID));
        }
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

    /// 認証ヘッダを補わずに送る。匿名で通ってしまう経路が無いことを確かめる。
    async fn get_anonymous(&self, uri: &str) -> (StatusCode, Value) {
        let response = self
            .router
            .clone()
            .oneshot(Request::get(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let body = response.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
    }

    /// 別の店舗として送る。認証は同じ人のまま、名乗る店舗だけを変える。
    async fn get_as(&self, tenant_id: &'static str, uri: &str) -> (StatusCode, Value) {
        self.request(
            Request::get(uri)
                .header("x-operator-id", tenant_id)
                .body(Body::empty())
                .unwrap(),
        )
        .await
    }

    async fn post_reception_as(
        &self,
        tenant_id: &'static str,
        payload: &Value,
    ) -> (StatusCode, Value) {
        self.request(
            Request::post("/v1/receptions")
                .header(header::CONTENT_TYPE, "application/json")
                .header("x-operator-id", tenant_id)
                .body(Body::from(payload.to_string()))
                .unwrap(),
        )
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

    /// サインイン済みの店頭端末として、任意の経路へ POST する。
    async fn post_as(
        &self,
        tenant_id: &'static str,
        uri: &str,
        payload: &Value,
    ) -> (StatusCode, Value) {
        self.request(
            Request::post(uri)
                .header(header::CONTENT_TYPE, "application/json")
                .header("x-operator-id", tenant_id)
                .body(Body::from(payload.to_string()))
                .unwrap(),
        )
        .await
    }

    async fn post(&self, uri: &str, payload: &Value) -> (StatusCode, Value) {
        self.post_as(OPERATOR_ID, uri, payload).await
    }

    /// 認証ヘッダを付けずに POST する。スマートフォンからの事前受付はこれで届く。
    async fn post_anonymous(&self, uri: &str, payload: &Value) -> (StatusCode, Value) {
        let response = self
            .router
            .clone()
            .oneshot(
                Request::post(uri)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(payload.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let body = response.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
    }

    /// スマートフォンから事前受付を1件入れ、受付コードを返す。
    async fn pre_register(&self, tenant_id: &str, payload: &Value) -> String {
        let (status, body) = self
            .post_anonymous(
                &format!("/v1/public/reception/{tenant_id}/pre-receptions"),
                payload,
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        body["code"].as_str().expect("a code is issued").to_owned()
    }
}

/// テストごとに専用のデータベースを作り直し、Field の代役を1つ立てる。
async fn setup(name: &str) -> Option<TestApp> {
    setup_with_plan_guard(name, true).await
}

async fn setup_with_plan_guard(name: &str, verified: bool) -> Option<TestApp> {
    setup_with(name, verified, 10).await
}

/// ドッグランの料金は受付時刻（JST）の時間帯で変わるので、テストの時計を
/// `hour` 時に固定する。既定は午前10時（1日利用コース）。
async fn setup_with(name: &str, verified: bool, hour: u32) -> Option<TestApp> {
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
    let auth_address = start_auth_stub().await;
    let mut config = RuntimeConfig::for_upstreams(
        format!("http://{field_address}"),
        format!("http://{auth_address}"),
    );
    config.field_membership_replay_verified = true;
    config.field_plan_guard_verified = verified;
    config.field_existing_plan_verified = verified;
    config.field_subject_guard_verified = true;
    config.field_existing_subject_verified = true;
    config.field_existing_credential_verified = true;
    config.field_credential_guard_verified = true;
    config.field_credential_update_verified = true;
    config.fixed_now = Some({
        use chrono::TimeZone;
        chrono::FixedOffset::east_opt(9 * 3600)
            .unwrap()
            .with_ymd_and_hms(2026, 11, 8, hour, 0, 0)
            .unwrap()
    });
    config.meal_voucher_coupon_code = Some("DOGRUN-MEAL".to_owned());
    let state = AppState::new(
        config,
        FieldClient::new(format!("http://{field_address}")).expect("client should build"),
        TachyonAuth::new(format!("http://{auth_address}")).expect("auth client should build"),
        pool.clone(),
    );

    Some(TestApp {
        router: app(state),
        field,
        pool,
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
async fn existing_order_customer_changes_are_explicit_tenant_scoped_and_replay_safe() {
    let app = test_app!("order_customer_change");
    let (_, reception) = app.post_reception(&reception("090-7000-0411", 1)).await;
    let id = reception["receptionId"].as_u64().unwrap();
    let customer_id = reception["customer"]["customerId"].as_str().unwrap();
    let path = "/v1/orders/co_test/customer";
    let make = |value: &Value| {
        Request::put(path)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(value.to_string()))
            .unwrap()
    };
    let (status, initial) = app.get(path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(initial["customerId"], Value::Null);
    assert_eq!(initial["version"], 0);
    let invalid = json!({"expectedVersion":0,"requestKey":"change_one"});
    assert_eq!(
        app.request(make(&invalid)).await.0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let selected = json!({"confirmedReceptionId":id,"expectedVersion":0,"requestKey":"change_one"});
    let (status, change) = app.request(make(&selected)).await;
    assert_eq!(status, StatusCode::OK, "{change}");
    assert_eq!(change["customerId"], customer_id);
    assert_eq!(change["resultVersion"], 1);
    let (status, replay) = app.request(make(&selected)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(replay["id"], change["id"]);
    let stale = json!({"confirmedReceptionId":null,"expectedVersion":0,"requestKey":"change_two"});
    let (status, conflict) = app.request(make(&stale)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(conflict["message"].as_str().unwrap().contains("確認"));
    let other = Request::put(path)
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-operator-id", OTHER_OPERATOR_ID)
        .body(Body::from(selected.to_string()))
        .unwrap();
    assert_eq!(app.request(other).await.0, StatusCode::BAD_REQUEST);
    let unlink =
        json!({"confirmedReceptionId":null,"expectedVersion":1,"requestKey":"change_three"});
    let (status, result) = app.request(make(&unlink)).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["customerId"], Value::Null);
    assert_eq!(result["resultVersion"], 2);
    let (status, history) = app.get("/v1/orders/co_test/customer-history").await;
    assert_eq!(status, StatusCode::OK, "{history}");
    assert_eq!(history["items"].as_array().unwrap().len(), 2);
    assert_eq!(history["items"][0]["previousCustomerId"], customer_id);
    let anonymous = app.router.clone().oneshot(make(&unlink)).await.unwrap();
    assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn staff_order_links_only_an_explicit_reception_from_the_current_tenant() {
    let app = test_app!("order_selected_reception");
    let (status, reception) = app.post_reception(&reception("090-7000-0401", 1)).await;
    assert_eq!(status, StatusCode::CREATED, "{reception}");
    let reception_id = reception["receptionId"].as_u64().unwrap();
    let customer_id = reception["customer"]["customerId"].as_str().unwrap();
    let order = json!({"sessionId":"staff-session","channel":"staff","fulfillmentMethod":"dine_in","confirmedReceptionId":reception_id,"items":[{"productId":"pd_test","quantity":1}]});
    let (status, result) = app.post("/v1/orders", &order).await;
    assert_eq!(status, StatusCode::CREATED, "{result}");
    assert_eq!(result["customerId"], customer_id);
    assert_eq!(result["customerLinkStatus"], "confirmed");
    assert_eq!(
        app.field.checkouts.lock().unwrap()[0]["customer_id"],
        customer_id
    );
    assert_eq!(
        app.post_as(OTHER_OPERATOR_ID, "/v1/orders", &order).await.0,
        StatusCode::BAD_REQUEST
    );

    let mut invalid = order.clone();
    invalid["confirmedReceptionId"] = json!(reception_id + 999);
    assert_eq!(
        app.post("/v1/orders", &invalid).await.0,
        StatusCode::BAD_REQUEST
    );
    invalid["confirmedReceptionId"] = json!(reception_id);
    invalid["channel"] = json!("self");
    assert_eq!(
        app.post("/v1/orders", &invalid).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(app.field.checkouts.lock().unwrap().len(), 1);
    *app.field.omit_customer_id.lock().unwrap() = true;
    let (status, result) = app.post("/v1/orders", &order).await;
    assert_eq!(status, StatusCode::CREATED, "{result}");
    assert_eq!(result["customerLinkStatus"], "unconfirmed");
}

#[tokio::test]
async fn meal_voucher_applies_once_per_reception_and_only_from_staff_orders() {
    let app = test_app!("order_meal_voucher");
    let (_, reception) = app.post_reception(&reception("090-7000-0421", 1)).await;
    let reception_id = reception["receptionId"].as_u64().unwrap();
    let order = json!({"sessionId":"staff-session","channel":"staff","fulfillmentMethod":"dine_in","confirmedReceptionId":reception_id,"items":[{"productId":"pd_test","quantity":1}]});

    let mut skipped = order.clone();
    skipped["applyMealVoucher"] = json!(false);
    let (status, result) = app.post("/v1/orders", &skipped).await;
    assert_eq!(status, StatusCode::CREATED, "{result}");
    assert_eq!(result.get("mealVoucherStatus"), None);
    assert_eq!(
        app.field.checkouts.lock().unwrap()[0].get("coupon_code"),
        None
    );

    let (status, result) = app.post("/v1/orders", &order).await;
    assert_eq!(status, StatusCode::CREATED, "{result}");
    assert_eq!(result["mealVoucherStatus"], "applied");
    assert_eq!(result["discountAmount"], 650);
    assert_eq!(
        app.field.checkouts.lock().unwrap()[1]["coupon_code"],
        "DOGRUN-MEAL"
    );

    let (status, result) = app.post("/v1/orders", &order).await;
    assert_eq!(status, StatusCode::CREATED, "{result}");
    assert_eq!(result["mealVoucherStatus"], "used");
    assert_eq!(
        app.field.checkouts.lock().unwrap()[2].get("coupon_code"),
        None
    );

    let (_, list) = app.get("/v1/receptions").await;
    let row = list["receptions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["receptionId"] == reception_id)
        .cloned();
    assert_eq!(
        row.map(|row| row["mealVoucherUsed"].clone()),
        Some(json!(true)),
        "{list}"
    );
}

#[tokio::test]
async fn health_reports_that_the_database_is_reachable() {
    let app = test_app!("health");

    let (status, body) = app.get("/healthz").await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["status"], "ok");
    assert_eq!(body["service"], "field-cafe-api");
    assert_eq!(body["database"], "ok");

    // 配備先の疎通確認は `/health` を叩く。同じ答えを返す。
    let (status, body) = app.get_anonymous("/health").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["database"], "ok");
}

#[tokio::test]
async fn reception_form_publishes_the_courses_and_rules_the_ui_renders() {
    let app = test_app!("reception_form");

    let (status, body) = app.get("/v1/reception-form").await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["courses"][0]["period"], "day");
    assert_eq!(body["courses"][0]["dogCount"], 1);
    assert_eq!(body["courses"][0]["amount"], 1_600);
    assert_eq!(body["courses"][0]["mealVoucherAmount"], 650);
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
async fn switches_to_the_evening_course_from_three_pm() {
    let Some(app) = setup_with("evening_course", true, 15).await else {
        return;
    };

    let (_, form) = app.get("/v1/reception-form").await;
    assert_eq!(form["courses"][0]["period"], "evening");
    assert_eq!(form["courses"][0]["amount"], 1_400);
    assert_eq!(form["courses"][1]["amount"], 2_200);
    assert_eq!(form["courses"][0]["mealVoucherAmount"], 650);

    let (status, body) = app.post_reception(&reception("090-1111-0150", 2)).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(body["totalAmount"], 2_200);
}

/// 静的な定義しか返さない経路でも、匿名では読めない（ADR-0003）。
#[tokio::test]
async fn reception_form_is_not_readable_without_signing_in() {
    let app = test_app!("reception_form_anonymous");

    let (status, _) = app.get_anonymous("/v1/reception-form").await;

    assert_eq!(status, StatusCode::UNAUTHORIZED);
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
async fn saves_updates_and_preserves_the_reception_address() {
    let app = test_app!("reception_address");
    let mut request = reception("090-1111-0099", 1);
    request["owner"]["address"] = json!({"postalCode": "100-0001", "state": "東京都", "city": "千代田区", "address1": "千代田1-1", "address2": "テスト101"});
    let (status, _) = app.post_reception(&request).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(app.field.all()[0]["address"]["postal_code"], "1000001");
    request["owner"]["address"]["address2"] = json!("テスト202");
    let (status, _) = app.post_reception(&request).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(app.field.count(), 1);
    assert_eq!(app.field.all()[0]["address"]["address2"], "テスト202");
    request["owner"].as_object_mut().unwrap().remove("address");
    let (status, _) = app.post_reception(&request).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(app.field.all()[0]["address"]["address2"], "テスト202");
    db::migrate(&app.pool).await.unwrap();
}

#[tokio::test]
async fn field_membership_registration_is_required_before_issuing_a_reception() {
    let app = test_app!("membership_failure");
    *app.field.fail_membership.lock().unwrap() = true;
    let (status, _) = app.post_reception(&reception("090-1111-0098", 1)).await;
    assert!(status.is_server_error());
    assert_eq!(app.field.count(), 0);
    let (_, body) = app.get("/v1/receptions").await;
    assert!(body["receptions"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn repeated_visits_register_with_field_without_duplicating_the_dog() {
    let app = test_app!("membership_revisit");
    for _ in 0..2 {
        let (status, body) = app.post_reception(&reception("090-1111-0097", 1)).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
    }
    let registrations = app.field.registrations.lock().unwrap();
    assert_eq!(registrations.len(), 2);
    assert_eq!(registrations[0]["customer"]["name"], "山田 花子");
    assert_eq!(registrations[0]["subjects"][0]["subjectType"], "dog");
    assert_eq!(registrations[1]["customerId"], "cus_1");
    assert_eq!(registrations[1]["subjects"], json!([]));
    assert_eq!(app.field.subjects.lock().unwrap()["cus_1"].len(), 1);
}

#[tokio::test]
async fn acknowledges_only_missing_details_and_preserves_previous_dog_answers() {
    let app = test_app!("acknowledge_gaps");
    let mut guest = reception("090-1111-0901", 1);
    let path = "/v1/receptions/validate";
    let (status, first) = app.post_reception(&guest).await;
    assert_eq!(status, StatusCode::CREATED, "{first}");
    guest["owner"]["nameKana"] = json!("");
    guest["dogs"][0]["ageYears"] = Value::Null;
    guest["dogs"][0]["sex"] = json!("");
    guest["dogs"][0]["breed"] = json!("");
    assert_eq!(app.post(path, &guest).await.0, StatusCode::BAD_REQUEST);
    guest["acknowledgedMissingFields"] = json!([
        "customer_name_kana",
        "customer_subject.breed",
        "customer_subject.age",
        "subject_sex"
    ]);
    let (status, result) = app.post(path, &guest).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    let (status, stage) = app.post("/v1/pre-receptions", &guest).await;
    assert_eq!(status, StatusCode::CREATED, "{stage}");
    let (status, second) = app
        .post(
            &format!(
                "/v1/pre-receptions/{}/confirm",
                stage["code"].as_str().unwrap()
            ),
            &json!({"reception":guest}),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{second}");
    assert_eq!(second["dogs"][0]["ageYears"], 3);
    assert_eq!(second["dogs"][0]["breed"], "トイプードル");
    assert_eq!(second["dogs"][0]["sex"], "female");
    assert_eq!(
        app.field.registrations.lock().unwrap()[1]["acknowledgedMissingFields"],
        guest["acknowledgedMissingFields"]
    );
    let mut new_guest = guest.clone();
    new_guest["owner"]["phone"] = json!("090-1111-0902");
    new_guest["owner"]["name"] = json!("別のお客様");
    let (status, stage) = app.post("/v1/pre-receptions", &new_guest).await;
    assert_eq!(status, StatusCode::CREATED, "{stage}");
    let (status, result) = app
        .post(
            &format!(
                "/v1/pre-receptions/{}/confirm",
                stage["code"].as_str().unwrap()
            ),
            &json!({"reception":new_guest}),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{result}");
    assert!(result["dogs"][0]["ageYears"].is_null());
    let mut no_rules = guest.clone();
    no_rules["confirmedRules"] = json!([]);
    assert_eq!(app.post(path, &no_rules).await.0, StatusCode::BAD_REQUEST);
    let mut no_name = guest.clone();
    no_name["owner"]["name"] = json!("");
    assert_eq!(app.post(path, &no_name).await.0, StatusCode::BAD_REQUEST);
    guest["owner"]["phone"] = json!("");
    guest["acknowledgedMissingFields"]
        .as_array_mut()
        .unwrap()
        .push(json!("customer_phone"));
    assert_eq!(app.post(path, &guest).await.0, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn mobile_can_defer_dog_details_but_not_name_or_phone() {
    let app = test_app!("mobile_gaps");
    let mut guest = reception("090-1111-0903", 1);
    guest["dogs"][0]["ageYears"] = Value::Null;
    guest["dogs"][0]["sex"] = json!("");
    guest["dogs"][0]["breed"] = json!("");
    guest["acknowledgedMissingFields"] = json!([
        "customer_subject.breed",
        "customer_subject.age",
        "subject_sex"
    ]);
    let code = app.pre_register(OPERATOR_ID, &guest).await;
    let (_, preview) = app.get(&format!("/v1/pre-receptions/{code}")).await;
    assert!(preview["dogs"][0]["ageYears"].is_null());
    let path = format!("/v1/public/reception/{OPERATOR_ID}/pre-receptions");
    guest["owner"]["phone"] = json!("");
    assert_eq!(
        app.post_anonymous(&path, &guest).await.0,
        StatusCode::BAD_REQUEST
    );
    guest["owner"]["phone"] = json!("09011110903");
    guest["owner"]["name"] = json!("");
    assert_eq!(
        app.post_anonymous(&path, &guest).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(app.field.count(), 0);
}

#[tokio::test]
async fn review_checks_the_live_definition_without_staging_or_registering() {
    let app = test_app!("review_checks");
    let path = "/v1/receptions/validate";
    let mut guest = reception("090-1111-1234", 1);
    assert_eq!(
        app.post_anonymous(path, &guest).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (status, result) = app.post(path, &guest).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result, json!({"valid": true}));
    *app.field.require_plan.lock().unwrap() = true;
    let (status, result) = app.post(path, &guest).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(result["message"].as_str().unwrap().contains("会員プラン"));
    guest["owner"]["nameKana"] = json!("");
    assert_eq!(app.post(path, &guest).await.0, StatusCode::BAD_REQUEST);
    assert!(app.field.registrations.lock().unwrap().is_empty());
    assert_eq!(app.field.count(), 0);
    let (_, pending) = app.get("/v1/pre-receptions").await;
    assert_eq!(pending["preReceptions"], json!([]));
}

#[tokio::test]
async fn registers_the_guest_in_the_field_customer_ledger() {
    let app = test_app!("field_ledger");

    let (_, body) = app.post_reception(&reception("090-1111-0002", 1)).await;

    let customers = app.field.all();
    assert_eq!(customers.len(), 1, "Field に1件だけ登録される");
    assert_eq!(customers[0]["name"], "山田 花子");
    assert_eq!(customers[0]["name_kana"], "ヤマダ ハナコ");
    assert_eq!(customers[0]["phone"], "09011110002");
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
    assert_eq!(listed["customer"]["phone"], "09033330001");
    assert_eq!(listed["dogs"].as_array().unwrap().len(), 2);
    assert_eq!(listed["dogs"][0]["breed"], "トイプードル");
    assert_eq!(
        listed["confirmedRules"],
        json!(["vaccination", "health", "supervision", "manners"])
    );
}

// ── 会員ナンバーだけの受付 ────────────────────────────────────────────

#[tokio::test]
async fn member_number_reception_needs_no_guest_fields_and_reuses_the_member() {
    let app = test_app!("member_number_reception");
    let payload = json!({
        "requestKey": "paper-1", "memberNumber": " 1180 ", "cardNumber": "14",
        "dogCount": 2, "note": "ミルク",
    });

    let (status, first) = app.post("/v1/receptions/member-number", &payload).await;
    assert_eq!(status, StatusCode::CREATED, "{first}");
    assert_eq!(first["receptionNumber"], "RCP-0001");
    assert_eq!(first["dogCount"], 2);
    assert_eq!(first["totalAmount"], 0);
    assert_eq!(first["customer"]["name"], "会員No.1180");
    assert_eq!(first["dogs"].as_array().unwrap().len(), 0);

    // 同じ鍵の再送は同じ受付を返し、顧客も来場受付も増やさない。
    let (status, again) = app.post("/v1/receptions/member-number", &payload).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(again["receptionId"], first["receptionId"]);

    // 11800 番は 1180 番と別の会員。1180 番の2回目は同じ顧客にまとまる。
    let (_, other) = app
        .post(
            "/v1/receptions/member-number",
            &json!({"requestKey": "paper-2", "memberNumber": "11800", "dogCount": 1}),
        )
        .await;
    let (_, second) = app
        .post(
            "/v1/receptions/member-number",
            &json!({"requestKey": "paper-3", "memberNumber": "1180", "dogCount": 1}),
        )
        .await;
    assert_ne!(
        other["customer"]["customerId"],
        first["customer"]["customerId"]
    );
    assert_eq!(
        second["customer"]["customerId"],
        first["customer"]["customerId"]
    );
    assert_eq!(app.field.all().len(), 2);

    let usage = app.field.usage_requests.lock().unwrap().clone();
    assert_eq!(usage.len(), 3);
    assert_eq!(usage[0]["subjectIds"], json!([]));
    assert_eq!(
        usage[0]["note"],
        "Field Cafe 受付番号 RCP-0001 / カードNo.14 / 2頭 / ミルク"
    );

    let (_, list) = app.get("/v1/receptions").await;
    assert_eq!(list["receptions"].as_array().unwrap().len(), 3);

    let (status, _) = app
        .post(
            "/v1/receptions/member-number",
            &json!({"requestKey": "paper-4", "memberNumber": " ", "dogCount": 1}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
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
async fn returning_guest_lookup_requires_exact_contact_and_keeps_shared_numbers_separate() {
    let app = test_app!("returning_guest_lookup");
    let path = "/v1/receptions/customer-lookup";
    let mut guest = reception("090-5555-0002", 1);
    guest["owner"]["address"] = json!({
        "postalCode": "1000001", "state": "東京都", "city": "千代田区", "address1": "千代田1"
    });
    let (status, first) = app.post_reception(&guest).await;
    assert_eq!(status, StatusCode::CREATED, "{first}");
    guest["owner"]["name"] = json!("山田 太郎");
    guest["owner"]["email"] = json!("taro@example.com");
    let (status, _) = app.post_reception(&guest).await;
    assert_eq!(status, StatusCode::CREATED);
    app.field.customers.lock().unwrap().push(json!({
        "id": "cus_partial", "name": "部分一致", "phone": "090555500299"
    }));

    let request = json!({ "contact": " (090) 5555-0002 " });
    assert_eq!(
        app.post_anonymous(path, &request).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        app.post_as("tn_01unlisted000000000000000", path, &request)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        app.post(path, &json!({ "contact": "5555-0002" })).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        app.post(path, &json!({ "contact": "山田 花子" })).await.0,
        StatusCode::BAD_REQUEST
    );
    let (status, candidates) = app.post(path, &request).await;
    assert_eq!(status, StatusCode::OK, "{candidates}");
    let candidates = candidates.as_array().unwrap();
    assert_eq!(candidates.len(), 2);
    let customer = candidates
        .iter()
        .find(|candidate| candidate["customerId"] == first["customer"]["customerId"])
        .unwrap();
    assert_eq!(customer["owner"]["address"]["postalCode"], "1000001");
    assert_eq!(customer["dogs"][0]["name"], first["dogs"][0]["name"]);
    assert!(customer["lastVisitedAt"].is_string());

    let (status, candidates) = app
        .post(path, &json!({ "contact": " HANAKO@EXAMPLE.COM " }))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(candidates.as_array().unwrap().len(), 1);
    assert_eq!(candidates[0]["customerId"], first["customer"]["customerId"]);
    let (_, candidates) = app
        .post(path, &json!({ "contact": "hanako@example.co" }))
        .await;
    assert_eq!(candidates, json!([]));
}

#[tokio::test]
async fn returning_guest_lookup_finds_owners_by_exact_dog_name_alone() {
    let app = test_app!("returning_guest_dog_lookup");
    let path = "/v1/receptions/customer-lookup";
    let mut latte = reception("090-5555-0101", 2);
    latte["dogs"][1]["name"] = json!("ラテ");
    latte["owner"]["address"] = json!({
        "postalCode": "1000001", "state": "東京都", "city": "千代田区", "address1": "千代田1"
    });
    let (status, first) = app.post_reception(&latte).await;
    assert_eq!(status, StatusCode::CREATED, "{first}");
    let mut other = reception("090-5555-0102", 1);
    other["owner"]["name"] = json!("佐藤 次郎");
    other["owner"]["email"] = json!("jiro@example.com");
    other["dogs"][0]["name"] = json!("ラテ");
    let (status, second) = app.post_reception(&other).await;
    assert_eq!(status, StatusCode::CREATED, "{second}");
    let mut partial = reception("090-5555-0103", 1);
    partial["owner"]["name"] = json!("鈴木 三郎");
    partial["owner"]["email"] = json!("saburo@example.com");
    partial["dogs"][0]["name"] = json!("カフェラテ");
    let (status, third) = app.post_reception(&partial).await;
    assert_eq!(status, StatusCode::CREATED, "{third}");

    let request = json!({ "dogName": " ラテ " });
    assert_eq!(
        app.post_anonymous(path, &request).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (status, candidates) = app.post(path, &request).await;
    assert_eq!(status, StatusCode::OK, "{candidates}");
    let candidates = candidates.as_array().unwrap();
    let mut found: Vec<_> = candidates
        .iter()
        .map(|candidate| candidate["customerId"].clone())
        .collect();
    let mut expected = vec![
        first["customer"]["customerId"].clone(),
        second["customer"]["customerId"].clone(),
    ];
    found.sort_by_key(|id| id.to_string());
    expected.sort_by_key(|id| id.to_string());
    assert_eq!(found, expected);
    let customer = candidates
        .iter()
        .find(|candidate| candidate["customerId"] == first["customer"]["customerId"])
        .unwrap();
    assert_eq!(customer["owner"]["address"]["postalCode"], "1000001");
    assert_eq!(customer["dogs"].as_array().unwrap().len(), 2);
    assert!(customer["lastVisitedAt"].is_string());

    let (status, none) = app.post(path, &json!({ "dogName": "ラ" })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(none, json!([]));
    let (_, other_store) = app.post_as(OTHER_OPERATOR_ID, path, &request).await;
    assert_eq!(other_store, json!([]));
    for invalid in [
        json!({ "dogName": "  " }),
        json!({ "dogName": "ラテ", "contact": "090-5555-0101" }),
        json!({ "dogName": "ラテ", "nameKana": "ヤマダ ハナコ" }),
        json!({ "dogName": "ラテ", "membership": { "by": "memberNumber", "value": "1" } }),
    ] {
        assert_eq!(
            app.post(path, &invalid).await.0,
            StatusCode::BAD_REQUEST,
            "{invalid}"
        );
    }
}

#[tokio::test]
async fn member_lookup_matches_only_the_active_members_exact_dog_or_number() {
    let app = test_app!("reception_member_lookup");
    let path = "/v1/receptions/customer-lookup";
    let mut guest = reception("090-5555-0002", 1);
    guest["dogs"][0]["name"] = json!("モカ");
    let (status, receipt) = app.post_reception(&guest).await;
    assert_eq!(status, StatusCode::CREATED, "{receipt}");
    let customer_id = receipt["customer"]["customerId"].as_str().unwrap();
    app.field.plans.lock().unwrap().insert(
        customer_id.into(),
        json!({
            "id": "free-plan", "name": "ドッグラン年間会員", "active": true
        }),
    );
    app.field.customer_custom_values.lock().unwrap().insert(
        customer_id.into(),
        json!({
            "member_number": "0042", "other": "staff only"
        }),
    );
    app.field
        .subjects
        .lock()
        .unwrap()
        .get_mut(customer_id)
        .unwrap()
        .push(json!({
            "id": "old_dog", "subjectType": "dog", "name": "ラテ", "archived": true
        }));
    guest["owner"]["name"] = json!("山田 太郎");
    assert_eq!(app.post_reception(&guest).await.0, StatusCode::CREATED);

    for (by, value) in [("dogName", " モカ "), ("memberNumber", "0042")] {
        let (status, candidates) = app
            .post(
                path,
                &json!({
                    "contact": "09055550002", "membership": { "by": by, "value": value }
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{candidates}");
        assert_eq!(candidates.as_array().unwrap().len(), 1);
        assert_eq!(candidates[0]["customerId"], customer_id);
        assert_eq!(candidates[0]["membershipPlan"], "ドッグラン年間会員");
        assert!(!candidates.to_string().contains("staff only"));
        assert!(!candidates.to_string().contains("0042"));
    }

    for (contact, by, value) in [
        ("09055550002", "dogName", "モ"),
        ("09055550002", "dogName", "ラテ"),
        ("09055550002", "memberNumber", "42"),
        ("09055550003", "memberNumber", "0042"),
    ] {
        let (status, candidates) = app
            .post(
                path,
                &json!({
                    "contact": contact, "membership": { "by": by, "value": value }
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{candidates}");
        assert_eq!(candidates, json!([]));
    }
}

#[tokio::test]
async fn the_public_returning_flow_leaves_matching_to_the_signed_in_staff() {
    let app = test_app!("public_returning_flow");
    let mut guest = reception("090-5555-0002", 1);
    assert_eq!(app.post_reception(&guest).await.0, StatusCode::CREATED);
    guest["returningVisit"] = json!(true);
    guest["owner"]["nameKana"] = json!("");
    let (status, pending) = app
        .post_anonymous(
            &format!("/v1/public/reception/{OPERATOR_ID}/pre-receptions"),
            &guest,
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{pending}");
    assert_eq!(pending["returningVisit"], true);
    assert!(pending.get("owner").is_none() && pending.get("customerId").is_none());
    assert_eq!(app.field.count(), 1);

    let path = format!("/v1/pre-receptions/{}", pending["code"].as_str().unwrap());
    assert_eq!(app.get_anonymous(&path).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(
        app.get_as(OTHER_OPERATOR_ID, &path).await.0,
        StatusCode::NOT_FOUND
    );
    let (status, preview) = app.get(&path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(preview["returningVisit"], true);
    assert_eq!(preview["owner"]["nameKana"], "");
    assert!(preview.get("reception").is_none());
}

#[tokio::test]
async fn returning_codes_accept_one_lookup_field_and_require_a_matching_staff_selection() {
    let app = test_app!("returning_lookup_only");
    *app.field.allow_missing_phone.lock().unwrap() = true;
    app.field.customers.lock().unwrap().extend([
        json!({"id":"cus_kana","name":"山田 花子","name_kana":"ヤマダ ハナコ"}),
        json!({"id":"cus_other","name":"山田 花子","name_kana":"ヤマダ ハナココ"}),
    ]);
    let create_path = format!("/v1/public/reception/{OPERATOR_ID}/pre-receptions");
    let mut request = reception("090-5555-0002", 1);
    request["returningVisit"] = json!(true);
    let mut code = String::new();
    for owner in [
        json!({"name":"","phone":"090-5555-0002"}),
        json!({"name":"","email":"Guest@example.com"}),
        json!({"name":"","nameKana":"やまだ　はなこ"}),
    ] {
        request["owner"] = owner;
        let (status, pending) = app.post_anonymous(&create_path, &request).await;
        assert_eq!(status, StatusCode::CREATED, "{pending}");
        assert_eq!(pending["ownerName"], "");
        assert!(pending.get("owner").is_none() && pending.get("customerId").is_none());
        code = pending["code"].as_str().unwrap().to_owned();
    }
    request["owner"] = json!({"name":"","nameKana":"ヤマダハナコ","phone":"09055550002"});
    assert_eq!(
        app.post_anonymous(&create_path, &request).await.0,
        StatusCode::BAD_REQUEST
    );

    let lookup = "/v1/receptions/customer-lookup";
    let kana = json!({"nameKana":"やまだはなこ"});
    assert_eq!(
        app.post_anonymous(lookup, &kana).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (status, candidates) = app.post(lookup, &kana).await;
    assert_eq!(status, StatusCode::OK, "{candidates}");
    assert_eq!(candidates.as_array().unwrap().len(), 1);
    assert_eq!(candidates[0]["customerId"], "cus_kana");

    let path = format!("/v1/pre-receptions/{code}/confirm");
    assert_eq!(app.post(&path, &json!({})).await.0, StatusCode::BAD_REQUEST);
    let mut confirmed = reception("090-5555-0002", 1);
    confirmed["owner"] = candidates[0]["owner"].clone();
    confirmed["confirmedCustomerId"] = json!("cus_other");
    assert_eq!(
        app.post(&path, &json!({"reception":confirmed})).await.0,
        StatusCode::BAD_REQUEST
    );
    confirmed["confirmedCustomerId"] = json!("cus_kana");
    let (status, receipt) = app.post(&path, &json!({"reception":confirmed})).await;
    assert_eq!(status, StatusCode::CREATED, "{receipt}");
    assert_eq!(receipt["customer"]["customerId"], "cus_kana");
    assert_eq!(app.field.count(), 2);
}

#[tokio::test]
async fn confirms_the_selected_dog_and_reprices_a_two_dog_pre_reception() {
    let app = test_app!("reduce_pre_reception_dogs");
    let original = reception("090-5555-0012", 2);
    let code = app.pre_register(OPERATOR_ID, &original).await;
    let path = format!("/v1/pre-receptions/{code}/confirm");
    let rejected = app
        .post(
            &path,
            &json!({ "reception": reception("090-5555-0012", 3) }),
        )
        .await;
    assert_eq!(rejected.0, StatusCode::BAD_REQUEST);
    assert_eq!(app.field.count(), 0);

    let mut reduced = original.clone();
    reduced["dogs"] = json!([original["dogs"][1]]);
    let (status, receipt) = app.post(&path, &json!({ "reception": reduced })).await;
    assert_eq!(status, StatusCode::CREATED, "{receipt}");
    assert_eq!(receipt["dogCount"], 1);
    assert_eq!(receipt["totalAmount"], 1600);
    assert_eq!(receipt["dogs"][0]["name"], original["dogs"][1]["name"]);
    let ledger = app.field.usage_requests.lock().unwrap();
    assert_eq!(ledger.len(), 1);
    assert_eq!(ledger[0]["subjectIds"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn reuses_an_explicitly_selected_guest_with_email_only_and_no_plan() {
    let app = test_app!("returning_guest_email");
    let mut guest = reception("090-5555-0002", 1);
    let (status, first) = app.post_reception(&guest).await;
    assert_eq!(status, StatusCode::CREATED, "{first}");
    *app.field.allow_missing_phone.lock().unwrap() = true;
    guest["owner"]["phone"] = json!("");
    guest["confirmedCustomerId"] = first["customer"]["customerId"].clone();
    let (status, stage) = app.post("/v1/pre-receptions", &guest).await;
    assert_eq!(status, StatusCode::CREATED, "{stage}");
    let confirm_path = format!(
        "/v1/pre-receptions/{}/confirm",
        stage["code"].as_str().unwrap()
    );
    let mut wrong_contact = guest.clone();
    wrong_contact["owner"]["email"] = json!("another@example.com");
    let (status, rejected) = app
        .post(&confirm_path, &json!({ "reception": wrong_contact }))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{rejected}");
    assert_eq!(app.field.count(), 1);

    let (status, accepted) = app
        .post(&confirm_path, &json!({ "reception": guest }))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{accepted}");
    assert_eq!(
        accepted["customer"]["customerId"],
        first["customer"]["customerId"]
    );
    assert_eq!(app.field.count(), 1);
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
async fn field_direct_receptions_list_what_field_recorded_without_a_cafe_receipt() {
    let app = test_app!("field_direct_receptions");
    let (status, issued) = app.post_reception(&reception("090-8888-2011", 1)).await;
    assert_eq!(status, StatusCode::CREATED, "{issued}");
    let today = issued["businessDate"].as_str().unwrap().to_owned();
    let direct = |id: &str, name: &str, time: &str, dogs: &[&str]| {
        json!({"id":id,"customerId":format!("cus_{id}"),"customerName":name,
            "receivedAt":format!("{today}T{time}+09:00"),"note":null,
            "subjects":dogs.iter().map(|dog| json!({"id":format!("csj_{dog}"),"name":dog})).collect::<Vec<_>>()})
    };
    {
        let mut ledger = app.field.direct_usage.lock().unwrap();
        ledger.push((
            OPERATOR_ID.to_owned(),
            direct(
                "urc_direct_1",
                "Michelle",
                "00:00:00",
                &["ROSCOE", "ROSCHE"],
            ),
        ));
        ledger.push((
            OPERATOR_ID.to_owned(),
            direct("urc_direct_2", "髙橋 直之", "23:59:59", &["Kamui"]),
        ));
        ledger.push((
            OTHER_OPERATOR_ID.to_owned(),
            direct("urc_direct_3", "他店のお客さま", "12:00:00", &[]),
        ));
    }

    let uri = format!("/v1/receptions/field-direct?date={today}");
    let (status, body) = app.get(&uri).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let rows = body["receptions"].as_array().unwrap();
    // Cafe が送った受付と他店の受付は出ない。新しい順に並ぶ。
    assert_eq!(rows.len(), 2, "{body}");
    assert_eq!(rows[0]["usageReceptionId"], "urc_direct_2");
    assert_eq!(rows[0]["customerName"], "髙橋 直之");
    assert_eq!(rows[0]["receivedAt"], format!("{today}T23:59:59.000+09:00"));
    assert_eq!(rows[1]["dogNames"], json!(["ROSCOE", "ROSCHE"]));

    // 営業日は JST で区切る。前日と翌日には出ない。
    let date = chrono::NaiveDate::parse_from_str(&today, "%Y-%m-%d").unwrap();
    for other in [date.pred_opt().unwrap(), date.succ_opt().unwrap()] {
        let (status, body) = app
            .get(&format!("/v1/receptions/field-direct?date={other}"))
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["receptions"].as_array().unwrap().is_empty(), "{body}");
    }

    let (_, other_store) = app.get_as(OTHER_OPERATOR_ID, &uri).await;
    assert_eq!(other_store["receptions"].as_array().unwrap().len(), 1);
    assert_eq!(
        other_store["receptions"][0]["usageReceptionId"],
        "urc_direct_3"
    );

    let (status, _) = app.get_anonymous(&uri).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = app.get("/v1/receptions/field-direct").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn receipt_search_and_keyset_pagination_are_scoped_to_the_store() {
    let app = test_app!("receipt_search_pages");
    let (_, first) = app.post_reception(&reception("090-8888-1011", 1)).await;
    let (_, second) = app.post_reception(&reception("090-8888-1012", 1)).await;
    let (_, third) = app.post_reception(&reception("090-8888-1013", 1)).await;
    assert!(
        first["receptionId"].is_number()
            && second["receptionId"].is_number()
            && third["receptionId"].is_number()
    );
    let (status, page) = app.get("/v1/receptions?limit=1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["hasMore"], true);
    let row = &page["receptions"][0];
    let next = format!(
        "/v1/receptions?limit=1&beforeReceivedAt={}&beforeId={}",
        row["receivedAt"].as_str().unwrap(),
        row["receptionId"].as_u64().unwrap()
    );
    let (status, page2) = app.get(&next).await;
    assert_eq!(status, StatusCode::OK, "{page2}");
    assert_ne!(row["receptionId"], page2["receptions"][0]["receptionId"]);
    let (status, _) = app.get("/v1/receptions?beforeId=1").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, found) = app.get("/v1/receptions?query=1011").await;
    assert_eq!(found["receptions"].as_array().unwrap().len(), 1);
    assert_eq!(found["receptions"][0]["receptionId"], first["receptionId"]);
    let (_, normalized) = app.get("/v1/receptions?query=09088881011").await;
    assert_eq!(normalized["receptions"].as_array().unwrap().len(), 1);
    assert_eq!(
        normalized["receptions"][0]["receptionId"],
        first["receptionId"]
    );
    let (_, literal) = app.get("/v1/receptions?query=%25").await;
    assert!(literal["receptions"].as_array().unwrap().is_empty());
    let (_, other_store) = app
        .get_as(OTHER_OPERATOR_ID, "/v1/receptions?query=1011")
        .await;
    assert!(other_store["receptions"].as_array().unwrap().is_empty());

    let mut with_named_dog = reception("090-8888-1014", 2);
    with_named_dog["dogs"][1]["name"] = json!("ラテ");
    let (_, fourth) = app.post_reception(&with_named_dog).await;
    assert!(fourth["receptionId"].is_number(), "{fourth}");
    let (_, by_dog) = app.get("/v1/receptions?query=ラテ").await;
    assert_eq!(by_dog["receptions"].as_array().unwrap().len(), 1);
    assert_eq!(
        by_dog["receptions"][0]["receptionId"],
        fourth["receptionId"]
    );
    let (_, shared_dog_name) = app.get("/v1/receptions?query=モカ").await;
    assert_eq!(shared_dog_name["receptions"].as_array().unwrap().len(), 4);
    let (_, other_store_dog) = app
        .get_as(OTHER_OPERATOR_ID, "/v1/receptions?query=ラテ")
        .await;
    assert!(other_store_dog["receptions"].as_array().unwrap().is_empty());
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
        (
            "nameKana",
            json!(""),
            "ふりがなを入力してください。受付設定が変わった場合はフォームを読み直してください。",
        ),
        (
            "phone",
            json!("  "),
            "電話番号を入力してください。受付設定が変わった場合はフォームを読み直してください。",
        ),
        (
            "phone",
            json!("0120"),
            "電話番号は市外局番からの10桁または11桁の数字で入力してください（ハイフン可）。海外の番号は「+」と国番号から入力してください。",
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
        (
            "sex",
            json!(""),
            "性別を入力してください。受付設定が変わった場合はフォームを読み直してください。",
        ),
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

/// One deployment, two店舗. What each sees is its own.
///
/// This is the property the tenant columns exist for: a reception written by
/// one store must not appear in the other's list, its dashboard, or its
/// numbering. Before ADR-0003 the tables had no tenant at all, so the second
/// store would have read the first one's day.
#[tokio::test]
async fn one_store_never_sees_another_stores_day() {
    let app = test_app!("tenant_isolation");

    let (status, _) = app
        .post_reception_as(OPERATOR_ID, &reception("090-8888-0001", 2))
        .await;
    assert_eq!(status, StatusCode::CREATED);

    // The other store's day is empty, even though the same person is signed in.
    let (status, body) = app.get_as(OTHER_OPERATOR_ID, "/v1/dashboard").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["today"]["receptionCount"], 0);
    assert_eq!(body["today"]["dogCount"], 0);

    let (status, body) = app.get_as(OTHER_OPERATOR_ID, "/v1/receptions").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["receptions"].as_array().map(Vec::len), Some(0));

    // And the first store still has its own.
    let (_, body) = app.get_as(OPERATOR_ID, "/v1/dashboard").await;
    assert_eq!(body["today"]["receptionCount"], 1);
}

/// Reception numbers are called out to guests, so they restart at 1 per店舗
/// rather than sharing one sequence across the deployment.
#[tokio::test]
async fn each_store_numbers_its_own_receptions_from_one() {
    let app = test_app!("tenant_numbering");

    let (first_status, first) = app
        .post_reception_as(OPERATOR_ID, &reception("090-9999-0001", 1))
        .await;
    let (second_status, second) = app
        .post_reception_as(OTHER_OPERATOR_ID, &reception("090-9999-0002", 1))
        .await;
    assert_eq!(first_status, StatusCode::CREATED, "{first}");
    assert_eq!(second_status, StatusCode::CREATED, "{second}");

    // 受付番号は営業日ごとの連番を表示用に整えたもの。どちらの店舗も 1 番から。
    assert_eq!(first["receptionNumber"], "RCP-0001");
    assert_eq!(second["receptionNumber"], "RCP-0001");
}

// ── スマートフォンからの事前受付（ADR-0004） ──────────────────────────────

fn public_reception_url(tenant_id: &str) -> String {
    format!("/v1/public/reception/{tenant_id}")
}

/// 事前受付の画面は、サインインなしで店舗の屋号と受付の定義を読める。
#[tokio::test]
async fn the_phone_can_read_the_reception_form_without_signing_in() {
    let app = test_app!("public_form");

    let (status, body) = app.get_anonymous(&public_reception_url(OPERATOR_ID)).await;

    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["storeName"], "Bernard Square");
    assert_eq!(body["courses"][1]["amount"], 2_600);
    assert_eq!(body["rules"].as_array().unwrap().len(), 4);
    assert_eq!(body["limits"]["phoneDigits"]["max"], 11);
}

/// 画面が尋ねる欄の設定は、お客さま自身が入力するときの必須として渡す。
/// 事前受付で預からない欄（愛犬の備考など）は渡さない。
#[tokio::test]
async fn the_phone_is_told_which_boxes_a_guest_must_fill_in() {
    let app = test_app!("public_form_guest_fields");

    let (status, body) = app
        .get_anonymous(&public_reception_url(OTHER_OPERATOR_ID))
        .await;

    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["receptionFields"],
        json!([
            {"fieldKey": "customer_name_kana", "enabled": true, "label": "ふりがな", "required": false},
            {"fieldKey": "customer_address", "enabled": true, "label": "ご住所", "required": true},
            {"fieldKey": "customer_birth_date", "enabled": false, "label": "生年月日", "required": false},
            {"fieldKey": "subject_birth_date", "enabled": true, "label": "誕生日", "required": false}
        ])
    );
}

#[tokio::test]
async fn public_birth_dates_survive_staff_confirmation() {
    let app = test_app!("public_pre_reception_birth_dates");
    let mut request = reception("090-7000-0098", 2);
    request["owner"]["birthDate"] = json!("1986-07-14");
    request["dogs"][1]["birthDate"] = json!("2021-03-16");
    let (status, pending) = app
        .post_anonymous(
            &format!("{}/pre-receptions", public_reception_url(OPERATOR_ID)),
            &request,
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{pending}");
    let path = format!("/v1/pre-receptions/{}", pending["code"].as_str().unwrap());
    let (status, preview) = app.get(&path).await;
    assert_eq!(status, StatusCode::OK, "{preview}");
    assert_eq!(preview["owner"]["birthDate"], "1986-07-14");
    assert!(preview["dogs"][0].get("birthDate").is_none());
    assert_eq!(preview["dogs"][1]["birthDate"], "2021-03-16");

    let (status, confirmed) = app.post(&format!("{path}/confirm"), &json!({})).await;
    assert_eq!(status, StatusCode::CREATED, "{confirmed}");
    let registrations = app.field.registrations.lock().unwrap();
    assert_eq!(registrations[0]["customer"]["birthDate"], "1986-07-14");
    assert_eq!(registrations[0]["subjects"][1]["birthDate"], "2021-03-16");
    assert!(registrations[0].get("credentials").is_none());
}

/// お客さま入力で必須の欄は、空のままでは預からない。スタッフ入力の必須とは別。
#[tokio::test]
async fn a_pre_reception_without_an_address_the_store_requires_of_guests_is_refused() {
    let app = test_app!("pre_reception_guest_required");
    let url = format!("{}/pre-receptions", public_reception_url(OTHER_OPERATOR_ID));

    let mut request = reception("090-7000-0098", 1);
    let (status, body) = app.post_anonymous(&url, &request).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["error"], "invalid_reception");
    assert!(
        body["message"].as_str().unwrap().contains("ご住所"),
        "{body}"
    );

    request["owner"]["address"] = json!({"postalCode": "100-0001", "state": "東京都", "city": "千代田区", "address1": "千代田1-1"});
    let (status, body) = app.post_anonymous(&url, &request).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    // 同じ欄でも、お客さま入力で必須にしていない店舗では空で預かる。
    let (status, body) = app
        .post_anonymous(
            &format!("{}/pre-receptions", public_reception_url(OPERATOR_ID)),
            &reception("090-7000-0097", 1),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
}

/// URL の店舗が Field に無ければ、何も教えずに 404 にする。
#[tokio::test]
async fn a_reception_url_for_an_unknown_store_is_refused() {
    let app = test_app!("public_unknown_store");

    let (status, _) = app
        .get_anonymous(&public_reception_url("tn_01unknown00000000000000000"))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 形の合わない値は Field に聞くまでもない。
    let (status, _) = app.get_anonymous(&public_reception_url("bernard")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// 事前受付は受付コードを返すだけで、Field の台帳にも受付にも触れない。
#[tokio::test]
async fn a_pre_reception_issues_a_code_and_writes_nothing_to_field() {
    let app = test_app!("pre_reception_code");

    let (status, body) = app
        .post_anonymous(
            &format!("{}/pre-receptions", public_reception_url(OPERATOR_ID)),
            &reception("090-7000-0001", 2),
        )
        .await;

    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(body["status"], "pending");
    let code = body["code"].as_str().unwrap();
    assert_eq!(code.len(), 6, "{code}");
    assert!(code.bytes().all(|b| b.is_ascii_digit()), "{code}");
    assert_eq!(body["storeName"], "Bernard Square");
    assert_eq!(body["ownerName"], "山田 花子");
    assert_eq!(body["dogCount"], 2);
    assert_eq!(body["totalAmount"], 2_600);
    assert!(body["expiresAt"].is_string());

    assert_eq!(
        app.field.count(),
        0,
        "Field には店頭で受付するまで登録しない"
    );
    let (_, listed) = app.get("/v1/receptions").await;
    assert!(listed["receptions"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn public_pre_reception_allows_omitting_kana_but_still_validates_phone() {
    let app = test_app!("pre_reception_optional_kana");
    let mut request = reception("090-7000-0099", 1);
    request["owner"]["nameKana"] = json!("");
    let (status, body) = app
        .post_anonymous(
            &format!("{}/pre-receptions", public_reception_url(OPERATOR_ID)),
            &request,
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    request["owner"]["phone"] = json!("");
    let (status, _) = app
        .post_anonymous(
            &format!("{}/pre-receptions", public_reception_url(OPERATOR_ID)),
            &request,
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

/// 公開経路でも、内容の検証は店頭端末と同じで、理由は日本語で返る。
#[tokio::test]
async fn the_phone_gets_the_same_japanese_validation_as_the_terminal() {
    let app = test_app!("pre_reception_validation");

    let mut payload = reception("0120", 1);
    payload["dogs"][0]["ageYears"] = json!(300);
    let (status, body) = app
        .post_anonymous(
            &format!("{}/pre-receptions", public_reception_url(OPERATOR_ID)),
            &payload,
        )
        .await;

    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "invalid_reception");
    assert!(body["message"].as_str().unwrap().contains("10桁または11桁"));
}

/// 店頭端末で受付コードを入力すると、そのときはじめて Field に登録され、
/// 受付番号が採番される。応答は店頭からの受付と同じ形。
#[tokio::test]
async fn entering_the_code_at_the_terminal_completes_the_reception() {
    let app = test_app!("pre_reception_confirm");
    let mut request = reception("090-7000-0002", 1);
    request["owner"]["address"] = json!({"postalCode": "100-0001", "state": "東京都", "city": "千代田区", "address1": "千代田1-1", "address2": "テスト101"});
    let code = app.pre_register(OPERATOR_ID, &request).await;

    // 受付する前に内容を見られる。
    let (status, preview) = app.get(&format!("/v1/pre-receptions/{code}")).await;
    assert_eq!(status, StatusCode::OK, "{preview}");
    assert_eq!(preview["status"], "pending");
    assert_eq!(preview["owner"]["name"], "山田 花子");
    assert_eq!(preview["owner"]["phone"], "09070000002");
    assert_eq!(preview["owner"]["address"]["postalCode"], "1000001");
    assert_eq!(preview["owner"]["address"]["address2"], "テスト101");
    assert_eq!(preview["dogs"][0]["name"], "モカ0");
    assert_eq!(preview["totalAmount"], 1_600);
    assert_eq!(app.field.count(), 0);

    let (status, result) = app.get(&format!("/v1/pre-receptions/{code}/result")).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["status"], "pending");
    assert!(result["reception"].is_null());

    let (status, body) = app
        .post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;

    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(body["status"], "accepted");
    assert_eq!(body["receptionNumber"], "RCP-0001");
    assert_eq!(body["customer"]["name"], "山田 花子");
    assert_eq!(body["dogs"][0]["name"], "モカ0");
    assert_eq!(app.field.count(), 1, "Field に1件だけ登録される");
    assert_eq!(body["customer"]["customerId"], app.field.all()[0]["id"]);
    assert_eq!(app.field.all()[0]["address"]["postal_code"], "1000001");
    assert_eq!(app.field.all()[0]["address"]["address2"], "テスト101");

    // A lost HTTP response can be resolved without a second Field mutation.
    let (status, result) = app.get(&format!("/v1/pre-receptions/{code}/result")).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["status"], "confirmed");
    assert_eq!(result["reception"]["receptionId"], body["receptionId"]);
    assert_eq!(result["reception"]["dogs"], body["dogs"]);
    assert_eq!(app.field.count(), 1);
    let (status, _) = app
        .get_as(
            OTHER_OPERATOR_ID,
            &format!("/v1/pre-receptions/{code}/result"),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (_, listed) = app.get("/v1/receptions").await;
    assert_eq!(listed["receptions"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn pre_reception_uses_the_explicit_free_field_plan_and_refuses_unsettled_paid_plans() {
    let app = test_app!("pre_reception_plan");
    *app.field.require_plan.lock().unwrap() = true;
    let request = reception("090-7000-0301", 1);
    let code = app.pre_register(OPERATOR_ID, &request).await;
    let (status, form) = app.get("/v1/reception-form").await;
    assert_eq!(status, StatusCode::OK, "{form}");
    assert_eq!(form["membershipPlans"].as_array().unwrap().len(), 2);
    let mut paid = request.clone();
    paid["planId"] = json!("paid-plan");
    let (status, _) = app
        .post(
            &format!("/v1/pre-receptions/{code}/confirm"),
            &json!({"reception": paid}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(app.field.count(), 0);
    let mut free = request.clone();
    free["planId"] = json!("free-plan");
    let (status, result) = app
        .post(
            &format!("/v1/pre-receptions/{code}/confirm"),
            &json!({"reception": free}),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{result}");
    assert_eq!(
        app.field.registrations.lock().unwrap()[0]["planId"],
        "free-plan"
    );
    assert_eq!(
        app.field.registrations.lock().unwrap()[0]["planIfAbsent"],
        true
    );
    assert_eq!(
        app.field.registrations.lock().unwrap()[0]["rejectDuplicateSubjects"],
        true
    );
    let next_code = app.pre_register(OPERATOR_ID, &request).await;
    let (status, _) = app
        .post(
            &format!("/v1/pre-receptions/{next_code}/confirm"),
            &json!({"reception": request}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let mut request = request;
    request["confirmedCustomerId"] = app.field.all()[0]["id"].clone();
    let (status, _) = app
        .post(
            &format!("/v1/pre-receptions/{next_code}/confirm"),
            &json!({"reception": request}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    request["confirmedSubjectIds"] = json!(["unrelated_subject"]);
    let (status, _) = app
        .post(
            &format!("/v1/pre-receptions/{next_code}/confirm"),
            &json!({"reception": request}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    request["confirmedSubjectIds"] = json!(["csj_test0"]);
    let (status, result) = app
        .post(
            &format!("/v1/pre-receptions/{next_code}/confirm"),
            &json!({"reception": request}),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{result}");
    assert_eq!(app.field.count(), 1);
    assert_eq!(
        app.field.registrations.lock().unwrap()[1]["subjects"],
        json!([])
    );
    assert_eq!(
        app.field.registrations.lock().unwrap()[1]["reuseExistingSubjectIds"],
        json!(["csj_test0"])
    );
    assert_eq!(
        app.field
            .subjects
            .lock()
            .unwrap()
            .values()
            .next()
            .unwrap()
            .len(),
        1
    );
    assert!(app.field.registrations.lock().unwrap()[1]
        .get("planId")
        .is_none());
    assert_eq!(
        app.field.registrations.lock().unwrap()[1]["reuseExistingPlanId"],
        "free-plan"
    );
    let another = reception("090-7000-0301", 1);
    let next_code = app.pre_register(OPERATOR_ID, &another).await;
    let mut changed = another;
    changed["planId"] = json!("paid-plan");
    changed["confirmedCustomerId"] = app.field.all()[0]["id"].clone();
    let (status, _) = app
        .post(
            &format!("/v1/pre-receptions/{next_code}/confirm"),
            &json!({"reception": changed}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(app.field.registrations.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn a_lost_field_reception_response_replays_the_same_visit() {
    let app = test_app!("field_reception_replay");
    let request = reception("090-7000-0710", 2);
    let (status, staged) = app.post("/v1/pre-receptions", &request).await;
    assert_eq!(status, StatusCode::CREATED, "{staged}");
    let code = staged["code"].as_str().unwrap();
    let path = format!("/v1/pre-receptions/{code}");
    *app.field.drop_usage_response.lock().unwrap() = true;
    let (status, body) = app.post(&format!("{path}/confirm"), &json!({})).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    assert_eq!(app.field.usage_receipts.lock().unwrap().len(), 1);
    assert_eq!(
        app.get(&format!("{path}/result")).await.1["status"],
        "uncertain"
    );
    assert!(app.get("/v1/receptions").await.1["receptions"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(
        app.get("/v1/dashboard").await.1["today"]["receptionCount"],
        0
    );
    assert_eq!(
        app.get_as(OTHER_OPERATOR_ID, &format!("{path}/result"))
            .await
            .0,
        StatusCode::NOT_FOUND
    );

    let (status, body) = app.post(&format!("{path}/recover"), &json!({})).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let receipt = &body;
    let requests = app.field.usage_requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0], requests[1]);
    assert_eq!(requests[0]["customerId"], receipt["customer"]["customerId"]);
    assert_eq!(requests[0]["subjectIds"], json!(["csj_test0", "csj_test1"]));
    let field_time =
        chrono::DateTime::parse_from_rfc3339(requests[0]["receivedAt"].as_str().unwrap()).unwrap();
    assert_eq!(
        field_time.naive_local(),
        receipt["receivedAt"]
            .as_str()
            .unwrap()
            .parse::<chrono::NaiveDateTime>()
            .unwrap()
    );
    assert_eq!(app.field.usage_receipts.lock().unwrap().len(), 1);
    assert_eq!(app.field.registrations.lock().unwrap().len(), 1);
    assert_eq!(
        app.get(&format!("{path}/result")).await.1["reception"]["receptionId"],
        receipt["receptionId"]
    );
    assert_eq!(
        app.get("/v1/receptions").await.1["receptions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn staff_updates_confirmed_certificate_and_recovers_a_lost_response() {
    let app = test_app!("staff_update_certificate");
    let original = reception("090-7000-0359", 1);
    assert_eq!(app.post_reception(&original).await.0, StatusCode::CREATED);
    let customer_id = app.field.all()[0]["id"].as_str().unwrap().to_string();
    app.field.credentials.lock().unwrap().insert(customer_id.clone(), vec![json!({"id":"cred_update", "subjectId":"csj_test0", "kind":"vaccination", "label":"旧証明書", "issuedOn":null, "expiresOn":"2026-01-01", "verifiedAt":null, "archived":false, "updatedAt":"2026-10-01T00:00:00Z"})]);
    *app.field.require_credential.lock().unwrap() = true;
    let mut request = original;
    request["confirmedCustomerId"] = json!(customer_id);
    request["confirmedSubjectIds"] = json!(["csj_test0"]);
    request["confirmedCredentialIds"] = json!(["cred_update"]);
    request["credentialUpdates"] = json!([{"id":"cred_update","expectedUpdatedAt":"stale","label":"更新証明書","issuedOn":null,"expiresOn":"2027-01-01","verified":true}]);
    let (status, staged) = app.post("/v1/pre-receptions", &request).await;
    assert_eq!(status, StatusCode::CREATED, "{staged}");
    let code = staged["code"].as_str().unwrap();
    assert_eq!(
        app.post(
            &format!("/v1/pre-receptions/{code}/confirm"),
            &json!({"reception": request})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    request["credentialUpdates"][0]["expectedUpdatedAt"] = json!("2026-10-01T00:00:00Z");
    *app.field.fail_after_membership_commit.lock().unwrap() = true;
    assert_eq!(
        app.post(
            &format!("/v1/pre-receptions/{code}/confirm"),
            &json!({"reception": request})
        )
        .await
        .0,
        StatusCode::BAD_GATEWAY
    );
    *app.field.fail_after_membership_commit.lock().unwrap() = false;
    let (status, body) = app
        .post(&format!("/v1/pre-receptions/{code}/recover"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(app.field.registrations.lock().unwrap().len(), 2);
    let all = app.field.credentials.lock().unwrap();
    assert_eq!(all.values().next().unwrap()[0]["label"], "更新証明書");
    assert_eq!(all.values().next().unwrap()[0]["expiresOn"], "2027-01-01");
}

#[tokio::test]
async fn staff_stages_a_direct_reception_before_registering_a_certificate() {
    let app = test_app!("staff_staged_certificate");
    *app.field.require_credential.lock().unwrap() = true;
    let mut request = reception("090-7000-0358", 1);
    request["newCredentials"] = json!([{"dogIndex":0,"kind":"vaccination","label":"混合ワクチン","expiresOn":"2027-01-10","verified":true}]);
    let (status, _) = app.post_anonymous("/v1/pre-receptions", &request).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, staged) = app.post("/v1/pre-receptions", &request).await;
    assert_eq!(status, StatusCode::CREATED, "{staged}");
    assert_eq!(app.field.count(), 0);
    let code = staged["code"].as_str().unwrap();
    *app.field.fail_after_membership_commit.lock().unwrap() = true;
    let (status, _) = app
        .post(
            &format!("/v1/pre-receptions/{code}/confirm"),
            &json!({"reception": request}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    *app.field.fail_after_membership_commit.lock().unwrap() = false;
    let (status, body) = app
        .post(&format!("/v1/pre-receptions/{code}/recover"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(app.field.count(), 1);
    assert_eq!(app.field.registrations.lock().unwrap().len(), 1);
    assert_eq!(
        app.field.registrations.lock().unwrap()[0]["credentials"][0]["label"],
        "混合ワクチン"
    );
}

#[tokio::test]
async fn pre_reception_registers_a_staff_entered_certificate_with_its_new_dog() {
    let app = test_app!("new_certificate_pre");
    *app.field.require_credential.lock().unwrap() = true;
    let request = reception("090-7000-0355", 1);
    let code = app.pre_register(OPERATOR_ID, &request).await;
    let mut with_certificate = request;
    with_certificate["newCredentials"] = json!([{"dogIndex":0,"kind":"vaccination","label":"混合ワクチン","issuedOn":"2026-01-10","expiresOn":"2027-01-10","verified":true}]);
    *app.field.fail_after_membership_commit.lock().unwrap() = true;
    let (status, _) = app
        .post(
            &format!("/v1/pre-receptions/{code}/confirm"),
            &json!({"reception": with_certificate}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    *app.field.fail_after_membership_commit.lock().unwrap() = false;
    let (status, result) = app
        .post(&format!("/v1/pre-receptions/{code}/recover"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{result}");
    let registrations = app.field.registrations.lock().unwrap();
    assert_eq!(registrations.len(), 1);

    let input = &registrations[0];
    assert_eq!(input["credentials"][0]["subjectIndex"], 0);
    assert_eq!(input["credentials"][0]["kind"], "vaccination");
    assert_eq!(input["credentials"][0]["verified"], true);
    assert_eq!(input["rejectDuplicateCredentials"], true);
    assert_eq!(input["rejectDuplicateSubjects"], true);
    assert!(input["requestKey"].as_str().is_some());
}

#[tokio::test]
async fn new_certificate_maps_to_the_correct_new_subject_among_existing_dogs() {
    let app = test_app!("new_certificate_mixed_dogs");
    let original = reception("090-7000-0356", 1);
    assert_eq!(app.post_reception(&original).await.0, StatusCode::CREATED);
    *app.field.require_credential.lock().unwrap() = true;
    let request = reception("090-7000-0356", 2);
    let code = app.pre_register(OPERATOR_ID, &request).await;
    let mut confirmed = request;
    confirmed["confirmedCustomerId"] = app.field.all()[0]["id"].clone();
    confirmed["confirmedSubjectIds"] = json!(["csj_test0", null]);
    confirmed["newCredentials"] =
        json!([{"dogIndex":1,"kind":"vaccination","label":"ワクチン","verified":true}]);
    let (status, body) = app
        .post(
            &format!("/v1/pre-receptions/{code}/confirm"),
            &json!({"reception": confirmed}),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let registrations = app.field.registrations.lock().unwrap();
    assert_eq!(registrations[1]["subjects"].as_array().unwrap().len(), 1);
    assert_eq!(registrations[1]["subjects"][0]["name"], "モカ1");
    assert_eq!(registrations[1]["credentials"][0]["subjectIndex"], 0);
    assert_eq!(
        registrations[1]["reuseExistingSubjectIds"],
        json!(["csj_test0"])
    );
}

#[tokio::test]
async fn staff_selects_existing_dog_and_certificate_without_creating_duplicates() {
    let app = test_app!("confirmed_certificate");
    let request = reception("090-7000-0351", 1);
    let (status, _) = app.post_reception(&request).await;
    assert_eq!(status, StatusCode::CREATED);
    let customer_id = app.field.all()[0]["id"].as_str().unwrap().to_string();
    app.field.credentials.lock().unwrap().insert(customer_id.clone(), vec![json!({"id":"cred_valid", "subjectId":"csj_test0", "kind":"certificate", "label":"ワクチン証明書", "issuedOn":null, "expiresOn":"2027-01-01", "verifiedAt":null, "archived":false})]);
    *app.field.require_credential.lock().unwrap() = true;
    let mut returning = request;
    returning["confirmedCustomerId"] = json!(customer_id);
    returning["confirmedSubjectIds"] = json!(["csj_test0"]);
    let (status, _) = app.post_reception(&returning).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    returning["confirmedCredentialIds"] = json!(["wrong"]);
    let (status, _) = app.post_reception(&returning).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    returning["confirmedCredentialIds"] = json!(["cred_valid", "cred_valid"]);
    let (status, _) = app.post_reception(&returning).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    returning["confirmedSubjectIds"] = json!([null]);
    returning["confirmedCredentialIds"] = json!(["cred_valid"]);
    let (status, _) = app.post_reception(&returning).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    returning["confirmedSubjectIds"] = json!(["csj_test0"]);
    let (status, body) = app.post_reception(&returning).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let registrations = app.field.registrations.lock().unwrap();
    assert_eq!(registrations.len(), 2);
    assert_eq!(
        registrations[1]["reuseExistingCredentialIds"],
        json!(["cred_valid"])
    );
    assert_eq!(
        registrations[1]["reuseExistingSubjectIds"],
        json!(["csj_test0"])
    );
    assert!(registrations[1].get("credentials").is_none());
}

#[tokio::test]
async fn free_plan_is_not_assigned_when_field_guard_is_unverified() {
    let Some(app) = setup_with_plan_guard("pre_reception_plan_unverified", false).await else {
        return;
    };
    *app.field.require_plan.lock().unwrap() = true;
    let request = reception("090-7000-0302", 1);
    let code = app.pre_register(OPERATOR_ID, &request).await;
    let mut selected = request;
    selected["planId"] = json!("free-plan");
    let (status, body) = app
        .post(
            &format!("/v1/pre-receptions/{code}/confirm"),
            &json!({"reception": selected}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(app.field.count(), 0);
    assert!(app.field.registrations.lock().unwrap().is_empty());
}

/// 同じコードは一度しか使えない。
#[tokio::test]
async fn a_code_cannot_be_used_twice() {
    let app = test_app!("pre_reception_once");
    let code = app
        .pre_register(OPERATOR_ID, &reception("090-7000-0003", 1))
        .await;

    let (first, _) = app
        .post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;
    let (second, body) = app
        .post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;

    assert_eq!(first, StatusCode::CREATED);
    assert_eq!(second, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["message"], "この受付コードはすでに受付済みです。");

    let (_, listed) = app.get("/v1/receptions").await;
    assert_eq!(listed["receptions"].as_array().unwrap().len(), 1);
}

/// 受付コードが違えば、それが誰のものかも含めて何も教えない。
#[tokio::test]
async fn a_wrong_code_is_answered_in_japanese() {
    let app = test_app!("pre_reception_wrong_code");

    let (status, body) = app.get("/v1/pre-receptions/000000").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(body["message"].as_str().unwrap().contains("見つかりません"));

    let (status, body) = app.get("/v1/pre-receptions/abc").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["message"].as_str().unwrap().contains("6桁"));
}

/// 事前受付は店舗に閉じる。他店舗の端末からは、そのコードは存在しない。
#[tokio::test]
async fn a_code_belongs_to_the_store_it_was_issued_for() {
    let app = test_app!("pre_reception_tenant");
    let code = app
        .pre_register(OPERATOR_ID, &reception("090-7000-0004", 1))
        .await;

    let (status, _) = app
        .get_as(OTHER_OPERATOR_ID, &format!("/v1/pre-receptions/{code}"))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _) = app
        .post_as(
            OTHER_OPERATOR_ID,
            &format!("/v1/pre-receptions/{code}/confirm"),
            &json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 発行した店舗ではまだ使える。
    let (status, _) = app
        .post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::CREATED);
}

/// スタッフ画面は、受付を待っている事前受付を一覧できる。受付したら消える。
#[tokio::test]
async fn staff_can_see_who_is_waiting_to_check_in() {
    let app = test_app!("pre_reception_list");
    let code = app
        .pre_register(OPERATOR_ID, &reception("090-7000-0005", 2))
        .await;

    let (status, body) = app.get("/v1/pre-receptions").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let waiting = body["preReceptions"].as_array().unwrap();
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0]["code"], code);
    assert_eq!(waiting[0]["dogCount"], 2);

    let (_, dashboard) = app.get("/v1/dashboard").await;
    assert_eq!(dashboard["today"]["pendingPreReceptionCount"], 1);
    assert_eq!(dashboard["today"]["receptionCount"], 0);

    app.post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;

    let (_, body) = app.get("/v1/pre-receptions").await;
    assert!(body["preReceptions"].as_array().unwrap().is_empty());
    let (_, dashboard) = app.get("/v1/dashboard").await;
    assert_eq!(dashboard["today"]["pendingPreReceptionCount"], 0);
    assert_eq!(dashboard["today"]["receptionCount"], 1);

    // 他店舗の一覧には最初から出ない。
    let (_, body) = app.get_as(OTHER_OPERATOR_ID, "/v1/pre-receptions").await;
    assert!(body["preReceptions"].as_array().unwrap().is_empty());
}

/// 店頭側の事前受付経路は、他のスタッフ経路と同じく匿名では通らない。
#[tokio::test]
async fn the_terminal_side_of_pre_receptions_requires_signing_in() {
    let app = test_app!("pre_reception_auth");

    let (status, _) = app.get_anonymous("/v1/pre-receptions").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _) = app.get_anonymous("/v1/pre-receptions/123456").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _) = app.get_anonymous("/v1/pre-receptions/123456/result").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _) = app
        .post_anonymous("/v1/pre-receptions/123456/confirm", &json!({}))
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = app
        .post_anonymous("/v1/pre-receptions/123456/recover", &json!({}))
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

/// Field の結果が不明な場合は、同じコードを再送して二重登録しない。
#[tokio::test]
async fn a_failed_field_confirmation_is_not_automatically_retried() {
    let app = test_app!("pre_reception_rollback");
    let code = app
        .pre_register(OPERATOR_ID, &reception("090-7000-0006", 1))
        .await;

    app.field.set_failing(true);
    let (status, body) = app
        .post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");

    let (_, listed) = app.get("/v1/receptions").await;
    assert!(listed["receptions"].as_array().unwrap().is_empty());
    let (_, waiting) = app.get("/v1/pre-receptions").await;
    assert_eq!(
        waiting["preReceptions"].as_array().unwrap().len(),
        1,
        "結果未確認の記録を一覧に残す"
    );
    assert_eq!(waiting["preReceptions"][0]["status"], "uncertain");

    let (status, result) = app.get(&format!("/v1/pre-receptions/{code}/result")).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["status"], "uncertain");
    assert!(result["reception"].is_null());

    app.field.set_failing(false);
    let (status, body) = app
        .post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(body["message"].as_str().unwrap().contains("再登録せず"));
    let (status, body) = app
        .post(&format!("/v1/pre-receptions/{code}/recover"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(app.field.count(), 1);
}

#[tokio::test]
async fn validation_failure_before_field_write_leaves_code_usable() {
    let app = test_app!("pre_reception_preflight_retry");
    let request = reception("090-7000-0105", 1);
    let code = app.pre_register(OPERATOR_ID, &request).await;
    let mut invalid = request.clone();
    invalid["dogs"] = json!([]);
    let (status, _) = app
        .post(
            &format!("/v1/pre-receptions/{code}/confirm"),
            &json!({"reception": invalid}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(app.field.count(), 0);
    let row: (String,) =
        sqlx::query_as("SELECT status FROM pre_receptions WHERE tenant_id = ? AND code = ?")
            .bind(OPERATOR_ID)
            .bind(&code)
            .fetch_one(&app.pool)
            .await
            .unwrap();
    assert_eq!(row.0, "pending");
    let (status, _) = app
        .post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(app.field.count(), 1);
}

#[tokio::test]
async fn lost_field_response_after_commit_cannot_duplicate_registration() {
    let app = test_app!("pre_reception_lost_response");
    let code = app
        .pre_register(OPERATOR_ID, &reception("090-7000-0106", 1))
        .await;
    *app.field.fail_after_membership_commit.lock().unwrap() = true;
    let (status, _) = app
        .post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(app.field.count(), 1);
    *app.field.fail_after_membership_commit.lock().unwrap() = false;
    let (status, _) = app
        .post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(app.field.count(), 1);
    assert_eq!(app.field.registrations.lock().unwrap().len(), 1);
    let row: (String, Option<u64>) = sqlx::query_as(
        "SELECT status, reception_id FROM pre_receptions WHERE tenant_id = ? AND code = ?",
    )
    .bind(OPERATOR_ID)
    .bind(&code)
    .fetch_one(&app.pool)
    .await
    .unwrap();
    assert_eq!(row, ("uncertain".into(), None));
    let (status, recovered) = app
        .post(&format!("/v1/pre-receptions/{code}/recover"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{recovered}");
    assert_eq!(app.field.count(), 1);
    assert_eq!(app.field.registrations.lock().unwrap().len(), 1);
    let row: (String, Option<u64>, Option<Value>) = sqlx::query_as("SELECT status, reception_id, confirmation_snapshot FROM pre_receptions WHERE tenant_id = ? AND code = ?")
        .bind(OPERATOR_ID).bind(&code).fetch_one(&app.pool).await.unwrap();
    assert_eq!(row.0, "confirmed");
    assert!(row.1.is_some());
    assert!(row.2.is_none(), "completed snapshots must be cleared");
}

#[tokio::test]
async fn concurrent_recovery_creates_only_one_local_reception() {
    let app = test_app!("pre_reception_concurrent_recovery");
    let code = app
        .pre_register(OPERATOR_ID, &reception("090-7000-0108", 1))
        .await;
    *app.field.fail_after_membership_commit.lock().unwrap() = true;
    let path = format!("/v1/pre-receptions/{code}");
    assert_eq!(
        app.post(&format!("{path}/confirm"), &json!({})).await.0,
        StatusCode::BAD_GATEWAY
    );
    *app.field.fail_after_membership_commit.lock().unwrap() = false;
    let recover_path = format!("{path}/recover");
    let empty = json!({});
    let (a, b) = tokio::join!(
        app.post(&recover_path, &empty),
        app.post(&recover_path, &empty)
    );
    assert_eq!(
        usize::from(a.0 == StatusCode::CREATED) + usize::from(b.0 == StatusCode::CREATED),
        1
    );
    assert_eq!(app.field.count(), 1);
    assert_eq!(app.field.registrations.lock().unwrap().len(), 1);
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM receptions WHERE tenant_id = ?")
        .bind(OPERATOR_ID)
        .fetch_one(&app.pool)
        .await
        .unwrap();
    assert_eq!(count, 1);
}

#[tokio::test]
async fn recovery_rejects_unverified_field_at_original_dispatch() {
    let app = test_app!("pre_reception_unverified_field");
    let code = app
        .pre_register(OPERATOR_ID, &reception("090-7000-0109", 1))
        .await;
    *app.field.fail_after_membership_commit.lock().unwrap() = true;
    assert_eq!(
        app.post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
            .await
            .0,
        StatusCode::BAD_GATEWAY
    );
    *app.field.fail_after_membership_commit.lock().unwrap() = false;
    sqlx::query("UPDATE pre_receptions SET confirmation_snapshot = JSON_SET(confirmation_snapshot, '$.replaySafe', false) WHERE tenant_id = ? AND code = ?")
        .bind(OPERATOR_ID).bind(&code).execute(&app.pool).await.unwrap();
    let (status, _) = app
        .post(&format!("/v1/pre-receptions/{code}/recover"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(app.field.count(), 1);
    assert_eq!(app.field.registrations.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn failure_linking_pre_reception_rolls_back_local_reception() {
    let app = test_app!("pre_reception_atomic_link");
    let code = app
        .pre_register(OPERATOR_ID, &reception("090-7000-0107", 1))
        .await;
    // This trigger exists only in the test's isolated database and forces a
    // failure after the reception insert but before the transaction commits.
    sqlx::raw_sql("CREATE TRIGGER reject_receipt_link BEFORE UPDATE ON pre_receptions FOR EACH ROW BEGIN IF OLD.reception_id IS NULL AND NEW.reception_id IS NOT NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected link failure'; END IF; END")
        .execute(&app.pool).await.unwrap();
    let (status, _) = app
        .post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(app.field.count(), 1);
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM receptions WHERE tenant_id = ?")
        .bind(OPERATOR_ID)
        .fetch_one(&app.pool)
        .await
        .unwrap();
    assert_eq!(count, 0);
    assert!(app.field.usage_receipts.lock().unwrap().is_empty());
    let row: (String, Option<u64>) = sqlx::query_as(
        "SELECT status, reception_id FROM pre_receptions WHERE tenant_id = ? AND code = ?",
    )
    .bind(OPERATOR_ID)
    .bind(&code)
    .fetch_one(&app.pool)
    .await
    .unwrap();
    assert_eq!(row, ("uncertain".into(), None));
    let (retry, _) = app
        .post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;
    assert_eq!(retry, StatusCode::CONFLICT);
    assert_eq!(app.field.count(), 1);
}

/// 期限を過ぎたコードは受付できない。
#[tokio::test]
async fn an_expired_code_is_refused() {
    let app = test_app!("pre_reception_expired");
    let code = app
        .pre_register(OPERATOR_ID, &reception("090-7000-0007", 1))
        .await;

    sqlx::query("UPDATE pre_receptions SET expires_at = ? WHERE code = ?")
        .bind(
            chrono::NaiveDate::from_ymd_opt(2000, 1, 1)
                .unwrap()
                .and_hms_opt(0, 0, 0)
                .unwrap(),
        )
        .bind(&code)
        .execute(&app.pool)
        .await
        .unwrap();

    let (status, body) = app
        .post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::GONE, "{body}");
    assert!(body["message"].as_str().unwrap().contains("有効期限"));

    let (_, listed) = app.get("/v1/pre-receptions").await;
    assert!(listed["preReceptions"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn staged_reception_preserves_certificate_dates_and_additional_input() {
    let app = test_app!("staged_reception_draft");
    *app.field.require_credential.lock().unwrap() = true;
    let mut request = reception("090-7000-0099", 1);
    request["owner"]["birthDate"] = json!("1990-01-02");
    request["dogs"][0]["note"] = json!("スタッフ確認用メモ");
    request["newCredentials"] = json!([{"dogIndex":0,"kind":"vaccination","label":"ワクチン接種証明書","issuedOn":"2026-11-10","expiresOn":"2027-11-10","verified":false}]);
    let (status, staged) = app.post("/v1/pre-receptions", &request).await;
    assert_eq!(status, StatusCode::CREATED, "{staged}");
    let code = staged["code"].as_str().unwrap();
    let (status, preview) = app.get(&format!("/v1/pre-receptions/{code}")).await;
    assert_eq!(status, StatusCode::OK, "{preview}");
    assert_eq!(
        preview["reception"]["newCredentials"],
        request["newCredentials"]
    );
    assert_eq!(preview["reception"]["owner"]["birthDate"], "1990-01-02");
    assert_eq!(
        preview["reception"]["dogs"][0]["note"],
        "スタッフ確認用メモ"
    );
    assert_eq!(app.field.count(), 0);
    let (status, confirmed) = app
        .post(&format!("/v1/pre-receptions/{code}/confirm"), &json!({}))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{confirmed}");
    let registrations = app.field.registrations.lock().unwrap();
    assert_eq!(registrations[0]["credentials"][0]["issuedOn"], "2026-11-10");
    assert_eq!(
        registrations[0]["credentials"][0]["expiresOn"],
        "2027-11-10"
    );
    assert_eq!(registrations[0]["credentials"][0]["verified"], false);
    assert_eq!(registrations[0]["customer"]["birthDate"], "1990-01-02");
}
