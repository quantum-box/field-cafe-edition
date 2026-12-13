//! メニューのカテゴリそのものを整える（足す・名前を変える・並べ替える）。
//!
//! カテゴリは Field の店頭の分類（`cat_…`）で、メニュー 1 件は分類の id と、カテゴリ名の
//! 文字の両方を持つ。名前を変えたら、そのカテゴリに入っているメニューの文字も書き直す
//! （書き直さないと、管理画面で古い名前の分類が作り直される）。Field に分類を消す手段は
//! 無いので、ここでも消さない。

use std::collections::HashSet;

use axum::{extract::State, http::HeaderMap, Json};
use serde::{Deserialize, Serialize};

use crate::{
    field::{unused_slug, StorefrontCategory},
    gateway::{resolve_credentials, ApiError, AppState},
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryResponse {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub sort_order: i32,
}

#[derive(Debug, Serialize)]
pub struct CategoryListResponse {
    pub categories: Vec<CategoryResponse>,
}

/// 並べたい順のカテゴリ。`slug` の無い行は新しく作る。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CategoryOrderRequest {
    pub categories: Vec<WantedCategory>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WantedCategory {
    #[serde(default)]
    pub slug: Option<String>,
    pub name: String,
}

/// Field へ送る 1 件。`renamed_from` があれば、その名前のメニューを書き直す。
#[derive(Debug, PartialEq, Eq)]
pub struct CategoryWrite {
    pub slug: String,
    pub name: String,
    pub sort_order: i32,
    pub renamed_from: Option<String>,
}

fn sorted(mut categories: Vec<StorefrontCategory>) -> Vec<StorefrontCategory> {
    categories.sort_by_key(|category| category.sort_order);
    categories
}

fn response(categories: Vec<StorefrontCategory>) -> CategoryListResponse {
    CategoryListResponse {
        categories: sorted(categories)
            .into_iter()
            .map(|category| CategoryResponse {
                id: category.id,
                slug: category.slug,
                name: category.name,
                sort_order: category.sort_order,
            })
            .collect(),
    }
}

/// 今のカテゴリと並べたい順から、送るものを決める。変わらないものは送らない。
/// 一覧に無い既存のカテゴリは、並べたものの後ろに今の順で続ける。
pub fn plan(
    current: &[StorefrontCategory],
    wanted: &[WantedCategory],
) -> Result<Vec<CategoryWrite>, String> {
    let mut names = HashSet::new();
    for category in wanted {
        let name = category.name.trim();
        if name.is_empty() {
            return Err("名前のないカテゴリがあります".into());
        }
        if name.chars().count() > 100 || name.contains(['\n', '\r']) {
            return Err(format!("「{name}」は 1 行・100 文字までにしてください"));
        }
        if !names.insert(name.to_owned()) {
            return Err(format!("「{name}」が 2 つあります"));
        }
    }
    let mut writes = Vec::new();
    let mut placed = HashSet::new();
    for (index, category) in wanted.iter().enumerate() {
        let name = category.name.trim().to_owned();
        let sort_order = index as i32;
        match category.slug.as_deref().filter(|slug| !slug.is_empty()) {
            Some(slug) => {
                let found = current
                    .iter()
                    .find(|known| known.slug == slug)
                    .ok_or_else(|| "カテゴリが見つかりません。読み込み直してください".to_owned())?;
                placed.insert(slug.to_owned());
                if found.name.trim() != name || found.sort_order != sort_order {
                    writes.push(CategoryWrite {
                        slug: slug.to_owned(),
                        renamed_from: (found.name.trim() != name)
                            .then(|| found.name.trim().to_owned()),
                        name,
                        sort_order,
                    });
                }
            }
            None => {
                if let Some(same) = current.iter().find(|known| known.name.trim() == name) {
                    if placed.contains(&same.slug)
                        || wanted
                            .iter()
                            .any(|w| w.slug.as_deref() == Some(same.slug.as_str()))
                    {
                        return Err(format!("「{name}」は、もうあります"));
                    }
                    placed.insert(same.slug.clone());
                    if same.sort_order != sort_order {
                        writes.push(CategoryWrite {
                            slug: same.slug.clone(),
                            name,
                            sort_order,
                            renamed_from: None,
                        });
                    }
                } else {
                    // 名前を変えたカテゴリが元の名前の slug を持っていることがあるので、空いているものを選ぶ。
                    let slug = unused_slug(&name, |slug| {
                        current.iter().any(|known| known.slug == slug)
                            || writes.iter().any(|write| write.slug == slug)
                    });
                    writes.push(CategoryWrite {
                        slug,
                        name,
                        sort_order,
                        renamed_from: None,
                    });
                }
            }
        }
    }
    let mut next = wanted.len() as i32;
    for known in sorted(current.to_vec()) {
        if placed.contains(&known.slug) {
            continue;
        }
        if names.contains(known.name.trim()) {
            return Err(format!("「{}」は、もうあります", known.name.trim()));
        }
        if known.sort_order != next {
            writes.push(CategoryWrite {
                slug: known.slug.clone(),
                name: known.name.clone(),
                sort_order: next,
                renamed_from: None,
            });
        }
        next += 1;
    }
    Ok(writes)
}

/// `GET /v1/menu/categories`：並び順のカテゴリ。
pub async fn list_categories(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<CategoryListResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let categories = state.field.list_categories(credentials.as_field()).await?;
    Ok(Json(response(categories)))
}

/// `PUT /v1/menu/categories`：並べたい順に送ると、足す・名前を変える・並べ替えるをまとめて行う。
pub async fn put_categories(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<CategoryOrderRequest>,
) -> Result<Json<CategoryListResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let current = state.field.list_categories(credentials.as_field()).await?;
    let writes = plan(&current, &input.categories).map_err(ApiError::bad_request)?;
    let renamed = writes.iter().any(|write| write.renamed_from.is_some());
    let items = if renamed {
        state
            .field
            .list_all_menu_items(credentials.as_field())
            .await?
    } else {
        Vec::new()
    };
    for write in &writes {
        let saved = state
            .field
            .put_category(
                credentials.as_field(),
                &write.slug,
                &write.name,
                write.sort_order,
            )
            .await?;
        if let Some(old) = &write.renamed_from {
            for item in items
                .iter()
                .filter(|item| item.category.as_deref().map(str::trim) == Some(old.as_str()))
            {
                state
                    .field
                    .set_menu_item_category(
                        credentials.as_field(),
                        &item.id,
                        &write.name,
                        &saved.id,
                    )
                    .await?;
            }
        }
    }
    let categories = state.field.list_categories(credentials.as_field()).await?;
    Ok(Json(response(categories)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::field::menu_category_slug;

    fn known(slug: &str, name: &str, sort_order: i32) -> StorefrontCategory {
        StorefrontCategory {
            id: format!("cat_{slug}"),
            name: name.to_owned(),
            sort_order,
            slug: slug.to_owned(),
        }
    }

    fn wanted(slug: Option<&str>, name: &str) -> WantedCategory {
        WantedCategory {
            slug: slug.map(str::to_owned),
            name: name.to_owned(),
        }
    }

    #[test]
    fn unchanged_categories_send_nothing() {
        let current = [known("drink", "ドリンク", 0), known("food", "フード", 1)];
        let writes = plan(
            &current,
            &[
                wanted(Some("drink"), "ドリンク"),
                wanted(Some("food"), "フード"),
            ],
        )
        .unwrap();
        assert!(writes.is_empty());
    }

    #[test]
    fn rename_reorder_and_add_at_once() {
        let current = [known("drink", "ドリンク", 0), known("food", "フード", 1)];
        let writes = plan(
            &current,
            &[
                wanted(Some("food"), "フード"),
                wanted(Some("drink"), " 飲みもの "),
                wanted(None, "季節限定"),
            ],
        )
        .unwrap();
        assert_eq!(
            writes[0],
            CategoryWrite {
                slug: "food".into(),
                name: "フード".into(),
                sort_order: 0,
                renamed_from: None
            }
        );
        assert_eq!(
            writes[1],
            CategoryWrite {
                slug: "drink".into(),
                name: "飲みもの".into(),
                sort_order: 1,
                renamed_from: Some("ドリンク".into())
            }
        );
        assert_eq!(writes[2].name, "季節限定");
        assert_eq!(writes[2].slug, menu_category_slug("季節限定"));
        assert_eq!(writes[2].sort_order, 2);
    }

    #[test]
    fn categories_left_out_follow_the_listed_ones() {
        let current = [
            known("drink", "ドリンク", 0),
            known("food", "フード", 1),
            known("other", "その他", 2),
        ];
        let writes = plan(&current, &[wanted(Some("other"), "その他")]).unwrap();
        let orders: Vec<(&str, i32)> = writes
            .iter()
            .map(|w| (w.slug.as_str(), w.sort_order))
            .collect();
        assert_eq!(orders, [("other", 0), ("drink", 1), ("food", 2)]);
    }

    #[test]
    fn bad_lists_are_refused() {
        let current = [known("drink", "ドリンク", 0)];
        assert!(plan(&current, &[wanted(None, " ")]).is_err());
        assert!(plan(&current, &[wanted(None, "フード"), wanted(None, "フード")]).is_err());
        assert!(plan(
            &current,
            &[wanted(Some("drink"), "ドリンク"), wanted(None, "ドリンク")]
        )
        .is_err());
        assert!(plan(&current, &[wanted(Some("gone"), "消えた")]).is_err());
        // 既にある名前を新しい行で書いたら、その分類を使う。
        let writes = plan(
            &current,
            &[wanted(None, "フード"), wanted(None, "ドリンク")],
        )
        .unwrap();
        assert_eq!(writes.last().unwrap().slug, "drink");
        assert_eq!(writes.last().unwrap().sort_order, 1);
    }

    #[test]
    fn a_new_category_does_not_take_the_slug_a_renamed_one_kept() {
        // 「ドリンク」を「飲みもの」に変えたあと、「ドリンク」をもう一度足す。
        let current = vec![known(&menu_category_slug("ドリンク"), "飲みもの", 0)];
        let writes = plan(
            &current,
            &[
                WantedCategory {
                    slug: Some(menu_category_slug("ドリンク")),
                    name: "飲みもの".into(),
                },
                WantedCategory {
                    slug: None,
                    name: "ドリンク".into(),
                },
            ],
        )
        .unwrap();
        assert_eq!(writes.len(), 1);
        assert_ne!(writes[0].slug, menu_category_slug("ドリンク"));
        assert_eq!(writes[0].name, "ドリンク");
    }
}
