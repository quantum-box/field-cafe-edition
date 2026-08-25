//! TACHYON Field API client.
//!
//! Everything this app shares with the rest of TACHYON lives in Field: the
//! menu (product master), the carts a phone builds, the orders a kitchen works
//! through, and the customer ledger. This module owns the only outbound calls;
//! no business rule below it is duplicated locally.
//!
//! Two Field surfaces are involved and they are **not** the same store:
//!
//! - `/v1/order/products` is the ERP product master (`order_products`, ids
//!   `prod_…`). Menu maintenance writes here.
//! - `/v1/storekit/*` is the storefront catalogue that carts and checkout read
//!   (`products`, ids `pd_…`), plus the consumer order lifecycle.
//!
//! Field's own `docs/domain/inventory-source-of-truth.md` records that the two
//! id spaces do not resolve into each other, so an item created through the
//! first does not become orderable through the second. The menu screen shows
//! that as an explicit "未反映" state rather than hiding it; see
//! `docs/src/tasks/in-progress/mobile-order-menu-system/design.md`.

use std::time::Duration;

use reqwest::{header::AUTHORIZATION, Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use thiserror::Error;

const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(15);
const STOREFRONT_PRODUCTS_PATH: &str = "/v1/storekit/products";
const STOREFRONT_CATEGORIES_PATH: &str = "/v1/storekit/categories";
const CARTS_PATH: &str = "/v1/storekit/carts";
const CHECKOUT_PATH: &str = "/v1/storekit/checkout_sessions";
const ORDERS_PATH: &str = "/v1/storekit/orders";
const MENU_ITEMS_PATH: &str = "/v1/order/products";

/// Field prices storefront products in whole yen and stores order money in
/// nanodollars, where 1 JPY = 1,000,000 nanodollars
/// (`packages/value_object/src/nano_dollar.rs`).
const NANODOLLARS_PER_JPY: i64 = 1_000_000;

pub fn yen_from_nanodollar(nanodollar: i64) -> i64 {
    nanodollar / NANODOLLARS_PER_JPY
}

/// Tenant context and caller identity for one upstream request.
///
/// Field resolves the acting tenant from `x-operator-id`, which is not part of
/// its OpenAPI contract but is rejected when missing.
#[derive(Debug, Clone, Copy)]
pub struct FieldCredentials<'a> {
    /// The full `Bearer …` header value, forwarded verbatim.
    pub authorization: &'a str,
    pub operator_id: &'a str,
    pub platform_id: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub struct FieldClient {
    http: reqwest::Client,
    base_url: String,
}

#[derive(Debug, Error)]
pub enum FieldError {
    /// The caller's token was rejected upstream.
    #[error("{0}")]
    Unauthorized(String),
    /// The token is valid but lacks the action on this tenant.
    #[error("{0}")]
    Forbidden(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    BadRequest(String),
    /// Field was reachable but unhappy, or was not reachable at all.
    #[error("{0}")]
    Transport(String),
}

impl FieldError {
    fn from_upstream(status: StatusCode, body: &str) -> Self {
        let detail =
            upstream_message(body).unwrap_or_else(|| format!("Field API returned {status}"));
        match status {
            StatusCode::UNAUTHORIZED => Self::Unauthorized(detail),
            StatusCode::FORBIDDEN => Self::Forbidden(detail),
            StatusCode::NOT_FOUND => Self::NotFound(detail),
            status if status.is_client_error() => Self::BadRequest(detail),
            _ => Self::Transport(detail),
        }
    }
}

/// Field reports failures under a few different keys depending on the layer
/// that rejected the call.
fn upstream_message(body: &str) -> Option<String> {
    let value: Value = serde_json::from_str(body).ok()?;
    ["message", "error", "detail"]
        .iter()
        .find_map(|key| value.get(key).and_then(Value::as_str))
        .map(str::to_owned)
        .filter(|message| !message.is_empty())
}

impl FieldClient {
    pub fn new(base_url: String) -> Result<Self, reqwest::Error> {
        Ok(Self {
            http: reqwest::Client::builder().build()?,
            base_url: base_url.trim_end_matches('/').to_owned(),
        })
    }

    // ── Storefront: what a guest can actually order ──────────────────────

    pub async fn list_storefront_products(
        &self,
        credentials: FieldCredentials<'_>,
    ) -> Result<Vec<StorefrontProduct>, FieldError> {
        // Field clamps `limit` to 100; a cafe menu fits well inside one page.
        let path = format!("{STOREFRONT_PRODUCTS_PATH}?limit=100&offset=0");
        let list: StoreKitList<StorefrontProduct> =
            self.request(Method::GET, &path, credentials, None).await?;
        Ok(list.items)
    }

    pub async fn list_categories(
        &self,
        credentials: FieldCredentials<'_>,
    ) -> Result<Vec<StorefrontCategory>, FieldError> {
        self.request(Method::GET, STOREFRONT_CATEGORIES_PATH, credentials, None)
            .await
    }

    // ── Ordering ─────────────────────────────────────────────────────────

    pub async fn create_cart(
        &self,
        credentials: FieldCredentials<'_>,
        session_id: &str,
    ) -> Result<Cart, FieldError> {
        self.request(
            Method::POST,
            CARTS_PATH,
            credentials,
            Some(json!({ "session_id": session_id })),
        )
        .await
    }

    pub async fn add_cart_item(
        &self,
        credentials: FieldCredentials<'_>,
        cart_id: &str,
        product_id: &str,
        quantity: u32,
    ) -> Result<Cart, FieldError> {
        let path = format!("{CARTS_PATH}/{cart_id}/items");
        self.request(
            Method::POST,
            &path,
            credentials,
            Some(json!({ "product_id": product_id, "quantity": quantity })),
        )
        .await
    }

    pub async fn checkout(
        &self,
        credentials: FieldCredentials<'_>,
        input: &CheckoutInput<'_>,
    ) -> Result<Order, FieldError> {
        let body = json!({
            "cart_id": input.cart_id,
            // The cafe takes payment at the counter, so no payment provider is
            // involved and the order is placed straight away.
            "payment_method": "in_store",
            "fulfillment_method": "pickup",
            "sales_channel": "physical_store",
            "sales_channel_detail": input.sales_channel_detail,
            "customer_name": input.customer_name,
        });
        self.request(Method::POST, CHECKOUT_PATH, credentials, Some(body))
            .await
    }

    pub async fn list_orders(
        &self,
        credentials: FieldCredentials<'_>,
        limit: u32,
    ) -> Result<Vec<Order>, FieldError> {
        let path = format!("{ORDERS_PATH}?limit={limit}&offset=0");
        let list: StoreKitList<Order> = self.request(Method::GET, &path, credentials, None).await?;
        Ok(list.items)
    }

    pub async fn get_order(
        &self,
        credentials: FieldCredentials<'_>,
        order_id: &str,
    ) -> Result<Order, FieldError> {
        let path = format!("{ORDERS_PATH}/{order_id}");
        self.request(Method::GET, &path, credentials, None).await
    }

    /// Advances one order along Field's pickup lifecycle:
    /// `placed → confirmed → preparing → ready → picked_up`.
    pub async fn advance_order(
        &self,
        credentials: FieldCredentials<'_>,
        order_id: &str,
        transition: OrderTransition,
    ) -> Result<Order, FieldError> {
        let path = match transition {
            OrderTransition::Confirm => format!("{CHECKOUT_PATH}/{order_id}/confirm"),
            other => format!("{ORDERS_PATH}/{order_id}/{}", other.as_path_segment()),
        };
        self.request(Method::POST, &path, credentials, None).await
    }

    // ── Menu master ──────────────────────────────────────────────────────

    pub async fn list_menu_items(
        &self,
        credentials: FieldCredentials<'_>,
    ) -> Result<Vec<MenuItem>, FieldError> {
        let path = format!("{MENU_ITEMS_PATH}?limit=100&offset=0");
        let list: MenuItemList = self.request(Method::GET, &path, credentials, None).await?;
        Ok(list.items)
    }

    pub async fn create_menu_item(
        &self,
        credentials: FieldCredentials<'_>,
        input: &MenuItemInput,
    ) -> Result<MenuItem, FieldError> {
        self.request(
            Method::POST,
            MENU_ITEMS_PATH,
            credentials,
            Some(create_menu_item_body(input)),
        )
        .await
    }

    pub async fn update_menu_item(
        &self,
        credentials: FieldCredentials<'_>,
        item_id: &str,
        input: &MenuItemInput,
    ) -> Result<MenuItem, FieldError> {
        let path = format!("{MENU_ITEMS_PATH}/{item_id}");
        self.request(
            Method::PATCH,
            &path,
            credentials,
            Some(update_menu_item_body(input)),
        )
        .await
    }

    pub async fn delete_menu_item(
        &self,
        credentials: FieldCredentials<'_>,
        item_id: &str,
    ) -> Result<(), FieldError> {
        let path = format!("{MENU_ITEMS_PATH}/{item_id}");
        let _: Value = self
            .request(Method::DELETE, &path, credentials, None)
            .await?;
        Ok(())
    }

    async fn request<T: for<'de> Deserialize<'de>>(
        &self,
        method: Method,
        path: &str,
        credentials: FieldCredentials<'_>,
        body: Option<Value>,
    ) -> Result<T, FieldError> {
        let url = format!("{}{path}", self.base_url);
        let mut request = self
            .http
            .request(method, &url)
            .timeout(UPSTREAM_TIMEOUT)
            .header(AUTHORIZATION, credentials.authorization)
            .header("x-operator-id", credentials.operator_id);
        if let Some(platform_id) = credentials.platform_id {
            request = request.header("x-platform-id", platform_id);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }

        let response = request
            .send()
            .await
            .map_err(|error| FieldError::Transport(format!("Field API request failed: {error}")))?;
        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(FieldError::from_upstream(status, &body));
        }

        response.json().await.map_err(|error| {
            FieldError::Transport(format!("Field API returned unreadable JSON: {error}"))
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrderTransition {
    Confirm,
    Prepare,
    Ready,
    Pickup,
    Cancel,
}

impl OrderTransition {
    fn as_path_segment(self) -> &'static str {
        match self {
            Self::Confirm => "confirm",
            Self::Prepare => "prepare",
            Self::Ready => "ready",
            Self::Pickup => "pickup",
            Self::Cancel => "cancel",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "confirm" => Some(Self::Confirm),
            "prepare" => Some(Self::Prepare),
            "ready" => Some(Self::Ready),
            "pickup" => Some(Self::Pickup),
            "cancel" => Some(Self::Cancel),
            _ => None,
        }
    }
}

pub struct CheckoutInput<'a> {
    pub cart_id: &'a str,
    pub customer_name: Option<&'a str>,
    /// Where the order was taken. Field has no dine-in fulfillment and no table
    /// field, so the table number rides here as `table:12`; the staff queue
    /// reads it back out. See the design note for the Field-side issue.
    pub sales_channel_detail: Option<&'a str>,
}

#[derive(Debug, Deserialize)]
struct StoreKitList<T> {
    items: Vec<T>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StorefrontProduct {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    /// Whole yen, as Field stores it on the storefront catalogue.
    pub list_price: i64,
    pub publication_name: Option<String>,
    pub category_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StorefrontCategory {
    pub id: String,
    pub name: String,
    pub sort_order: i32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Cart {
    pub id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Order {
    pub id: String,
    pub status: String,
    pub payment_status: String,
    pub customer_name: Option<String>,
    pub sales_channel_detail: Option<String>,
    pub total_nanodollar: i64,
    pub created_at: String,
    #[serde(default)]
    pub items: Vec<OrderItem>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OrderItem {
    pub product_id: String,
    pub product_name: String,
    pub quantity: u32,
    pub subtotal_nanodollar: i64,
}

#[derive(Debug, Deserialize)]
struct MenuItemList {
    items: Vec<MenuItem>,
}

/// One row of the ERP product master, in Field's camelCase wire shape.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuItem {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub list_price: i64,
    pub category: Option<String>,
    pub status: String,
    pub publication_status: String,
}

/// What the menu screen sends. `status` and `publicationStatus` are the two
/// switches that decide whether an item is on sale, and Field requires `kind`
/// and `billingCycle` on creation even though a cafe has one of each.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuItemInput {
    pub name: String,
    pub description: Option<String>,
    pub price: i64,
    pub category: Option<String>,
    pub published: bool,
}

fn create_menu_item_body(input: &MenuItemInput) -> Value {
    json!({
        "name": input.name,
        "description": input.description,
        "status": "ACTIVE",
        "kind": "STOCK",
        "billingCycle": "ONE_TIME",
        "listPrice": input.price,
        "category": input.category,
        "publicationStatus": publication_status(input.published),
    })
}

fn update_menu_item_body(input: &MenuItemInput) -> Value {
    json!({
        "name": input.name,
        "description": input.description,
        "listPrice": input.price,
        "category": input.category,
        "publicationStatus": publication_status(input.published),
    })
}

/// Field's storefront query is `status = 'ACTIVE' AND publication_status =
/// 'PUBLIC'`, so taking an item off the menu means making it `PRIVATE`.
fn publication_status(published: bool) -> &'static str {
    if published {
        "PUBLIC"
    } else {
        "PRIVATE"
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldErrorBody {
    pub error: &'static str,
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_field_money_to_yen() {
        assert_eq!(yen_from_nanodollar(560_000_000), 560);
        assert_eq!(yen_from_nanodollar(0), 0);
    }

    #[test]
    fn creation_sends_the_two_switches_field_reads_for_the_storefront() {
        let body = create_menu_item_body(&MenuItemInput {
            name: "本日のコーヒー".to_owned(),
            description: None,
            price: 480,
            category: Some("ドリンク".to_owned()),
            published: true,
        });

        assert_eq!(body["status"], "ACTIVE");
        assert_eq!(body["publicationStatus"], "PUBLIC");
        assert_eq!(body["listPrice"], 480);
    }

    #[test]
    fn unpublishing_is_how_an_item_leaves_the_menu() {
        let body = update_menu_item_body(&MenuItemInput {
            name: "季節のタルト".to_owned(),
            description: None,
            price: 620,
            category: None,
            published: false,
        });

        assert_eq!(body["publicationStatus"], "PRIVATE");
        // An update must not resurrect an archived item by re-sending status.
        assert!(body.get("status").is_none());
    }

    #[test]
    fn reads_the_message_out_of_an_upstream_failure() {
        let error = FieldError::from_upstream(
            StatusCode::FORBIDDEN,
            r#"{"message":"missing field:ManageOrders"}"#,
        );

        assert!(
            matches!(error, FieldError::Forbidden(message) if message.contains("ManageOrders"))
        );
    }

    #[test]
    fn falls_back_to_the_status_when_the_body_is_not_json() {
        let error = FieldError::from_upstream(StatusCode::BAD_GATEWAY, "<html>oops</html>");

        assert!(matches!(error, FieldError::Transport(message) if message.contains("502")));
    }

    #[test]
    fn maps_every_transition_to_its_field_route_segment() {
        assert_eq!(
            OrderTransition::parse("ready"),
            Some(OrderTransition::Ready)
        );
        assert_eq!(OrderTransition::parse("serve"), None);
        assert_eq!(OrderTransition::Prepare.as_path_segment(), "prepare");
    }
}
