//! The menu, in its two Field shapes.
//!
//! `GET /v1/menu` is what a phone shows a guest: the storefront catalogue that
//! Field's cart and checkout accept. `/v1/menu/items` is the ERP product master
//! a manager edits. They are separate stores upstream with separate id spaces;
//! since tachyonfield#1143 a master row saved as `PUBLIC` is projected into the
//! storefront and carries that storefront id back, and `orderable` reads it.

use std::future::Future;

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Serialize;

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
    /// Whether a guest can put this on an order right now: published, and
    /// projected into the storefront. False for a row saved before Field
    /// projected the master, which one more save fixes.
    pub orderable: bool,
    /// The storefront product this row is sold as, once Field has projected
    /// it. The id the order screens use.
    pub storefront_product_id: Option<String>,
}

/// The choices one product offers, priced in whole yen for the screens.
///
/// One shape for both readers: the order screens ask by storefront id, the
/// menu screen by master row. Ids here are storefront ids — the ones a cart
/// sends back — because Field has no route that reads the master's own
/// (see the Field-side issue in the task document).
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

/// The choices behind one item on the order screens, by storefront id.
pub async fn get_product_selections(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(product_id): Path<String>,
) -> Result<Json<SelectionsResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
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

/// The choices a master row currently offers, read back through its
/// storefront twin. A row Field has not projected yet has none to show.
pub async fn get_menu_item_selections(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(item_id): Path<String>,
) -> Result<Json<SelectionsResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let item = state
        .field
        .get_menu_item(credentials.as_field(), &item_id)
        .await?;
    let Some(storefront_id) = item.storefront_product_id.as_deref() else {
        return Ok(Json(SelectionsResponse::default()));
    };
    let selections = state
        .field
        .get_product_selections(credentials.as_field(), storefront_id)
        .await?;

    Ok(Json(into_selections_response(selections)))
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

    Ok((StatusCode::CREATED, Json(into_menu_item_response(item))))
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

fn validate(input: &MenuItemInput) -> Result<(), ApiError> {
    if input.name.trim().is_empty() {
        return Err(ApiError::bad_request("メニュー名を入力してください"));
    }
    if input.price < 0 {
        return Err(ApiError::bad_request("価格は0円以上で入力してください"));
    }
    for group in input.option_groups.iter().flatten() {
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
    Ok(())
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
        }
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
                })
                .collect(),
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
