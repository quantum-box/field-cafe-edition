//! メニューのカテゴリそのものを整える画面（足す・名前を変える・並べ替える）。
//!
//! 並べたい順に全部を送り、Cafe API が変わったものだけを Field へ書く。名前を変えると、
//! そのカテゴリに入っているメニューも新しい名前になる。Field に分類を消す手段が無いので、
//! 消すボタンは置かない（使わないカテゴリは、メニューが無ければお客さまには出ない）。

use serde_json::{Value, json};

use super::*;
use crate::staff::{button_style, button_text_style};

#[derive(Clone, Debug, Default, PartialEq)]
struct Row {
    key: usize,
    /// 登録済みのカテゴリの鍵。これから足すものは空。
    slug: String,
    name: String,
}

fn new_key() -> usize {
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

fn rows_of(saved: &Value) -> Result<Vec<Row>, String> {
    let list = saved["categories"]
        .as_array()
        .ok_or_else(|| "カテゴリを読み取れませんでした".to_owned())?;
    Ok(list
        .iter()
        .map(|category| Row {
            key: new_key(),
            slug: category["slug"].as_str().unwrap_or_default().to_owned(),
            name: category["name"].as_str().unwrap_or_default().to_owned(),
        })
        .collect())
}

/// 送る本文。空の名前と、同じ名前の重なりは画面で断る。
fn save_body(rows: &[Row]) -> Result<Value, String> {
    let mut seen = Vec::new();
    let mut list = Vec::new();
    for row in rows {
        let name = row.name.trim();
        if name.is_empty() {
            return Err("名前のないカテゴリがあります".into());
        }
        if seen.contains(&name) {
            return Err(format!("「{name}」が 2 つあります"));
        }
        seen.push(name);
        list.push(json!({
            "slug": (!row.slug.is_empty()).then(|| row.slug.clone()),
            "name": name,
        }));
    }
    Ok(json!({ "categories": list }))
}

/// 名前を変えたカテゴリの（前の名前, 新しい名前）。鍵（slug）で突き合わせる。
fn renames(before: &[Row], after: &[Row]) -> Vec<(String, String)> {
    after
        .iter()
        .filter_map(|row| {
            let old = before
                .iter()
                .find(|old| !old.slug.is_empty() && old.slug == row.slug)?;
            (old.name.trim() != row.name.trim())
                .then(|| (old.name.trim().to_owned(), row.name.trim().to_owned()))
        })
        .collect()
}

/// 保存したあとに、開いている画面へ返すもの。
#[derive(Clone, Debug, Default)]
pub struct SavedCategories {
    /// 並び順のカテゴリ名。
    pub names: Vec<String>,
    /// 名前を変えたもの（前の名前, 新しい名前）。
    pub renamed: Vec<(String, String)>,
}

/// `index` の行を `step`（-1 で上、1 で下）だけ動かす。端なら動かさない。
fn moved(mut rows: Vec<Row>, key: usize, step: isize) -> Vec<Row> {
    if let Some(index) = rows.iter().position(|row| row.key == key) {
        let target = index as isize + step;
        if (0..rows.len() as isize).contains(&target) {
            rows.swap(index, target as usize);
        }
    }
    rows
}

#[component]
pub fn category_editor(
    token: RwSignal<Option<String>>,
    tenant: RwSignal<Option<Tenant>>,
    on_close: Callback<()>,
    on_saved: Callback<SavedCategories>,
) -> Element {
    let rows = signal(None::<Vec<Row>>);
    let loaded = signal(Vec::<Row>::new());
    let busy = signal(false);
    let error = signal(String::new());
    let load = Callback::new(move |_: ()| {
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        error.set(String::new());
        spawn_local(async move {
            let result = authed(token, move |access| api::fetch_categories(access, &current)).await;
            match result.and_then(|saved| rows_of(&saved)) {
                Ok(list) => {
                    loaded.set(list.clone());
                    rows.set(Some(list));
                }
                Err(message) => error.set(message),
            }
        });
    });
    load.call();

    let save = Callback::new(move |_: ()| {
        if busy.get_untracked() {
            return;
        }
        let (Some(current), Some(list)) = (tenant.get_untracked(), rows.get_untracked()) else {
            return;
        };
        let body = match save_body(&list) {
            Ok(body) => body,
            Err(message) => return error.set(message),
        };
        busy.set(true);
        error.set(String::new());
        spawn_local(async move {
            let result = authed(token, move |access| {
                api::save_categories(access, &current, &body)
            })
            .await;
            busy.set(false);
            match result.and_then(|saved| rows_of(&saved)) {
                Ok(list) => on_saved.run(SavedCategories {
                    renamed: renames(&loaded.get_untracked(), &list),
                    names: list.into_iter().map(|row| row.name).collect(),
                }),
                Err(message) => error.set(message),
            }
        });
    });

    render! {
        View(style: screen_style().background_color(hex(SYSTEM_BACKGROUND))) {
            NavBar(
                title: "カテゴリを整える",
                back_label: "戻る",
                on_back: move |_| {
                    if !busy.get_untracked() {
                        on_close.call();
                    }
                },
                action_label: "保存".to_owned(),
                on_action: move |_| save.call(),
            )
            ScrollView(style: scroll_style()) {
                View(style: scroll_content_style()) {
                    Show(when: move || busy.get()) {
                        Notice(message: "保存しています…")
                    }
                    Show(when: move || !error.get().is_empty()) {
                        ErrorNotice(message: computed(move || error.get()))
                    }
                    Show(when: move || rows.with(Option::is_none) && error.get().is_empty()) {
                        Notice(message: "カテゴリを読み込んでいます…")
                    }
                    SectionHeader(title: "上から順に、お客さまの注文画面に並びます")
                    Show(when: move || rows.with(Option::is_some)) {
                        View(style: group_style()) {
                            ForEach(
                                each: move || rows.get().unwrap_or_default(),
                                key: |row: &Row| row.key,
                                children: move |row: ReadSignal<Row>| {
                                    render! { CategoryRow(rows: rows, row: row.get_untracked()) }
                                },
                            )
                            View(
                                style: form_row_style().height(px(48)),
                                on_tap: move |_| rows.update(|list| {
                                    list.get_or_insert_with(Vec::new).push(Row { key: new_key(), ..Row::default() });
                                }),
                            ) {
                                Text(value: "＋ カテゴリを足す", style: css!(color: hex(TINT), font_size: px(17)))
                            }
                        }
                    }
                    Text(
                        value: "名前を変えると、そのカテゴリのメニューも新しい名前になります。",
                        style: css!(color: hex(SECONDARY_LABEL), font_size: px(13), padding: (px(8), px(16), px(0), px(16))),
                    )
                    View(style: css!(padding: (px(24), px(16), px(0), px(16)))) {
                        View(
                            style: computed(move || button_style(TINT, !busy.get())),
                            on_tap: move |_| save.call(),
                        ) {
                            Text(value: "保存", style: button_text_style())
                        }
                    }
                    View(style: css!(height: px(TAB_BAR_SPACE)))
                }
            }
        }
    }
}

fn arrow_style() -> Css {
    css!(
        display: Display::Flex,
        flex_direction: FlexDirection::Row,
        justify_content: JustifyContent::Center,
        align_items: AlignItems::Center,
        width: px(44),
        height: px(48),
        flex_shrink: 0.0,
    )
}

#[component]
fn category_row(rows: RwSignal<Option<Vec<Row>>>, row: Row) -> Element {
    let key = row.key;
    let fresh = row.slug.is_empty() && row.name.is_empty();
    let name = signal(row.name.clone());
    effect(move || {
        let name = name.get();
        rows.update(|list| {
            if let Some(row) = list.iter_mut().flatten().find(|row| row.key == key) {
                row.name = name;
            }
        });
    });
    let shift = move |step: isize| {
        rows.update(|list| {
            if let Some(current) = list.take() {
                *list = Some(moved(current, key, step));
            }
        })
    };
    render! {
        View(style: form_row_style().flex_direction(FlexDirection::Row).align_items(AlignItems::Center).border_bottom(hairline())) {
            Input(
                text: name,
                placeholder: "カテゴリ名（例：季節限定）",
                return_key: ReturnKey::Done,
                auto_focus: fresh,
                style: css!(height: px(48), font_size: px(17), color: hex(LABEL), flex_grow: 1.0).flex_basis(px(0)),
            )
            View(style: arrow_style(), on_tap: move |_| shift(-1)) {
                Text(value: "↑", style: css!(color: hex(TINT), font_size: px(20)))
            }
            View(style: arrow_style(), on_tap: move |_| shift(1)) {
                Text(value: "↓", style: css!(color: hex(TINT), font_size: px(20)))
            }
            Show(when: move || fresh) {
                View(
                    style: arrow_style().width(px(56)),
                    on_tap: move |_| rows.update(|list| {
                        if let Some(list) = list {
                            list.retain(|row| row.key != key);
                        }
                    }),
                ) {
                    Text(value: "外す", style: css!(color: hex(RED), font_size: px(15)))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(slug: &str, name: &str) -> Row {
        Row {
            key: new_key(),
            slug: slug.to_owned(),
            name: name.to_owned(),
        }
    }

    #[test]
    fn saved_categories_fill_the_rows_in_order() {
        let saved = json!({ "categories": [
            { "id": "cat_1", "slug": "drink", "name": "ドリンク", "sortOrder": 0 },
            { "id": "cat_2", "slug": "food", "name": "フード", "sortOrder": 1 },
        ]});
        let names: Vec<String> = rows_of(&saved)
            .unwrap()
            .into_iter()
            .map(|r| r.name)
            .collect();
        assert_eq!(names, ["ドリンク", "フード"]);
        assert!(rows_of(&json!({})).is_err());
    }

    #[test]
    fn rows_move_up_and_down_but_not_past_the_ends() {
        let rows = vec![row("a", "A"), row("b", "B"), row("c", "C")];
        let names = |rows: &[Row]| rows.iter().map(|r| r.name.clone()).collect::<Vec<_>>();
        let up = moved(rows.clone(), rows[2].key, -1);
        assert_eq!(names(&up), ["A", "C", "B"]);
        let still = moved(rows.clone(), rows[0].key, -1);
        assert_eq!(names(&still), ["A", "B", "C"]);
    }

    #[test]
    fn renames_are_matched_by_key() {
        let before = [row("drink", "ドリンク"), row("food", "フード")];
        let after = [
            row("food", "フード"),
            row("drink", "飲みもの"),
            row("new", "季節限定"),
        ];
        assert_eq!(
            renames(&before, &after),
            [("ドリンク".to_owned(), "飲みもの".to_owned())]
        );
    }

    #[test]
    fn the_body_keeps_keys_and_refuses_blanks_and_repeats() {
        let body = save_body(&[row("drink", " 飲みもの "), row("", "季節限定")]).unwrap();
        assert_eq!(
            body,
            json!({ "categories": [
                { "slug": "drink", "name": "飲みもの" },
                { "slug": null, "name": "季節限定" },
            ]})
        );
        assert!(save_body(&[row("", " ")]).is_err());
        assert!(save_body(&[row("a", "同じ"), row("", "同じ")]).is_err());
    }
}
