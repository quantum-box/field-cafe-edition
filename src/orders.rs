//! Taking an order and walking it to the counter.
//!
//! Both entry points — a guest's phone and a staff member's phone — produce the
//! same Field consumer order: a cart, its items, then a checkout session paid
//! at the counter. Staff checkout records its route in Field's order-entry
//! column; older clients and orders retain their legacy detail fallback.

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};

use crate::{
    field::{
        yen_from_nanodollar, CartLineInput, CheckoutInput, FieldError, Order, OrderTransition,
    },
    gateway::{resolve_credentials, ApiError, AppState},
};

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CounterDiscountSelection {
    pub id: String,
    pub revision: u64,
    pub request_key: String,
    pub subtotal_yen: i64,
    pub discount_yen: i64,
}

/// How many orders the staff queue reads in one go. A cafe works through the
/// front of this list; the rest is history.
const ORDER_QUEUE_LIMIT: u32 = 50;

/// Statuses Field considers finished. Anything else is still the counter's
/// problem and stays in the open queue.
const CLOSED_STATUSES: [&str; 3] = ["picked_up", "delivered", "cancelled"];

/// A kitchen instruction fits on a ticket; anything longer is not one.
pub(crate) const MAX_NOTE_CHARS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OrderChannel {
    /// The guest ordered from their own phone.
    #[serde(rename = "self")]
    SelfOrder,
    /// A staff member keyed the order in.
    Staff,
    /// A shared public kiosk.  This is server-selected for public orders and
    /// is not a substitute for staff authentication.
    Kiosk,
}

impl OrderChannel {
    fn as_str(self) -> &'static str {
        match self {
            Self::SelfOrder => "self",
            Self::Staff => "staff",
            Self::Kiosk => "kiosk",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "self" => Some(Self::SelfOrder),
            "staff" => Some(Self::Staff),
            "kiosk" => Some(Self::Kiosk),
            _ => None,
        }
    }

    /// Reads Field's `order_entry_mode`.
    ///
    /// Field calls the guest's own phone `qr`; this app has always called the
    /// same path `self`, and the order queue reads that value. The two names
    /// describe one thing, so this maps rather than widening the value set —
    /// the point of the switch is where the fact comes from, not what the
    /// screens are told.
    fn from_entry_mode(value: &str) -> Option<Self> {
        match value {
            "qr" => Some(Self::SelfOrder),
            "kiosk" => Some(Self::Kiosk),
            "staff" => Some(Self::Staff),
            _ => None,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaceOrderRequest {
    /// Identifies the phone, not the person. Field carts belong to a session
    /// when there is no signed-in customer.
    pub session_id: String,
    pub channel: OrderChannel,
    #[serde(default)]
    pub fulfillment_method: Option<FulfillmentMethod>,
    pub table_number: Option<String>,
    pub customer_name: Option<String>,
    #[serde(default)]
    pub confirmed_reception_id: Option<u64>,
    /// 受付の飲食割引券を使うか。受付を選んだスタッフ注文でだけ効く。
    #[serde(default = "default_true")]
    pub apply_meal_voucher: bool,
    pub counter_discount: Option<CounterDiscountSelection>,
    pub items: Vec<PlaceOrderItem>,
    /// 客層: 性別×年齢層ごとの人数。省略・空は「入力なし」。
    #[serde(default)]
    pub guest_counts: Vec<GuestCount>,
    /// 来店区分: はじめてのお客さまか、来たことのあるお客さまか。省略は「入力なし」。
    #[serde(default)]
    pub visit_type: Option<VisitType>,
    /// 注文を受けた店舗（`sto_…`）。スタッフの注文でだけ受け取る。省略は「店舗未指定」。
    #[serde(default)]
    pub store_id: Option<String>,
}

/// スタッフが注文のときに聞いて入れる来店区分。
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VisitType {
    New,
    Repeat,
}

impl VisitType {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::New => "new",
            Self::Repeat => "repeat",
        }
    }

    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value {
            "new" => Some(Self::New),
            "repeat" => Some(Self::Repeat),
            _ => None,
        }
    }
}

/// 来店区分を注文に添えて残す。Field の注文には入れる場所が無いので、この店の
/// 記録として持つ。残せなくても注文は成立しているので、失敗は記録するだけにする。
async fn record_visit_type(
    pool: &crate::db::Db,
    tenant_id: &str,
    order_id: &str,
    visit: VisitType,
) {
    if let Err(error) = sqlx::query(
        r"INSERT INTO order_visits (tenant_id, order_id, visit_type, business_date, created_at)
          VALUES (?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE visit_type = VALUES(visit_type)",
    )
    .bind(tenant_id)
    .bind(order_id)
    .bind(visit.as_str())
    .bind(crate::clock::business_date())
    .bind(crate::clock::naive_now())
    .execute(pool)
    .await
    {
        tracing::warn!(%error, order_id, "failed to record the visit type of an order");
    }
}

/// 客層の1行。画面とは `ageBand`、Field とは `age_band` でやり取りする。
/// 読むときはどちらも受け、Field へ送るときは [`field_guest_counts`] を通す。
#[derive(Debug, Clone, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GuestCount {
    /// `male` / `female`
    pub gender: String,
    /// `child`（12歳以下）/ `10s` / `20s` / `30s` / `40s` / `50s` / `60plus`
    #[serde(alias = "age_band")]
    pub age_band: String,
    pub count: u32,
}

/// Field へ送る形の客層。
pub(crate) fn field_guest_counts(counts: &[GuestCount]) -> serde_json::Value {
    counts
        .iter()
        .map(|entry| {
            serde_json::json!({
                "gender": entry.gender,
                "age_band": entry.age_band,
                "count": entry.count,
            })
        })
        .collect()
}

const GUEST_GENDERS: [&str; 2] = ["male", "female"];
const GUEST_AGE_BANDS: [&str; 7] = ["child", "10s", "20s", "30s", "40s", "50s", "60plus"];
const MAX_GUESTS: u32 = 99;

pub(crate) fn validate_guest_counts(counts: &[GuestCount]) -> Result<(), ApiError> {
    let mut seen = std::collections::HashSet::new();
    let mut total = 0;
    for entry in counts {
        if !GUEST_GENDERS.contains(&entry.gender.as_str())
            || !GUEST_AGE_BANDS.contains(&entry.age_band.as_str())
        {
            return Err(ApiError::bad_request(
                "客層の性別か年齢層が正しくありません",
            ));
        }
        if entry.count == 0 || entry.count > MAX_GUESTS {
            return Err(ApiError::bad_request(
                "客層の人数は1〜99人で入力してください",
            ));
        }
        if !seen.insert((entry.gender.as_str(), entry.age_band.as_str())) {
            return Err(ApiError::bad_request("同じ客層が2回入っています"));
        }
        total += entry.count;
    }
    if total > MAX_GUESTS {
        return Err(ApiError::bad_request("客層の合計は99人までです"));
    }
    Ok(())
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FulfillmentMethod {
    DineIn,
    #[default]
    Pickup,
}

impl FulfillmentMethod {
    fn as_str(self) -> &'static str {
        match self {
            Self::DineIn => "dine_in",
            Self::Pickup => "pickup",
        }
    }
}

/// One line as chosen on the screen. Ids only: every price is Field's.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaceOrderItem {
    pub product_id: String,
    pub quantity: u32,
    #[serde(default)]
    pub variant_id: Option<String>,
    #[serde(default)]
    pub option_ids: Option<Vec<String>>,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderResponse {
    pub order_id: String,
    pub order_number: String,
    pub status: String,
    pub payment_status: String,
    pub fulfillment_method: Option<String>,
    pub channel: Option<String>,
    pub table_number: Option<String>,
    pub customer_name: Option<String>,
    pub customer_id: Option<String>,
    /// 注文が属する店舗（`sto_…`）。会計・締めで店舗ごとに分けるのに使う。
    #[serde(default)]
    pub store_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub customer_link_status: Option<String>,
    /// Whole yen.
    pub total_amount: i64,
    /// クーポン・登録割引などの値引き額（円）。値引き前は `totalAmount + discountAmount`。
    #[serde(default)]
    pub discount_amount: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub counter_discount_name: Option<String>,
    /// 飲食割引券の結果: `applied` / `used`（使用済み）/ `expired`（受付日以外）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meal_voucher_status: Option<String>,
    pub placed_at: String,
    /// When Field last touched the order. A delta poll sends the largest of
    /// these back as `updatedAfter`.
    pub updated_at: String,
    pub items: Vec<OrderItemResponse>,
    /// 注文ボードで最後に進めた段階（Field の記録）。無ければ状態から決める。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub board_stage_id: Option<String>,
    /// 注文ボードで「出した」にした品目の ID（Field の記録）。
    #[serde(default)]
    pub served_item_ids: Vec<String>,
    /// セットの明細ごとの提供チェック。本体、固定の品、注文で選んだ品の順。
    /// 空のマップは、内訳を参照した結果すべて単品だった場合。旧版の応答では省略。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub serving_parts: Option<BTreeMap<String, Vec<crate::order_board::ServingPart>>>,
    /// 読み取りに失敗したとき、セットを単品と間違えて一括で提供済みにしないための印。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub serving_unavailable: bool,
    /// 客数。注文のときに人数を入れなかった注文と、古い Field では無い。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest_count: Option<u32>,
    /// 店頭で会計した払い方（`cash` / `card` / `qr` / `other`）。まだ会計していない注文と、
    /// 古い Field では無い。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub counter_payment_method: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderItemResponse {
    /// 注文の品目の ID。「出した」を付けるときに送る。
    #[serde(default)]
    pub item_id: String,
    pub product_id: String,
    pub name: String,
    pub quantity: u32,
    pub amount: i64,
    /// The size or kind chosen, if the product offers one.
    pub variant_name: Option<String>,
    /// Toppings and the like, by name, in the order Field kept them.
    pub options: Vec<String>,
    pub note: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderListResponse {
    pub orders: Vec<OrderResponse>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderListQuery {
    /// `open` (default) hides finished orders; `all` keeps them. `today` is
    /// `open` plus the orders taken today that are already handed over.
    pub scope: Option<String>,
    /// RFC 3339. When present, only orders changed at or after this instant
    /// come back — including ones that have just closed, so the caller can
    /// drop them from its own list. `scope` is ignored on a delta read for
    /// that reason.
    pub updated_after: Option<String>,
}

pub async fn place_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<PlaceOrderRequest>,
) -> Result<(StatusCode, Json<OrderResponse>), ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    validate_order(&request)?;

    if request.confirmed_reception_id.is_some() && request.channel != OrderChannel::Staff {
        return Err(ApiError::bad_request(
            "顧客の選択はスタッフが行ってください。",
        ));
    }
    let field = credentials.as_field();
    let store_id = match request.store_id.as_deref().map(str::trim) {
        Some(id) if !id.is_empty() => {
            if request.channel != OrderChannel::Staff {
                return Err(ApiError::bad_request(
                    "店舗の指定はスタッフの注文でだけできます。",
                ));
            }
            // Field は店舗IDをそのまま保存するので、この事業者の店舗かをここで確かめる。
            let stores: Vec<crate::table_qr::PhysicalStore> = state
                .field
                .request(
                    reqwest::Method::GET,
                    crate::table_qr::PHYSICAL_STORES,
                    field,
                    None,
                )
                .await?;
            if !stores.iter().any(|store| store.id == id) {
                return Err(ApiError::bad_request(
                    "選んだ店舗を確認できません。店舗を選び直してください。",
                ));
            }
            Some(id)
        }
        _ => None,
    };
    let selected_customer = if let Some(reception_id) = request.confirmed_reception_id {
        let row: Option<(String, String)> = sqlx::query_as("SELECT field_customer_id, customer_name FROM receptions WHERE tenant_id = ? AND id = ? AND field_usage_request IS NULL")
            .bind(credentials.tenant_id()).bind(reception_id).fetch_optional(&state.pool).await?;
        let (id, name) =
            row.ok_or_else(|| ApiError::bad_request("選択した受付を確認できません。"))?;
        let customer = state.field.get_customer(field, &id).await?;
        if customer.id != id {
            return Err(ApiError::bad_request("選択した顧客を確認できません。"));
        }
        Some((id, name))
    } else {
        None
    };
    // サインインしたスタッフの注文なら、メニューに公開していない商品も売れる。
    let by_staff = request.channel == OrderChannel::Staff && request.fulfillment_method.is_some();
    // Field can return an existing session cart. Only release holds for an isolated
    // discounted order, never for a cart named by the caller.
    let isolated = request
        .counter_discount
        .as_ref()
        .map(|_| format!("staff-{}", uuid::Uuid::new_v4()));
    let cart = state
        .field
        .create_cart(field, isolated.as_deref().unwrap_or(&request.session_id))
        .await?;
    let fill: Result<(), ApiError> = async {
        for item in &request.items {
            let product_id = if by_staff {
                crate::menu::cart_product_id(&state, field, &item.product_id).await?
            } else {
                item.product_id.clone()
            };
            let line = CartLineInput {
                product_id: &product_id,
                counter: by_staff,
                quantity: item.quantity,
                variant_id: item.variant_id.as_deref(),
                option_ids: item.option_ids.as_deref(),
                note: item
                    .note
                    .as_deref()
                    .map(str::trim)
                    .filter(|note| !note.is_empty()),
            };
            state
                .field
                .add_cart_item(field, &cart.id, &line)
                .await
                .map_err(|error| ApiError::from(error).for_product(&item.product_id))?;
        }

        Ok(())
    }
    .await;
    if let Err(error) = fill {
        if isolated.is_some() {
            state.field.release_counter_cart(field, &cart.id).await;
        }
        return Err(error);
    }

    // 割引券は受付1件につき1回。Field へ送る前に受付行で確保し、二重利用を防ぐ。
    let mut meal_voucher_status = None;
    let mut voucher_hold = None;
    if let (Some(reception_id), Some(coupon), true) = (
        request.confirmed_reception_id,
        state.config.meal_voucher_coupon_code.as_deref(),
        request.apply_meal_voucher,
    ) {
        let hold = format!("pending:{}", uuid::Uuid::new_v4());
        match reserve_meal_voucher(&state.pool, credentials.tenant_id(), reception_id, &hold)
            .await?
        {
            VoucherReservation::Reserved => {
                voucher_hold = Some((reception_id, hold, coupon));
            }
            VoucherReservation::Used => meal_voucher_status = Some("used"),
            VoucherReservation::Expired => meal_voucher_status = Some("expired"),
        }
    }

    let table_number = request
        .table_number
        .as_deref()
        .map(str::trim)
        .filter(|table| !table.is_empty());
    let order = state
        .field
        .checkout(
            field,
            &CheckoutInput {
                counter_discount: request.counter_discount.as_ref(),
                cart_id: &cart.id,
                customer_name: selected_customer
                    .as_ref()
                    .map(|(_, name)| name.as_str())
                    .or(request.customer_name.as_deref()),
                customer_id: selected_customer.as_ref().map(|(id, _)| id.as_str()),
                // The route alone. The seat has its own column on Field now,
                // so it is no longer folded in as `staff/table:12`.
                sales_channel_detail: if by_staff {
                    None
                } else {
                    Some(request.channel.as_str())
                },
                order_entry_mode: by_staff.then_some("staff"),
                fulfillment_method: request.fulfillment_method.unwrap_or_default().as_str(),
                table_number: if request.channel != OrderChannel::Staff
                    || !matches!(request.fulfillment_method, Some(FulfillmentMethod::Pickup))
                {
                    table_number
                } else {
                    None
                },
                coupon_code: voucher_hold.as_ref().map(|(_, _, coupon)| *coupon),
                guest_counts: &request.guest_counts,
                store_id,
            },
        )
        .await;
    let order = match (order, &voucher_hold) {
        (Ok(order), Some((reception_id, hold, _))) => {
            sqlx::query("UPDATE receptions SET meal_voucher_order_id = ? WHERE tenant_id = ? AND id = ? AND meal_voucher_order_id = ?")
                .bind(&order.id).bind(credentials.tenant_id()).bind(reception_id).bind(hold)
                .execute(&state.pool).await?;
            meal_voucher_status = Some("applied");
            order
        }
        (Ok(order), None) => order,
        (Err(error), hold) => {
            // A transport failure may have happened after the commit.
            if isolated.is_some()
                && matches!(
                    error,
                    FieldError::Conflict(_)
                        | FieldError::BadRequest(_)
                        | FieldError::Forbidden(_)
                        | FieldError::NotFound(_)
                )
            {
                state.field.release_counter_cart(field, &cart.id).await;
            }
            if let Some((reception_id, hold, _)) = hold {
                release_meal_voucher(&state.pool, credentials.tenant_id(), *reception_id, hold)
                    .await;
            }
            return Err(error.into());
        }
    };

    if let (Some(visit), OrderChannel::Staff) = (request.visit_type, request.channel) {
        record_visit_type(&state.pool, credentials.tenant_id(), &order.id, visit).await;
    }

    let customer_link_status = selected_customer.as_ref().map(|(id, _)| {
        if order.customer_id.as_deref() == Some(id.as_str()) {
            "confirmed".to_owned()
        } else {
            "unconfirmed".to_owned()
        }
    });
    let mut response = into_order_response(order);
    response.customer_link_status = customer_link_status;
    response.meal_voucher_status = meal_voucher_status.map(str::to_owned);
    Ok((StatusCode::CREATED, Json(response)))
}

#[derive(Debug, PartialEq, Eq)]
enum VoucherReservation {
    Reserved,
    Used,
    Expired,
}

/// 受付当日・未使用のときだけ割引券を確保する。条件付き UPDATE 1文なので、
/// 同じ受付で同時に注文しても確保できるのは1件だけ。
async fn reserve_meal_voucher(
    pool: &crate::db::Db,
    tenant_id: &str,
    reception_id: u64,
    hold: &str,
) -> Result<VoucherReservation, ApiError> {
    let today = crate::clock::business_date();
    let updated = sqlx::query(
        "UPDATE receptions SET meal_voucher_order_id = ?, meal_voucher_used_at = ? \
         WHERE tenant_id = ? AND id = ? AND field_usage_request IS NULL AND meal_voucher_order_id IS NULL AND business_date = ?",
    )
    .bind(hold)
    .bind(crate::clock::naive_now())
    .bind(tenant_id)
    .bind(reception_id)
    .bind(today)
    .execute(pool)
    .await?
    .rows_affected();
    if updated == 1 {
        return Ok(VoucherReservation::Reserved);
    }
    let used: Option<(Option<String>,)> = sqlx::query_as(
        "SELECT meal_voucher_order_id FROM receptions WHERE tenant_id = ? AND id = ? AND field_usage_request IS NULL",
    )
    .bind(tenant_id)
    .bind(reception_id)
    .fetch_optional(pool)
    .await?;
    Ok(match used {
        Some((Some(_),)) => VoucherReservation::Used,
        _ => VoucherReservation::Expired,
    })
}

/// Field の注文作成に失敗したら確保を戻す。戻せなくても注文エラーを優先して返す。
async fn release_meal_voucher(
    pool: &crate::db::Db,
    tenant_id: &str,
    reception_id: u64,
    hold: &str,
) {
    if let Err(error) = sqlx::query(
        "UPDATE receptions SET meal_voucher_order_id = NULL, meal_voucher_used_at = NULL \
         WHERE tenant_id = ? AND id = ? AND meal_voucher_order_id = ?",
    )
    .bind(tenant_id)
    .bind(reception_id)
    .bind(hold)
    .execute(pool)
    .await
    {
        tracing::warn!(%error, reception_id, "failed to release meal voucher hold");
    }
}

pub async fn list_orders(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<OrderListQuery>,
) -> Result<Json<OrderListResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let updated_after = query
        .updated_after
        .as_deref()
        .map(str::trim)
        .filter(|cursor| !cursor.is_empty());
    if let Some(cursor) = updated_after {
        validate_cursor(cursor)?;
    }

    let today = updated_after.is_none() && query.scope.as_deref() == Some("today");
    let today_start = day_start_utc();
    let field = &state.field;
    let credentials = credentials.as_field();
    let orders = if updated_after.is_some() || query.scope.as_deref() == Some("all") {
        field
            .list_orders(credentials, ORDER_QUEUE_LIMIT, updated_after)
            .await?
    } else {
        // 新しい順の一覧だけでは、何日も前の注文に足した品目が届かない。日付をまたいでも
        // 残るよう、昨日から変わった注文も合わせる。
        let newest = async {
            if today {
                field.list_orders_since(credentials, today_start).await
            } else {
                field
                    .list_orders(credentials, ORDER_QUEUE_LIMIT, None)
                    .await
            }
        };
        let changed =
            field.list_orders_changed_since(credentials, today_start - chrono::Duration::days(1));
        let (newest, changed) = tokio::try_join!(newest, changed)?;
        with_changed(newest, changed)
    };

    // A delta read must carry closed orders so the caller can drop them.
    let include_closed = updated_after.is_some() || query.scope.as_deref() == Some("all");
    // お渡しした注文は、あとから足した品目が残っているかを「出した」の記録で見てから外す。
    let (mut orders, kept): (Vec<OrderResponse>, Vec<bool>) = orders
        .into_iter()
        .filter_map(|order| {
            let kept = include_closed
                || !is_closed(&order.status)
                || (today && stays_on_todays_list(&order, today_start));
            (kept || order.status == "picked_up").then(|| (into_order_response(order), kept))
        })
        .unzip();
    let read = crate::order_board::attach_positions(&state, credentials, &mut orders).await;
    Ok(Json(OrderListResponse {
        orders: without_finished(orders, &kept, read),
    }))
}

/// `orders` に、まだ入っていない `changed` の注文を足して、受けた時刻の新しい順に並べる。
fn with_changed(mut orders: Vec<Order>, changed: Vec<Order>) -> Vec<Order> {
    let mut known: HashSet<String> = orders.iter().map(|order| order.id.clone()).collect();
    orders.extend(
        changed
            .into_iter()
            .filter(|order| known.insert(order.id.clone())),
    );
    orders.sort_by(|left, right| right.created_at.cmp(&left.created_at));
    orders
}

/// `kept` でない注文（この一覧ではもう終わっている、お渡しした注文）は、お渡しのあとで
/// 足した品目が残っているものだけにする。「出した」の記録を読めなかった（`served_read` が
/// false）ときは、残っているか分からないので出さない。
fn without_finished(
    orders: Vec<OrderResponse>,
    kept: &[bool],
    served_read: bool,
) -> Vec<OrderResponse> {
    orders
        .into_iter()
        .zip(kept)
        .filter(|(order, kept)| **kept || (served_read && has_late_items(order)))
        .map(|(order, _)| order)
        .collect()
}

/// 今日（日本時間）の始まり。
fn day_start_utc() -> chrono::DateTime<chrono::Utc> {
    let midnight = crate::clock::business_date().and_time(chrono::NaiveTime::MIN);
    (midnight - chrono::Duration::hours(9)).and_utc()
}

/// 終わったあとも今日の一覧に残す注文か。取り消した注文は残さない。
fn stays_on_todays_list(order: &Order, today_start: chrono::DateTime<chrono::Utc>) -> bool {
    order.status != "cancelled" && crate::field::placed_since(order, today_start)
}

pub async fn get_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(order_id): Path<String>,
) -> Result<Json<OrderResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let order = state
        .field
        .get_order(credentials.as_field(), &order_id)
        .await?;
    // 注文履歴の詳細でも、注文ボードと同じ段階を出せるよう段階の記録を付ける。
    let mut orders = vec![into_order_response(order)];
    crate::order_board::attach_positions(&state, credentials.as_field(), &mut orders).await;
    Ok(Json(orders.remove(0)))
}

pub async fn advance_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((order_id, transition)): Path<(String, String)>,
) -> Result<Json<OrderResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let transition = OrderTransition::parse(&transition)
        .ok_or_else(|| ApiError::bad_request(format!("扱えない注文操作です: {transition}")))?;
    let order = state
        .field
        .advance_order(credentials.as_field(), &order_id, transition)
        .await?;

    Ok(Json(into_order_response(order)))
}

fn validate_order(request: &PlaceOrderRequest) -> Result<(), ApiError> {
    if let Some(d) = &request.counter_discount {
        if request.channel != OrderChannel::Staff
            || request.fulfillment_method.is_none()
            || (request.confirmed_reception_id.is_some() && request.apply_meal_voucher)
            || d.id.is_empty()
            || d.revision == 0
            || d.request_key.trim().is_empty()
            || d.request_key.len() > 128
            || !(1..=d.subtotal_yen).contains(&d.discount_yen)
        {
            return Err(ApiError::bad_request(
                "登録割引はスタッフの店頭注文でのみ使えます。飲食割引券とは併用できません。",
            ));
        }
    }

    validate_guest_counts(&request.guest_counts)?;
    if request.session_id.trim().is_empty() {
        return Err(ApiError::bad_request("sessionId が空です"));
    }
    if request.items.is_empty() {
        return Err(ApiError::bad_request("商品が選ばれていません"));
    }
    if request.items.iter().any(|item| item.quantity == 0) {
        return Err(ApiError::bad_request("数量は1以上で指定してください"));
    }
    if request
        .items
        .iter()
        .any(|item| item.product_id.trim().is_empty())
    {
        return Err(ApiError::bad_request("productId が空の商品があります"));
    }
    if request.items.iter().any(|item| {
        item.variant_id
            .as_deref()
            .is_some_and(|id| id.trim().is_empty())
            || item
                .option_ids
                .iter()
                .flatten()
                .any(|id| id.trim().is_empty())
    }) {
        return Err(ApiError::bad_request("選択肢の指定が正しくありません"));
    }
    if request.items.iter().any(|item| {
        item.note
            .as_deref()
            .is_some_and(|note| note.chars().count() > MAX_NOTE_CHARS)
    }) {
        return Err(ApiError::bad_request(format!(
            "備考は{MAX_NOTE_CHARS}文字以内で入力してください"
        )));
    }
    Ok(())
}

/// The cursor is handed to Field as a query value. It is percent-encoded on
/// the way, so this is not about injection; it is about answering a garbled
/// clock with 400 here rather than relaying Field's complaint about it.
fn validate_cursor(cursor: &str) -> Result<(), ApiError> {
    let plausible = cursor.len() <= 40
        && cursor
            .bytes()
            .all(|byte| byte.is_ascii_digit() || b"-:+.TZ".contains(&byte));
    if plausible {
        Ok(())
    } else {
        Err(ApiError::bad_request(
            "updatedAfter は RFC 3339 で指定してください",
        ))
    }
}

pub(crate) fn is_closed(status: &str) -> bool {
    CLOSED_STATUSES.contains(&status)
}

/// お渡しのあとで足した品目を、まだ出していない注文か。お渡しのときにあった品目は、Field が
/// すべて「出した」として返す。だから、残る品目はあとから足したもの。
fn has_late_items(order: &OrderResponse) -> bool {
    order.status == "picked_up"
        && order
            .items
            .iter()
            .any(|item| !order.served_item_ids.contains(&item.item_id))
}

/// Reads the detail this app writes, and the one it used to write.
///
/// Until 2026-09-05 Field had no table column, so both the route and the seat
/// rode in `sales_channel_detail` as `staff/table:12`. Orders from before
/// then still carry that form, which is why the decoder keeps understanding
/// it; new orders carry the route alone (`staff`) and the seat in Field's own
/// `table_number` column.
fn decode_channel_detail(detail: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(detail) = detail else {
        return (None, None);
    };

    let (channel, table) = match detail.split_once('/') {
        Some((channel, rest)) => (channel, rest.strip_prefix("table:")),
        None => (detail, None),
    };

    (
        OrderChannel::parse(channel).map(|channel| channel.as_str().to_owned()),
        table.map(str::to_owned).filter(|table| !table.is_empty()),
    )
}

pub(crate) fn into_order_response(order: Order) -> OrderResponse {
    // Prefer Field's route and table columns; older Cafe orders kept either
    // or both values in sales_channel_detail.
    let (legacy_channel, legacy_table) =
        decode_channel_detail(order.sales_channel_detail.as_deref());
    let channel = order
        .order_entry_mode
        .as_deref()
        .and_then(OrderChannel::from_entry_mode)
        .map(|channel| channel.as_str().to_owned())
        .or(legacy_channel);
    let table_number = order
        .table_number
        .as_deref()
        .map(str::trim)
        .filter(|table| !table.is_empty())
        .map(str::to_owned)
        .or(legacy_table);

    // Older Cafe staff orders always wrote pickup even for dine-in. Do not
    // present that placeholder as a reliable instruction to the kitchen.
    let fulfillment_method =
        if order.order_entry_mode.is_none() && channel.as_deref() == Some("staff") {
            None
        } else {
            order.fulfillment_method
        };

    // Field's public reference is shared with the guest and POS reconciliation.
    // Older Field versions omitted it, but use the same stable derivation.
    let order_number = order
        .order_number
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            let digest = format!(
                "{:x}",
                Sha256::digest(format!("field-order:{}", order.id).as_bytes())
            );
            format!("SK-{}", &digest[..16])
        });
    // お渡しした注文の品目は、すべて出している。あとから足した品目があるかは、Field の記録を
    // 読めたときだけ分かる（`attach_positions`）。
    let served_item_ids = if order.status == "picked_up" {
        order.items.iter().map(|item| item.id.clone()).collect()
    } else {
        Vec::new()
    };
    OrderResponse {
        order_id: order.id,
        order_number,
        status: order.status,
        payment_status: order.payment_status,
        fulfillment_method,
        channel,
        table_number,
        customer_name: order.customer_name,
        customer_id: order.customer_id,
        store_id: order.store_id.filter(|id| !id.trim().is_empty()),
        customer_link_status: None,
        total_amount: yen_from_nanodollar(order.total_nanodollar),
        discount_amount: yen_from_nanodollar(order.discount_nanodollar),
        counter_discount_name: order.counter_discount_name,
        meal_voucher_status: None,
        // An order nobody has touched was last changed when it was placed.
        updated_at: order.updated_at.unwrap_or_else(|| order.created_at.clone()),
        placed_at: order.created_at,
        items: order
            .items
            .into_iter()
            .map(|item| OrderItemResponse {
                item_id: item.id,
                product_id: item.product_id,
                name: item.product_name,
                quantity: item.quantity,
                amount: yen_from_nanodollar(item.subtotal_nanodollar),
                variant_name: item.variant_name,
                options: item.options.into_iter().map(|option| option.name).collect(),
                note: item.note.filter(|note| !note.trim().is_empty()),
            })
            .collect(),
        board_stage_id: None,
        served_item_ids,
        serving_parts: None,
        serving_unavailable: false,
        guest_count: None,
        counter_payment_method: order.counter_payment_method,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::field::{OrderItem, OrderItemOption};

    fn request(items: Vec<PlaceOrderItem>) -> PlaceOrderRequest {
        PlaceOrderRequest {
            session_id: "session-1".to_owned(),
            channel: OrderChannel::SelfOrder,
            fulfillment_method: None,
            table_number: Some("12".to_owned()),
            customer_name: None,
            confirmed_reception_id: None,
            apply_meal_voucher: true,
            counter_discount: None,
            items,
            guest_counts: Vec::new(),
            visit_type: None,
            store_id: None,
        }
    }

    #[test]
    fn todays_list_keeps_what_was_handed_over_today() {
        let order = |status: &str, created_at: &str| -> Order {
            serde_json::from_value(serde_json::json!({
                "id": "co_1", "status": status, "payment_status": "paid",
                "customer_name": null, "sales_channel_detail": null,
                "total_nanodollar": 0, "created_at": created_at,
            }))
            .unwrap()
        };
        let start = "2026-12-11T15:00:00Z".parse().unwrap();
        assert!(stays_on_todays_list(
            &order("picked_up", "2026-12-11T15:00:00+00:00"),
            start
        ));
        assert!(!stays_on_todays_list(
            &order("picked_up", "2026-12-11T14:59:59+00:00"),
            start
        ));
        assert!(!stays_on_todays_list(
            &order("cancelled", "2026-12-12T01:00:00+00:00"),
            start
        ));
    }

    #[test]
    fn reads_the_visit_type_and_refuses_unknown_ones() {
        let read = |visit: &str| {
            serde_json::from_value::<PlaceOrderRequest>(serde_json::json!({
                "sessionId": "s", "channel": "staff", "visitType": visit,
                "items": [{ "productId": "pd_latte", "quantity": 1 }],
            }))
        };
        assert_eq!(read("new").unwrap().visit_type, Some(VisitType::New));
        assert_eq!(read("repeat").unwrap().visit_type, Some(VisitType::Repeat));
        assert!(read("regular").is_err());
    }

    fn guests(rows: &[(&str, &str, u32)]) -> Vec<GuestCount> {
        rows.iter()
            .map(|(gender, age_band, count)| GuestCount {
                gender: (*gender).to_owned(),
                age_band: (*age_band).to_owned(),
                count: *count,
            })
            .collect()
    }

    #[test]
    fn checks_guest_counts_before_anything_reaches_field() {
        assert!(validate_guest_counts(&[]).is_ok());
        assert!(
            validate_guest_counts(&guests(&[("male", "30s", 1), ("female", "child", 2)])).is_ok()
        );
        assert!(validate_guest_counts(&guests(&[("other", "30s", 1)])).is_err());
        assert!(validate_guest_counts(&guests(&[("male", "70s", 1)])).is_err());
        assert!(validate_guest_counts(&guests(&[("male", "30s", 0)])).is_err());
        assert!(validate_guest_counts(&guests(&[("male", "30s", 1), ("male", "30s", 2)])).is_err());
        assert!(
            validate_guest_counts(&guests(&[("male", "30s", 60), ("female", "30s", 40)])).is_err()
        );
    }

    fn item(product_id: &str, quantity: u32) -> PlaceOrderItem {
        PlaceOrderItem {
            product_id: product_id.to_owned(),
            quantity,
            variant_id: None,
            option_ids: None,
            note: None,
        }
    }

    #[test]
    fn rejects_an_order_with_nothing_in_it() {
        assert!(validate_order(&request(Vec::new())).is_err());
        assert!(validate_order(&request(vec![item("pd_1", 0)])).is_err());
        assert!(validate_order(&request(vec![item("  ", 1)])).is_err());
        assert!(validate_order(&request(vec![item("pd_1", 2)])).is_ok());
    }

    #[test]
    fn rejects_blank_choices_and_notes_that_do_not_fit_a_ticket() {
        let blank_variant = PlaceOrderItem {
            variant_id: Some("  ".to_owned()),
            ..item("pd_1", 1)
        };
        assert!(validate_order(&request(vec![blank_variant])).is_err());

        let blank_option = PlaceOrderItem {
            option_ids: Some(vec!["opt_1".to_owned(), String::new()]),
            ..item("pd_1", 1)
        };
        assert!(validate_order(&request(vec![blank_option])).is_err());

        let essay = PlaceOrderItem {
            note: Some("あ".repeat(MAX_NOTE_CHARS + 1)),
            ..item("pd_1", 1)
        };
        assert!(validate_order(&request(vec![essay])).is_err());

        let chosen = PlaceOrderItem {
            variant_id: Some("var_l".to_owned()),
            option_ids: Some(vec!["opt_oat".to_owned()]),
            note: Some("氷少なめ".to_owned()),
            ..item("pd_1", 1)
        };
        assert!(validate_order(&request(vec![chosen])).is_ok());
    }

    #[test]
    fn a_delta_cursor_has_to_look_like_a_timestamp() {
        assert!(validate_cursor("2026-09-04T01:02:03+00:00").is_ok());
        assert!(validate_cursor("2026-09-04T01:02:03.123Z").is_ok());
        assert!(validate_cursor("yesterday").is_err());
        assert!(validate_cursor("2026-09-04T01:02:03Z&limit=1").is_err());
    }

    /// Orders from before the seat had a column of its own on Field still
    /// carry it folded into the detail, and must keep reading back.
    #[test]
    fn an_older_detail_still_yields_the_table() {
        let (channel, table) = decode_channel_detail(Some("staff/table:12"));
        assert_eq!(channel.as_deref(), Some("staff"));
        assert_eq!(table.as_deref(), Some("12"));
    }

    /// What this app writes now: the route alone.
    #[test]
    fn a_route_alone_decodes_without_a_table() {
        let (channel, table) = decode_channel_detail(Some("self"));
        assert_eq!(channel.as_deref(), Some("self"));
        assert_eq!(table, None);
    }

    #[test]
    fn ignores_a_detail_this_app_did_not_write() {
        // Orders placed by another TACHYON app land in the same queue, and a
        // store id there must not be shown as a channel or a table.
        let (channel, table) = decode_channel_detail(Some("store_shibuya"));

        assert_eq!(channel, None);
        assert_eq!(table, None);
    }

    fn field_order(
        order_entry_mode: Option<&str>,
        table_number: Option<&str>,
        sales_channel_detail: Option<&str>,
    ) -> Order {
        Order {
            discount_nanodollar: 0,
            counter_discount_name: None,
            id: "co_1".to_owned(),
            order_number: None,
            status: "placed".to_owned(),
            payment_status: "unpaid".to_owned(),
            fulfillment_method: None,
            customer_name: None,
            customer_id: None,
            order_entry_mode: order_entry_mode.map(str::to_owned),
            table_number: table_number.map(str::to_owned),
            sales_channel_detail: sales_channel_detail.map(str::to_owned),
            store_id: None,
            total_nanodollar: 600_000_000,
            created_at: "2026-08-29T00:00:00+00:00".to_owned(),
            counter_payment_method: None,
            updated_at: None,
            items: Vec::new(),
        }
    }

    #[test]
    fn counter_uses_field_public_number_and_matches_legacy_derivation() {
        let mut order = field_order(Some("qr"), Some("12"), None);
        assert_eq!(
            into_order_response(field_order(Some("qr"), Some("12"), None)).order_number,
            "SK-9365b88f974fecba"
        );
        order.order_number = Some("SK-from-field".into());
        assert_eq!(into_order_response(order).order_number, "SK-from-field");
    }

    #[test]
    fn old_staff_pickup_placeholder_does_not_claim_takeaway() {
        let mut old = field_order(None, Some("12"), Some("staff"));
        old.fulfillment_method = Some("pickup".to_owned());
        let response = into_order_response(old);
        assert_eq!(response.channel.as_deref(), Some("staff"));
        assert_eq!(response.table_number.as_deref(), Some("12"));
        assert_eq!(response.fulfillment_method, None);
    }

    /// The route and the seat come from their own columns once Field carries
    /// them, and the encoding beside them is ignored rather than merged.
    #[test]
    fn the_route_is_read_from_the_column_field_now_keeps() {
        let response = into_order_response(field_order(
            Some("qr"),
            Some("7"),
            // A stale encoding must not win over the column.
            Some("staff/table:99"),
        ));

        assert_eq!(response.channel.as_deref(), Some("self"));
        assert_eq!(response.table_number.as_deref(), Some("7"));

        let kiosk = into_order_response(field_order(Some("kiosk"), Some("7"), None));
        assert_eq!(kiosk.channel.as_deref(), Some("kiosk"));

        let staff = into_order_response(field_order(Some("staff"), None, None));
        assert_eq!(staff.channel.as_deref(), Some("staff"));
        assert_eq!(staff.table_number, None);
    }

    /// Orders placed before Field carried the columns still have to read back.
    #[test]
    fn an_older_order_still_reads_out_of_the_encoding() {
        let response = into_order_response(field_order(None, None, Some("staff/table:12")));

        assert_eq!(response.channel.as_deref(), Some("staff"));
        assert_eq!(response.table_number.as_deref(), Some("12"));
    }

    /// A Field that answers with the column but leaves the seat empty must not
    /// resurrect a seat from the encoding beside it — the column is the answer.
    #[test]
    fn an_empty_seat_column_falls_back_rather_than_inventing_one() {
        let blank = into_order_response(field_order(Some("qr"), Some("   "), None));
        assert_eq!(blank.table_number, None);

        // Only a wholly absent column defers to the older encoding.
        let absent = into_order_response(field_order(Some("qr"), None, Some("self/table:3")));
        assert_eq!(absent.table_number.as_deref(), Some("3"));
    }

    /// Field names the guest's own phone `qr`. The order queue has always been
    /// told `self`, and this switch does not change what it reads.
    #[test]
    fn field_entry_modes_map_onto_the_channels_this_app_publishes() {
        assert_eq!(
            OrderChannel::from_entry_mode("qr"),
            Some(OrderChannel::SelfOrder)
        );
        assert_eq!(OrderChannel::from_entry_mode("online"), None);
    }

    /// The kitchen reads what was chosen by name, and the poll cursor is the
    /// last change, falling back to placement for an untouched order.
    #[test]
    fn choices_and_the_change_cursor_are_carried_to_the_counter() {
        let mut order = field_order(Some("qr"), None, None);
        order.updated_at = Some("2026-08-29T00:05:00+00:00".to_owned());
        order.items = vec![OrderItem {
            id: "oi_latte".to_owned(),
            product_id: "pd_latte".to_owned(),
            product_name: "カフェラテ".to_owned(),
            quantity: 1,
            subtotal_nanodollar: 640_000_000,
            variant_name: Some("L".to_owned()),
            options: vec![OrderItemOption {
                name: "オーツミルク".to_owned(),
            }],
            note: Some("   ".to_owned()),
        }];

        let response = into_order_response(order);
        assert_eq!(response.updated_at, "2026-08-29T00:05:00+00:00");
        let line = &response.items[0];
        assert_eq!(line.variant_name.as_deref(), Some("L"));
        assert_eq!(line.options, vec!["オーツミルク".to_owned()]);
        // A blank note is no note.
        assert_eq!(line.note, None);

        let untouched = into_order_response(field_order(None, None, None));
        assert_eq!(untouched.updated_at, untouched.placed_at);
    }

    #[test]
    fn the_open_queue_keeps_orders_the_counter_still_owes() {
        assert!(!is_closed("placed"));
        assert!(!is_closed("preparing"));
        assert!(!is_closed("ready"));
        assert!(is_closed("picked_up"));
        assert!(is_closed("cancelled"));
    }

    #[test]
    fn items_added_after_handover_keep_the_order_in_the_open_queue() {
        let mut handed_over = field_order(None, None, None);
        handed_over.status = "picked_up".to_owned();
        handed_over.items = ["oi_1", "oi_2"]
            .map(|id| OrderItem {
                id: id.to_owned(),
                product_id: "pd_latte".to_owned(),
                product_name: "カフェラテ".to_owned(),
                quantity: 1,
                subtotal_nanodollar: 560_000_000,
                variant_name: None,
                options: Vec::new(),
                note: None,
            })
            .into();
        // Field の記録を読む前は、お渡しした注文に残りがあるとは見せない。
        let mut order = into_order_response(handed_over);
        assert!(!has_late_items(&order));

        order.served_item_ids = vec!["oi_1".to_owned()];
        assert!(has_late_items(&order));
        order.served_item_ids.push("oi_2".to_owned());
        assert!(!has_late_items(&order));
        // お渡しした品目を消して、足した品目だけになった注文も残す。
        order.served_item_ids = vec!["oi_removed".to_owned()];
        assert!(has_late_items(&order));
        order.status = "cancelled".to_owned();
        assert!(!has_late_items(&order));
    }

    /// 昨日お渡しした注文も、足した品目が残っている間だけ今日の一覧に出る。
    #[test]
    fn finished_orders_stay_only_while_an_added_item_is_left() {
        let handed_over = |served: &[&str]| {
            let mut order = field_order(None, None, None);
            order.status = "picked_up".to_owned();
            order.items = vec![OrderItem {
                id: "oi_1".to_owned(),
                product_id: "pd_latte".to_owned(),
                product_name: "カフェラテ".to_owned(),
                quantity: 1,
                subtotal_nanodollar: 560_000_000,
                variant_name: None,
                options: Vec::new(),
                note: None,
            }];
            let mut order = into_order_response(order);
            order.served_item_ids = served.iter().map(|id| (*id).to_owned()).collect();
            order
        };
        let orders = || vec![handed_over(&["oi_1"]), handed_over(&[])];
        let left = without_finished(orders(), &[false, false], true);
        assert_eq!(left.len(), 1);
        assert!(left[0].served_item_ids.is_empty());
        assert_eq!(without_finished(orders(), &[true, true], true).len(), 2);
        // 「出した」の記録を読めないと、全部が残っているように見える。終わった注文は出さない。
        assert!(without_finished(orders(), &[false, false], false).is_empty());
    }
}
