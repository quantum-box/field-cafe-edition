//! メニューを 1 件足す・直す・消す画面（desktop の MenuAdmin と同じ操作）。
//!
//! 名前・価格・カテゴリ・説明・公開だけを扱う。サイズやトッピング、販売期間、写真は
//! ここでは送らない（送らなければ Field 側のものがそのまま残る）ので、desktop で
//! 設定した内容をこの画面の保存が消すことはない。

use serde_json::{Value, json};

use super::*;
use crate::staff::{button_style, button_text_style, chip_style, chip_text_style};

/// 入力欄の中身。価格は打ったままの文字で持ち、保存するときに数にする。
#[derive(Clone, Debug, Default, PartialEq)]
struct Draft {
    name: String,
    price: String,
    category: String,
    description: String,
    published: bool,
}

/// 一覧の 1 件から入力欄の中身を作る。新規（`Null`）は空で、公開にしておく。
fn draft_of(item: &Value) -> Draft {
    let text = |key: &str| item[key].as_str().unwrap_or_default().trim().to_owned();
    Draft {
        name: text("name"),
        price: item["price"].as_i64().map(|yen| yen.to_string()).unwrap_or_default(),
        category: text("category"),
        description: text("description"),
        published: item["published"].as_bool().unwrap_or(true),
    }
}

/// 打った価格を円の整数にする。「¥1,200」「１２００円」も読む。
fn parse_price(raw: &str) -> Option<i64> {
    let digits: String = raw
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, ',' | '，' | '¥' | '￥' | '円'))
        .map(|c| match c {
            '０'..='９' => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
            other => other,
        })
        .collect();
    if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

/// 保存で送る本文。足りない・読めない入力は、画面に出す文言で断る。
fn save_body(draft: &Draft) -> Result<Value, String> {
    let name = draft.name.trim();
    if name.is_empty() {
        return Err("メニュー名を入力してください".into());
    }
    let price = parse_price(&draft.price).ok_or("価格は 0 円以上の数字で入力してください")?;
    let optional = |text: &str| match text.trim() {
        "" => Value::Null,
        text => Value::String(text.to_owned()),
    };
    Ok(json!({
        "name": name,
        "description": optional(&draft.description),
        "price": price,
        "category": optional(&draft.category),
        "published": draft.published,
    }))
}

/// 一覧に出てくるカテゴリ名（出てきた順、重複なし）。入力の候補に出す。
pub fn categories(items: &[Value]) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for item in items {
        let name = item["category"].as_str().unwrap_or_default().trim();
        if !name.is_empty() && !names.iter().any(|known| known == name) {
            names.push(name.to_owned());
        }
    }
    names
}

/// 保存した 1 件を一覧に反映する。あれば差し替え、無ければ末尾に足す。
pub fn upsert(items: &mut Vec<Value>, saved: Value) {
    let id = features::id(&saved);
    match items.iter_mut().find(|item| features::id(item) == id) {
        Some(item) => *item = saved,
        None => items.push(saved),
    }
}

fn field_style() -> Css {
    css!(
        height: px(48),
        font_size: px(17),
        padding_right: px(16),
        background_color: Color::rgba(0, 0, 0, 0.0),
        color: hex(LABEL),
    )
}

#[component]
pub fn menu_editor(
    token: RwSignal<Option<String>>,
    tenant: RwSignal<Option<Tenant>>,
    /// 直す 1 件。`Null` なら新しく足す。
    item: Value,
    categories: Vec<String>,
    on_close: Callback<()>,
    on_saved: Callback<Value>,
    on_deleted: Callback<String>,
) -> Element {
    let id = features::id(&item);
    let is_new = id.is_empty();
    let draft = draft_of(&item);
    let name = signal(draft.name);
    let price = signal(draft.price);
    let category = signal(draft.category);
    let description = signal(draft.description);
    let published = signal(draft.published);
    let busy = signal(false);
    let error = signal(String::new());
    // 「削除」を 1 回押すと確認を出す。もう 1 回押して初めて消す。
    let confirming_delete = signal(false);
    let keyboard = signal(0.0_f32);
    let has_categories = !categories.is_empty();
    let categories = signal(categories.clone());

    // 入力中に右へ引いて戻ると打った内容が消えるので、この画面の間は止める。
    if let Some(back) = use_context::<BackSwipe>() {
        let behind = back.target.get_untracked();
        back.target.set(None);
        on_cleanup(move || {
            // 後ろの詳細も一緒に閉じたあとなら、戻す先はもう無い。
            let still_open = behind.filter(|selected| selected.with_untracked(Option::is_some));
            back.target.set(still_open);
        });
    }

    let save_id = id.clone();
    let save = Callback::new(move |_: ()| {
        if busy.get_untracked() {
            return;
        }
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        let body = match save_body(&Draft {
            name: name.get_untracked(),
            price: price.get_untracked(),
            category: category.get_untracked(),
            description: description.get_untracked(),
            published: published.get_untracked(),
        }) {
            Ok(body) => body,
            Err(message) => return error.set(message),
        };
        busy.set(true);
        error.set(String::new());
        let id = save_id.clone();
        spawn_local(async move {
            let result = authed(token, move |access| {
                let id = (!id.is_empty()).then_some(id.as_str());
                api::save_menu_item(access, &current, id, &body)
            })
            .await;
            busy.set(false);
            match result {
                Ok(saved) if saved.is_object() => on_saved.run(saved),
                Ok(_) => error.set("応答の形が想定と違います".to_owned()),
                Err(message) => error.set(message),
            }
        });
    });

    let delete_id = id.clone();
    let delete = Callback::new(move |_: ()| {
        if busy.get_untracked() {
            return;
        }
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        busy.set(true);
        error.set(String::new());
        let id = delete_id.clone();
        spawn_local(async move {
            let for_call = id.clone();
            let result =
                authed(token, move |access| api::delete_menu_item(access, &current, &for_call)).await;
            busy.set(false);
            match result {
                Ok(()) => on_deleted.run(id),
                Err(message) => {
                    confirming_delete.set(false);
                    error.set(message);
                }
            }
        });
    });

    render! {
        View(style: screen_style().background_color(hex(SYSTEM_BACKGROUND))) {
            NavBar(
                title: if is_new { "メニューを追加" } else { "メニューを編集" },
                back_label: "キャンセル",
                on_back: move |_| {
                    if !busy.get_untracked() {
                        on_close.call();
                    }
                },
                action_label: "保存",
                on_action: move |_| save.call(),
            )
            KeyboardObserver(on_change: move |height: f32| keyboard.set(height))
            ScrollView(style: scroll_style()) {
                View(style: scroll_content_style()) {
                    Show(when: move || busy.get()) {
                        Notice(message: "送信中…")
                    }
                    Show(when: move || !error.get().is_empty()) {
                        ErrorNotice(message: computed(move || error.get()))
                    }
                    SectionHeader(title: "メニュー名・価格")
                    View(style: group_style()) {
                        View(style: form_row_style().border_bottom(hairline())) {
                            Input(
                                text: name,
                                placeholder: "メニュー名",
                                return_key: ReturnKey::Next,
                                auto_focus: is_new,
                                style: field_style(),
                            )
                        }
                        View(style: form_row_style()) {
                            Input(
                                text: price,
                                placeholder: "価格（円）",
                                keyboard_type: KeyboardType::Number,
                                style: field_style(),
                            )
                        }
                    }
                    SectionHeader(title: "カテゴリ")
                    View(style: group_style()) {
                        View(style: form_row_style()) {
                            Input(
                                text: category,
                                placeholder: "カテゴリ（空でもよい）",
                                return_key: ReturnKey::Next,
                                style: field_style(),
                            )
                        }
                    }
                    Show(when: move || has_categories) {
                        ScrollView(
                            axis: ScrollAxis::Horizontal,
                            style: css!(height: px(32), flex_shrink: 0.0, margin_top: px(8)),
                        ) {
                            View(
                                style: css!(
                                    display: Display::Flex,
                                    flex_direction: FlexDirection::Row,
                                    gap: px(8),
                                    padding: (px(0), px(16)),
                                ),
                            ) {
                                ForEach(
                                    each: move || categories.get(),
                                    key: |name: &String| name.clone(),
                                    children: move |name: ReadSignal<String>| {
                                        let name = name.get_untracked();
                                        let for_style = name.clone();
                                        let for_text = name.clone();
                                        let for_tap = name.clone();
                                        render! {
                                            View(
                                                style: computed(move || {
                                                    chip_style(category.get().trim() == for_style)
                                                }),
                                                on_tap: move |_| category.set(for_tap.clone()),
                                            ) {
                                                Text(
                                                    value: name,
                                                    max_lines: 1u32,
                                                    style: computed(move || {
                                                        chip_text_style(category.get().trim() == for_text)
                                                    }),
                                                )
                                            }
                                        }
                                    },
                                )
                            }
                        }
                    }
                    SectionHeader(title: "説明")
                    View(style: group_style()) {
                        View(style: form_row_style()) {
                            Input(
                                text: description,
                                placeholder: "説明（空でもよい）",
                                return_key: ReturnKey::Done,
                                style: field_style(),
                            )
                        }
                    }
                    SectionHeader(title: "お客さまへの公開")
                    View(
                        style: css!(
                            display: Display::Flex,
                            flex_direction: FlexDirection::Row,
                            gap: px(8),
                            padding: (px(0), px(16)),
                        ),
                    ) {
                        View(
                            style: computed(move || chip_style(published.get())),
                            on_tap: move |_| published.set(true),
                        ) {
                            Text(value: "公開する", style: computed(move || chip_text_style(published.get())))
                        }
                        View(
                            style: computed(move || chip_style(!published.get())),
                            on_tap: move |_| published.set(false),
                        ) {
                            Text(value: "非公開", style: computed(move || chip_text_style(!published.get())))
                        }
                    }
                    View(
                        style: css!(
                            display: Display::Flex,
                            flex_direction: FlexDirection::Column,
                            gap: px(12),
                            padding: (px(32), px(16), px(0), px(16)),
                        ),
                    ) {
                        View(
                            style: computed(move || button_style(TINT, !busy.get())),
                            on_tap: move |_| save.call(),
                        ) {
                            Text(value: "保存", style: button_text_style())
                        }
                        Show(when: move || !is_new && !confirming_delete.get()) {
                            View(
                                style: css!(
                                    display: Display::Flex,
                                    flex_direction: FlexDirection::Row,
                                    justify_content: JustifyContent::Center,
                                    align_items: AlignItems::Center,
                                    height: px(48),
                                ),
                                on_tap: move |_| {
                                    if !busy.get_untracked() {
                                        confirming_delete.set(true);
                                    }
                                },
                            ) {
                                Text(
                                    value: "このメニューを削除",
                                    style: css!(color: hex(RED), font_size: px(17)),
                                )
                            }
                        }
                        Show(when: move || confirming_delete.get()) {
                            Text(
                                value: "削除すると元に戻せません。本当に削除しますか？",
                                style: css!(
                                    color: hex(SECONDARY_LABEL),
                                    font_size: px(15),
                                    text_align: TextAlign::Center,
                                    padding: (px(8), px(0), px(0), px(0)),
                                ),
                            )
                            // 縦に積むと、エラーの行が出たときに「やめる」がタブの帯に隠れる。
                            View(
                                style: css!(
                                    display: Display::Flex,
                                    flex_direction: FlexDirection::Row,
                                    gap: px(12),
                                ),
                            ) {
                                View(
                                    style: button_style(FILL, true).flex_grow(1.0).flex_basis(px(0)),
                                    on_tap: move |_| confirming_delete.set(false),
                                ) {
                                    Text(
                                        value: "やめる",
                                        style: css!(
                                            color: hex(TINT),
                                            font_size: px(17),
                                            font_weight: FontWeight::Numeric(600),
                                        ),
                                    )
                                }
                                View(
                                    style: computed(move || {
                                        button_style(RED, !busy.get()).flex_grow(1.0).flex_basis(px(0))
                                    }),
                                    on_tap: move |_| delete.call(),
                                ) {
                                    Text(value: "削除する", style: button_text_style())
                                }
                            }
                        }
                    }
                    // キーボードとタブの帯に隠れないだけの余白。
                    View(style: computed(move || css!(height: px(keyboard.get().max(0.0) + TAB_BAR_SPACE))))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(name: &str, price: &str) -> Draft {
        Draft { name: name.to_owned(), price: price.to_owned(), published: true, ..Draft::default() }
    }

    #[test]
    fn price_reads_what_staff_actually_type() {
        assert_eq!(parse_price("1200"), Some(1200));
        assert_eq!(parse_price(" ¥1,200 "), Some(1200));
        assert_eq!(parse_price("１２００円"), Some(1200));
        assert_eq!(parse_price("0"), Some(0));
        assert_eq!(parse_price(""), None);
        assert_eq!(parse_price("-100"), None);
        assert_eq!(parse_price("12.5"), None);
    }

    #[test]
    fn save_sends_only_the_fields_this_screen_edits() {
        let body = save_body(&Draft {
            name: " カフェラテ ".to_owned(),
            price: "580".to_owned(),
            category: "ドリンク".to_owned(),
            description: "  ".to_owned(),
            published: false,
        })
        .unwrap();
        assert_eq!(
            body,
            json!({
                "name": "カフェラテ",
                "description": null,
                "price": 580,
                "category": "ドリンク",
                "published": false,
            })
        );
    }

    #[test]
    fn save_refuses_a_missing_name_or_price() {
        assert!(save_body(&draft("", "500")).is_err());
        assert!(save_body(&draft("カフェラテ", "")).is_err());
        assert!(save_body(&draft("カフェラテ", "無料")).is_err());
    }

    #[test]
    fn an_existing_item_fills_the_form() {
        let item = json!({
            "id": "prod_1", "name": "抹茶ラテ", "price": 620,
            "category": "ドリンク", "description": null, "published": false,
        });
        assert_eq!(
            draft_of(&item),
            Draft {
                name: "抹茶ラテ".to_owned(),
                price: "620".to_owned(),
                category: "ドリンク".to_owned(),
                description: String::new(),
                published: false,
            }
        );
        assert_eq!(draft_of(&Value::Null), Draft { published: true, ..Draft::default() });
    }

    #[test]
    fn a_saved_item_replaces_its_row_or_joins_the_list() {
        let mut items = vec![json!({ "id": "a", "name": "旧" }), json!({ "id": "b", "name": "B" })];
        upsert(&mut items, json!({ "id": "a", "name": "新" }));
        upsert(&mut items, json!({ "id": "c", "name": "C" }));
        let names: Vec<&str> = items.iter().filter_map(|item| item["name"].as_str()).collect();
        assert_eq!(names, ["新", "B", "C"]);
    }

    #[test]
    fn category_suggestions_skip_blanks_and_repeats() {
        let items = vec![
            json!({ "category": "ドリンク" }),
            json!({ "category": " ドリンク " }),
            json!({ "category": "" }),
            json!({ "category": null }),
            json!({ "category": "フード" }),
        ];
        assert_eq!(categories(&items), ["ドリンク", "フード"]);
    }
}
