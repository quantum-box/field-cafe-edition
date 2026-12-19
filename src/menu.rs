//! The menu, in its two Field shapes.
//!
//! `GET /v1/menu` is what a phone shows a guest: the storefront catalogue that
//! Field's cart and checkout accept. `/v1/menu/items` is the ERP product master
//! a manager edits. They are separate stores upstream with separate id spaces;
//! since tachyonfield#1143 a master row saved as `PUBLIC` is projected into the
//! storefront and carries that storefront id back, and `orderable` reads it.

use std::future::Future;

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::{Deserialize, Serialize};

use crate::{
    field::{yen_from_nanodollar, MenuItem, MenuItemInput, ProductSelections, StorefrontProduct},
    gateway::{resolve_credentials, ApiError, AppState},
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuResponse {
    pub categories: Vec<MenuCategoryResponse>,
    pub items: Vec<MenuEntryResponse>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuCategoryResponse {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuEntryResponse {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    /// Whole yen.
    pub price: i64,
    pub category_id: Option<String>,
    /// False when Field counts this item's stock and none is left. The order
    /// screens show it as 在庫切れ and do not let it be added.
    pub orderable: bool,
    pub image_urls: Vec<String>,
    /// メニューに公開していない商品の、注文の品目に残る ID（`pd_…`）。`id` は
    /// 一度も売っていなくても変わらない商品マスタの ID なので、別に渡す。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storefront_product_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuItemListResponse {
    pub items: Vec<MenuItemResponse>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProductAvailability {
    pub sold_out: bool,
}

fn product_availability_path(product_id: &str) -> Result<String, ApiError> {
    if !product_id.starts_with("pd_")
        || product_id.len() > 34
        || !product_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return Err(ApiError::bad_request("商品 ID が正しくありません。"));
    }
    Ok(format!(
        "/v1/field/order-entry-points/products/{product_id}/availability"
    ))
}

pub async fn get_product_availability(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(product_id): Path<String>,
) -> Result<Json<ProductAvailability>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let path = product_availability_path(&product_id)?;
    let body: serde_json::Value = state
        .field
        .request(reqwest::Method::GET, &path, credentials.as_field(), None)
        .await?;
    let sold_out = body
        .get("sold_out")
        .and_then(serde_json::Value::as_bool)
        .ok_or_else(|| ApiError::bad_gateway("商品状態を読み取れませんでした。"))?;
    Ok(Json(ProductAvailability { sold_out }))
}

pub async fn put_product_availability(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(product_id): Path<String>,
    Json(body): Json<ProductAvailability>,
) -> Result<Json<ProductAvailability>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let path = product_availability_path(&product_id)?;
    let value: serde_json::Value = state
        .field
        .request(
            reqwest::Method::PUT,
            &path,
            credentials.as_field(),
            Some(serde_json::json!({"sold_out": body.sold_out})),
        )
        .await?;
    let sold_out = value
        .get("sold_out")
        .and_then(serde_json::Value::as_bool)
        .ok_or_else(|| ApiError::bad_gateway("商品状態を読み取れませんでした。"))?;
    Ok(Json(ProductAvailability { sold_out }))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuItemResponse {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub price: i64,
    pub category: Option<String>,
    pub published: bool,
    /// Whether a guest can put this on an order right now: published, and
    /// projected into the storefront. False for a row saved before Field
    /// projected the master, which one more save fixes.
    pub orderable: bool,
    /// The storefront product this row is sold as, once Field has projected
    /// it. The id the order screens use.
    pub storefront_product_id: Option<String>,
    pub image_urls: Vec<String>,
    /// 販売開始日時 (RFC 3339)。`None` は開始の制限なし。
    pub sale_starts_at: Option<String>,
    /// 販売終了日時 (RFC 3339、この時刻を含まない)。`None` は終了の制限なし。
    pub sale_ends_at: Option<String>,
}

/// The choices one product offers, priced in whole yen for the screens.
///
/// The order screen uses storefront IDs, which a cart sends back. The menu
/// editor reads ERP identities separately.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionsResponse {
    pub variants: Vec<SelectionVariantResponse>,
    pub option_groups: Vec<SelectionGroupResponse>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionVariantResponse {
    pub id: String,
    pub name: String,
    /// Whole yen added to the list price.
    pub price_delta: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionGroupResponse {
    pub id: String,
    pub name: String,
    /// `single` or `multiple`.
    pub selection_type: String,
    pub required: bool,
    pub min_select: u32,
    pub max_select: u32,
    pub options: Vec<SelectionOptionResponse>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionOptionResponse {
    pub id: String,
    pub name: String,
    /// Whole yen added to the unit price.
    pub price_delta: i64,
}

#[derive(Debug, Default, Deserialize)]
pub struct MenuQuery {
    /// `staff` なら、お客さまのメニューに公開していない商品も入れる。
    pub scope: Option<String>,
}

pub async fn get_menu(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<MenuQuery>,
) -> Result<Json<MenuResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    if query.scope.as_deref() != Some("staff") {
        return get_menu_with_credentials(&state, credentials).await;
    }
    // ドッグランの利用コースのように、お客さまのメニューには出さずスタッフだけが
    // 売る商品がある。読めなくても公開中の商品は売れるようにする。
    let unlisted = match state.field.list_menu_items(credentials.as_field()).await {
        Ok(items) => items,
        Err(error) => {
            tracing::warn!(%error, "could not read unpublished items for the staff menu");
            Vec::new()
        }
    };
    let Json(mut menu) = get_menu_with_credentials(&state, credentials).await?;
    add_unlisted_items(&mut menu, unlisted);
    Ok(Json(menu))
}

/// 販売中（`ACTIVE`）でメニューに公開していない商品を、スタッフのメニューに足す。
/// 下書きの商品は足さない。
fn add_unlisted_items(menu: &mut MenuResponse, items: Vec<MenuItem>) {
    for item in items {
        if !item.status.eq_ignore_ascii_case("ACTIVE")
            || item.publication_status.eq_ignore_ascii_case("PUBLIC")
        {
            continue;
        }
        // カート用の ID は初めて売るときに付く。途中で ID が変わると、入力中の注文と
        // 合わなくなるので、いつも商品マスタの ID を渡し、注文のときに直す。
        let category_id = non_blank(item.category.as_deref()).and_then(|name| {
            menu.categories
                .iter()
                .find(|category| category.name == name)
                .map(|category| category.id.clone())
        });
        menu.items.push(MenuEntryResponse {
            id: item.id,
            storefront_product_id: item.storefront_product_id,
            name: item.name,
            description: item.description,
            price: item.list_price,
            category_id,
            orderable: true,
            image_urls: displayable_image_urls(item.image_urls),
        });
    }
}

/// 商品マスタの ID（`prod_…`）なら、カート用の ID（`pd_…`）に直す。
pub(crate) async fn cart_product_id(
    state: &AppState,
    credentials: crate::field::FieldCredentials<'_>,
    product_id: &str,
) -> Result<String, ApiError> {
    if !product_id.starts_with("prod_") {
        return Ok(product_id.to_owned());
    }
    Ok(state
        .field
        .prepare_counter_product(credentials, product_id)
        .await?)
}

/// Shared menu conversion for both the authenticated staff/legacy surface and
/// the isolated public-order surface.  Keeping the Field mapping here avoids
/// a second storefront implementation in the public handler.
pub async fn get_menu_with_credentials(
    state: &AppState,
    credentials: crate::gateway::CallerCredentials,
) -> Result<Json<MenuResponse>, ApiError> {
    let (products, categories) = futures_join(
        state.field.list_storefront_products(credentials.as_field()),
        state.field.list_categories(credentials.as_field()),
    )
    .await;
    let products = products?;
    // 在庫が読めなくてもメニューは出す。断られたときは注文時のエラーで分かる。
    let orderability = match state
        .field
        .storefront_orderability(credentials.as_field())
        .await
    {
        Ok(map) => map,
        Err(error) => {
            tracing::warn!(%error, "could not read storefront stock; showing every item as orderable");
            Default::default()
        }
    };
    let mut categories = categories?;
    categories.sort_by_key(|category| category.sort_order);

    Ok(Json(MenuResponse {
        categories: categories
            .into_iter()
            .map(|category| MenuCategoryResponse {
                id: category.id,
                name: category.name,
            })
            .collect(),
        items: products
            .into_iter()
            .map(|product| MenuEntryResponse {
                orderable: orderability.get(&product.id).copied().unwrap_or(true),
                name: storefront_display_name(&product).to_owned(),
                id: product.id,
                description: product.description,
                price: product.list_price,
                category_id: product.category_id,
                image_urls: displayable_image_urls(product.image_ids),
                storefront_product_id: None,
            })
            .collect(),
    }))
}

/// The choices behind one item on the order screens, by storefront id.
pub async fn get_product_selections(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(product_id): Path<String>,
) -> Result<Json<SelectionsResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let product_id = cart_product_id(&state, credentials.as_field(), &product_id).await?;
    let selections = state
        .field
        .get_product_selections(credentials.as_field(), &product_id)
        .await?;

    Ok(Json(into_selections_response(selections)))
}

pub async fn list_menu_items(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<MenuItemListResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let items = state.field.list_menu_items(credentials.as_field()).await?;

    Ok(Json(MenuItemListResponse {
        items: items.into_iter().map(into_menu_item_response).collect(),
    }))
}

/// Read editable ERP choices; storefront IDs cannot be used for updates.
pub async fn get_menu_item_selections(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(item_id): Path<String>,
) -> Result<Json<Vec<crate::field::EditableOptionGroup>>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    Ok(Json(
        state
            .field
            .get_menu_option_groups(credentials.as_field(), &item_id)
            .await?,
    ))
}

/// 1 品の種類（味・サイズなど）を、直せる形で読む。止めたものも返すので、画面は
/// `ACTIVE` だけを並べ、残りは保存のときにそのまま送り返さなくてよい。
pub async fn get_menu_item_variants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(item_id): Path<String>,
) -> Result<Json<Vec<crate::field::EditableVariant>>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    Ok(Json(
        state
            .field
            .get_menu_variants(credentials.as_field(), &item_id)
            .await?,
    ))
}

pub async fn create_menu_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<MenuItemInput>,
) -> Result<(StatusCode, Json<MenuItemResponse>), ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    validate(&input)?;
    let category_id = match non_blank(input.category.as_deref()) {
        Some(name) => Some(
            state
                .field
                .ensure_menu_category(credentials.as_field(), name)
                .await?,
        ),
        None => None,
    };
    let item = state
        .field
        .create_menu_item(credentials.as_field(), &input, category_id.as_deref())
        .await?;

    Ok((StatusCode::CREATED, Json(into_menu_item_response(item))))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImageUploadRequest {
    content_type: String,
    size: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageUploadResponse {
    upload_url: String,
    storage_key: String,
    expires_at: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImageConfirmRequest {
    storage_key: String,
}

fn image_path(item_id: &str, action: &str) -> Result<String, ApiError> {
    if !item_id.starts_with("prod_")
        || item_id.len() > 100
        || !item_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return Err(ApiError::bad_request("メニューを選び直してください。"));
    }
    Ok(format!("/v1/order/products/{item_id}/images/{action}"))
}

pub async fn create_image_upload_url(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(item_id): Path<String>,
    Json(input): Json<ImageUploadRequest>,
) -> Result<Json<ImageUploadResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let path = image_path(&item_id, "upload-url")?;
    if !matches!(
        input.content_type.as_str(),
        "image/jpeg" | "image/png" | "image/webp" | "image/gif"
    ) || input.size == 0
        || input.size > MENU_PHOTO_MAX_BYTES as u64
    {
        return Err(ApiError::bad_request(
            "写真は10MB以下のJPEG・PNG・WebP・GIFを選んでください。",
        ));
    }
    let response = state
        .field
        .request(
            reqwest::Method::POST,
            &path,
            credentials.as_field(),
            Some(serde_json::json!({"contentType": input.content_type, "size": input.size})),
        )
        .await?;
    Ok(Json(response))
}

pub async fn confirm_image_upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(item_id): Path<String>,
    Json(input): Json<ImageConfirmRequest>,
) -> Result<Json<MenuItemResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let path = image_path(&item_id, "confirm")?;
    let item = state
        .field
        .request(
            reqwest::Method::POST,
            &path,
            credentials.as_field(),
            Some(serde_json::json!({"storageKey": input.storage_key, "primary": true})),
        )
        .await?;
    Ok(Json(into_menu_item_response(item)))
}

/// Photos larger than this are refused before Field is asked; the console
/// downscales before sending, so only an unprocessed upload gets near it.
pub const MENU_PHOTO_MAX_BYTES: usize = 10 * 1024 * 1024;

#[derive(Serialize)]
pub struct ExtractedMenuResponse {
    pub candidates: Vec<crate::field::ExtractedMenuItem>,
}

/// `POST /v1/menu/extract`: the raw image is the body, its type the
/// `Content-Type`. Nothing is written; the candidates come back for review.
pub async fn extract_menu_items(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<ExtractedMenuResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let content_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            value
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase()
        })
        .unwrap_or_default();
    if !matches!(
        content_type.as_str(),
        "image/jpeg" | "image/png" | "image/webp" | "image/heic"
    ) {
        return Err(ApiError::bad_request(
            "写真は JPEG・PNG・WebP・HEIC で送ってください",
        ));
    }
    if body.is_empty() {
        return Err(ApiError::bad_request("写真が空です"));
    }
    let candidates = state
        .field
        .extract_menu_items(credentials.as_field(), body.to_vec(), &content_type)
        .await?;
    Ok(Json(ExtractedMenuResponse { candidates }))
}

pub async fn update_menu_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(item_id): Path<String>,
    Json(input): Json<MenuItemInput>,
) -> Result<Json<MenuItemResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    validate(&input)?;
    // 空にしたときも付け替える。Field は紐づけを外せないので、黙って残すと
    // お客さまの画面に前のカテゴリのまま出続ける。
    let category =
        non_blank(input.category.as_deref()).unwrap_or(crate::field::UNCATEGORISED_MENU_CATEGORY);
    let category_id = state
        .field
        .ensure_menu_category(credentials.as_field(), category)
        .await?;
    let item = state
        .field
        .update_menu_item(credentials.as_field(), &item_id, &input, Some(&category_id))
        .await?;

    Ok(Json(into_menu_item_response(item)))
}

pub async fn delete_menu_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(item_id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    state
        .field
        .delete_menu_item(credentials.as_field(), &item_id)
        .await?;

    Ok(StatusCode::NO_CONTENT)
}

fn non_blank(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

fn validate(input: &MenuItemInput) -> Result<(), ApiError> {
    if input.name.trim().is_empty() {
        return Err(ApiError::bad_request("メニュー名を入力してください"));
    }
    if input.price < 0 {
        return Err(ApiError::bad_request("価格は0円以上で入力してください"));
    }
    for variant in input.variants.iter().flatten() {
        if variant.name.trim().is_empty() {
            return Err(ApiError::bad_request("種類の名前を入力してください"));
        }
        if variant.price.is_some_and(|price| price < 0) {
            return Err(ApiError::bad_request(format!(
                "「{}」の価格は0円以上で入力してください",
                variant.name.trim()
            )));
        }
        if variant
            .status
            .as_deref()
            .is_some_and(|status| status != "ACTIVE" && status != "ARCHIVED")
        {
            return Err(ApiError::bad_request(
                "種類の状態は ACTIVE か ARCHIVED で指定してください",
            ));
        }
    }
    for group in input.option_groups.iter().flatten() {
        // セットのまとまりは、名前も選択肢もセットの中身が使われる。
        if group
            .preset_id
            .as_deref()
            .is_some_and(|id| !id.trim().is_empty())
        {
            continue;
        }
        if group.name.trim().is_empty() {
            return Err(ApiError::bad_request(
                "選択肢のグループ名を入力してください",
            ));
        }
        if group.options.is_empty() {
            return Err(ApiError::bad_request(format!(
                "「{}」に選択肢がありません",
                group.name.trim()
            )));
        }
        if group
            .options
            .iter()
            .any(|option| option.name.trim().is_empty())
        {
            return Err(ApiError::bad_request(format!(
                "「{}」に名前のない選択肢があります",
                group.name.trim()
            )));
        }
        if group
            .selection_type
            .as_deref()
            .is_some_and(|kind| kind != "single" && kind != "multiple")
        {
            return Err(ApiError::bad_request(
                "選択肢の種類は single か multiple で指定してください",
            ));
        }
    }
    if lowest_price(input) < 0 {
        return Err(ApiError::bad_request(
            "引く金額が大きすぎて、選び方によっては値段がマイナスになります。引く金額を小さくしてください",
        ));
    }
    Ok(())
}

/// 選び方によって一番安くなるときの値段（円）。選択肢の差額はマイナス（値引き）も
/// 入るので、引きすぎて 0 円を下回る組み合わせが無いかを保存の前に確かめる。
/// セットのまとまりは中身をここでは持たないので数えない。
fn lowest_price(input: &MenuItemInput) -> i64 {
    let base = input
        .variants
        .iter()
        .flatten()
        .filter(|variant| variant.status.as_deref() != Some("ARCHIVED"))
        .map(|variant| variant.price.unwrap_or(input.price))
        .min()
        .map_or(input.price, |cheapest| cheapest.min(input.price));
    let discounts: i64 = input
        .option_groups
        .iter()
        .flatten()
        .filter(|group| {
            group
                .preset_id
                .as_deref()
                .is_none_or(|id| id.trim().is_empty())
        })
        .map(|group| {
            let negatives = group
                .options
                .iter()
                .map(|option| option.price_delta)
                .filter(|delta| *delta < 0);
            if group.selection_type.as_deref() == Some("multiple") {
                negatives.sum()
            } else {
                negatives.min().unwrap_or(0)
            }
        })
        .sum();
    base + discounts
}

fn displayable_image_urls(urls: Vec<String>) -> Vec<String> {
    urls.into_iter()
        .filter(|value| {
            reqwest::Url::parse(value).is_ok_and(|url| {
                matches!(url.scheme(), "https" | "http")
                    && url.host_str().is_some()
                    && url.username().is_empty()
                    && url.password().is_none()
            })
        })
        .collect()
}

fn into_menu_item_response(item: MenuItem) -> MenuItemResponse {
    let published = item.status.eq_ignore_ascii_case("ACTIVE")
        && item.publication_status.eq_ignore_ascii_case("PUBLIC");
    MenuItemResponse {
        published,
        orderable: published && item.storefront_product_id.is_some(),
        id: item.id,
        name: item.name,
        description: item.description,
        price: item.list_price,
        category: item.category,
        storefront_product_id: item.storefront_product_id,
        image_urls: displayable_image_urls(item.image_urls),
        sale_starts_at: item.sale_starts_at,
        sale_ends_at: item.sale_ends_at,
    }
}

fn into_selections_response(selections: ProductSelections) -> SelectionsResponse {
    let mut groups = selections.option_groups;
    groups.sort_by_key(|group| group.sort_order);

    SelectionsResponse {
        variants: selections
            .variants
            .into_iter()
            .map(|variant| SelectionVariantResponse {
                id: variant.id,
                name: variant.name,
                price_delta: yen_from_nanodollar(variant.price_delta_nanodollar),
            })
            .collect(),
        option_groups: groups
            .into_iter()
            .map(|group| {
                let mut options = group.options;
                options.sort_by_key(|option| option.sort_order);
                SelectionGroupResponse {
                    id: group.id,
                    name: group.name,
                    selection_type: group.selection_type,
                    required: group.required,
                    min_select: group.min_select,
                    max_select: group.max_select,
                    options: options
                        .into_iter()
                        .map(|option| SelectionOptionResponse {
                            id: option.id,
                            name: option.name,
                            price_delta: yen_from_nanodollar(option.price_delta_nanodollar),
                        })
                        .collect(),
                }
            })
            .collect(),
    }
}

fn storefront_display_name(product: &StorefrontProduct) -> &str {
    product
        .publication_name
        .as_deref()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or(&product.name)
}

/// Runs two upstream reads at once without pulling in a futures crate.
async fn futures_join<A, B>(a: impl Future<Output = A>, b: impl Future<Output = B>) -> (A, B) {
    tokio::join!(a, b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::field::{OptionGroupInput, OptionInput, SelectionGroup, SelectionOption};

    #[test]
    fn the_staff_menu_adds_active_items_that_are_not_published() {
        let item =
            |id: &str, status: &str, publication: &str, storefront: Option<&str>| -> MenuItem {
                serde_json::from_value(serde_json::json!({
                    "id": id, "name": id, "listPrice": 1600, "status": status,
                    "publicationStatus": publication, "storefrontProductId": storefront,
                    "category": "ドッグラン",
                }))
                .unwrap()
            };
        let mut menu = MenuResponse {
            categories: vec![MenuCategoryResponse {
                id: "cat_run".to_owned(),
                name: "ドッグラン".to_owned(),
            }],
            items: Vec::new(),
        };
        add_unlisted_items(
            &mut menu,
            vec![
                item("prod_public", "ACTIVE", "PUBLIC", Some("pd_public")),
                item("prod_day", "ACTIVE", "PRIVATE", None),
                item("prod_evening", "ACTIVE", "PRIVATE", Some("pd_evening")),
                item("prod_draft", "DRAFT", "PRIVATE", None),
            ],
        );
        let ids: Vec<&str> = menu.items.iter().map(|entry| entry.id.as_str()).collect();
        assert_eq!(ids, ["prod_day", "prod_evening"]);
        assert_eq!(
            menu.items[1].storefront_product_id.as_deref(),
            Some("pd_evening")
        );
        assert_eq!(menu.items[0].category_id.as_deref(), Some("cat_run"));
        assert!(menu.items[0].orderable);
    }

    fn storefront(name: &str) -> StorefrontProduct {
        StorefrontProduct {
            id: "pd_1".to_owned(),
            name: name.to_owned(),
            description: None,
            list_price: 480,
            publication_name: None,
            category_id: None,
            image_ids: Vec::new(),
        }
    }

    fn master(
        name: &str,
        status: &str,
        publication_status: &str,
        storefront_product_id: Option<&str>,
    ) -> MenuItem {
        MenuItem {
            id: "prod_1".to_owned(),
            name: name.to_owned(),
            description: None,
            list_price: 480,
            category: None,
            status: status.to_owned(),
            publication_status: publication_status.to_owned(),
            storefront_product_id: storefront_product_id.map(str::to_owned),
            image_urls: Vec::new(),
            sale_starts_at: None,
            sale_ends_at: None,
        }
    }

    #[test]
    fn the_sale_period_reaches_the_menu_editor_unchanged() {
        let mut item = master("季節のラテ", "ACTIVE", "PUBLIC", Some("pd_1"));
        item.sale_starts_at = Some("2026-11-30T15:00:00+00:00".to_owned());
        item.sale_ends_at = Some("2026-12-25T15:00:00+00:00".to_owned());
        let response = into_menu_item_response(item);
        assert_eq!(
            response.sale_starts_at.as_deref(),
            Some("2026-11-30T15:00:00+00:00")
        );
        assert_eq!(
            response.sale_ends_at.as_deref(),
            Some("2026-12-25T15:00:00+00:00")
        );
    }

    #[test]
    fn an_item_is_on_the_menu_only_when_both_switches_are_on() {
        assert!(into_menu_item_response(master("ラテ", "ACTIVE", "PUBLIC", None)).published);
        assert!(!into_menu_item_response(master("ラテ", "ACTIVE", "PRIVATE", None)).published);
        assert!(!into_menu_item_response(master("ラテ", "ARCHIVED", "PUBLIC", None)).published);
    }

    /// The link is Field's id, not a name. A published row without one was
    /// saved before the projection existed and is reported as not yet on the
    /// menu rather than matched by name.
    #[test]
    fn orderable_follows_the_storefront_link_field_writes_back() {
        let linked =
            into_menu_item_response(master("本日のコーヒー", "ACTIVE", "PUBLIC", Some("pd_1")));
        assert!(linked.orderable);
        assert_eq!(linked.storefront_product_id.as_deref(), Some("pd_1"));

        let unlinked = into_menu_item_response(master("本日のコーヒー", "ACTIVE", "PUBLIC", None));
        assert!(!unlinked.orderable);

        // Unpublishing keeps the link but takes the item off the menu.
        let hidden =
            into_menu_item_response(master("本日のコーヒー", "ACTIVE", "PRIVATE", Some("pd_1")));
        assert!(!hidden.orderable);
        assert_eq!(hidden.storefront_product_id.as_deref(), Some("pd_1"));
    }

    #[test]
    fn the_storefront_shows_the_publication_name_when_there_is_one() {
        let mut product = storefront("internal-latte");
        product.publication_name = Some("カフェラテ".to_owned());

        assert_eq!(storefront_display_name(&product), "カフェラテ");
    }

    fn input(
        name: &str,
        price: i64,
        option_groups: Option<Vec<OptionGroupInput>>,
    ) -> MenuItemInput {
        MenuItemInput {
            name: name.to_owned(),
            description: None,
            price,
            category: None,
            published: true,
            option_groups,
            variants: None,
            sale_starts_at: None,
            sale_ends_at: None,
        }
    }

    #[test]
    fn rejects_a_nameless_or_negative_menu_item() {
        assert!(validate(&input("  ", 400, None)).is_err());
        assert!(validate(&input("ラテ", -1, None)).is_err());
        assert!(validate(&input("ラテ", 0, None)).is_ok());
    }

    /// A group with nothing in it, or a choice with no name, would save fine
    /// and then be impossible to order; Field says so too, but later.
    /// A preset group carries no choices of its own; the preset has them.
    #[test]
    fn a_preset_group_needs_no_choices_of_its_own() {
        let input: MenuItemInput = serde_json::from_value(serde_json::json!({
            "name": "カフェラテ",
            "price": 560,
            "published": true,
            "optionGroups": [{"name": "", "presetId": "opp_coffee", "options": []}],
        }))
        .unwrap();
        assert!(validate(&input).is_ok());
    }

    /// A choice may take money off (「ドリンクなし −100円」), but never so much
    /// that some way of ordering costs less than nothing.
    #[test]
    fn a_choice_may_take_money_off_but_not_below_zero() {
        let menu = |price: i64, groups: serde_json::Value| -> MenuItemInput {
            serde_json::from_value(serde_json::json!({
                "name": "パスタセット",
                "price": price,
                "published": true,
                "optionGroups": groups,
            }))
            .unwrap()
        };
        let set = |kind: &str, deltas: &[i64]| {
            serde_json::json!({
                "name": "セット",
                "selectionType": kind,
                "options": deltas.iter().enumerate()
                    .map(|(i, d)| serde_json::json!({"name": format!("選択肢{i}"), "priceDelta": d}))
                    .collect::<Vec<_>>(),
            })
        };

        assert!(validate(&menu(1200, serde_json::json!([set("single", &[0, -100])]))).is_ok());
        assert!(validate(&menu(100, serde_json::json!([set("single", &[-100])]))).is_ok());
        assert!(validate(&menu(100, serde_json::json!([set("single", &[-150])]))).is_err());
        // Any number of "multiple" choices can be picked together.
        assert!(validate(&menu(
            150,
            serde_json::json!([set("multiple", &[-100, -100])])
        ))
        .is_err());
        assert!(validate(&menu(
            150,
            serde_json::json!([set("single", &[-100, -100])])
        ))
        .is_ok());
        // A preset's own choices are checked by Field, not here.
        let preset = serde_json::json!([{"name": "", "presetId": "opp_x", "options": []}]);
        assert!(validate(&menu(0, preset)).is_ok());
    }

    #[test]
    fn rejects_choices_that_could_not_be_chosen() {
        let group = |name: &str, options: Vec<&str>, kind: Option<&str>| OptionGroupInput {
            name: name.to_owned(),
            selection_type: kind.map(str::to_owned),
            required: false,
            options: options
                .into_iter()
                .map(|option| OptionInput {
                    name: option.to_owned(),
                    price_delta: 0,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        };

        assert!(validate(&input(
            "ラテ",
            500,
            Some(vec![group("サイズ", vec![], None)])
        ))
        .is_err());
        assert!(validate(&input("ラテ", 500, Some(vec![group(" ", vec!["S"], None)]))).is_err());
        assert!(validate(&input(
            "ラテ",
            500,
            Some(vec![group("サイズ", vec![" "], None)])
        ))
        .is_err());
        assert!(validate(&input(
            "ラテ",
            500,
            Some(vec![group("サイズ", vec!["S"], Some("either"))])
        ))
        .is_err());
        assert!(validate(&input(
            "ラテ",
            500,
            Some(vec![group("サイズ", vec!["S", "L"], Some("single"))])
        ))
        .is_ok());
        // No choices at all is a fine menu item.
        assert!(validate(&input("ラテ", 500, Some(Vec::new()))).is_ok());
    }

    /// Field prices choices in nanodollars and lists them in storage order;
    /// the screens get yen in display order.
    #[test]
    fn selections_reach_the_screens_in_yen_and_in_order() {
        let response = into_selections_response(ProductSelections {
            variants: Vec::new(),
            option_groups: vec![
                SelectionGroup {
                    id: "grp_topping".to_owned(),
                    name: "トッピング".to_owned(),
                    selection_type: "multiple".to_owned(),
                    required: false,
                    min_select: 0,
                    max_select: 2,
                    sort_order: 2,
                    options: vec![SelectionOption {
                        id: "opt_whip".to_owned(),
                        name: "ホイップ".to_owned(),
                        price_delta_nanodollar: 50_000_000,
                        sort_order: 0,
                    }],
                },
                SelectionGroup {
                    id: "grp_milk".to_owned(),
                    name: "ミルク".to_owned(),
                    selection_type: "single".to_owned(),
                    required: true,
                    min_select: 1,
                    max_select: 1,
                    sort_order: 1,
                    options: vec![
                        SelectionOption {
                            id: "opt_oat".to_owned(),
                            name: "オーツミルク".to_owned(),
                            price_delta_nanodollar: 80_000_000,
                            sort_order: 2,
                        },
                        SelectionOption {
                            id: "opt_cow".to_owned(),
                            name: "牛乳".to_owned(),
                            price_delta_nanodollar: 0,
                            sort_order: 1,
                        },
                    ],
                },
            ],
        });

        assert_eq!(response.option_groups[0].name, "ミルク");
        assert_eq!(response.option_groups[0].options[0].name, "牛乳");
        assert_eq!(response.option_groups[0].options[1].price_delta, 80);
        assert_eq!(response.option_groups[1].options[0].price_delta, 50);
    }
}

#[cfg(test)]
mod photo_tests {
    use super::*;

    #[test]
    fn legacy_image_ids_do_not_become_broken_photo_urls() {
        assert_eq!(
            displayable_image_urls(vec![
                "img_legacy".into(),
                "https://field.example/photo".into(),
                "javascript:alert(1)".into()
            ]),
            vec!["https://field.example/photo"]
        );
    }

    #[tokio::test]
    async fn product_photo_routes_require_a_signed_in_caller() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;
        let state = AppState::new(
            crate::config::RuntimeConfig::default(),
            crate::field::FieldClient::new("http://127.0.0.1:1".into()).unwrap(),
            crate::auth::TachyonAuth::new("http://127.0.0.1:1".into()).unwrap(),
            crate::db::lazy("mysql://root@127.0.0.1:1/field_cafe").unwrap(),
        );
        for (action, body) in [
            ("upload-url", r#"{"contentType":"image/jpeg","size":5}"#),
            ("confirm", r#"{"storageKey":"test"}"#),
        ] {
            let response = crate::app(state.clone())
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri(format!("/v1/menu/items/prod_latte/images/{action}"))
                        .header("content-type", "application/json")
                        .body(Body::from(body))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
    }
}
