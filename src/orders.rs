//! Taking an order and walking it to the counter.
//!
//! Both entry points — a guest's phone and a staff member's phone — produce the
//! same Field consumer order: a cart, its items, then a checkout session paid
//! at the counter. The only difference is who the bearer belongs to and what
//! goes into `sales_channel_detail`.

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::{Deserialize, Serialize};

use crate::{
    field::{yen_from_nanodollar, CheckoutInput, Order, OrderTransition},
    gateway::{resolve_credentials, ApiError, AppState},
};

/// How many orders the staff queue reads in one go. A cafe works through the
/// front of this list; the rest is history.
const ORDER_QUEUE_LIMIT: u32 = 50;

/// Statuses Field considers finished. Anything else is still the counter's
/// problem and stays in the open queue.
const CLOSED_STATUSES: [&str; 3] = ["picked_up", "delivered", "cancelled"];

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
    pub table_number: Option<String>,
    pub customer_name: Option<String>,
    pub items: Vec<PlaceOrderItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaceOrderItem {
    pub product_id: String,
    pub quantity: u32,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderResponse {
    pub order_id: String,
    pub status: String,
    pub payment_status: String,
    pub channel: Option<String>,
    pub table_number: Option<String>,
    pub customer_name: Option<String>,
    /// Whole yen.
    pub total_amount: i64,
    pub placed_at: String,
    pub items: Vec<OrderItemResponse>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderItemResponse {
    pub product_id: String,
    pub name: String,
    pub quantity: u32,
    pub amount: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderListResponse {
    pub orders: Vec<OrderResponse>,
}

#[derive(Debug, Deserialize)]
pub struct OrderListQuery {
    /// `open` (default) hides finished orders; `all` keeps them.
    pub scope: Option<String>,
}

pub async fn place_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<PlaceOrderRequest>,
) -> Result<(StatusCode, Json<OrderResponse>), ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    validate_order(&request)?;

    let field = credentials.as_field();
    let cart = state.field.create_cart(field, &request.session_id).await?;
    for item in &request.items {
        state
            .field
            .add_cart_item(field, &cart.id, &item.product_id, item.quantity)
            .await?;
    }

    let channel_detail = encode_channel_detail(request.channel, request.table_number.as_deref());
    let order = state
        .field
        .checkout(
            field,
            &CheckoutInput {
                cart_id: &cart.id,
                customer_name: request.customer_name.as_deref(),
                sales_channel_detail: Some(&channel_detail),
            },
        )
        .await?;

    Ok((StatusCode::CREATED, Json(into_order_response(order))))
}

pub async fn list_orders(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<OrderListQuery>,
) -> Result<Json<OrderListResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let orders = state
        .field
        .list_orders(credentials.as_field(), ORDER_QUEUE_LIMIT)
        .await?;

    let include_closed = query.scope.as_deref() == Some("all");
    Ok(Json(OrderListResponse {
        orders: orders
            .into_iter()
            .filter(|order| include_closed || !is_closed(&order.status))
            .map(into_order_response)
            .collect(),
    }))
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

    Ok(Json(into_order_response(order)))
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
    Ok(())
}

fn is_closed(status: &str) -> bool {
    CLOSED_STATUSES.contains(&status)
}

/// Field's consumer order has no dine-in fulfillment and no table field, so
/// both facts ride in `sales_channel_detail` as `staff/table:12`. Keeping the
/// encoding in one pair of functions is what makes it removable once Field
/// carries the table itself.
pub(crate) fn encode_channel_detail(channel: OrderChannel, table_number: Option<&str>) -> String {
    match table_number
        .map(str::trim)
        .filter(|table| !table.is_empty())
    {
        Some(table) => format!("{}/table:{table}", channel.as_str()),
        None => channel.as_str().to_owned(),
    }
}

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
    // Field carries the route and the seat as columns of their own now
    // (PLT-3972). Prefer them; fall back to the encoding for rows written
    // before that, and for a Field deployment that predates it. The write side
    // is untouched here — old rows still need the encoding to be readable, so
    // it stops being written only after this read has been live for a while.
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

    OrderResponse {
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        channel,
        table_number,
        customer_name: order.customer_name,
        total_amount: yen_from_nanodollar(order.total_nanodollar),
        placed_at: order.created_at,
        items: order
            .items
            .into_iter()
            .map(|item| OrderItemResponse {
                product_id: item.product_id,
                name: item.product_name,
                quantity: item.quantity,
                amount: yen_from_nanodollar(item.subtotal_nanodollar),
            })
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(items: Vec<PlaceOrderItem>) -> PlaceOrderRequest {
        PlaceOrderRequest {
            session_id: "session-1".to_owned(),
            channel: OrderChannel::SelfOrder,
            table_number: Some("12".to_owned()),
            customer_name: None,
            items,
        }
    }

    fn item(product_id: &str, quantity: u32) -> PlaceOrderItem {
        PlaceOrderItem {
            product_id: product_id.to_owned(),
            quantity,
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
    fn a_table_number_survives_the_round_trip_through_field() {
        let encoded = encode_channel_detail(OrderChannel::Staff, Some("12"));
        assert_eq!(encoded, "staff/table:12");

        let (channel, table) = decode_channel_detail(Some(&encoded));
        assert_eq!(channel.as_deref(), Some("staff"));
        assert_eq!(table.as_deref(), Some("12"));
    }

    #[test]
    fn a_takeaway_order_carries_no_table() {
        let encoded = encode_channel_detail(OrderChannel::SelfOrder, Some("   "));
        assert_eq!(encoded, "self");

        let (channel, table) = decode_channel_detail(Some(&encoded));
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
            id: "co_1".to_owned(),
            status: "placed".to_owned(),
            payment_status: "unpaid".to_owned(),
            customer_name: None,
            order_entry_mode: order_entry_mode.map(str::to_owned),
            table_number: table_number.map(str::to_owned),
            sales_channel_detail: sales_channel_detail.map(str::to_owned),
            total_nanodollar: 600_000_000,
            created_at: "2026-08-29T00:00:00+00:00".to_owned(),
            items: Vec::new(),
        }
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

    /// Orders placed before Field carried the columns still have to read back,
    /// which is why the write side cannot stop yet.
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

    #[test]
    fn the_open_queue_keeps_orders_the_counter_still_owes() {
        assert!(!is_closed("placed"));
        assert!(!is_closed("preparing"));
        assert!(!is_closed("ready"));
        assert!(is_closed("picked_up"));
        assert!(is_closed("cancelled"));
    }
}
