//! メニュー表（紙・黒板）の写真から、メニューをまとめて足す画面（desktop の MenuPhotoImport と同じ）。
//!
//! 写真を読み取った候補を並べ、直してから選んだものだけを登録する。登録したメニューは
//! 非公開にしておき、一覧で確かめてから公開してもらう（読み違いをお客さまに見せない）。

use serde_json::{Value, json};

use super::*;
use crate::staff::{button_style, button_text_style, chip_style, chip_text_style};

#[derive(Clone, Debug, Default, PartialEq)]
struct Row {
    key: usize,
    include: bool,
    name: String,
    price: String,
    category: String,
    description: String,
    /// 登録が済んだら、その 1 件。
    saved: bool,
    message: String,
}

fn new_key() -> usize {
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// 読み取った候補を行にする。値段が読めなかった行は空にして、打ってもらう。
fn rows_of(extracted: &Value) -> Result<Vec<Row>, String> {
    let list = extracted["candidates"]
        .as_array()
        .ok_or_else(|| "読み取った結果の形が想定と違います".to_owned())?;
    let text = |value: &Value| value.as_str().unwrap_or_default().trim().to_owned();
    Ok(list
        .iter()
        .map(|candidate| Row {
            key: new_key(),
            include: true,
            name: text(&candidate["name"]),
            price: candidate["price"]
                .as_i64()
                .map(|yen| yen.to_string())
                .unwrap_or_default(),
            category: text(&candidate["category"]),
            description: text(&candidate["description"]),
            ..Row::default()
        })
        .collect())
}

/// 1 行を登録する本文。非公開で作る。
fn row_body(row: &Row) -> Result<Value, String> {
    let name = row.name.trim();
    if name.is_empty() {
        return Err("名前のない行があります".into());
    }
    let price = crate::menu_editor::parse_price(&row.price)
        .ok_or_else(|| format!("「{name}」の価格を数字で入力してください"))?;
    let optional = |text: &str| match text.trim() {
        "" => Value::Null,
        text => Value::String(text.to_owned()),
    };
    Ok(json!({
        "name": name,
        "price": price,
        "category": optional(&row.category),
        "description": optional(&row.description),
        "published": false,
    }))
}

fn edit_row(rows: RwSignal<Vec<Row>>, key: usize, edit: impl FnOnce(&mut Row)) {
    rows.update(|list| {
        if let Some(row) = list.iter_mut().find(|row| row.key == key) {
            edit(row);
        }
    });
}

#[component]
pub fn menu_import(
    token: RwSignal<Option<String>>,
    tenant: RwSignal<Option<Tenant>>,
    on_close: Callback<()>,
    /// 登録できたメニュー（一覧に足す）。
    on_registered: Callback<Vec<Value>>,
) -> Element {
    let rows = signal(Vec::<Row>::new());
    let reading = signal(false);
    let registering = signal(false);
    let error = signal(String::new());
    let notice = signal(String::new());
    let registered = signal(Vec::<Value>::new());

    let on_photo = Callback::new(move |file: field_glass::PickedFile| {
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        if reading.get_untracked() || registering.get_untracked() {
            return;
        }
        reading.set(true);
        error.set(String::new());
        notice.set(String::new());
        spawn_local(async move {
            let result = authed(token, move |access| {
                let bytes = std::fs::read(&file.path)
                    .map_err(|e| format!("写真を読めませんでした: {e}"))?;
                if bytes.len() > 10 * 1024 * 1024 {
                    return Err("写真が大きすぎます（10MB まで）".to_owned());
                }
                api::extract_menu(access, &current, &file.content_type, &bytes)
            })
            .await;
            reading.set(false);
            match result.and_then(|extracted| rows_of(&extracted)) {
                Ok(list) if list.is_empty() => {
                    error.set("メニューを読み取れませんでした。明るく正面から撮った写真でもう一度お試しください".to_owned())
                }
                Ok(list) => rows.set(list),
                Err(message) => error.set(message),
            }
        });
    });

    let register = Callback::new(move |_: ()| {
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        if registering.get_untracked() || reading.get_untracked() {
            return;
        }
        let pending: Vec<Row> = rows
            .get_untracked()
            .into_iter()
            .filter(|row| row.include && !row.saved)
            .collect();
        if pending.is_empty() {
            return error.set("登録する行を選んでください".to_owned());
        }
        let mut bodies = Vec::new();
        for row in &pending {
            match row_body(row) {
                Ok(body) => bodies.push((row.key, body)),
                Err(message) => return error.set(message),
            }
        }
        registering.set(true);
        error.set(String::new());
        spawn_local(async move {
            let total = bodies.len();
            let mut saved_count = 0;
            for (key, body) in bodies {
                let for_call = current.clone();
                let result = authed(token, move |access| {
                    api::save_menu_item(access, &for_call, None, &body)
                })
                .await;
                match result {
                    Ok(saved) if saved.is_object() => {
                        saved_count += 1;
                        registered.update(|list| list.push(saved));
                        edit_row(rows, key, |row| {
                            row.saved = true;
                            row.message = String::new();
                        });
                    }
                    Ok(_) => edit_row(rows, key, |row| {
                        row.message = "応答の形が想定と違います".to_owned()
                    }),
                    Err(message) => edit_row(rows, key, |row| row.message = message),
                }
            }
            registering.set(false);
            if saved_count > 0 {
                notice.set(format!(
                    "{saved_count} 件を非公開で登録しました。一覧で確かめてから公開してください"
                ));
            }
            if saved_count < total {
                error.set(format!(
                    "{} 件を登録できませんでした。直してもう一度登録してください",
                    total - saved_count
                ));
            }
        });
    });

    let close = move || {
        if registering.get_untracked() {
            return;
        }
        let done = registered.get_untracked();
        if done.is_empty() {
            on_close.call();
        } else {
            on_registered.run(done);
        }
    };

    let pending_count = computed(move || {
        rows.with(|list| list.iter().filter(|row| row.include && !row.saved).count())
    });

    render! {
        View(style: screen_style().background_color(hex(SYSTEM_BACKGROUND))) {
            NavBar(
                title: "写真からまとめて追加",
                back_label: "戻る",
                on_back: move |_| close(),
                action_label: String::new(),
                on_action: move |_| {},
            )
            ScrollView(style: scroll_style()) {
                View(style: scroll_content_style()) {
                    Show(when: move || reading.get()) {
                        Notice(message: "写真を読み取っています…（30 秒ほどかかります）")
                    }
                    Show(when: move || registering.get()) {
                        Notice(message: "登録しています…")
                    }
                    Show(when: move || !error.get().is_empty()) {
                        ErrorNotice(message: computed(move || error.get()))
                    }
                    Show(when: move || !notice.get().is_empty()) {
                        Text(value: computed(move || notice.get()), style: css!(color: hex(SECONDARY_LABEL), font_size: px(15), padding: (px(8), px(16))))
                    }
                    View(style: form_row_style().flex_direction(FlexDirection::Row).align_items(AlignItems::Center).gap(px(12)).padding((px(12), px(16)))) {
                        AttachButton(
                            on_pick: move |file: field_glass::PickedFile| on_photo.run(file),
                            style: css!(width: px(40), height: px(40), flex_shrink: 0.0),
                        )
                        Text(
                            value: "＋で紙のメニュー表や黒板を撮ると、名前と価格を読み取ります。確かめて直してから登録します。登録したものは非公開です。",
                            style: css!(color: hex(SECONDARY_LABEL), font_size: px(14), flex_grow: 1.0).flex_basis(px(0)),
                        )
                    }
                    ForEach(
                        each: move || rows.get(),
                        key: |row: &Row| row.key,
                        children: move |row: ReadSignal<Row>| {
                            render! { CandidateCard(rows: rows, row: row.get_untracked()) }
                        },
                    )
                    Show(when: move || pending_count.get() > 0) {
                        View(style: css!(padding: (px(24), px(16), px(0), px(16)))) {
                            View(
                                style: computed(move || button_style(TINT, !registering.get() && !reading.get())),
                                on_tap: move |_| register.call(),
                            ) {
                                Text(
                                    value: computed(move || format!("選んだ {} 件を登録する", pending_count.get())),
                                    style: button_text_style(),
                                )
                            }
                        }
                    }
                    View(style: css!(height: px(TAB_BAR_SPACE)))
                }
            }
        }
    }
}

fn field_style() -> Css {
    css!(height: px(44), font_size: px(16), color: hex(LABEL), flex_grow: 1.0).flex_basis(px(0))
}

#[component]
fn candidate_card(rows: RwSignal<Vec<Row>>, row: Row) -> Element {
    let key = row.key;
    let name = signal(row.name.clone());
    let price = signal(row.price.clone());
    let category = signal(row.category.clone());
    effect(move || {
        let (name, price, category) = (name.get(), price.get(), category.get());
        edit_row(rows, key, |row| {
            row.name = name;
            row.price = price;
            row.category = category;
        });
    });
    let include =
        computed(move || rows.with(|list| list.iter().any(|row| row.key == key && row.include)));
    let saved =
        computed(move || rows.with(|list| list.iter().any(|row| row.key == key && row.saved)));
    let message = computed(move || {
        rows.with(|list| {
            list.iter()
                .find(|row| row.key == key)
                .map(|row| row.message.clone())
                .unwrap_or_default()
        })
    });
    render! {
        View(style: group_style().margin_top(px(12))) {
            View(style: form_row_style().flex_direction(FlexDirection::Row).align_items(AlignItems::Center).border_bottom(hairline())) {
                Input(text: name, placeholder: "メニュー名", style: field_style())
                Input(
                    text: price,
                    placeholder: "価格（円）",
                    keyboard_type: KeyboardType::Number,
                    style: css!(height: px(44), font_size: px(16), color: hex(LABEL), width: px(100), flex_shrink: 0.0),
                )
            }
            View(style: form_row_style().flex_direction(FlexDirection::Row).align_items(AlignItems::Center).gap(px(8))) {
                Input(text: category, placeholder: "カテゴリ（空でもよい）", style: field_style())
                Show(when: move || !saved.get()) {
                    View(
                        style: computed(move || chip_style(include.get())),
                        on_tap: move |_| edit_row(rows, key, |row| row.include = !row.include),
                    ) {
                        Text(
                            value: computed(move || if include.get() { "登録する" } else { "登録しない" }.to_owned()),
                            style: computed(move || chip_text_style(include.get())),
                        )
                    }
                }
                Show(when: move || saved.get()) {
                    Text(value: "登録済み", style: css!(color: hex(SECONDARY_LABEL), font_size: px(15)))
                }
            }
            Show(when: move || !message.get().is_empty()) {
                Text(
                    value: computed(move || message.get()),
                    style: css!(color: hex(RED), font_size: px(13), padding: (px(0), px(16), px(8), px(16))),
                )
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_become_rows_ready_to_check() {
        let extracted = json!({ "candidates": [
            { "name": "カフェラテ", "price": 550, "category": "ドリンク", "description": null },
            { "name": " 季節のタルト ", "price": null, "category": null, "description": "いちご" },
        ]});
        let rows = rows_of(&extracted).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|row| row.include && !row.saved));
        assert_eq!(rows[0].price, "550");
        assert_eq!(rows[1].name, "季節のタルト");
        assert_eq!(rows[1].price, "");
        assert!(rows_of(&json!({})).is_err());
    }

    #[test]
    fn a_row_is_registered_unpublished() {
        let row = Row {
            name: "カフェラテ".into(),
            price: "￥550".into(),
            category: "ドリンク".into(),
            ..Row::default()
        };
        assert_eq!(
            row_body(&row).unwrap(),
            json!({ "name": "カフェラテ", "price": 550, "category": "ドリンク", "description": null, "published": false })
        );
        assert!(
            row_body(&Row {
                name: "タルト".into(),
                ..Row::default()
            })
            .is_err()
        );
        assert!(
            row_body(&Row {
                price: "500".into(),
                ..Row::default()
            })
            .is_err()
        );
    }
}
