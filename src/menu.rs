//! The menu, in its two Field shapes.
//!
//! `GET /v1/menu` is what a phone shows a guest: the storefront catalogue that
//! Field's cart and checkout accept. `/v1/menu/items` is the ERP product master
//! a manager edits. They are separate stores upstream with separate id spaces,
//! so each master row carries an `orderable` flag saying whether the storefront
//! currently offers it.

use std::future::Future;

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Serialize;

use crate::{
    field::{MenuItem, MenuItemInput, StorefrontProduct},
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
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuItemListResponse {
    pub items: Vec<MenuItemResponse>,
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
    /// Whether a guest can put this on an order right now. False while the item
    /// exists only in the ERP master.
    pub orderable: bool,
}

pub async fn get_menu(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<MenuResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    get_menu_with_credentials(&state, credentials).await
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
                name: storefront_display_name(&product).to_owned(),
                id: product.id,
                description: product.description,
                price: product.list_price,
                category_id: product.category_id,
            })
            .collect(),
    }))
}

pub async fn list_menu_items(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<MenuItemListResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let (items, storefront) = futures_join(
        state.field.list_menu_items(credentials.as_field()),
        state.field.list_storefront_products(credentials.as_field()),
    )
    .await;
    let items = items?;
    // The storefront read is the weaker of the two: a manager must still be
    // able to edit the menu when the catalogue is unreachable, so a failure
    // here only means the orderable flag cannot be proven.
    let storefront = storefront.unwrap_or_default();

    Ok(Json(MenuItemListResponse {
        items: items
            .into_iter()
            .map(|item| into_menu_item_response(item, &storefront))
            .collect(),
    }))
}

pub async fn create_menu_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<MenuItemInput>,
) -> Result<(StatusCode, Json<MenuItemResponse>), ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    validate(&input)?;
    let item = state
        .field
        .create_menu_item(credentials.as_field(), &input)
        .await?;

    Ok((
        StatusCode::CREATED,
        Json(into_menu_item_response(item, &[])),
    ))
}

pub async fn update_menu_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(item_id): Path<String>,
    Json(input): Json<MenuItemInput>,
) -> Result<Json<MenuItemResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    validate(&input)?;
    let item = state
        .field
        .update_menu_item(credentials.as_field(), &item_id, &input)
        .await?;

    Ok(Json(into_menu_item_response(item, &[])))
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

fn validate(input: &MenuItemInput) -> Result<(), ApiError> {
    if input.name.trim().is_empty() {
        return Err(ApiError::bad_request("メニュー名を入力してください"));
    }
    if input.price < 0 {
        return Err(ApiError::bad_request("価格は0円以上で入力してください"));
    }
    Ok(())
}

fn into_menu_item_response(item: MenuItem, storefront: &[StorefrontProduct]) -> MenuItemResponse {
    let orderable = storefront
        .iter()
        .any(|product| names_match(storefront_display_name(product), &item.name));

    MenuItemResponse {
        published: item.status.eq_ignore_ascii_case("ACTIVE")
            && item.publication_status.eq_ignore_ascii_case("PUBLIC"),
        orderable,
        id: item.id,
        name: item.name,
        description: item.description,
        price: item.list_price,
        category: item.category,
    }
}

fn storefront_display_name(product: &StorefrontProduct) -> &str {
    product
        .publication_name
        .as_deref()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or(&product.name)
}

/// The master and the storefront share no id, so the name is the only handle
/// left. It is a weak key, which is exactly why `orderable` is shown to the
/// manager rather than acted on automatically.
fn names_match(left: &str, right: &str) -> bool {
    left.trim() == right.trim()
}

/// Runs two upstream reads at once without pulling in a futures crate.
async fn futures_join<A, B>(a: impl Future<Output = A>, b: impl Future<Output = B>) -> (A, B) {
    tokio::join!(a, b)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn storefront(name: &str) -> StorefrontProduct {
        StorefrontProduct {
            id: "pd_1".to_owned(),
            name: name.to_owned(),
            description: None,
            list_price: 480,
            publication_name: None,
            category_id: None,
        }
    }

    fn master(name: &str, status: &str, publication_status: &str) -> MenuItem {
        MenuItem {
            id: "prod_1".to_owned(),
            name: name.to_owned(),
            description: None,
            list_price: 480,
            category: None,
            status: status.to_owned(),
            publication_status: publication_status.to_owned(),
        }
    }

    #[test]
    fn an_item_is_on_the_menu_only_when_both_switches_are_on() {
        assert!(into_menu_item_response(master("ラテ", "ACTIVE", "PUBLIC"), &[]).published);
        assert!(!into_menu_item_response(master("ラテ", "ACTIVE", "PRIVATE"), &[]).published);
        assert!(!into_menu_item_response(master("ラテ", "ARCHIVED", "PUBLIC"), &[]).published);
    }

    #[test]
    fn a_master_row_with_no_storefront_twin_is_not_orderable() {
        let response = into_menu_item_response(
            master("本日のコーヒー", "ACTIVE", "PUBLIC"),
            &[storefront("カフェラテ")],
        );

        assert!(!response.orderable);
    }

    #[test]
    fn matching_names_mark_the_item_orderable() {
        let response = into_menu_item_response(
            master("カフェラテ", "ACTIVE", "PUBLIC"),
            &[storefront("カフェラテ")],
        );

        assert!(response.orderable);
    }

    #[test]
    fn the_storefront_shows_the_publication_name_when_there_is_one() {
        let mut product = storefront("internal-latte");
        product.publication_name = Some("カフェラテ".to_owned());

        assert_eq!(storefront_display_name(&product), "カフェラテ");
    }

    #[test]
    fn rejects_a_nameless_or_negative_menu_item() {
        let input = |name: &str, price: i64| MenuItemInput {
            name: name.to_owned(),
            description: None,
            price,
            category: None,
            published: true,
        };

        assert!(validate(&input("  ", 400)).is_err());
        assert!(validate(&input("ラテ", -1)).is_err());
        assert!(validate(&input("ラテ", 0)).is_ok());
    }
}
