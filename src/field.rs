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
//! Since tachyonfield#1143 a master row published as `PUBLIC` is projected
//! into the storefront and carries the storefront id back as
//! `storefrontProductId`. That id is the only link between the two stores;
//! nothing here matches on names any more. A row without it was saved before
//! the projection existed and needs one more save to appear on the menu.

use std::time::Duration;

use chrono::{DateTime, Utc};
use reqwest::{header::AUTHORIZATION, Method, StatusCode, Url};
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
const COUNTER_PRODUCTS_PATH: &str = "/v1/storekit/counter-products";
const PRODUCT_CATEGORIES_PATH: &str = "/v1/order/product-categories";
/// カテゴリを空にしたメニューの行き先。Field の REST はカテゴリの紐づけを
/// 外せないので、お客さまの画面がまとめる見出しと同じ名前の分類へ付け替える。
pub const UNCATEGORISED_MENU_CATEGORY: &str = "その他";
const MENU_OCR_PATH: &str = "/v1/field/ocr/product/draft";
/// A vision read of a whole menu board takes far longer than a CRUD call.
const OCR_TIMEOUT: Duration = Duration::from_secs(120);
const CUSTOMERS_PATH: &str = "/v1/storekit/customers";
const USAGE_RECEPTIONS_PATH: &str = "/v1/erp/usage-receptions";
/// The public storefront profile. Anonymous, keyed by the tenant in the path;
/// the same shape Field's own public membership registration relies on.
const PUBLIC_STOREFRONT_PATH: &str = "/v1/public/storefront";
/// Field's anonymous membership pre-registration. Its form carries the
/// tenant's reception box settings, including which boxes a guest filling in
/// the sheet themselves must answer.
const PUBLIC_MEMBERSHIP_PATH: &str = "/v1/public/membership";

/// Field prices storefront products in whole yen and stores order money in
/// nanodollars, where 1 JPY = 1,000,000 nanodollars
/// (`packages/value_object/src/nano_dollar.rs`).
const NANODOLLARS_PER_JPY: i64 = 1_000_000;

/// Field が `limit` を 100 で頭打ちにするため、一覧はその範囲で扱う。
const DEFAULT_CUSTOMER_LIMIT: u32 = 100;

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
    #[error("{0}")]
    Conflict(String),
    /// Field refused a paid feature (photo reading) because the tenant has no
    /// usable billing: no account linked, no payment method, or no balance.
    #[error("{0}")]
    PaymentRequired(String),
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
            StatusCode::CONFLICT => Self::Conflict(detail),
            StatusCode::PAYMENT_REQUIRED => Self::PaymentRequired(detail),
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

    /// Whether each storefront product can be ordered right now, by id.
    ///
    /// Only Field's public storefront listing publishes this: `orderable` is
    /// false when the product counts stock and has none left. The staff
    /// listing above carries no stock at all, which is why an empty item used
    /// to look orderable until checkout refused it.
    pub async fn storefront_orderability(
        &self,
        credentials: FieldCredentials<'_>,
    ) -> Result<std::collections::HashMap<String, bool>, FieldError> {
        let path = format!(
            "/v1/public/storefront/{}/products?limit=100&offset=0",
            credentials.operator_id
        );
        let list: StoreKitList<StorefrontOrderability> =
            self.request(Method::GET, &path, credentials, None).await?;
        Ok(list
            .items
            .into_iter()
            .map(|item| (item.id, item.orderable))
            .collect())
    }

    pub async fn list_categories(
        &self,
        credentials: FieldCredentials<'_>,
    ) -> Result<Vec<StorefrontCategory>, FieldError> {
        self.request(Method::GET, STOREFRONT_CATEGORIES_PATH, credentials, None)
            .await
    }

    /// メニュー管理で入れたカテゴリ名を、お客さまの注文画面が使う店頭の分類
    /// (`cat_…`) に揃えて、その id を返す。
    ///
    /// メニュー管理のカテゴリは ERP 商品の文字の項目にしか入らず、店頭の商品は
    /// `categoryId` でしか分類されない。揃えないと、管理画面では分かれて見える
    /// のにお客さまの画面では全品が「その他」にまとまる。同じ名前の分類があれば
    /// それを使い、無ければ末尾に作る。
    pub async fn ensure_menu_category(
        &self,
        credentials: FieldCredentials<'_>,
        name: &str,
    ) -> Result<String, FieldError> {
        let name = name.trim();
        let categories = self.list_categories(credentials).await?;
        if let Some(found) = categories
            .iter()
            .find(|category| category.name.trim() == name)
        {
            return Ok(found.id.clone());
        }
        let sort_order = categories
            .iter()
            .map(|category| category.sort_order)
            .max()
            .map_or(0, |max| max.saturating_add(1));
        let path = format!("{PRODUCT_CATEGORIES_PATH}/{}", menu_category_slug(name));
        let created: StorefrontCategory = self
            .request(
                Method::PUT,
                &path,
                credentials,
                Some(json!({ "name": name, "sortOrder": sort_order })),
            )
            .await?;
        Ok(created.id)
    }

    /// カテゴリを作る・名前と並び順を変える。同じ slug なら id はそのまま。
    pub async fn put_category(
        &self,
        credentials: FieldCredentials<'_>,
        slug: &str,
        name: &str,
        sort_order: i32,
    ) -> Result<StorefrontCategory, FieldError> {
        self.request(
            Method::PUT,
            &format!("{PRODUCT_CATEGORIES_PATH}/{slug}"),
            credentials,
            Some(json!({ "name": name, "sortOrder": sort_order })),
        )
        .await
    }

    /// メニュー 1 件のカテゴリだけを書き換える（ほかの項目には触れない）。
    pub async fn set_menu_item_category(
        &self,
        credentials: FieldCredentials<'_>,
        item_id: &str,
        name: &str,
        category_id: &str,
    ) -> Result<MenuItem, FieldError> {
        self.request(
            Method::PATCH,
            &format!("{MENU_ITEMS_PATH}/{item_id}"),
            credentials,
            Some(json!({ "category": name, "categoryId": category_id })),
        )
        .await
    }

    /// The variants and option groups one storefront product offers
    /// (tachyonfield#1137). Prices live here; a cart sends back ids only.
    pub async fn get_product_selections(
        &self,
        credentials: FieldCredentials<'_>,
        product_id: &str,
    ) -> Result<ProductSelections, FieldError> {
        let path = format!("{STOREFRONT_PRODUCTS_PATH}/{product_id}/selections");
        self.request(Method::GET, &path, credentials, None).await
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

    /// Only for a fresh cart owned by this request, before checkout or after a definite refusal.
    pub(crate) async fn release_counter_cart(
        &self,
        credentials: FieldCredentials<'_>,
        cart_id: &str,
    ) {
        let path = format!("{CARTS_PATH}/{cart_id}/clear");
        if let Err(error) = self
            .request::<Value>(Method::POST, &path, credentials, None)
            .await
        {
            tracing::warn!(%error,cart_id,"failed to release a rejected staff cart");
        }
    }

    pub async fn add_cart_item(
        &self,
        credentials: FieldCredentials<'_>,
        cart_id: &str,
        line: &CartLineInput<'_>,
    ) -> Result<Cart, FieldError> {
        let path = format!("{CARTS_PATH}/{cart_id}/items");
        self.request(Method::POST, &path, credentials, Some(line.to_body()))
            .await
    }

    pub async fn checkout(
        &self,
        credentials: FieldCredentials<'_>,
        input: &CheckoutInput<'_>,
    ) -> Result<Order, FieldError> {
        let mut body = json!({
            "cart_id": input.cart_id,
            // The cafe takes payment at the counter, so no payment provider is
            // involved and the order is placed straight away.
            "payment_method": "in_store",
            "fulfillment_method": input.fulfillment_method,
            "order_entry_mode": input.order_entry_mode,
            "sales_channel": "physical_store",
            "sales_channel_detail": input.sales_channel_detail,
            "table_number": input.table_number,
            "customer_name": input.customer_name,
        });
        if let Some(customer_id) = input.customer_id {
            body["customer_id"] = json!(customer_id);
        }
        if let Some(discount) = input.counter_discount {
            body["counter_discount"] = json!(discount);
        }
        if let Some(coupon_code) = input.coupon_code {
            body["coupon_code"] = json!(coupon_code);
        }
        if let Some(store_id) = input.store_id {
            body["store_id"] = json!(store_id);
        }
        if !input.guest_counts.is_empty() {
            body["guest_counts"] = crate::orders::field_guest_counts(input.guest_counts);
        }
        self.request(Method::POST, CHECKOUT_PATH, credentials, Some(body))
            .await
    }

    /// Lists consumer orders, newest first.
    ///
    /// With `updated_after` (RFC 3339) Field answers only the rows touched at
    /// or after that instant, oldest change first, which is what lets the
    /// counter poll for deltas instead of re-reading the whole queue
    /// (tachyonfield#1139). The bound is inclusive at second precision, so
    /// the caller merges by id rather than appending.
    pub async fn list_orders(
        &self,
        credentials: FieldCredentials<'_>,
        limit: u32,
        updated_after: Option<&str>,
    ) -> Result<Vec<Order>, FieldError> {
        let list: StoreKitList<Order> = self
            .request(
                Method::GET,
                &orders_path(limit, updated_after),
                credentials,
                None,
            )
            .await?;
        Ok(list.items)
    }

    /// 今日の注文と、`start` より前に受けてまだ終わっていない注文を探すための一覧。
    /// 新しい順に、`start` より前の注文が出てくるページまで読む。
    pub async fn list_orders_since(
        &self,
        credentials: FieldCredentials<'_>,
        start: DateTime<Utc>,
    ) -> Result<Vec<Order>, FieldError> {
        let mut orders = Vec::new();
        for offset in (0..1_000).step_by(100) {
            let page: StoreKitList<Order> = self
                .request(
                    Method::GET,
                    &format!("{ORDERS_PATH}?limit=100&offset={offset}"),
                    credentials,
                    None,
                )
                .await?;
            let done = page.items.len() < 100
                || page
                    .items
                    .last()
                    .is_some_and(|order| !placed_since(order, start));
            orders.extend(page.items);
            if done {
                break;
            }
        }
        Ok(orders)
    }

    /// `since` 以降に変わった注文を、受けた日に関係なく全部読む。何日も前の注文に今日足した
    /// 品目は、新しい順の一覧では届かないので、これで拾う。
    pub async fn list_orders_changed_since(
        &self,
        credentials: FieldCredentials<'_>,
        since: DateTime<Utc>,
    ) -> Result<Vec<Order>, FieldError> {
        let since = since.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let mut orders = Vec::new();
        for offset in (0..1_000).step_by(100) {
            let page: StoreKitList<Order> = self
                .request(
                    Method::GET,
                    &format!("{ORDERS_PATH}?limit=100&offset={offset}&updated_after={since}"),
                    credentials,
                    None,
                )
                .await?;
            let done = page.items.len() < 100;
            orders.extend(page.items);
            if done {
                return Ok(orders);
            }
        }
        tracing::warn!(%since, "more than 1,000 orders changed; the rest are left out of the list");
        Ok(orders)
    }

    /// メニューに公開していない商品を、カートで使う ID（`pd_…`）にする。
    pub async fn prepare_counter_product(
        &self,
        credentials: FieldCredentials<'_>,
        item_id: &str,
    ) -> Result<String, FieldError> {
        let prepared: PreparedCounterProduct = self
            .request(
                Method::POST,
                COUNTER_PRODUCTS_PATH,
                credentials,
                Some(json!({ "product_id": item_id })),
            )
            .await?;
        Ok(prepared.storefront_product_id)
    }

    pub async fn all_counter_orders(
        &self,
        credentials: FieldCredentials<'_>,
    ) -> Result<Vec<Order>, FieldError> {
        let mut orders = Vec::new();
        for offset in (0..10_000).step_by(100) {
            let page: StoreKitList<Order> = self
                .request(
                    Method::GET,
                    &format!("{ORDERS_PATH}?limit=100&offset={offset}"),
                    credentials,
                    None,
                )
                .await?;
            let done = page.has_more == Some(false) || page.items.len() < 100;
            orders.extend(page.items);
            if done {
                return Ok(orders);
            }
        }
        Err(FieldError::BadRequest(
            "注文が10,000件を超えるため一覧を表示できません。注文IDを指定してください。".into(),
        ))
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
        // Lifecycle actions may return only `{ "ok": true }`, not an Order.
        // Read the canonical order after success; never replay the mutation
        // if fetching the updated representation fails.
        let _: Value = self.request(Method::POST, &path, credentials, None).await?;
        self.get_order(credentials, order_id).await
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

    pub async fn get_menu_item(
        &self,
        credentials: FieldCredentials<'_>,
        item_id: &str,
    ) -> Result<MenuItem, FieldError> {
        let path = format!("{MENU_ITEMS_PATH}/{item_id}");
        self.request(Method::GET, &path, credentials, None).await
    }

    pub async fn get_menu_option_groups(
        &self,
        credentials: FieldCredentials<'_>,
        item_id: &str,
    ) -> Result<Vec<EditableOptionGroup>, FieldError> {
        self.request(
            Method::GET,
            &format!("{MENU_ITEMS_PATH}/{item_id}/option-groups"),
            credentials,
            None,
        )
        .await
    }

    /// 1 品の種類（味・サイズなど）を、直せる形で読む。止めたもの（ARCHIVED）も入る。
    pub async fn get_menu_variants(
        &self,
        credentials: FieldCredentials<'_>,
        item_id: &str,
    ) -> Result<Vec<EditableVariant>, FieldError> {
        let list: EditableVariantList = self
            .request(
                Method::GET,
                &format!("{MENU_ITEMS_PATH}/{item_id}/variants"),
                credentials,
                None,
            )
            .await?;
        Ok(list.items)
    }

    pub async fn create_menu_item(
        &self,
        credentials: FieldCredentials<'_>,
        input: &MenuItemInput,
        category_id: Option<&str>,
    ) -> Result<MenuItem, FieldError> {
        self.request(
            Method::POST,
            MENU_ITEMS_PATH,
            credentials,
            Some(with_category_id(create_menu_item_body(input), category_id)),
        )
        .await
    }

    pub async fn update_menu_item(
        &self,
        credentials: FieldCredentials<'_>,
        item_id: &str,
        input: &MenuItemInput,
        category_id: Option<&str>,
    ) -> Result<MenuItem, FieldError> {
        let path = format!("{MENU_ITEMS_PATH}/{item_id}");
        self.request(
            Method::PATCH,
            &path,
            credentials,
            Some(with_category_id(update_menu_item_body(input), category_id)),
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

    // ── Customers ────────────────────────────────────────────────────────

    pub async fn postal_code_addresses(
        &self,
        credentials: FieldCredentials<'_>,
        postal_code: &str,
    ) -> Result<PostalAddressList, FieldError> {
        let mut url = Url::parse("https://field.invalid").expect("static URL");
        url.query_pairs_mut().append_pair("postalCode", postal_code);
        let query = url.query().unwrap_or_default();
        self.request(
            Method::GET,
            &format!("/v1/erp/postal-code-addresses?{query}"),
            credentials,
            None,
        )
        .await
    }

    /// Field は候補を返すだけで、決して名寄せしない。同じ電話番号を共有する
    /// 世帯が別の記録として残る前提なので、どれが同じお客さまかの判断は
    /// 呼び出し側で行う（`receptions::find_customer`）。
    pub async fn list_customers(
        &self,
        credentials: FieldCredentials<'_>,
        query: CustomerQuery<'_>,
    ) -> Result<Vec<Customer>, FieldError> {
        let list: StoreKitList<Customer> = self
            .request(Method::GET, &customers_path(&query), credentials, None)
            .await?;
        Ok(list.items)
    }

    /// A page for identity matching. Missing pagination metadata is an error:
    /// treating a truncated candidate list as complete can merge two people.
    pub async fn customer_candidates_page(
        &self,
        credentials: FieldCredentials<'_>,
        query: CustomerQuery<'_>,
    ) -> Result<(Vec<CustomerProfile>, bool), FieldError> {
        let list: StoreKitList<CustomerProfile> = self
            .request(Method::GET, &customers_path(&query), credentials, None)
            .await?;
        let has_more = list.has_more.ok_or_else(|| {
            FieldError::Transport("顧客候補の続きがあるか確認できません。".into())
        })?;
        Ok((list.items, has_more))
    }

    pub async fn get_customer(
        &self,
        credentials: FieldCredentials<'_>,
        customer_id: &str,
    ) -> Result<Customer, FieldError> {
        let path = format!("{CUSTOMERS_PATH}/{customer_id}");
        self.request(Method::GET, &path, credentials, None).await
    }

    /// 受付の入力に写す住所・生年月日・性別まで含めて読む。
    pub async fn get_customer_profile(
        &self,
        credentials: FieldCredentials<'_>,
        customer_id: &str,
    ) -> Result<CustomerProfile, FieldError> {
        let path = format!("{CUSTOMERS_PATH}/{customer_id}");
        self.request(Method::GET, &path, credentials, None).await
    }

    pub async fn create_customer(
        &self,
        credentials: FieldCredentials<'_>,
        input: CustomerInput<'_>,
    ) -> Result<Customer, FieldError> {
        self.request(
            Method::POST,
            CUSTOMERS_PATH,
            credentials,
            Some(input.to_body()),
        )
        .await
    }

    /// Field の更新は POST（PATCH ではない）で、省略した項目は変更されない。
    pub async fn update_customer(
        &self,
        credentials: FieldCredentials<'_>,
        customer_id: &str,
        input: CustomerInput<'_>,
    ) -> Result<Customer, FieldError> {
        let path = format!("{CUSTOMERS_PATH}/{customer_id}");
        self.request(Method::POST, &path, credentials, Some(input.to_body()))
            .await
    }

    pub async fn membership_consent_items(
        &self,
        credentials: FieldCredentials<'_>,
    ) -> Result<Vec<MembershipConsentItem>, FieldError> {
        let response: MembershipConsentItems = self
            .request(
                Method::GET,
                "/v1/erp/membership/consent-items",
                credentials,
                None,
            )
            .await?;
        Ok(response
            .items
            .into_iter()
            .filter(|item| item.active)
            .collect())
    }

    pub async fn customer_membership(
        &self,
        credentials: FieldCredentials<'_>,
        customer_id: &str,
    ) -> Result<CustomerMembership, FieldError> {
        self.request(
            Method::GET,
            &format!("/v1/erp/membership/customers/{customer_id}"),
            credentials,
            None,
        )
        .await
    }

    pub async fn register_membership(
        &self,
        credentials: FieldCredentials<'_>,
        input: Value,
    ) -> Result<CustomerMembership, FieldError> {
        self.request(
            Method::POST,
            "/v1/erp/membership/registrations",
            credentials,
            Some(input),
        )
        .await
    }

    pub(crate) async fn record_usage_reception(
        &self,
        credentials: FieldCredentials<'_>,
        input: Value,
    ) -> Result<String, FieldError> {
        #[derive(Deserialize)]
        struct SavedReception {
            id: String,
        }
        let saved: SavedReception = self
            .request(
                Method::POST,
                USAGE_RECEPTIONS_PATH,
                credentials,
                Some(input),
            )
            .await?;
        Ok(saved.id)
    }

    /// 指定した期間に Field の台帳へ記録された利用受付。取消済みは含めない。
    ///
    /// Field の画面で直接登録した受付も返るので、このアプリの受付票と
    /// 件数が食い違う理由を店頭で確かめられる。
    pub(crate) async fn list_usage_receptions(
        &self,
        credentials: FieldCredentials<'_>,
        received_from: DateTime<Utc>,
        received_until: DateTime<Utc>,
    ) -> Result<Vec<UsageReception>, FieldError> {
        #[derive(Deserialize)]
        struct Page {
            items: Vec<UsageReception>,
            total: usize,
        }
        const PAGE: usize = 100;
        const MAX_PAGES: usize = 10;
        let stamp = |at: DateTime<Utc>| at.format("%Y-%m-%dT%H:%M:%SZ").to_string();
        let mut receptions = Vec::new();
        for page in 0..MAX_PAGES {
            let path = format!(
                "{USAGE_RECEPTIONS_PATH}?receivedFrom={}&receivedUntil={}&limit={PAGE}&offset={}",
                stamp(received_from),
                stamp(received_until),
                page * PAGE,
            );
            let list: Page = self.request(Method::GET, &path, credentials, None).await?;
            let fetched = list.items.len();
            receptions.extend(list.items);
            if fetched < PAGE || receptions.len() >= list.total {
                return Ok(receptions);
            }
        }
        Err(FieldError::Transport(
            "Field の利用受付が多すぎるため、すべてを確認できません。".into(),
        ))
    }

    /// 店舗の公開プロフィール。認証を要らないので、事前受付の URL が指す店舗が
    /// 実在するかの確認と、屋号の取得に使う（ADR-0004）。
    ///
    /// 存在しないテナントは `NotFound`。Field が公開読み取りの予算を使い切った
    /// 場合（429）は `Transport` として上流の不調に寄せる。
    pub async fn public_store_profile(&self, tenant_id: &str) -> Result<StoreProfile, FieldError> {
        self.public_get(&format!("{PUBLIC_STOREFRONT_PATH}/{tenant_id}/profile"))
            .await
    }

    /// 店舗の受付項目の設定のうち、お客さま自身が入力するときの分と、
    /// お客さまに同意してもらう確認事項。認証は要らない（Field の公開会員登録の
    /// 入力画面と同じ定義）。
    ///
    /// まだ設定を返さない Field からは空の一覧になり、従来どおりの入力画面に
    /// なる。
    pub async fn public_registration_form(
        &self,
        tenant_id: &str,
    ) -> Result<PublicRegistrationForm, FieldError> {
        self.public_get(&format!(
            "{PUBLIC_MEMBERSHIP_PATH}/{tenant_id}/registration-form"
        ))
        .await
    }

    async fn public_get<T: for<'de> Deserialize<'de>>(&self, path: &str) -> Result<T, FieldError> {
        let url = format!("{}{path}", self.base_url);
        let response = self
            .http
            .get(&url)
            .timeout(UPSTREAM_TIMEOUT)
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

    pub(crate) async fn request<T: for<'de> Deserialize<'de>>(
        &self,
        method: Method,
        path: &str,
        credentials: FieldCredentials<'_>,
        body: Option<Value>,
    ) -> Result<T, FieldError> {
        let mut request = self.authorized(method, path, credentials, UPSTREAM_TIMEOUT);
        if let Some(body) = body {
            request = request.json(&body);
        }
        Self::send(request).await
    }

    /// Reads a photographed menu board or paper menu through Field's vision
    /// OCR. The model and its API key live in Field; this app only forwards
    /// the staff member's own bearer, so the read is billed and authorised
    /// as theirs (`order:CreateProduct`).
    pub async fn extract_menu_items(
        &self,
        credentials: FieldCredentials<'_>,
        photo: Vec<u8>,
        content_type: &str,
    ) -> Result<Vec<ExtractedMenuItem>, FieldError> {
        let extension = match content_type {
            "image/png" => "png",
            "image/webp" => "webp",
            "image/heic" => "heic",
            _ => "jpg",
        };
        let file = reqwest::multipart::Part::bytes(photo)
            .file_name(format!("menu.{extension}"))
            .mime_str(content_type)
            .map_err(|error| FieldError::BadRequest(format!("unsupported image: {error}")))?;
        let form = reqwest::multipart::Form::new()
            .part("file", file)
            .text("schema", menu_ocr_schema().to_string());
        let request = self
            .authorized(Method::POST, MENU_OCR_PATH, credentials, OCR_TIMEOUT)
            .multipart(form);
        let draft: OcrDraft = Self::send(request).await?;
        Ok(menu_items_from_draft(draft))
    }

    pub async fn extract_credential_dates(
        &self,
        credentials: FieldCredentials<'_>,
        photo: Vec<u8>,
        content_type: &str,
        include_details: bool,
    ) -> Result<crate::credential_photo::CredentialDates, FieldError> {
        let file = reqwest::multipart::Part::bytes(photo)
            .file_name("certificate.jpg")
            .mime_str(content_type)
            .map_err(|error| FieldError::BadRequest(error.to_string()))?;
        let form = reqwest::multipart::Form::new().part("file", file).text(
            "schema",
            json!(crate::credential_photo::ocr_schema(include_details)).to_string(),
        );
        let request = self
            .authorized(
                Method::POST,
                "/v1/field/ocr/membership_registration/draft",
                credentials,
                OCR_TIMEOUT,
            )
            .multipart(form);
        let draft: OcrDraft = Self::send(request).await?;
        Ok(crate::credential_photo::from_fields(&draft.fields))
    }

    fn authorized(
        &self,
        method: Method,
        path: &str,
        credentials: FieldCredentials<'_>,
        timeout: Duration,
    ) -> reqwest::RequestBuilder {
        let url = format!("{}{path}", self.base_url);
        let mut request = self
            .http
            .request(method, &url)
            .timeout(timeout)
            .header(AUTHORIZATION, credentials.authorization)
            .header("x-operator-id", credentials.operator_id)
            .header(
                "X-Tachyon-Custom-Field-Types",
                "text,email,tel,number,date,select,boolean",
            );
        if let Some(platform_id) = credentials.platform_id {
            request = request.header("x-platform-id", platform_id);
        }
        request
    }

    async fn send<T: for<'de> Deserialize<'de>>(
        request: reqwest::RequestBuilder,
    ) -> Result<T, FieldError> {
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

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PostalAddress {
    pub postal_code: String,
    pub state: String,
    pub city: String,
    pub address1: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct PostalAddressList {
    pub items: Vec<PostalAddress>,
}

/// `GET /v1/public/membership/{tenant_id}/registration-form` の受付項目1つ。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicReceptionField {
    pub field_key: String,
    pub enabled: bool,
    pub label: String,
    /// お客さま自身が入力するとき、空欄を受け付けない。スタッフ入力の
    /// 「必須」とは別の設定で、まだ返さない Field では `false`。
    #[serde(default)]
    pub required_for_self_entry: bool,
}

/// `GET /v1/public/membership/{tenant_id}/registration-form` の同意項目1つ。
/// 公開の入力画面には、店が有効にしている項目だけが届く。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicConsentItem {
    pub consent_key: String,
    pub label: String,
    pub body: Option<String>,
    pub required: bool,
    pub terms_version: String,
}

/// 公開の会員登録フォームのうち、事前受付が使う設定。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicRegistrationForm {
    #[serde(default)]
    pub reception_fields: Vec<PublicReceptionField>,
    #[serde(default)]
    pub consent_items: Vec<PublicConsentItem>,
}

/// `GET /v1/public/storefront/{tenant_id}/profile` のうち、このアプリが読む項目。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreProfile {
    pub display_name: String,
    /// 店舗が1つだけのテナントで、その店舗の名前。公開名を決めていない店でも
    /// お客さまに店名を見せるため。まだ返さない Field では `None`。
    #[serde(default)]
    pub store_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipConsentItem {
    pub consent_key: String,
    pub label: String,
    pub body: Option<String>,
    pub required: bool,
    pub terms_version: String,
    pub active: bool,
}

#[derive(Debug, Deserialize)]
struct MembershipConsentItems {
    items: Vec<MembershipConsentItem>,
}

#[derive(Debug, Deserialize)]
pub struct CustomerMembership {
    pub customer: Customer,
    pub subjects: Vec<MembershipSubject>,
    #[serde(default)]
    pub credentials: Vec<crate::reception_membership::MembershipCredential>,
    #[serde(default, rename = "activePlan")]
    pub active_plan: Option<MembershipPlan>,
    #[serde(default, rename = "registrationRequestKey")]
    pub registration_request_key: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipPlan {
    pub id: String,
    pub name: String,
    pub fee_jpy: Option<i64>,
    pub active: bool,
}

impl FieldClient {
    pub async fn membership_plans(
        &self,
        credentials: FieldCredentials<'_>,
    ) -> Result<Vec<MembershipPlan>, FieldError> {
        let list: StoreKitList<MembershipPlan> = self
            .request(Method::GET, "/v1/erp/membership/plans", credentials, None)
            .await?;
        Ok(list.items.into_iter().filter(|plan| plan.active).collect())
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipSubject {
    pub id: String,
    pub subject_type: String,
    pub name: String,
    pub archived: bool,
}

/// TACHYON Field の顧客台帳の1件。
///
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Customer {
    pub id: String,
    pub name: String,
    /// 未登録のとき Field は空文字を返す。
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub name_kana: Option<String>,
    #[serde(default)]
    pub phone: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CustomerProfile {
    #[serde(flatten)]
    pub customer: Customer,
    pub address: Option<crate::receptions::OwnerAddress>,
    pub birth_date: Option<String>,
    pub sex: Option<String>,
}

impl Customer {
    /// 未登録を空文字で表す Field の表現を、`Option` に戻す。
    pub fn email(&self) -> Option<&str> {
        Some(self.email.trim()).filter(|email| !email.is_empty())
    }
}

/// `name` と `phone` は部分一致、`email` は完全一致で照合される。
#[derive(Debug, Clone, Default)]
pub struct CustomerQuery<'a> {
    pub name: Option<&'a str>,
    pub phone: Option<&'a str>,
    pub email: Option<&'a str>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[derive(Debug, Clone, Default)]
pub struct CustomerInput<'a> {
    pub name: &'a str,
    pub name_kana: Option<&'a str>,
    pub phone: Option<&'a str>,
    pub email: Option<&'a str>,
    pub address: Option<&'a crate::receptions::OwnerAddress>,
}

impl CustomerInput<'_> {
    /// 値のある項目だけを送る。`null` を明示すると Field 側で消えるのか
    /// 無視されるのか契約に書かれていないため、登録済みの値を消しうる形は
    /// そもそも送らない。
    fn to_body(&self) -> Value {
        let mut body = serde_json::Map::new();
        body.insert("name".to_owned(), json!(self.name));
        for (key, value) in [
            ("name_kana", self.name_kana),
            ("phone", self.phone),
            ("email", self.email),
        ] {
            if let Some(value) = value {
                body.insert(key.to_owned(), json!(value));
            }
        }
        if let Some(address) = self.address {
            body.insert(
                "address".to_owned(),
                json!({
                    "country": address.country,
                    "postal_code": address.postal_code,
                    "state": address.state,
                    "city": address.city,
                    "address1": address.address1,
                    "address2": address.address2,
                }),
            );
        }
        Value::Object(body)
    }
}

fn orders_path(limit: u32, updated_after: Option<&str>) -> String {
    let mut url = Url::parse("http://field.invalid").expect("the literal base URL parses");
    url.set_path(ORDERS_PATH);
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("limit", &limit.to_string());
        pairs.append_pair("offset", "0");
        if let Some(updated_after) = updated_after {
            pairs.append_pair("updated_after", updated_after);
        }
    }
    format!("{ORDERS_PATH}?{}", url.query().unwrap_or_default())
}

fn customers_path(query: &CustomerQuery<'_>) -> String {
    let limit = query.limit.unwrap_or(DEFAULT_CUSTOMER_LIMIT);
    let mut url = Url::parse("http://field.invalid").expect("the literal base URL parses");
    url.set_path(CUSTOMERS_PATH);
    {
        let mut pairs = url.query_pairs_mut();
        if let Some(name) = query.name {
            pairs.append_pair("name", name);
        }
        if let Some(phone) = query.phone {
            pairs.append_pair("phone", phone);
        }
        if let Some(email) = query.email {
            pairs.append_pair("email", email);
        }
        pairs.append_pair("limit", &limit.to_string());
        if let Some(offset) = query.offset {
            pairs.append_pair("offset", &offset.to_string());
        }
    }

    match url.query() {
        Some(query) => format!("{CUSTOMERS_PATH}?{query}"),
        None => CUSTOMERS_PATH.to_owned(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrderTransition {
    Confirm,
    Prepare,
    Ready,
    Pickup,
    Cancel,
    Refund,
}

impl OrderTransition {
    fn as_path_segment(self) -> &'static str {
        match self {
            Self::Confirm => "confirm",
            Self::Prepare => "prepare",
            Self::Ready => "ready",
            Self::Pickup => "pickup",
            Self::Cancel => "cancel",
            Self::Refund => "refund",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "confirm" => Some(Self::Confirm),
            "prepare" => Some(Self::Prepare),
            "ready" => Some(Self::Ready),
            "pickup" => Some(Self::Pickup),
            "cancel" => Some(Self::Cancel),
            "refund" => Some(Self::Refund),
            _ => None,
        }
    }
}

pub struct CheckoutInput<'a> {
    pub counter_discount: Option<&'a crate::orders::CounterDiscountSelection>,
    pub cart_id: &'a str,
    pub customer_name: Option<&'a str>,
    pub customer_id: Option<&'a str>,
    pub fulfillment_method: &'a str,
    pub order_entry_mode: Option<&'a str>,
    /// Legacy route marker for old clients; new staff orders use order_entry_mode.
    pub sales_channel_detail: Option<&'a str>,
    /// Seat a dine-in order is served to (tachyonfield#1138). A column of its
    /// own on Field's side; this app used to fold it into the detail above.
    pub table_number: Option<&'a str>,
    /// 飲食割引券の Field クーポン。スタッフ経路でだけ送る。
    pub coupon_code: Option<&'a str>,
    /// 注文が属する店舗（`sto_…`）。スタッフが選んだ店舗を送る。
    pub store_id: Option<&'a str>,
    /// 客層（性別×年齢層ごとの人数）。空なら送らない。
    pub guest_counts: &'a [crate::orders::GuestCount],
}

/// One cart line as the guest chose it: ids and a note, never a price.
/// Field resolves every amount from the catalogue (tachyonfield#1137).
#[derive(Debug, Clone, Default)]
pub struct CartLineInput<'a> {
    pub product_id: &'a str,
    pub quantity: u32,
    pub variant_id: Option<&'a str>,
    pub option_ids: Option<&'a [String]>,
    pub note: Option<&'a str>,
    /// スタッフの注文。お客さまのメニューに公開していない商品も入れられる。
    pub counter: bool,
}

impl CartLineInput<'_> {
    /// The selection fields are sent only when chosen. Field treats an absent
    /// field and an explicit `null` alike here, but leaving them out keeps the
    /// body identical to what this app sent before choices existed.
    fn to_body(&self) -> Value {
        let mut body = serde_json::Map::new();
        body.insert("product_id".to_owned(), json!(self.product_id));
        body.insert("quantity".to_owned(), json!(self.quantity));
        if let Some(variant_id) = self.variant_id {
            body.insert("variant_id".to_owned(), json!(variant_id));
        }
        if let Some(option_ids) = self.option_ids.filter(|ids| !ids.is_empty()) {
            body.insert("option_ids".to_owned(), json!(option_ids));
        }
        if let Some(note) = self.note {
            body.insert("note".to_owned(), json!(note));
        }
        if self.counter {
            body.insert("counter".to_owned(), json!(true));
        }
        Value::Object(body)
    }
}

/// Field の台帳にある利用受付1件。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReception {
    pub id: String,
    #[serde(default)]
    pub customer_id: Option<String>,
    #[serde(default)]
    pub customer_name: Option<String>,
    pub received_at: DateTime<Utc>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub subjects: Vec<UsageSubject>,
}

/// 利用受付の対象（このアプリでは愛犬）。
#[derive(Debug, Clone, Deserialize)]
pub struct UsageSubject {
    pub name: String,
}

#[derive(Debug, Deserialize)]
struct StoreKitList<T> {
    items: Vec<T>,
    #[serde(default)]
    has_more: Option<bool>,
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
    #[serde(default)]
    pub image_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StorefrontOrderability {
    pub id: String,
    #[serde(default = "always_orderable")]
    pub orderable: bool,
}

fn always_orderable() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
pub struct StorefrontCategory {
    pub id: String,
    pub name: String,
    pub sort_order: i32,
    /// 名前を変えても変わらない鍵。`PUT /v1/order/product-categories/{slug}` で使う。
    #[serde(default)]
    pub slug: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Cart {
    pub id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Order {
    pub id: String,
    #[serde(default)]
    pub order_number: Option<String>,
    pub status: String,
    pub payment_status: String,
    #[serde(default)]
    pub fulfillment_method: Option<String>,
    pub customer_name: Option<String>,
    #[serde(default)]
    pub customer_id: Option<String>,
    /// How the order was entered: `qr`, `kiosk`, or `staff`. Public routes
    /// derive it from the entry point; authenticated staff may supply `staff`.
    ///
    /// Absent on orders placed before Field carried the column, and on a Field
    /// deployment that predates it — hence `default` rather than a hard
    /// requirement. `sales_channel_detail` is the fallback for those.
    #[serde(default)]
    pub order_entry_mode: Option<String>,
    /// Seat a dine-in order is served to (#1138). A column of its own now;
    /// this app used to read it back out of `sales_channel_detail`.
    #[serde(default)]
    pub table_number: Option<String>,
    pub sales_channel_detail: Option<String>,
    /// 注文が属する店舗（`sto_…`）。卓QRの注文と、店舗を選んだスタッフの注文に入る。
    /// 古い Field 応答にはない。
    #[serde(default)]
    pub store_id: Option<String>,
    pub total_nanodollar: i64,
    /// クーポン・登録割引などの値引き額。古い Field 応答にはない。
    #[serde(default)]
    pub discount_nanodollar: i64,
    #[serde(default)]
    pub counter_discount_name: Option<String>,
    pub created_at: String,
    /// 店頭で会計した払い方。Field の注文一覧だけが返す。古い Field には無い。
    #[serde(default)]
    pub counter_payment_method: Option<String>,
    /// Last change, which is also the cursor a delta poll hands back.
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub items: Vec<OrderItem>,
}

/// 注文を `start` 以降に受けたか。時刻が読めない注文は受けたものとして扱う。
pub(crate) fn placed_since(order: &Order, start: DateTime<Utc>) -> bool {
    DateTime::parse_from_rfc3339(&order.created_at).map_or(true, |placed| placed >= start)
}

#[derive(Debug, Clone, Deserialize)]
pub struct OrderItem {
    /// 注文の品目の ID（`oi_…`）。品目ごとの「出した」に使う。
    #[serde(default)]
    pub id: String,
    pub product_id: String,
    pub product_name: String,
    pub quantity: u32,
    pub subtotal_nanodollar: i64,
    /// The size or kind chosen, by name; the kitchen reads names, not ids.
    #[serde(default)]
    pub variant_name: Option<String>,
    #[serde(default)]
    pub options: Vec<OrderItemOption>,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OrderItemOption {
    pub name: String,
}

/// `GET /v1/storekit/products/{id}/selections`, in Field's shape.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ProductSelections {
    #[serde(default)]
    pub variants: Vec<SelectionVariant>,
    #[serde(default)]
    pub option_groups: Vec<SelectionGroup>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SelectionVariant {
    pub id: String,
    pub name: String,
    pub price_delta_nanodollar: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SelectionGroup {
    pub id: String,
    pub name: String,
    /// `single` or `multiple`.
    pub selection_type: String,
    pub required: bool,
    pub min_select: u32,
    pub max_select: u32,
    #[serde(default)]
    pub sort_order: i32,
    #[serde(default)]
    pub options: Vec<SelectionOption>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SelectionOption {
    pub id: String,
    pub name: String,
    pub price_delta_nanodollar: i64,
    #[serde(default)]
    pub sort_order: i32,
}

#[derive(Debug, Deserialize)]
struct PreparedCounterProduct {
    storefront_product_id: String,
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
    /// The storefront product (`pd_…`) this row is published as, set by Field
    /// the first time the row is saved as `PUBLIC` (tachyonfield#1143). It is
    /// the id carts take, and the only link between the two stores.
    #[serde(default)]
    pub storefront_product_id: Option<String>,
    #[serde(default)]
    pub image_urls: Vec<String>,
    /// 販売開始日時 (RFC 3339)。期間限定メニュー。`None` は開始の制限なし。
    /// 古い Field はこの項目を返さないので `default`。
    #[serde(default)]
    pub sale_starts_at: Option<String>,
    /// 販売終了日時 (RFC 3339、この時刻を含まない)。`None` は終了の制限なし。
    #[serde(default)]
    pub sale_ends_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditableOptionGroup {
    pub id: String,
    pub name: String,
    pub selection_type: String,
    pub min_select: u32,
    pub max_select: u32,
    pub status: String,
    pub options: Vec<EditableOption>,
    /// このまとまりが従う選択肢セット（`opp_…`）。そのメニューだけの選択肢なら `None`。
    /// 中身はセットの画面で直す。
    #[serde(default)]
    pub preset_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditableOption {
    pub id: String,
    pub name: String,
    pub price_delta: i64,
    pub currency: Option<String>,
    pub status: String,
}

#[derive(Debug, Deserialize)]
struct EditableVariantList {
    items: Vec<EditableVariant>,
}

/// `GET /v1/order/products/{id}/variants` の 1 行。`unitAmount` はこの種類の
/// 値段（円、差額ではない）。`None` は商品の価格のまま。
#[derive(Debug, Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditableVariant {
    pub id: String,
    pub code: String,
    pub name: String,
    pub status: String,
    #[serde(default)]
    pub unit_amount: Option<i64>,
    #[serde(default)]
    pub currency: Option<String>,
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
    /// `None` leaves choices untouched; an empty list removes them.
    /// Existing ERP IDs identify rows to preserve during replacement.
    #[serde(default)]
    pub option_groups: Option<Vec<OptionGroupInput>>,
    /// 種類（ブルーベリー・キウイなど）。`None` は触れない。Field は送った行だけを
    /// 足す・直すので、消すときは `status: ARCHIVED` で送る。
    #[serde(default)]
    pub variants: Option<Vec<VariantInput>>,
    /// 販売開始日時 (RFC 3339)。省略は据え置き、`null` は制限を外す。
    #[serde(default, deserialize_with = "explicit_null")]
    pub sale_starts_at: Option<Option<String>>,
    /// 販売終了日時 (RFC 3339、含まない)。省略は据え置き、`null` は制限を外す。
    #[serde(default, deserialize_with = "explicit_null")]
    pub sale_ends_at: Option<Option<String>>,
}

/// 省略 (`None`) と明示の `null` (`Some(None)`) を分ける。販売期間を外す保存と、
/// 期間に触れない保存（公開スイッチだけ等）を区別するため。
fn explicit_null<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

/// 画面が販売期間に触れたときだけ Field へ送る。Field も同じく
/// 「省略は据え置き、`null` は外す」で受ける。
fn attach_sale_period(body: &mut Value, input: &MenuItemInput) {
    if let Some(starts_at) = &input.sale_starts_at {
        body["saleStartsAt"] = json!(starts_at);
    }
    if let Some(ends_at) = &input.sale_ends_at {
        body["saleEndsAt"] = json!(ends_at);
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VariantInput {
    /// 登録済みの行の id。これから足すものは省略し、ここで採番する。
    pub id: Option<String>,
    /// 登録済みの行の code。テナント内で重ならない値が要るので、新しい行はここで作る。
    pub code: Option<String>,
    pub name: String,
    /// この種類の値段（円）。省略は商品の価格のまま。
    pub price: Option<i64>,
    /// `ACTIVE`（既定）か `ARCHIVED`（止める）。
    pub status: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionGroupInput {
    pub id: Option<String>,
    /// 選択肢セット（`opp_…`）を当てる。名前と選択肢はセットの中身が使われる。
    #[serde(default)]
    pub preset_id: Option<String>,
    pub min_select: Option<u32>,
    pub max_select: Option<u32>,
    pub status: Option<String>,
    pub name: String,
    /// `single` (default) or `multiple`.
    #[serde(default)]
    pub selection_type: Option<String>,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub options: Vec<OptionInput>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionInput {
    pub id: Option<String>,
    pub currency: Option<String>,
    pub status: Option<String>,
    pub name: String,
    /// Whole yen added to the unit price; negative is allowed.
    #[serde(default)]
    pub price_delta: i64,
}

// Field が店頭へ出せる商品の形。`publicationStatus: PUBLIC` を受け付ける
// 組み合わせは決まっていて、外れると `… must be one of … to publish this
// product` で断られる。カフェの一品は、その場で買い切る `PRODUCT` である。
//
// もともと `STOCK` と `ONE_TIME`——在庫と課金の言葉としては自然だが、どちらも
// publishable の一覧に無い値——を送っていたので、公開にしたメニューは1件も
// 登録できなかった。
/// `PLAN` / `PRODUCT` / `OPTION` / `SOFTWARE` / `API_SERVICE` のどれか。
const MENU_ITEM_KIND: &str = "PRODUCT";
/// `MONTHLY` / `YEARLY` / `WEEKLY` / `DAILY` / `ONCE` / `USAGE_BASED` のどれか。
const MENU_ITEM_BILLING_CYCLE: &str = "ONCE";

/// 分類の slug は英小文字・数字・ハイフンだけなので、日本語のカテゴリ名から
/// 決まった形で作る。同じ名前は同じ slug になり、作り直しても増えない。
pub(crate) fn menu_category_slug(name: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(name.trim().as_bytes());
    let hex: String = digest[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("cafe-menu-{hex}")
}

fn with_category_id(mut body: Value, category_id: Option<&str>) -> Value {
    if let Some(category_id) = category_id {
        body["categoryId"] = Value::String(category_id.to_owned());
    }
    body
}

fn create_menu_item_body(input: &MenuItemInput) -> Value {
    let mut body = json!({
        "name": input.name,
        "description": input.description,
        "status": "ACTIVE",
        "kind": MENU_ITEM_KIND,
        "billingCycle": MENU_ITEM_BILLING_CYCLE,
        "listPrice": input.price,
        "category": input.category,
        "publicationStatus": publication_status(input.published),
    });
    attach_option_groups(&mut body, input);
    attach_variants(&mut body, input, false);
    attach_sale_period(&mut body, input);
    body
}

fn update_menu_item_body(input: &MenuItemInput) -> Value {
    let mut body = json!({
        "name": input.name,
        "description": input.description,
        "listPrice": input.price,
        "category": input.category,
        "publicationStatus": publication_status(input.published),
    });
    // 直せない行を残さないための一手。非公開でなら publishable でない値のまま
    // でも作れてしまうので、この修正より前に登録された行は「公開する」を押して
    // も同じ理由で断られ、画面からは直しようがない。公開するときだけ添えて、
    // その場で publishable な形にする——非公開に戻すだけの保存では触らない
    // （同じテナントの `/v1/order/products` に他のアプリが持つ行を、この画面が
    // 勝手に作り変えないため）。
    if input.published {
        body["kind"] = Value::String(MENU_ITEM_KIND.to_owned());
        body["billingCycle"] = Value::String(MENU_ITEM_BILLING_CYCLE.to_owned());
    }
    attach_option_groups(&mut body, input);
    attach_variants(&mut body, input, true);
    attach_sale_period(&mut body, input);
    body
}

/// Field's `variations`. 作るとき Field は id を受け取らず自分で採番し、直すときは
/// id で行を指す（無い id は足す）。code はテナント内で一意でないと保存ごと断られ、
/// 省略すると `VAR-1` のような他の商品と重なる値になるので、新しい行はここで作る。
fn attach_variants(body: &mut Value, input: &MenuItemInput, updating: bool) {
    let Some(variants) = &input.variants else {
        return;
    };
    let rows: Vec<Value> = variants
        .iter()
        .map(|variant| {
            let fresh = uuid::Uuid::new_v4().simple().to_string();
            let mut row = json!({
                "code": variant.code.clone().unwrap_or_else(|| format!("VAR-{fresh}")),
                "name": variant.name.trim(),
                "currency": "JPY",
                "unitAmount": variant.price.unwrap_or(input.price),
                "status": variant.status.as_deref().unwrap_or("ACTIVE"),
            });
            if updating {
                row["id"] = json!(variant.id.clone().unwrap_or_else(|| format!("var_{fresh}")));
            }
            row
        })
        .collect();
    body["variations"] = Value::Array(rows);
}

/// Field's `optionGroups`: omitted means "not talking about choices", so the
/// key is only written when the screen sent one.
fn attach_option_groups(body: &mut Value, input: &MenuItemInput) {
    let Some(groups) = &input.option_groups else {
        return;
    };
    let groups: Vec<Value> = groups
        .iter()
        .enumerate()
        .map(|(index, group)| {
            let multiple = group.selection_type.as_deref() == Some("multiple");
            let option_count = group.options.len() as u32;
            json!({
                "id": group.id,
                "presetId": group.preset_id,
                "status": group.status,
                "name": group.name,
                "selectionType": if multiple { "multiple" } else { "single" },
                "minSelect": group.min_select.unwrap_or(u32::from(group.required)),
                "maxSelect": group.max_select.unwrap_or(if multiple { option_count.max(1) } else { 1 }),
                "sortOrder": index as i32,
                "options": group
                    .options
                    .iter()
                    .enumerate()
                    .map(|(index, option)| {
                        json!({
                            "id": option.id,
                            "currency": option.currency,
                            "status": option.status,
                            "name": option.name,
                            "priceDelta": option.price_delta,
                            "sortOrder": index as i32,
                        })
                    })
                    .collect::<Vec<_>>(),
            })
        })
        .collect();
    body["optionGroups"] = Value::Array(groups);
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
            option_groups: None,
            variants: None,
            sale_starts_at: None,
            sale_ends_at: None,
        });

        assert_eq!(body["status"], "ACTIVE");
        assert_eq!(body["publicationStatus"], "PUBLIC");
        assert_eq!(body["listPrice"], 480);
        // `STOCK` も `ONE_TIME` も publishable の一覧に無い。公開したメニューが
        // 1件も登録できなかった理由がこれである。
        assert_eq!(body["kind"], "PRODUCT");
        assert_eq!(body["billingCycle"], "ONCE");
    }

    /// 販売期間は、画面が触れたときだけ送る。`null` は Field で制限を外す。
    #[test]
    fn the_sale_period_is_sent_only_when_the_screen_mentions_it() {
        let untouched = update_menu_item_body(&plain_input(None));
        assert!(untouched.get("saleStartsAt").is_none());
        assert!(untouched.get("saleEndsAt").is_none());

        let input: MenuItemInput = serde_json::from_value(json!({
            "name": "季節のラテ", "price": 620, "published": true,
            "saleStartsAt": "2026-12-01T00:00:00+09:00", "saleEndsAt": null
        }))
        .unwrap();
        let body = update_menu_item_body(&input);
        assert_eq!(body["saleStartsAt"], "2026-12-01T00:00:00+09:00");
        assert!(body["saleEndsAt"].is_null());
        assert!(
            body.get("saleEndsAt").is_some(),
            "an explicit null clears the end"
        );
        let created = create_menu_item_body(&input);
        assert_eq!(created["saleStartsAt"], "2026-12-01T00:00:00+09:00");
    }

    fn plain_input(option_groups: Option<Vec<OptionGroupInput>>) -> MenuItemInput {
        MenuItemInput {
            name: "カフェラテ".to_owned(),
            description: None,
            price: 560,
            category: None,
            published: true,
            option_groups,
            variants: None,
            sale_starts_at: None,
            sale_ends_at: None,
        }
    }

    /// A preset group goes to Field as a pointer to the preset; Field fills in
    /// its name and choices, so the screen cannot drift from the preset.
    #[test]
    fn a_preset_group_is_sent_as_its_preset() {
        let body = update_menu_item_body(&plain_input(Some(vec![OptionGroupInput {
            id: Some("opg_size".to_owned()),
            preset_id: Some("opp_coffee".to_owned()),
            name: "サイズ".to_owned(),
            ..Default::default()
        }])));
        assert_eq!(body["optionGroups"][0]["presetId"], "opp_coffee");
        assert_eq!(body["optionGroups"][0]["id"], "opg_size");
        let own = update_menu_item_body(&plain_input(Some(vec![OptionGroupInput {
            name: "ミルク".to_owned(),
            options: vec![OptionInput {
                name: "牛乳".to_owned(),
                ..Default::default()
            }],
            ..Default::default()
        }])));
        assert!(own["optionGroups"][0]["presetId"].is_null());
    }

    /// Choices ride along only when the screen sent them, so a save that
    /// never mentioned toppings cannot wipe the ones Field has.
    #[test]
    fn choices_are_only_sent_when_the_screen_talks_about_them() {
        assert!(update_menu_item_body(&plain_input(None))
            .get("optionGroups")
            .is_none());

        let body = update_menu_item_body(&plain_input(Some(vec![OptionGroupInput {
            name: "ミルク".to_owned(),
            selection_type: Some("single".to_owned()),
            required: true,
            options: vec![
                OptionInput {
                    name: "牛乳".to_owned(),
                    price_delta: 0,
                    ..Default::default()
                },
                OptionInput {
                    name: "オーツミルク".to_owned(),
                    price_delta: 80,
                    ..Default::default()
                },
            ],
            ..Default::default()
        }])));
        let group = &body["optionGroups"][0];
        assert_eq!(group["name"], "ミルク");
        assert_eq!(group["selectionType"], "single");
        // Required single choice: exactly one.
        assert_eq!(group["minSelect"], 1);
        assert_eq!(group["maxSelect"], 1);
        assert_eq!(group["options"][1]["name"], "オーツミルク");
        assert_eq!(group["options"][1]["priceDelta"], 80);

        let cleared = update_menu_item_body(&plain_input(Some(Vec::new())));
        assert_eq!(cleared["optionGroups"], json!([]));
    }

    #[test]
    fn edited_choices_keep_erp_ids_and_unedited_metadata() {
        let input: MenuItemInput = serde_json::from_value(json!({
            "name": "Latte", "price": 500, "published": true,
            "optionGroups": [{"id": "opg_existing", "name": "Milk", "selectionType": "multiple",
                "required": true, "minSelect": 1, "maxSelect": 3, "status": "ACTIVE",
                "options": [{"id": "opo_existing", "name": "Oat", "priceDelta": 80,
                    "currency": "JPY", "status": "ACTIVE"}]}]
        }))
        .unwrap();
        let body = update_menu_item_body(&input);
        let group = &body["optionGroups"][0];
        assert_eq!(group["id"], "opg_existing");
        assert_eq!(group["minSelect"], 1);
        assert_eq!(group["maxSelect"], 3);
        assert_eq!(group["options"][0]["id"], "opo_existing");
        assert_eq!(group["options"][0]["currency"], "JPY");
        assert_eq!(group["options"][0]["status"], "ACTIVE");
    }

    #[test]
    fn variants_get_their_own_code_and_keep_saved_ids() {
        let input: MenuItemInput = serde_json::from_value(json!({
            "name": "フルーツスムージー", "price": 650, "published": true,
            "variants": [
                {"id": "var_saved", "code": "VAR-saved", "name": "ブルーベリー", "price": 650},
                {"name": " キウイ ", "price": 700},
                {"id": "var_old", "code": "VAR-old", "name": "バナナ", "status": "ARCHIVED"},
            ]
        }))
        .unwrap();

        let update = update_menu_item_body(&input);
        let rows = update["variations"].as_array().unwrap();
        assert_eq!(rows[0]["id"], "var_saved");
        assert_eq!(rows[0]["code"], "VAR-saved");
        assert_eq!(rows[0]["unitAmount"], 650);
        assert_eq!(rows[0]["currency"], "JPY");
        assert_eq!(rows[0]["status"], "ACTIVE");
        assert_eq!(rows[1]["name"], "キウイ");
        assert_eq!(rows[1]["unitAmount"], 700);
        let new_id = rows[1]["id"].as_str().unwrap();
        let new_code = rows[1]["code"].as_str().unwrap();
        assert!(new_id.starts_with("var_") && new_id.len() <= 64);
        // 他の商品と重ならないよう、`VAR-2` のような番号にしない。
        assert!(new_code.starts_with("VAR-") && new_code.len() > 20);
        // 価格を省いた行は商品の価格のまま。止める行はそのまま送る。
        assert_eq!(rows[2]["unitAmount"], 650);
        assert_eq!(rows[2]["status"], "ARCHIVED");

        // 作るときは Field が id を採番する。
        let create = create_menu_item_body(&input);
        assert!(create["variations"][1].get("id").is_none());
        assert!(create["variations"][1]["code"]
            .as_str()
            .unwrap()
            .starts_with("VAR-"));

        // 送らなければ Field の種類はそのまま。
        assert!(update_menu_item_body(&plain_input(None))
            .get("variations")
            .is_none());
    }

    #[test]
    fn a_multiple_choice_group_lets_every_option_be_picked() {
        let body = create_menu_item_body(&plain_input(Some(vec![OptionGroupInput {
            name: "トッピング".to_owned(),
            selection_type: Some("multiple".to_owned()),
            required: false,
            options: vec![
                OptionInput {
                    name: "ホイップ".to_owned(),
                    price_delta: 50,
                    ..Default::default()
                },
                OptionInput {
                    name: "ショット追加".to_owned(),
                    price_delta: 100,
                    ..Default::default()
                },
                OptionInput {
                    name: "シロップ".to_owned(),
                    price_delta: 30,
                    ..Default::default()
                },
            ],
            ..Default::default()
        }])));
        let group = &body["optionGroups"][0];
        assert_eq!(group["minSelect"], 0);
        assert_eq!(group["maxSelect"], 3);
    }

    #[test]
    fn a_cart_line_sends_only_the_choices_that_were_made() {
        let plain = CartLineInput {
            product_id: "pd_latte",
            quantity: 2,
            ..CartLineInput::default()
        }
        .to_body();
        assert_eq!(plain, json!({ "product_id": "pd_latte", "quantity": 2 }));

        let option_ids = vec!["opt_oat".to_owned()];
        let chosen = CartLineInput {
            product_id: "pd_latte",
            quantity: 1,
            variant_id: Some("var_l"),
            option_ids: Some(&option_ids),
            note: Some("氷少なめ"),
            counter: true,
        }
        .to_body();
        assert_eq!(chosen["counter"], true);
        assert_eq!(chosen["variant_id"], "var_l");
        assert_eq!(chosen["option_ids"], json!(["opt_oat"]));
        assert_eq!(chosen["note"], "氷少なめ");
    }

    #[test]
    fn a_delta_poll_asks_field_for_changes_since_the_cursor() {
        assert_eq!(
            orders_path(50, None),
            "/v1/storekit/orders?limit=50&offset=0"
        );
        assert_eq!(
            orders_path(50, Some("2026-09-04T01:02:03+00:00")),
            "/v1/storekit/orders?limit=50&offset=0&updated_after=2026-09-04T01%3A02%3A03%2B00%3A00"
        );
    }

    #[test]
    fn unpublishing_is_how_an_item_leaves_the_menu() {
        let body = update_menu_item_body(&MenuItemInput {
            name: "季節のタルト".to_owned(),
            description: None,
            price: 620,
            category: None,
            published: false,
            option_groups: None,
            variants: None,
            sale_starts_at: None,
            sale_ends_at: None,
        });

        assert_eq!(body["publicationStatus"], "PRIVATE");
        // An update must not resurrect an archived item by re-sending status.
        assert!(body.get("status").is_none());
        // 非公開にするだけなら、商品の形は Field の判断に任せる。
        assert!(body.get("kind").is_none());
        assert!(body.get("billingCycle").is_none());
    }

    /// この修正より前に publishable でない値で登録された行を、画面から公開
    /// できるようにする。添えないと Field は同じ理由で断り、直す手立てが無くなる。
    #[test]
    fn publishing_an_older_row_repairs_its_shape() {
        let body = update_menu_item_body(&MenuItemInput {
            name: "季節のタルト".to_owned(),
            description: None,
            price: 620,
            category: None,
            published: true,
            option_groups: None,
            variants: None,
            sale_starts_at: None,
            sale_ends_at: None,
        });

        assert_eq!(body["publicationStatus"], "PUBLIC");
        assert_eq!(body["kind"], "PRODUCT");
        assert_eq!(body["billingCycle"], "ONCE");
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

#[cfg(test)]
mod address_tests {
    use super::*;

    #[test]
    fn serializes_address_in_field_format_and_omits_absent_address() {
        let address = crate::receptions::OwnerAddress {
            country: "JP".into(),
            postal_code: "1000001".into(),
            state: "東京都".into(),
            city: "千代田区".into(),
            address1: "千代田1-1".into(),
            address2: None,
        };
        let body = CustomerInput {
            name: "テスト",
            address: Some(&address),
            ..Default::default()
        }
        .to_body();
        assert_eq!(body["address"]["country"], "JP");
        assert_eq!(body["address"]["postal_code"], "1000001");
        assert_eq!(body["address"]["address1"], "千代田1-1");
        assert!(body["address"].get("postalCode").is_none());
        assert!(CustomerInput::default().to_body().get("address").is_none());
    }
}

/// The columns Field's OCR is asked to read: one row per menu line.
fn menu_ocr_schema() -> Value {
    json!([{
        "key": "items",
        "label": "メニュー",
        "fieldType": "items",
        "itemFields": [
            { "key": "name", "label": "メニュー名", "fieldType": "text" },
            { "key": "price", "label": "価格（円）", "fieldType": "number" },
            { "key": "category", "label": "カテゴリ（見出し）", "fieldType": "text" },
            { "key": "description", "label": "説明", "fieldType": "textarea" },
        ],
    }])
}

#[derive(Debug, Deserialize)]
struct OcrDraft {
    #[serde(default)]
    fields: std::collections::BTreeMap<String, Value>,
}

/// One line read off the photo. Every value is a candidate the staff member
/// confirms before anything is written, so unreadable cells stay `None`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExtractedMenuItem {
    pub name: String,
    pub price: Option<i64>,
    pub category: Option<String>,
    pub description: Option<String>,
}

/// Reads a price only when it is plainly one amount in yen (`550`, `¥1,200`,
/// `５５０円`, `550.00`). Anything else (`550円（税込605円）`, `1.5`) is left
/// empty for staff to type, rather than guessed into a different number.
fn yen_from_ocr(price: &str) -> Option<i64> {
    let normalized: String = price
        .chars()
        .filter(|c| !matches!(c, '¥' | '￥' | '円' | ',' | '，') && !c.is_whitespace())
        .map(|c| match c {
            '０'..='９' => char::from_u32(c as u32 - '０' as u32 + '0' as u32).unwrap_or(c),
            '．' => '.',
            _ => c,
        })
        .collect();
    let whole = match normalized.split_once('.') {
        Some((whole, fraction)) if !fraction.is_empty() && fraction.chars().all(|c| c == '0') => {
            whole
        }
        Some(_) => return None,
        None => normalized.as_str(),
    };
    if whole.is_empty() || !whole.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    whole.parse().ok()
}

fn menu_items_from_draft(draft: OcrDraft) -> Vec<ExtractedMenuItem> {
    let Some(Value::Array(rows)) = draft.fields.get("items") else {
        return Vec::new();
    };
    let cell = |row: &Value, key: &str| {
        row.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    rows.iter()
        .filter_map(|row| {
            let name = cell(row, "name")?;
            let price = cell(row, "price").and_then(|price| yen_from_ocr(&price));
            Some(ExtractedMenuItem {
                name,
                price,
                category: cell(row, "category"),
                description: cell(row, "description"),
            })
        })
        .collect()
}

#[cfg(test)]
mod menu_ocr_tests {
    use super::*;

    #[test]
    fn rows_without_a_name_are_dropped_and_prices_keep_only_digits() {
        let draft: OcrDraft = serde_json::from_value(json!({
            "fields": { "items": [
                { "name": " カフェラテ ", "price": "¥550", "category": "ドリンク", "description": null },
                { "name": null, "price": "300", "category": null, "description": null },
                { "name": "ドッグクッキー", "price": "?", "category": "", "description": "国産" }
            ]}
        }))
        .unwrap();
        assert_eq!(
            menu_items_from_draft(draft),
            vec![
                ExtractedMenuItem {
                    name: "カフェラテ".into(),
                    price: Some(550),
                    category: Some("ドリンク".into()),
                    description: None,
                },
                ExtractedMenuItem {
                    name: "ドッグクッキー".into(),
                    price: None,
                    category: None,
                    description: Some("国産".into()),
                },
            ]
        );
    }

    #[test]
    fn only_a_single_plain_yen_amount_is_read_as_a_price() {
        assert_eq!(yen_from_ocr("550"), Some(550));
        assert_eq!(yen_from_ocr("¥1,200"), Some(1200));
        assert_eq!(yen_from_ocr("５５０円"), Some(550));
        assert_eq!(yen_from_ocr("550.00"), Some(550));
        assert_eq!(yen_from_ocr("550円（税込605円）"), None);
        assert_eq!(yen_from_ocr("1.5"), None);
        assert_eq!(yen_from_ocr("時価"), None);
    }

    #[test]
    fn a_draft_without_items_reads_as_nothing() {
        let draft: OcrDraft = serde_json::from_value(json!({ "fields": {} })).unwrap();
        assert!(menu_items_from_draft(draft).is_empty());
    }
}
