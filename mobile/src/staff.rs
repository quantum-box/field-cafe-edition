//! スタッフ向けの 2 画面。
//!
//! - 注文入力：メニューを押してカートに入れ、「決定」で開くダイアログに
//!   テーブル番号とメモを入れて注文を出す。
//!   上の検索欄とカテゴリのチップで、目当ての商品まで絞り込める
//!   （desktop の OrderPad をスマホ向けに絞ったもの）。
//! - 注文ボード：進行中の注文を 5 秒ごとに読み直し、ボタン 1 つで次の段階へ進める
//!   （desktop の OrderQueue と同じ。開きっぱなしで使う）。
//!   iPad では、どの画面でも左に今日の注文を新しい順に並べ、押すと右に詳細を出す。
//!   お渡しまで終わった注文も、その日のうちは左に残す。

pub(crate) mod discounts;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{Value, json};

use super::*;
use crate::board::{BoardStage, board_stages, board_step, default_board_stages};
use crate::order_store::{self, OrderStore};

/// 注文ボードを読み直す間隔（desktop の POLL_INTERVAL_MS と同じ）。
const POLL_INTERVAL: Duration = Duration::from_secs(5);

pub(crate) fn yen(amount: i64) -> String {
    let digits = amount.abs().to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    format!("{}¥{out}", if amount < 0 { "-" } else { "" })
}

/// 端末を識別する値（Field のカートはこれに紐づく）。人ではなく端末を表す。
fn session_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    format!("mobile-staff-{nanos:x}")
}

pub(crate) fn button_style(color: u32, enabled: bool) -> Css {
    css!(
        display: Display::Flex,
        flex_direction: FlexDirection::Row,
        justify_content: JustifyContent::Center,
        align_items: AlignItems::Center,
        height: px(48),
        border_radius: px(24),
        background_color: hex(color),
        opacity: if enabled { 1.0 } else { 0.4 },
    )
}

/// 白いカードでも、終わった注文のグレーのカードでも形が見えるボタン。下の色を少し濃くする。
fn on_card_button_style() -> Css {
    button_style(FILL, true).background_color(Color::rgba(120, 120, 128, 0.2))
}

pub(crate) fn button_text_style() -> Css {
    css!(
        color: Color::hex(0xFFFFFF),
        font_size: px(17),
        font_weight: FontWeight::Numeric(600),
    )
}

// ------------------------------------------------------------------ 注文入力

#[derive(Clone, Debug, PartialEq)]
struct MenuEntry {
    id: String,
    name: String,
    price: i64,
    category: String,
    orderable: bool,
    /// メニューに公開していない商品の、注文の品目に残る ID。
    sold_as: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
struct CartLine {
    /// 選んだときの商品名。メニューを取り直して商品が消えても、何を選んだか分かるようにする。
    #[serde(default)]
    name: String,
    product_id: String,
    quantity: u32,
    unit_price: i64,
    variant_id: Option<String>,
    option_ids: Vec<String>,
    choice_names: Vec<String>,
}

fn add_cart_line(cart: &mut Vec<CartLine>, line: CartLine) {
    if let Some(existing) = cart.iter_mut().find(|existing| {
        existing.product_id == line.product_id
            && existing.variant_id == line.variant_id
            && existing.option_ids == line.option_ids
    }) {
        existing.quantity += 1;
        existing.unit_price = line.unit_price;
        existing.choice_names = line.choice_names;
    } else {
        cart.push(line);
    }
}

/// カートの 1 行を見分ける印。同じ商品でも、選んだ種類・選択肢が違えば別の行。
fn cart_line_key(line: &CartLine) -> String {
    format!(
        "{}|{}|{}",
        line.product_id,
        line.variant_id.as_deref().unwrap_or_default(),
        line.option_ids.join(",")
    )
}

/// 送信ダイアログで、1 行の数を増やす・減らす。0 になった行は消す。
fn change_cart_line(cart: &mut Vec<CartLine>, key: &str, delta: i32) {
    let Some(pos) = cart.iter().position(|line| cart_line_key(line) == key) else {
        return;
    };
    let quantity = i64::from(cart[pos].quantity) + i64::from(delta);
    if quantity <= 0 {
        cart.remove(pos);
    } else {
        cart[pos].quantity = (quantity as u32).min(MAX_LINE_QUANTITY);
    }
}

/// 送信ダイアログの 1 行に出す名前（選択肢つき）。
fn cart_line_label(line: &CartLine) -> String {
    if line.choice_names.is_empty() {
        line.name.clone()
    } else {
        format!("{}（{}）", line.name, line.choice_names.join("・"))
    }
}

#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Choice {
    id: String,
    name: String,
    price_delta: i64,
}

#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChoiceGroup {
    id: String,
    name: String,
    selection_type: String,
    required: bool,
    min_select: usize,
    max_select: usize,
    options: Vec<Choice>,
}

impl ChoiceGroup {
    fn minimum(&self) -> usize {
        self.min_select.max(usize::from(self.required))
    }

    fn toggle(&self, selected: &mut Vec<String>, id: &str) {
        let single = self.selection_type == "single";
        if let Some(index) = selected.iter().position(|choice| choice == id) {
            if !single || self.minimum() == 0 {
                selected.remove(index);
            }
        } else if single {
            selected.clear();
            selected.push(id.to_owned());
        } else if self.max_select == 0 || selected.len() < self.max_select {
            selected.push(id.to_owned());
        }
    }
}

#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProductSelections {
    variants: Vec<Choice>,
    option_groups: Vec<ChoiceGroup>,
}

/// メモの長さの上限（サーバの備考の上限 MAX_NOTE_CHARS と同じ）。
const MAX_MEMO_CHARS: u32 = 200;

/// 注文の本文（`POST /v1/orders`）。テーブル番号が空ならお持ち帰りにする。
/// Field の注文には全体のメモが無いので、メモは全品目の備考として送る
/// （注文ボードと伝票では、それぞれの品目の下に出る）。
fn order_body(
    session_id: &str,
    cart: &[CartLine],
    table: &str,
    memo: &str,
    visit: Option<&str>,
    guests: &GuestTally,
) -> Value {
    let table = table.trim();
    let memo = memo.trim();
    let items: Vec<Value> = cart
        .iter()
        .map(|item| {
            let mut line = json!({ "productId": item.product_id, "quantity": item.quantity });
            if let Some(id) = &item.variant_id {
                line["variantId"] = json!(id);
            }
            if !item.option_ids.is_empty() {
                line["optionIds"] = json!(item.option_ids);
            }
            if !memo.is_empty() {
                line["note"] = json!(memo);
            }
            line
        })
        .collect();
    let mut body = json!({
        "sessionId": session_id,
        "channel": "staff",
        "fulfillmentMethod": if table.is_empty() { "pickup" } else { "dine_in" },
        "tableNumber": if table.is_empty() { Value::Null } else { json!(table) },
        "items": items,
    });
    // 来店区分と客層は任意。入れていなければ送らない。
    if let Some(visit) = visit {
        body["visitType"] = json!(visit);
    }
    let counts = guest_counts(guests);
    if !counts.is_empty() {
        body["guestCounts"] = json!(counts);
    }
    body
}

/// 来店区分（サーバの VisitType と同じ値, チップの文字）。
const VISIT_TYPES: [(&str, &str); 2] = [("new", "新規"), ("repeat", "既存")];

/// 客層の性別と年齢層（desktop の guestCounts.ts と同じ値と並び）。
const GUEST_GENDERS: [(&str, &str); 2] = [("male", "男性"), ("female", "女性")];
const GUEST_AGE_BANDS: [(&str, &str); 7] = [
    ("child", "子ども"),
    ("10s", "10代"),
    ("20s", "20代"),
    ("30s", "30代"),
    ("40s", "40代"),
    ("50s", "50代"),
    ("60plus", "60代〜"),
];

/// 客層の人数。`[性別][年齢層]` の順で、[`GUEST_GENDERS`] と [`GUEST_AGE_BANDS`] の並びに合わせる。
type GuestTally = [[u32; 7]; 2];

/// 客層の合計の上限（サーバの MAX_GUESTS と同じ）。
const MAX_GUESTS: u32 = 99;

fn guest_total(guests: &GuestTally) -> u32 {
    guests.iter().flatten().sum()
}

/// API へ送る形。0 人の組み合わせは落とす。
fn guest_counts(guests: &GuestTally) -> Vec<Value> {
    let mut counts = Vec::new();
    for (gender, row) in GUEST_GENDERS.iter().zip(guests) {
        for (band, count) in GUEST_AGE_BANDS.iter().zip(row) {
            if *count > 0 {
                counts.push(json!({ "gender": gender.0, "ageBand": band.0, "count": count }));
            }
        }
    }
    counts
}

/// 客層の 1 行（性別ごと）。年齢層のチップを押すたびに 1 人増える。
/// 減らす操作は置かず、間違えたら「客層をクリア」で入れ直す（片手で速く入れるため）。
fn guest_row(gender: usize, guests: RwSignal<GuestTally>) -> Element {
    render! {
        View(
            style: css!(
                display: Display::Flex,
                flex_direction: FlexDirection::Row,
                align_items: AlignItems::Center,
                gap: px(8),
                flex_shrink: 0.0,
            ),
        ) {
            Text(
                value: GUEST_GENDERS[gender].1,
                style: css!(color: hex(SECONDARY_LABEL), font_size: px(13), width: px(32), flex_shrink: 0.0),
            )
            ScrollView(
                axis: ScrollAxis::Horizontal,
                style: css!(height: px(32), flex_grow: 1.0, flex_shrink: 1.0),
            ) {
                View(
                    style: css!(display: Display::Flex, flex_direction: FlexDirection::Row, gap: px(8)),
                ) {
                    ForEach(
                        each: || (0..GUEST_AGE_BANDS.len()).collect::<Vec<usize>>(),
                        key: |band: &usize| *band,
                        children: move |band: ReadSignal<usize>| {
                            let band = band.get_untracked();
                            let count = computed(move || guests.get()[gender][band]);
                            render! {
                                View(
                                    style: computed(move || chip_style(count.get() > 0)),
                                    on_tap: move |_| guests.update(|tally| {
                                        if guest_total(tally) < MAX_GUESTS {
                                            tally[gender][band] += 1;
                                        }
                                    }),
                                ) {
                                    Text(
                                        value: computed(move || match count.get() {
                                            0 => GUEST_AGE_BANDS[band].1.to_owned(),
                                            n => format!("{} {n}", GUEST_AGE_BANDS[band].1),
                                        }),
                                        style: computed(move || chip_text_style(count.get() > 0)),
                                    )
                                }
                            }
                        },
                    )
                }
            }
        }
    }
}

/// 来店区分と客層の入力。送信のダイアログと、確定したあとの入力で同じものを使う。
#[component]
fn visit_and_guests(
    visit: RwSignal<Option<&'static str>>,
    guests: RwSignal<GuestTally>,
) -> Element {
    render! {
        View(
            style: css!(
                display: Display::Flex,
                flex_direction: FlexDirection::Column,
                gap: px(12),
                flex_shrink: 0.0,
            ),
        ) {
            // 来店区分。もう一度押すと「入力なし」に戻る。
            View(
                style: css!(
                    display: Display::Flex,
                    flex_direction: FlexDirection::Row,
                    align_items: AlignItems::Center,
                    gap: px(8),
                    flex_shrink: 0.0,
                ),
            ) {
                Text(
                    value: "来店",
                    style: css!(color: hex(SECONDARY_LABEL), font_size: px(13), width: px(32)),
                )
                View(
                    style: computed(move || chip_style(visit.get() == Some(VISIT_TYPES[0].0))),
                    on_tap: move |_| visit.update(|v| {
                        *v = if *v == Some(VISIT_TYPES[0].0) { None } else { Some(VISIT_TYPES[0].0) };
                    }),
                ) {
                    Text(
                        value: VISIT_TYPES[0].1,
                        style: computed(move || chip_text_style(visit.get() == Some(VISIT_TYPES[0].0))),
                    )
                }
                View(
                    style: computed(move || chip_style(visit.get() == Some(VISIT_TYPES[1].0))),
                    on_tap: move |_| visit.update(|v| {
                        *v = if *v == Some(VISIT_TYPES[1].0) { None } else { Some(VISIT_TYPES[1].0) };
                    }),
                ) {
                    Text(
                        value: VISIT_TYPES[1].1,
                        style: computed(move || chip_text_style(visit.get() == Some(VISIT_TYPES[1].0))),
                    )
                }
                View(style: css!(flex_grow: 1.0))
                Show(when: move || guest_total(&guests.get()) > 0) {
                    View(
                        style: chip_style(false),
                        on_tap: move |_| guests.set(GuestTally::default()),
                    ) {
                        Text(
                            value: computed(move || format!("客層 {}名をクリア", guest_total(&guests.get()))),
                            style: chip_text_style(false),
                        )
                    }
                }
            }
            // 客層。年齢層を押すたびに 1 人増える。
            { guest_row(0, guests) }
            { guest_row(1, guests) }
        }
    }
}

/// 品目の一覧の 1 行の高さ（−・＋のボタン 32 と行の間 8）。一覧の枠の高さを決めるのに使う。
const SUMMARY_LINE_HEIGHT: f32 = 40.0;

/// 送信ダイアログの −・＋ の丸いボタン。
fn dialog_step_style() -> Css {
    css!(
        width: px(32),
        height: px(32),
        border_radius: px(16),
        background_color: hex(FILL),
        display: Display::Flex,
        justify_content: JustifyContent::Center,
        align_items: AlignItems::Center,
        flex_shrink: 0.0,
    )
}

/// 送信ダイアログの、品目の一覧より下の高さ。合計（18）、入力欄 2 つ（44 × 2）、
/// 来店区分と客層 2 行（32 × 3）、その間のすき間（12 × 6）。
const DIALOG_FORM_HEIGHT: f32 = 18.0 + 44.0 * 2.0 + 32.0 * 3.0 + 12.0 * 6.0;

/// 確定したあとの入力の高さ。入力欄 2 つ、来店区分と客層 2 行、その間のすき間（12 × 4）。
const DETAILS_FORM_HEIGHT: f32 = 44.0 * 2.0 + 32.0 * 3.0 + 12.0 * 4.0;

fn dialog_input_style() -> Css {
    css!(
        height: px(44),
        flex_shrink: 0.0,
        padding: (px(0), px(12)),
        border_radius: px(10),
        background_color: hex(FILL),
        color: hex(LABEL),
        font_size: px(17),
    )
}

/// 覚えておくときの鍵（API のパス）。メニュー管理の一覧は、メニューの画面と同じ鍵で共有する。
/// 注文入力のメニュー。お客さまのメニューに公開していない商品（ドッグランの利用コースなど）も入る。
const MENU_PATH: &str = "/v1/menu?scope=staff";
const MENU_ITEMS_PATH: &str = "/v1/menu/items";
/// 進行中の注文と、今日お渡しまで終わった注文。
const TODAY_ORDERS_PATH: &str = "/v1/orders?scope=today";
/// 入力中の注文を覚えておく鍵（API のパスではない）。
const DRAFT_KEY: &str = "#order-draft";

/// カテゴリが分からない商品をまとめる見出し。
const UNCATEGORISED: &str = "その他";

/// `GET /v1/menu` の応答を読む。カテゴリが付いていない商品は `category` を空にしておき、
/// [`with_categories`] でメニュー管理のカテゴリを当てる。
fn parse_menu(body: &Value) -> Vec<MenuEntry> {
    let categories: std::collections::HashMap<String, String> = body["categories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| Some((c["id"].as_str()?.to_owned(), c["name"].as_str()?.to_owned())))
        .collect();
    body["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            Some(MenuEntry {
                id: item["id"].as_str()?.to_owned(),
                name: item["name"].as_str()?.to_owned(),
                price: item["price"].as_i64().unwrap_or_default(),
                category: item["categoryId"]
                    .as_str()
                    .and_then(|id| categories.get(id).cloned())
                    .unwrap_or_default(),
                orderable: item["orderable"].as_bool().unwrap_or(true),
                sold_as: item["storefrontProductId"].as_str().map(str::to_owned),
            })
        })
        .collect()
}

/// 注文用のメニューはカテゴリを持たないことがある。そのときはメニュー管理
/// （`GET /v1/menu/items`）のカテゴリ名を当てる（desktop の OrderPad と同じ）。
/// それでも分からない商品は「その他」にして最後へ回し、同じカテゴリの商品が
/// 続くように並べ直す（カテゴリは出てきた順）。
fn with_categories(mut menu: Vec<MenuEntry>, admin: &[Value]) -> Vec<MenuEntry> {
    for entry in &mut menu {
        if entry.category.is_empty() {
            entry.category = admin
                .iter()
                .find(|item| {
                    [&item["storefrontProductId"], &item["id"]]
                        .iter()
                        .any(|id| id.as_str() == Some(entry.id.as_str()))
                })
                .and_then(|item| item["category"].as_str())
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .unwrap_or(UNCATEGORISED)
                .to_owned();
        }
    }
    let order = category_names(&menu);
    menu.sort_by_key(|entry| {
        let position = order.iter().position(|name| *name == entry.category);
        (entry.category == UNCATEGORISED, position)
    });
    menu
}

/// メニューに出てくるカテゴリ名（出てきた順、重複なし）。
fn category_names(menu: &[MenuEntry]) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for entry in menu {
        if !names.contains(&entry.category) {
            names.push(entry.category.clone());
        }
    }
    names
}

/// 検索語とカテゴリで絞ったメニュー。検索は商品名とカテゴリ名の両方に当てる。
fn filter_menu(menu: &[MenuEntry], query: &str, category: Option<&str>) -> Vec<MenuEntry> {
    menu.iter()
        .filter(|entry| category.is_none_or(|name| entry.category == name))
        .filter(|entry| {
            search::matches(query, &entry.name) || search::matches(query, &entry.category)
        })
        .cloned()
        .collect()
}

/// カートが変わってから「おすすめ」を聞くまでの待ち時間。続けて足す間は聞かない。
const RECOMMENDATION_DELAY: Duration = Duration::from_millis(800);

/// 「おすすめ」を聞き直すかどうかの目印。数量だけが変わったときは聞き直さない
/// （1 回ごとに料金がかかるので、品目と人数が変わったときだけ）。
fn recommendation_key(cart: &[CartLine], guests: u32) -> String {
    let mut ids: Vec<&str> = cart.iter().map(|line| line.product_id.as_str()).collect();
    ids.sort_unstable();
    ids.dedup();
    format!("{}|{guests}", ids.join(","))
}

/// `POST /v1/menu/recommendations` の本文。候補は今のメニューの注文できる商品。
fn recommendation_request(menu: &[MenuEntry], cart: &[CartLine], guests: u32) -> Value {
    let category_of = |id: &str| {
        menu.iter()
            .find(|entry| entry.id == id)
            .map(|entry| entry.category.clone())
            .filter(|category| !category.is_empty())
    };
    let mut lines: Vec<Value> = Vec::new();
    let mut seen: Vec<&str> = Vec::new();
    for line in cart {
        if seen.contains(&line.product_id.as_str()) {
            continue;
        }
        seen.push(&line.product_id);
        let quantity: u32 = cart
            .iter()
            .filter(|other| other.product_id == line.product_id)
            .map(|other| other.quantity)
            .sum();
        lines.push(json!({"name": line.name, "category": category_of(&line.product_id), "quantity": quantity}));
    }
    let candidates: Vec<Value> = menu
        .iter()
        .filter(|entry| entry.orderable)
        .map(|entry| {
            json!({
                "id": entry.id,
                "name": entry.name,
                "category": (!entry.category.is_empty()).then(|| entry.category.clone()),
                "price": entry.price,
            })
        })
        .collect();
    let mut body = json!({"cart": lines, "candidates": candidates});
    if guests > 0 {
        body["guestCount"] = json!(guests);
    }
    body
}

/// AI の答えを、今のメニューの商品に直す。カートにある商品・注文できない商品は出さない。
fn recommended_entries(menu: &[MenuEntry], cart: &[CartLine], ids: &[String]) -> Vec<MenuEntry> {
    ids.iter()
        .filter(|id| !cart.iter().any(|line| &line.product_id == *id))
        .filter_map(|id| menu.iter().find(|entry| &entry.id == id && entry.orderable))
        .cloned()
        .collect()
}

pub(crate) fn chip_style(selected: bool) -> Css {
    css!(
        display: Display::Flex,
        flex_direction: FlexDirection::Row,
        align_items: AlignItems::Center,
        height: px(32),
        padding: (px(0), px(14)),
        border_radius: px(16),
        flex_shrink: 0.0,
        background_color: hex(if selected { TINT } else { FILL }),
    )
}

pub(crate) fn chip_text_style(selected: bool) -> Css {
    css!(
        color: if selected { Color::hex(0xFFFFFF) } else { hex(LABEL) },
        font_size: px(15),
        font_weight: FontWeight::Numeric(if selected { 600 } else { 400 }),
    )
}

/// 必須の選択（HOT・ICE など）を先に並べる。任意の選択が多い商品で下に隠れると、
/// 「追加」を押せない理由が画面から分からない。
fn required_first(mut groups: Vec<ChoiceGroup>) -> Vec<ChoiceGroup> {
    groups.sort_by_key(|group| group.minimum() == 0);
    groups
}

#[component]
fn option_picker(
    entry: MenuEntry,
    selections: ProductSelections,
    on_add: Callback<CartLine>,
    on_close: Callback<()>,
) -> Element {
    let entry = entry.clone();
    let selections = selections.clone();
    let has_variants = !selections.variants.is_empty();
    let mut groups = selections.option_groups;
    if has_variants {
        groups.insert(
            0,
            ChoiceGroup {
                id: String::new(),
                name: "サイズ・種類".into(),
                selection_type: "single".into(),
                required: true,
                min_select: 1,
                max_select: 1,
                options: selections.variants,
            },
        );
    }
    let groups = required_first(groups);
    let selected = signal(vec![Vec::<String>::new(); groups.len()]);
    let groups = Arc::new(groups);
    let for_rows = groups.clone();
    let for_confirm = groups.clone();
    let for_validation = groups.clone();
    let complete = computed(move || {
        selected.with(|ids| {
            for_validation
                .iter()
                .zip(ids)
                .all(|(group, choices)| choices.len() >= group.minimum())
        })
    });
    let title = entry.name.clone();
    let confirm = move || {
        if !complete.get_untracked() {
            return;
        }
        let ids = selected.get_untracked();
        let mut line = CartLine {
            name: entry.name.clone(),
            product_id: entry.id.clone(),
            quantity: 1,
            unit_price: entry.price,
            ..CartLine::default()
        };
        for (index, (group, ids)) in for_confirm.iter().zip(ids).enumerate() {
            for choice in group
                .options
                .iter()
                .filter(|choice| ids.contains(&choice.id))
            {
                if has_variants && index == 0 {
                    line.variant_id = Some(choice.id.clone());
                } else {
                    line.option_ids.push(choice.id.clone());
                }
                line.choice_names.push(choice.name.clone());
                line.unit_price += choice.price_delta;
            }
        }
        line.unit_price = line.unit_price.max(0);
        on_add.run(line);
    };

    #[cfg(target_os = "ios")]
    {
        let sections = computed(move || {
            selected.with(|ids| {
            let sections: Vec<Value> = for_rows.iter().zip(ids).enumerate().map(|(index, (group, selected))| {
                let title = if group.minimum() > 0 {
                    format!("{}（必須）", group.name)
                } else {
                    group.name.clone()
                };
                let rows: Vec<Value> = group.options.iter().enumerate().map(|(option_index, choice)| {
                    let subtitle = match choice.price_delta {
                        0 => String::new(),
                        delta if delta > 0 => format!("+{}", yen(delta)),
                        delta => yen(delta),
                    };
                    json!({
                        "key": format!("{index}:{option_index}"),
                        "title": choice.name,
                        "subtitle": subtitle,
                        "accessory": if selected.contains(&choice.id) { "check" } else { "none" },
                    })
                }).collect();
                json!({ "title": title, "rows": rows })
            }).collect();
            Value::Array(sections).to_string()
        })
        });
        render! {
            SystemSheet(
                open: computed(|| true),
                title: computed(move || title.clone()),
                sections: sections,
                search: computed(String::new),
                action: computed(|| "追加".to_owned()),
                action_enabled: complete,
                on_select: move |key: String| {
                    if key == "__confirm" {
                        confirm();
                    } else if let Some((group, option)) = key.split_once(':')
                        && let (Ok(group_index), Ok(option_index)) = (group.parse::<usize>(), option.parse::<usize>())
                        && let Some(group) = groups.get(group_index)
                        && let Some(choice) = group.options.get(option_index)
                    {
                        selected.update(|ids| group.toggle(&mut ids[group_index], &choice.id));
                    }
                },
                on_dismiss: on_close,
            )
        }
    }

    #[cfg(not(target_os = "ios"))]
    render! {
        View(
            style: css!(
                position: PositionKind::Absolute,
                top: px(0), bottom: px(0), left: px(0), right: px(0),
                background_color: Color::rgba(0, 0, 0, 0.4),
                padding: (px(72), px(24)),
                display: Display::Flex,
                flex_direction: FlexDirection::Column,
            ).z_index(20),
            on_tap_catch: |_| {},
        ) {
            View(style: css!(
                background_color: hex(FILL),
                border_radius: px(24),
                padding: px(16),
                gap: px(12),
                min_height: px(0),
                flex_shrink: 1.0,
                display: Display::Flex,
                flex_direction: FlexDirection::Column,
            )) {
                Text(value: title, style: css!(color: hex(LABEL), font_size: px(20)))
                ScrollView(style: css!(flex_shrink: 1.0, min_height: px(0))) {
                    View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Column, gap: px(10))) {
                        ForEach(
                            each: move || for_rows.iter().cloned().enumerate().collect::<Vec<_>>(),
                            key: |row: &(usize, ChoiceGroup)| row.1.id.clone(),
                            children: move |row: ReadSignal<(usize, ChoiceGroup)>| {
                                let (index, group) = row.get_untracked();
                                let for_toggle = group.clone();
                                let title = if group.minimum() > 0 { format!("{}（必須）", group.name) } else { group.name };
                                render! {
                                    View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Column, gap: px(6))) {
                                        Text(value: title, style: css!(color: hex(LABEL), font_size: px(16)))
                                        ForEach(
                                            each: move || group.options.clone(),
                                            key: |choice: &Choice| choice.id.clone(),
                                            children: move |choice: ReadSignal<Choice>| {
                                                let group = for_toggle.clone();
                                                let choice = choice.get_untracked();
                                                let id = choice.id;
                                                let for_selected = id.clone();
                                                let active = computed(move || selected.with(|ids| ids[index].contains(&for_selected)));
                                                let label = match choice.price_delta {
                                                    0 => choice.name,
                                                    delta if delta > 0 => format!("{} +{}", choice.name, yen(delta)),
                                                    delta => format!("{} {}", choice.name, yen(delta)),
                                                };
                                                render! {
                                                    View(
                                                        style: computed(move || chip_style(active.get())),
                                                        on_tap: move |_| selected.update(|ids| {
                                                            group.toggle(&mut ids[index], &id);
                                                    }),
                                                    ) {
                                                        Text(value: label, style: computed(move || chip_text_style(active.get())))
                                                    }
                                                }
                                            },
                                        )
                                    }
                                }
                            },
                        )
                    }
                }
                View(
                    style: computed(move || button_style(TINT, complete.get())),
                    on_tap: move |_| confirm(),
                ) {
                    Text(value: "追加する", style: button_text_style())
                }
                View(
                    style: chip_style(false),
                    on_tap: move |_| on_close.call(),
                ) {
                    Text(value: "キャンセル", style: chip_text_style(false))
                }
            }
        }
    }
}

/// 端末に覚えておく、入力中の注文。
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
struct Draft {
    #[serde(default)]
    discount: Option<discounts::Selection>,
    /// 入力を始めた日（日本時間）。次の日に、前の日の入力を出さないため。
    date: String,
    cart: Vec<CartLine>,
    table: String,
    memo: String,
    visit: Option<String>,
    guests: GuestTally,
    /// 送信の返事を待っている間に書いたもの。
    sending: bool,
}

impl Draft {
    /// 覚えておいた入力のうち、今日のもの。
    fn read(saved: Option<Value>, today: &str) -> Self {
        saved
            .and_then(|value| serde_json::from_value::<Draft>(value).ok())
            .filter(|draft| draft.date == today)
            .unwrap_or_default()
    }
}

/// 入力中の注文。ほかの画面へ移っても消えないよう、注文入力の画面ではなくホームが持つ。
/// アプリが閉じても残るよう、変わるたびに端末にも書く。
#[derive(Clone, Copy)]
pub struct Pad {
    catalog: RwSignal<Option<discounts::Catalog>>,
    catalog_generation: RwSignal<u64>,
    discount: RwSignal<Option<discounts::Selection>>,
    discount_error: RwSignal<String>,
    discount_notice: RwSignal<String>,
    pub(crate) manage_discounts: RwSignal<bool>,
    switch_rule: RwSignal<Option<String>>,

    token: RwSignal<Option<String>>,
    tenant: RwSignal<Option<Tenant>>,
    cart: RwSignal<Vec<CartLine>>,
    table: RwSignal<String>,
    memo: RwSignal<String>,
    /// 来店区分（新規／既存）と客層。どちらも任意で、ダイアログで入れる。
    visit: RwSignal<Option<&'static str>>,
    guests: RwSignal<GuestTally>,
    /// 「決定」を押すと開く、テーブル番号とメモのダイアログ。
    confirming: RwSignal<bool>,
    busy: RwSignal<bool>,
    error: RwSignal<String>,
    /// 受け付けた注文の知らせ。
    placed: RwSignal<String>,
    /// 検索語と、絞り込むカテゴリ名（None は「すべて」）。
    query: RwSignal<String>,
    category: RwSignal<Option<String>>,
    /// 今の入力がどの店のものか。読み出している間は None で、端末には書かない。
    loaded_for: RwSignal<Option<Tenant>>,
    /// 今の入力を始めた日。アプリを開いたまま日をまたいだとき、前の日の入力を出さないため。
    started_on: RwSignal<String>,
    /// 注文を受けるお店。選んでいれば注文に付ける。
    store: OrderStore,
    /// 送信の持ち主（ホーム）。画面の下で始めると、返事を待つ間にほかの画面へ移ったとき
    /// 送信の処理まで捨てられ、注文は入ったのに入力が残って二重に送れてしまう。
    owner: Option<whisker::Owner>,
}

/// 注文履歴の 1 件に出す操作。注文ボードと同じ「テーブル番号・客層・メモ」「数量の訂正」
/// を出す。ダイアログは [`BoardDialogs`] がスクロールの外に出す。
#[component]
pub fn history_order_actions(order: Value) -> Element {
    let Some(board) = use_context::<Board>() else {
        return render! { View() };
    };
    let cancelled = order["status"] == "cancelled";
    let amendable = can_amend(&order);
    let heading = signal(order_heading(&order));
    let id = signal(order["orderId"].as_str().unwrap_or_default().to_owned());
    render! {
        View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Column, gap: px(8))) {
            Show(when: move || !cancelled) {
                View(
                    style: on_card_button_style(),
                    on_tap: move |_| board.open_details(id.get_untracked(), heading.get_untracked()),
                ) {
                    Text(value: "テーブル番号・客層・メモを入力", style: css!(color: hex(LABEL), font_size: px(17)))
                }
            }
            Show(when: move || amendable) {
                View(
                    style: on_card_button_style(),
                    on_tap: move |_| board.open_edit(id.get_untracked(), heading.get_untracked()),
                ) {
                    Text(value: "注文の修正・追加", style: css!(color: hex(LABEL), font_size: px(17)))
                }
            }
        }
    }
}

/// 注文ボードの訂正・入力のダイアログ。注文ボード以外の画面（注文履歴）で使うとき。
#[component]
pub fn board_dialogs() -> Element {
    match use_context::<Board>() {
        // 開いている間だけ画面いっぱいの入れ物を置く（閉じているときに下の画面の操作を妨げない）。
        Some(board) => render! {
            Show(when: move || board.editing.with(Option::is_some) || board.detailing.with(Option::is_some) || board.discounting.with(Option::is_some)) {
                View(
                    style: css!(position: PositionKind::Absolute, top: px(0), bottom: px(0), left: px(0), right: px(0))
                        .z_index(20),
                ) {
                    AmendDialog(board: board)
                    DetailsDialog(board: board)
                    DiscountDialog(board: board)
                }
            }
        },
        None => render! { View() },
    }
}

/// 注文を受けた日（日本時間）の見出し。「12月13日（日）」。読めなければ空。
pub fn placed_day_label(order: &Value) -> String {
    use chrono::Datelike;
    order["placedAt"]
        .as_str()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .map(|t| {
            let day = t.with_timezone(&chrono::FixedOffset::east_opt(9 * 3600).unwrap());
            let week = ["月", "火", "水", "木", "金", "土", "日"]
                [day.weekday().num_days_from_monday() as usize];
            format!("{}年{}月{}日（{week}）", day.year(), day.month(), day.day())
        })
        .unwrap_or_default()
}

impl Pad {
    /// ホームの中で 1 回だけ呼ぶ。
    pub fn new(
        token: RwSignal<Option<String>>,
        tenant: RwSignal<Option<Tenant>>,
        store: OrderStore,
    ) -> Self {
        let pad = Self {
            catalog: signal(None),
            catalog_generation: signal(0),
            discount: signal(None),
            discount_error: signal(String::new()),
            discount_notice: signal(String::new()),
            manage_discounts: signal(false),
            switch_rule: signal(None),

            store,
            token,
            tenant,
            cart: signal(Vec::new()),
            table: signal(String::new()),
            memo: signal(String::new()),
            visit: signal(None),
            guests: signal(GuestTally::default()),
            confirming: signal(false),
            busy: signal(false),
            error: signal(String::new()),
            placed: signal(String::new()),
            query: signal(String::new()),
            category: signal(None),
            loaded_for: signal(None),
            started_on: signal(today_jst()),
            owner: whisker::Owner::current(),
        };
        let was_empty = std::cell::Cell::new(true);
        effect(move || {
            let Some(current) = pad.loaded_for.get() else {
                return;
            };
            let cart = pad.cart.get();
            // 商品を足しはじめた日を覚える。途中で直しても、日付は進めない。
            if was_empty.replace(cart.is_empty()) || cart.is_empty() {
                pad.started_on.set(today_jst());
            }
            let draft = Draft {
                discount: pad.discount.get(),
                date: pad.started_on.get_untracked(),
                cart,
                table: pad.table.get(),
                memo: pad.memo.get(),
                visit: pad.visit.get().map(str::to_owned),
                guests: pad.guests.get(),
                sending: pad.busy.get(),
            };
            if let Ok(value) = serde_json::to_value(draft) {
                cache::put(&current, DRAFT_KEY, &value);
            }
        });
        pad
    }

    /// 選んでいる店の入力を出す。同じ店の今日の入力が出ていれば何もしない。
    fn open(self) {
        let current = self.tenant.get_untracked();
        let same = self.loaded_for.with_untracked(|loaded| {
            loaded.as_ref().map(|tenant| &tenant.id) == current.as_ref().map(|tenant| &tenant.id)
        });
        let today = today_jst();
        // 送っている途中の注文は、日をまたいでも返事が来るまで触らない。
        if same
            && (self.busy.get_untracked() || self.started_on.with_untracked(|day| *day == today))
        {
            return;
        }
        self.loaded_for.set(None);
        let saved = current
            .as_ref()
            .and_then(|tenant| cache::get(tenant, DRAFT_KEY));
        let draft = Draft::read(saved, &today);
        self.error.set(if draft.sending && !draft.cart.is_empty() {
            "送信中にアプリが閉じました。注文の一覧に出ていれば受け付け済みです。出ていなければ、もう一度送ってください。"
                .to_owned()
        } else {
            String::new()
        });
        self.placed.set(String::new());
        self.confirming.set(false);
        self.query.set(String::new());
        self.category.set(None);
        self.visit.set(visit_value(draft.visit.as_deref()));
        self.discount.set(draft.discount);
        self.discount_notice.set(String::new());
        self.switch_rule.set(None);
        self.cart.set(draft.cart);
        self.table.set(draft.table);
        self.memo.set(draft.memo);
        self.guests.set(draft.guests);
        self.loaded_for.set(current);
    }

    fn clear(self) {
        self.discount.set(None);
        self.discount_notice.set(String::new());
        self.switch_rule.set(None);
        self.cart.set(Vec::new());
        self.table.set(String::new());
        self.memo.set(String::new());
        self.visit.set(None);
        self.guests.set(GuestTally::default());
        self.confirming.set(false);
    }

    /// 注文を出す。送っている間にほかの画面へ移っても、最後まで終わる。
    fn submit(self) {
        let Pad {
            token,
            tenant,
            cart,
            table,
            memo,
            visit,
            guests,
            busy,
            error,
            placed,
            loaded_for,
            owner,
            ..
        } = self;
        if busy.get_untracked() || cart.with_untracked(Vec::is_empty) {
            return;
        }
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        let mut body = order_body(
            &session_id(),
            &cart.get_untracked(),
            &table.get_untracked(),
            &memo.get_untracked(),
            visit.get_untracked(),
            &guests.get_untracked(),
        );
        match self.discount_body() {
            Ok(Some(d)) => body["counterDiscount"] = d,
            Ok(None) => {}
            Err(message) => return error.set(message),
        }
        // お店を選んでいれば、そのお店の注文にする（会計・締めがお店ごとに分かれる）。
        if let Some(store) = self.store.current_untracked() {
            body["storeId"] = json!(store.id);
        }
        busy.set(true);
        error.set(String::new());
        spawn_owned_by(owner, async move {
            let tenant_id = current.id.clone();
            let result = authed(token, move |access| {
                api::place_order(access, &current, &body)
            })
            .await;
            busy.set(false);
            // 待っている間に店を切り替えたら、切り替えた先の入力には触らない。
            if loaded_for.with_untracked(|now| now.as_ref().map(|t| &t.id) != Some(&tenant_id)) {
                return;
            }
            match result {
                Ok(order) => {
                    let number = order["orderNumber"].as_str().unwrap_or_default().to_owned();
                    placed.set(format!("注文 {number} を受け付けました"));
                    self.clear();
                }
                // 失敗したらダイアログは開いたままにして、そこにエラーを出す。
                Err(message) => {
                    error.set(message);
                    if self.discount.with_untracked(Option::is_some) {
                        self.load_discounts();
                    }
                }
            }
        });
    }
}

/// 保存してある客層を、入力の形にする。
fn guest_tally(counts: &Value) -> GuestTally {
    let mut tally = GuestTally::default();
    for entry in counts.as_array().into_iter().flatten() {
        let gender = GUEST_GENDERS
            .iter()
            .position(|gender| entry["gender"].as_str() == Some(gender.0));
        let band = GUEST_AGE_BANDS
            .iter()
            .position(|band| entry["ageBand"].as_str() == Some(band.0));
        if let (Some(gender), Some(band)) = (gender, band) {
            tally[gender][band] = entry["count"]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .unwrap_or_default();
        }
    }
    tally
}

/// 注文全体のメモ。全部の品目に同じメモが付いているときだけ返す。
fn shared_memo(order: &Value) -> String {
    let mut notes = order_items(order).map(|item| item["note"].as_str().unwrap_or_default());
    let first = notes.next().unwrap_or_default();
    if notes.all(|note| note == first) {
        first.to_owned()
    } else {
        String::new()
    }
}

/// 確定した注文に入れ直す本文（PUT /v1/orders/{id}/details）。`memo` は変えたときだけ渡す。
fn details_body(
    table: &str,
    visit: Option<&str>,
    guests: &GuestTally,
    memo: Option<&str>,
) -> Value {
    let table = table.trim();
    let mut body = json!({
        "tableNumber": if table.is_empty() { Value::Null } else { json!(table) },
        "visitType": visit,
        "guestCounts": guest_counts(guests),
    });
    if let Some(memo) = memo {
        body["note"] = json!(memo.trim());
    }
    body
}

/// 来店区分の値。知らない値は「入力なし」にする。
fn visit_value(value: Option<&str>) -> Option<&'static str> {
    VISIT_TYPES
        .iter()
        .map(|visit| visit.0)
        .find(|known| Some(*known) == value)
}

#[component]
pub fn order_pad(pad: Pad) -> Element {
    let Pad {
        token,
        tenant,
        cart,
        table,
        memo,
        visit,
        guests,
        confirming,
        busy,
        error,
        placed,
        query,
        category,
        ..
    } = pad;
    pad.open();
    effect(move || pad.load_discounts());
    effect(move || pad.sync_selection());

    // 受け付けた知らせは、次に開いたときまで残さない。
    on_cleanup(move || {
        if !busy.get_untracked() {
            placed.set(String::new());
        }
    });
    let menu = signal(Vec::<MenuEntry>::new());
    let loading = signal(true);
    let choosing = signal(None::<(MenuEntry, ProductSelections)>);
    let loading_choices = signal(false);
    // 一覧を指でスクロールしはじめたら、検索欄のキーボードを閉じる
    // （開いたままだと一覧の下半分が隠れる）。
    let search_input = InputRef::new();
    let table_input = InputRef::new();
    let memo_input = InputRef::new();
    let dragging = signal(false);
    // ダイアログはキーボードの上に収める（小さい画面で品目が多いと、メモ欄とボタンが隠れる）。
    let keyboard = signal(0.0_f32);
    let on_list_scroll = move |event: whisker::event::ScrollEvent| {
        let now = event.detail.is_dragging;
        if now && !dragging.get_untracked() {
            search_input.blur();
        }
        if now != dragging.get_untracked() {
            dragging.set(now);
        }
    };

    if let Some(current) = tenant.get_untracked() {
        // 前に読んだメニューがあれば、取り直しを待たずにすぐ出す。
        let cached_admin = match cache::get(&current, MENU_ITEMS_PATH) {
            Some(Value::Array(admin)) => admin,
            _ => Vec::new(),
        };
        if let Some(body) = cache::get(&current, MENU_PATH) {
            menu.set(with_categories(parse_menu(&body), &cached_admin));
            loading.set(false);
        }
        spawn_local(async move {
            let for_menu = current.clone();
            let result = authed(token, move |access| {
                let body = api::fetch_menu(access, &for_menu)?;
                cache::put(&for_menu, MENU_PATH, &body);
                Ok(body)
            })
            .await;
            loading.set(false);
            let parsed = match result {
                Ok(body) => parse_menu(&body),
                // 前のメニューを出せているなら、取り直せなくてもそのまま注文を取れる。
                Err(_) if !menu.with_untracked(Vec::is_empty) => return,
                Err(message) => return error.set(message),
            };
            // カテゴリが引けなくても注文はできる。見出しが「その他」にまとまるだけ。
            // 取り直すまでは前に読んだカテゴリを当てておく（見出しが一瞬「その他」に崩れない）。
            menu.set(with_categories(parsed.clone(), &cached_admin));
            if parsed.iter().any(|entry| entry.category.is_empty()) {
                let admin = authed(token, move |access| {
                    let admin = api::fetch_list(access, &current, MENU_ITEMS_PATH, "items")?;
                    cache::put(&current, MENU_ITEMS_PATH, &Value::Array(admin.clone()));
                    Ok(admin)
                })
                .await;
                if let Ok(admin) = admin {
                    menu.set(with_categories(parsed, &admin));
                }
            }
        });
    }

    let append = move |line: CartLine| {
        placed.set(String::new());
        cart.update(|cart| add_cart_line(cart, line));
    };
    let add = move |entry: MenuEntry| {
        if loading_choices.get_untracked() || choosing.get_untracked().is_some() {
            return;
        }
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        let id = entry.id.clone();
        loading_choices.set(true);
        error.set(String::new());
        spawn_local(async move {
            let result = authed(token, move |access| {
                let body = api::fetch_product_selections(access, &current, &id)?;
                serde_json::from_value::<ProductSelections>(body)
                    .map_err(|e| format!("商品の選択肢を読み込めません: {e}"))
            })
            .await;
            loading_choices.set(false);
            match result {
                Ok(selections)
                    if selections.variants.is_empty() && selections.option_groups.is_empty() =>
                {
                    append(CartLine {
                        name: entry.name,
                        product_id: entry.id,
                        quantity: 1,
                        unit_price: entry.price,
                        ..CartLine::default()
                    });
                }
                Ok(selections) => choosing.set(Some((entry, selections))),
                Err(message) => error.set(message),
            }
        });
    };
    let remove = move |id: String| {
        cart.update(|cart| {
            if let Some(pos) = cart.iter().rposition(|line| line.product_id == id) {
                if cart[pos].quantity > 1 {
                    cart[pos].quantity -= 1;
                } else {
                    cart.remove(pos);
                }
            }
        });
    };
    let total = computed(move || {
        cart.with(|lines| {
            lines
                .iter()
                .map(|line| line.unit_price * i64::from(line.quantity))
                .sum::<i64>()
        }) - pad.discount_amount()
    });
    let count =
        computed(move || cart.with(|lines| lines.iter().map(|line| line.quantity).sum::<u32>()));

    let submit = move || pad.submit();

    let open_dialog = move || {
        if loading_choices.get_untracked() || cart.with_untracked(Vec::is_empty) {
            return;
        }
        search_input.blur();
        error.set(String::new());
        confirming.set(true);
    };
    // キャンセルしても、選んだ品目と入力した内容は残す。
    let close_dialog = move || {
        if busy.get_untracked() {
            return;
        }
        table_input.blur();
        memo_input.blur();
        error.set(String::new());
        confirming.set(false);
    };

    // 「おすすめ」：カートの品目・人数が変わったら、少し待ってから AI に聞く。
    let recommended_ids = signal(Vec::<String>::new());
    let asked = std::rc::Rc::new(std::cell::RefCell::new(String::new()));
    let generation = std::rc::Rc::new(std::cell::Cell::new(0_u64));
    effect(move || {
        let lines = cart.get();
        let guest_count = guest_total(&guests.get());
        let entries = menu.get();
        if entries.is_empty() {
            return;
        }
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        let key = recommendation_key(&lines, guest_count);
        if *asked.borrow() == key {
            return;
        }
        asked.replace(key);
        let body = recommendation_request(&entries, &lines, guest_count);
        let this = generation.get() + 1;
        generation.set(this);
        let generation = generation.clone();
        spawn_local(async move {
            let _ = run_blocking(|| std::thread::sleep(RECOMMENDATION_DELAY)).await;
            if generation.get() != this {
                return;
            }
            let result = authed(token, move |access| {
                api::fetch_recommendations(access, &current, &body)
            })
            .await;
            if generation.get() == this {
                recommended_ids.set(result.unwrap_or_default());
            }
        });
    });
    let recommended = computed(move || {
        let ids = recommended_ids.get();
        cart.with(|lines| menu.with(|menu| recommended_entries(menu, lines, &ids)))
    });

    let categories = computed(move || menu.with(|menu| category_names(menu)));
    let filtering = computed(move || !query.get().trim().is_empty() || category.get().is_some());
    let clear_filters = move || {
        query.set(String::new());
        category.set(None);
    };

    // カテゴリごとに見出しを挟む。
    let rows = computed(move || {
        let mut rows: Vec<(String, Option<MenuEntry>)> = Vec::new();
        let mut last = String::new();
        let visible = menu.with(|menu| filter_menu(menu, &query.get(), category.get().as_deref()));
        for entry in visible {
            if entry.category != last {
                last = entry.category.clone();
                rows.push((format!("h:{last}"), None));
            }
            rows.push((entry.id.clone(), Some(entry)));
        }
        rows
    });

    render! {
        View(style: screen_style()) {
            NavBar(
                title: "注文入力",
                back_label: "",
                on_back: |_| {},
                action_label: "割引管理".to_owned(),
                on_action: move |_|pad.manage_discounts.set(true),
            )
            // 検索欄とカテゴリ。一覧をスクロールしても上に残す。
            View(
                style: css!(
                    display: Display::Flex,
                    flex_direction: FlexDirection::Column,
                    flex_shrink: 0.0,
                    gap: px(8),
                    padding: (px(4), px(0), px(8), px(0)),
                )
                .border_bottom(hairline()),
            ) {
                View(
                    style: css!(
                        display: Display::Flex,
                        flex_direction: FlexDirection::Row,
                        align_items: AlignItems::Center,
                        gap: px(8),
                        padding: (px(0), px(16)),
                    ),
                ) {
                    Input(
                        text: query,
                        input_ref: search_input,
                        placeholder: "商品名・カテゴリ・割引名で検索",
                        return_key: ReturnKey::Search,
                        auto_capitalize: AutoCapitalize::None,
                        style: css!(
                            flex_grow: 1.0,
                            flex_shrink: 1.0,
                            height: px(36),
                            font_size: px(17),
                            padding: (px(0), px(10)),
                            border_radius: px(10),
                            background_color: hex(FILL),
                            color: hex(LABEL),
                        ),
                    )
                    Show(when: move || !query.get().is_empty()) {
                        View(
                            style: css!(
                                width: px(32),
                                height: px(32),
                                border_radius: px(16),
                                background_color: hex(FILL),
                                display: Display::Flex,
                                justify_content: JustifyContent::Center,
                                align_items: AlignItems::Center,
                            ),
                            on_tap: move |_| query.set(String::new()),
                        ) {
                            Text(value: "×", style: css!(color: hex(SECONDARY_LABEL), font_size: px(20)))
                        }
                    }
                }
                Show(when: move || !loading.get()) {
                    ScrollView(
                        axis: ScrollAxis::Horizontal,
                        style: css!(height: px(32), flex_shrink: 0.0),
                    ) {
                        View(
                            style: css!(
                                display: Display::Flex,
                                flex_direction: FlexDirection::Row,
                                gap: px(8),
                                padding: (px(0), px(16)),
                            ),
                        ) {
                            View(
                                style: computed(move || chip_style(category.get().is_none())),
                                on_tap: move |_| category.set(None),
                            ) {
                                Text(
                                    value: "すべて",
                                    style: computed(move || chip_text_style(category.get().is_none())),
                                )
                            }
                            View(
                                style:computed(move||chip_style(category.get().as_deref()==Some(discounts::FILTER))),
                                on_tap:move |_|category.set(Some(discounts::FILTER.to_owned())),
                            ){
                                Text(value:"割引",style:computed(move||chip_text_style(category.get().as_deref()==Some(discounts::FILTER))))
                            }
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
                                                chip_style(category.get().as_deref() == Some(for_style.as_str()))
                                            }),
                                            on_tap: move |_| category.set(Some(for_tap.clone())),
                                        ) {
                                            Text(
                                                value: name,
                                                max_lines: 1u32,
                                                style: computed(move || {
                                                    chip_text_style(category.get().as_deref() == Some(for_text.as_str()))
                                                }),
                                            )
                                        }
                                    }
                                },
                            )
                        }
                    }
                }
            }
            ScrollView(style: scroll_style(), on_scroll: on_list_scroll) {
                View(style: scroll_content_style()) {
                    Show(when: move || loading.get()) {
                        Notice(message: "メニューを読み込んでいます…")
                    }
                    Show(when: move || !filtering.get() && !recommended.with(Vec::is_empty)) {
                        View(
                            style: css!(
                                display: Display::Flex,
                                flex_direction: FlexDirection::Column,
                                gap: px(8),
                                padding: (px(12), px(0)),
                            )
                            .border_bottom(hairline()),
                        ) {
                            Text(
                                value: "おすすめ（AIが注文内容と時間帯から選んでいます）",
                                style: css!(color: hex(SECONDARY_LABEL), font_size: px(13), padding: (px(0), px(16))),
                            )
                            ScrollView(
                                axis: ScrollAxis::Horizontal,
                                style: css!(height: px(44), flex_shrink: 0.0),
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
                                        each: move || recommended.get(),
                                        key: |entry: &MenuEntry| entry.id.clone(),
                                        children: move |entry: ReadSignal<MenuEntry>| {
                                            let entry = entry.get_untracked();
                                            let label = format!("{}  {}  ＋", entry.name, yen(entry.price));
                                            render! {
                                                View(
                                                    style: css!(
                                                        display: Display::Flex,
                                                        flex_direction: FlexDirection::Row,
                                                        align_items: AlignItems::Center,
                                                        height: px(44),
                                                        padding: (px(0), px(14)),
                                                        border_radius: px(10),
                                                        flex_shrink: 0.0,
                                                        background_color: hex(FILL),
                                                    ),
                                                    on_tap: move |_| add(entry.clone()),
                                                ) {
                                                    Text(
                                                        value: label,
                                                        max_lines: 1u32,
                                                        style: css!(color: hex(LABEL), font_size: px(16)),
                                                    )
                                                }
                                            }
                                        },
                                    )
                                }
                            }
                        }
                    }
                    Show(when: move || filtering.get() && rows.with(Vec::is_empty) && pad.visible_rules().is_empty() && pad.discount_error.get().is_empty()) {
                        Notice(message: "該当する商品・割引がありません")
                        View(
                            style: css!(
                                display: Display::Flex,
                                flex_direction: FlexDirection::Row,
                                justify_content: JustifyContent::Center,
                                padding: (px(0), px(16)),
                            ),
                            on_tap: move |_| clear_filters(),
                        ) {
                            Text(value: "条件をクリア", style: css!(color: hex(TINT), font_size: px(17)))
                        }
                    }
                    Show(when: move || !error.get().is_empty() && !confirming.get()) {
                        ErrorNotice(message: computed(move || error.get()))
                    }
                    Show(when: move || !placed.get().is_empty()) {
                        Text(
                            value: computed(move || placed.get()),
                            style: css!(
                                color: hex(GREEN),
                                font_size: px(15),
                                text_align: TextAlign::Center,
                                padding: (px(12), px(16)),
                            ),
                        )
                    }
                    ForEach(
                        each: move || rows.get(),
                        key: |row: &(String, Option<MenuEntry>)| row.0.clone(),
                        children: move |row: ReadSignal<(String, Option<MenuEntry>)>| {
                            let (key, entry) = row.get_untracked();
                            match entry {
                                None => render! {
                                    SectionHeader(title: key.trim_start_matches("h:").to_owned())
                                },
                                Some(entry) => {
                                    let id = entry.id.clone();
                                    let entry_for_add = entry.clone();
                                    let id_for_remove = signal(id.clone());
                                    let orderable = entry.orderable;
                                    let qty = computed(move || {
                                        cart.with(|lines| lines.iter().filter(|line| line.product_id == id).map(|line| line.quantity).sum::<u32>())
                                    });
                                    let name = entry.name.clone();
                                    let price = if orderable { yen(entry.price) } else { "在庫切れ".to_owned() };
                                    render! {
                                        View(
                                            style: css!(
                                                display: Display::Flex,
                                                flex_direction: FlexDirection::Row,
                                                align_items: AlignItems::Center,
                                                gap: px(12),
                                                padding: (px(12), px(16)),
                                                opacity: if orderable { 1.0 } else { 0.4 },
                                            )
                                            .border_bottom(hairline()),
                                            on_tap: move |_| if orderable { add(entry_for_add.clone()) },
                                        ) {
                                            View(
                                                style: css!(
                                                    display: Display::Flex,
                                                    flex_direction: FlexDirection::Column,
                                                    gap: px(2),
                                                    flex_grow: 1.0,
                                                    flex_shrink: 1.0,
                                                ),
                                            ) {
                                                Text(
                                                    value: name,
                                                    max_lines: 2u32,
                                                    style: css!(color: hex(LABEL), font_size: px(17)),
                                                )
                                                Text(
                                                    value: price,
                                                    style: css!(color: hex(SECONDARY_LABEL), font_size: px(15)),
                                                )
                                            }
                                            Show(when: move || qty.get() > 0) {
                                                View(
                                                    style: css!(
                                                        display: Display::Flex,
                                                        flex_direction: FlexDirection::Row,
                                                        align_items: AlignItems::Center,
                                                        gap: px(10),
                                                    ),
                                                ) {
                                                    View(
                                                        style: css!(
                                                            width: px(32),
                                                            height: px(32),
                                                            border_radius: px(16),
                                                            background_color: hex(FILL),
                                                            display: Display::Flex,
                                                            justify_content: JustifyContent::Center,
                                                            align_items: AlignItems::Center,
                                                        ),
                                                        on_tap_catch: move |_| remove(id_for_remove.get_untracked()),
                                                    ) {
                                                        Text(value: "−", style: css!(color: hex(LABEL), font_size: px(20)))
                                                    }
                                                    Text(
                                                        value: computed(move || qty.get().to_string()),
                                                        style: css!(
                                                            color: hex(TINT),
                                                            font_size: px(17),
                                                            font_weight: FontWeight::Numeric(600),
                                                        ),
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        },
                    )
                    discounts::DiscountRows(pad:pad)
                    discounts::AppliedRow(pad:pad)
                    View(style: css!(height: px(TAB_BAR_SPACE + 140.0)))
                }
            }
            // 下にカートのまとめと「決定」。テーブル番号とメモはダイアログで聞く。
            // タブと同じく、一覧の上に浮いた Liquid Glass の板にする。
            Show(when: move || count.get() > 0) {
                View(
                    style: css!(
                        position: PositionKind::Absolute,
                        left: px(16),
                        right: px(16),
                        bottom: px(TAB_BAR_SPACE - 14.0),
                        display: Display::Flex,
                        flex_direction: FlexDirection::Row,
                        align_items: AlignItems::Center,
                        gap: px(12),
                        padding: (px(8), px(8), px(8), px(20)),
                        border_radius: px(32),
                    )
                    .z_index(5),
                ) {
                    Glass(
                        corner_radius: 32.0_f32,
                        style: css!(
                            position: PositionKind::Absolute,
                            top: px(0),
                            bottom: px(0),
                            left: px(0),
                            right: px(0),
                        ),
                    )
                    Text(
                        value: computed(move || format!("{}点 {}{}", count.get(), yen(total.get()),if pad.discount_amount()>0{"（割引）"}else{""})),
                        style: css!(
                            flex_grow: 1.0,
                            color: hex(LABEL),
                            font_size: px(17),
                            font_weight: FontWeight::Numeric(600),
                        ),
                    )
                    View(
                        style: button_style(TINT, true).width(px(140)),
                        on_tap: move |_| open_dialog(),
                    ) {
                        Text(value: "決定", style: button_text_style())
                    }
                }
            }
            Show(when: move || loading_choices.get()) {
                View(style: css!(position: PositionKind::Absolute, top: px(0), left: px(16), right: px(16)).z_index(10)) {
                    Notice(message: "選択肢を読み込んでいます…")
                }
            }
            Show(when: move || choosing.get().is_some()) {
                OptionPicker(
                    entry: choosing.get_untracked().expect("open picker").0,
                    selections: choosing.get_untracked().expect("open picker").1,
                    on_add: move |line: CartLine| {
                        append(line);
                        choosing.set(None);
                    },
                    on_close: move |_| choosing.set(None),
                )
            }
            // 「決定」のあとのダイアログ。画面の上寄りに出し、キーボードが出ている間は
            // その上までの高さに収める。足りない分は品目の一覧を縮めてスクロールさせる。
            KeyboardObserver(on_change: move |height: f32| keyboard.set(height))
            Show(when: move || confirming.get()) {
                View(
                    style: css!(
                        position: PositionKind::Absolute,
                        top: px(0),
                        bottom: px(0),
                        left: px(0),
                        right: px(0),
                        background_color: Color::rgba(0, 0, 0, 0.4),
                    )
                    .z_index(20),
                    // 裏の一覧は触れないようにする。暗いところを押したらキーボードだけ閉じる。
                    on_tap_catch: move |_| {
                        table_input.blur();
                        memo_input.blur();
                    },
                ) {
                    View(
                        style: computed(move || {
                            css!(
                                position: PositionKind::Absolute,
                                top: px(72),
                                left: px(24),
                                right: px(24),
                                bottom: px(keyboard.get().max(0.0) + 12.0),
                                display: Display::Flex,
                                flex_direction: FlexDirection::Column,
                            )
                        }),
                    ) {
                        View(
                            style: css!(
                                display: Display::Flex,
                                flex_direction: FlexDirection::Column,
                                gap: px(12),
                                padding: (px(20), px(16), px(16), px(16)),
                                border_radius: px(28),
                                flex_shrink: 1.0,
                            )
                            .min_height(px(0)),
                            on_tap_catch: |_| {},
                        ) {
                            // カートの板と同じ Liquid Glass を敷く。
                            Glass(
                                corner_radius: 28.0_f32,
                                style: css!(
                                    position: PositionKind::Absolute,
                                    top: px(0),
                                    bottom: px(0),
                                    left: px(0),
                                    right: px(0),
                                ),
                            )
                            Text(
                                value: "注文を送信",
                                style: css!(
                                    color: hex(LABEL),
                                    font_size: px(17),
                                    font_weight: FontWeight::Numeric(600),
                                    text_align: TextAlign::Center,
                                    flex_shrink: 0.0,
                                ),
                            )
                            // 品目・入力欄・来店区分・客層はまとめて縦にスクロールさせる。
                            // 小さい画面でキーボードが出ていても、下の「送信」が隠れないようにする。
                            ScrollView(
                                style: computed(move || {
                                    let lines = cart.with(Vec::len);
                                    css!(
                                        height: px(lines as f32 * SUMMARY_LINE_HEIGHT + DIALOG_FORM_HEIGHT),
                                        flex_shrink: 1.0,
                                    )
                                    .min_height(px(0))
                                }),
                            ) {
                                View(
                                    style: css!(
                                        display: Display::Flex,
                                        flex_direction: FlexDirection::Column,
                                        gap: px(12),
                                    ),
                                ) {
                                    // 送る前に、選んだ品目と合計を確かめ、ここで数も直せるようにする。
                                    View(
                                        style: css!(
                                            display: Display::Flex,
                                            flex_direction: FlexDirection::Column,
                                            gap: px(8),
                                            flex_shrink: 0.0,
                                        ),
                                    ) {
                                        ForEach(
                                            each: move || cart.with(|lines| lines.iter().map(cart_line_key).collect::<Vec<_>>()),
                                            key: |key: &String| key.clone(),
                                            children: move |key: ReadSignal<String>| {
                                                let key = key.get_untracked();
                                                let for_label = key.clone();
                                                let for_qty = key.clone();
                                                let for_minus = key.clone();
                                                let for_plus = key.clone();
                                                let label = computed(move || cart.with(|lines| {
                                                    lines.iter().find(|line| cart_line_key(line) == for_label).map(|line|pad.line_label(line)).unwrap_or_default()
                                                }));
                                                let qty = computed(move || cart.with(|lines| {
                                                    lines.iter().find(|line| cart_line_key(line) == for_qty).map(|line| line.quantity).unwrap_or_default()
                                                }));
                                                render! {
                                                    View(
                                                        style: css!(
                                                            display: Display::Flex,
                                                            flex_direction: FlexDirection::Row,
                                                            align_items: AlignItems::Center,
                                                            gap: px(10),
                                                            height: px(32),
                                                        ),
                                                    ) {
                                                        Text(
                                                            value: label,
                                                            max_lines: 1u32,
                                                            style: css!(color: hex(LABEL), font_size: px(15), flex_grow: 1.0, flex_shrink: 1.0),
                                                        )
                                                        View(
                                                            style: dialog_step_style(),
                                                            on_tap_catch: move |_| {
                                                                if busy.get_untracked() {
                                                                    return;
                                                                }
                                                                cart.update(|cart| change_cart_line(cart, &for_minus, -1));
                                                                // 全部なくしたら、送るものが無いのでダイアログを閉じる。
                                                                if cart.with_untracked(Vec::is_empty) {
                                                                    confirming.set(false);
                                                                }
                                                            },
                                                        ) {
                                                            Text(value: "−", style: css!(color: hex(LABEL), font_size: px(20)))
                                                        }
                                                        Text(
                                                            value: computed(move || qty.get().to_string()),
                                                            style: css!(
                                                                color: hex(TINT),
                                                                font_size: px(17),
                                                                font_weight: FontWeight::Numeric(600),
                                                                width: px(28),
                                                                text_align: TextAlign::Center,
                                                            ),
                                                        )
                                                        View(
                                                            style: dialog_step_style(),
                                                            on_tap_catch: move |_| {
                                                                if !busy.get_untracked() {
                                                                    cart.update(|cart| change_cart_line(cart, &for_plus, 1));
                                                                }
                                                            },
                                                        ) {
                                                            Text(value: "+", style: css!(color: hex(LABEL), font_size: px(20)))
                                                        }
                                                    }
                                                }
                                            },
                                        )
                                    }
                                    discounts::AppliedRow(pad:pad)
                                    Text(
                                        value: computed(move || format!("合計 {}点 {}", count.get(), yen(total.get()))),
                                        style: css!(
                                            color: hex(SECONDARY_LABEL),
                                            font_size: px(15),
                                            text_align: TextAlign::Right,
                                            flex_shrink: 0.0,
                                        ),
                                    )
                                    Input(
                                        text: table,
                                        input_ref: table_input,
                                        placeholder: "テーブル番号（空ならお持ち帰り）",
                                        keyboard_type: KeyboardType::Number,
                                        auto_focus: true,
                                        style: dialog_input_style(),
                                    )
                                    Input(
                                        text: memo,
                                        input_ref: memo_input,
                                        placeholder: "メモ（任意）",
                                        max_length: MAX_MEMO_CHARS,
                                        return_key: ReturnKey::Done,
                                        on_submit: move |_| memo_input.blur(),
                                        style: dialog_input_style(),
                                    )
                                    VisitAndGuests(visit: visit, guests: guests)
                                }
                            }
                            Show(when: move || !error.get().is_empty()) {
                                ErrorNotice(message: computed(move || error.get()))
                            }
                            View(
                                style: css!(
                                    display: Display::Flex,
                                    flex_direction: FlexDirection::Row,
                                    gap: px(12),
                                    flex_shrink: 0.0,
                                ),
                            ) {
                                View(
                                    style: computed(move || {
                                        button_style(FILL, !busy.get()).flex_grow(1.0).flex_basis(px(0))
                                    }),
                                    on_tap: move |_| close_dialog(),
                                ) {
                                    Text(
                                        value: "キャンセル",
                                        style: css!(color: hex(LABEL), font_size: px(17)),
                                    )
                                }
                                View(
                                    style: computed(move || {
                                        button_style(TINT, !busy.get()).flex_grow(1.0).flex_basis(px(0))
                                    }),
                                    on_tap: move |_| submit(),
                                ) {
                                    Text(
                                        value: computed(move || if busy.get() { "送信中…" } else { "送信" }.to_owned()),
                                        style: button_text_style(),
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

// ------------------------------------------------------------------ 注文ボード

/// 段階の色。今の状態で決める（受付は赤、準備中は青、できあがりは緑）。
fn stage_color(status: &str) -> u32 {
    match status {
        "placed" => RED,
        "confirmed" => ORANGE,
        "ready" => GREEN,
        _ => TINT,
    }
}

/// `owner` の下で仕事を始める。始めた場所（注文カードなど）が作り直されて
/// 捨てられても、`owner` が残っている間は最後まで動く。
pub(crate) fn spawn_owned_by(
    owner: Option<whisker::Owner>,
    task: impl std::future::Future<Output = ()> + 'static,
) {
    match owner {
        Some(owner) => owner.with(|| spawn_local(task)),
        None => spawn_local(task),
    }
}

/// お渡しまで終わったか、取り消した注文。お渡しのあとで足した品目が残っていれば、
/// 出し終えるまで進行中に戻す。
fn is_closed(order: &Value) -> bool {
    matches!(
        order["status"].as_str(),
        Some("picked_up" | "delivered" | "cancelled" | "completed")
    ) && !has_late_items(order)
}

/// お渡しのあとで足した品目を、まだ出していない注文か。お渡しのときにあった品目は、Field が
/// すべて「出した」として返す。だから、残る品目はあとから足したもの。
fn has_late_items(order: &Value) -> bool {
    let served = served_item_ids(order);
    order["status"] == "picked_up"
        && order_items(order).any(|item| {
            item["itemId"]
                .as_str()
                .is_some_and(|id| !id.is_empty() && !served.contains(&id))
        })
}

/// 進行中の注文だけ。
fn in_progress(orders: &[Value]) -> Vec<Value> {
    orders
        .iter()
        .filter(|order| !is_closed(order))
        .cloned()
        .collect()
}

/// 今日（日本時間）受けた注文か。
fn placed_today(order: &Value, today: &str) -> bool {
    order["placedAt"]
        .as_str()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .is_some_and(|t| {
            t.with_timezone(&chrono::FixedOffset::east_opt(9 * 3600).unwrap())
                .format("%Y-%m-%d")
                .to_string()
                == today
        })
}

/// 段階を進めた応答を、一覧の注文に当てる。終わった注文も一覧に残す。応答に入らない
/// 「出した」と客数は、次に読み直すまで前のものを使う。お渡しした注文の応答には、全部の
/// 品目が「出した」で入っているので、それを使う。
fn apply_advance(list: &mut [Value], mut order: Value) {
    let Some(shown) = list.iter_mut().find(|o| o["orderId"] == order["orderId"]) else {
        return;
    };
    for key in ["servedItemIds", "guestCount"] {
        let answered = key == "servedItemIds" && order["status"] == "picked_up";
        if !shown[key].is_null() && !answered {
            order[key] = shown[key].clone();
        }
    }
    *shown = order;
}

fn order_key(order: &Value) -> String {
    // 段階を変えたり「出した」を付けたり会計したりすると、保存を待たずにすぐ出し直すよう、
    // 状態・段階・出した品目・会計も鍵に入れる。
    format!(
        "{}:{}:{}:{}:{}:{}:{}",
        order["orderId"].as_str().unwrap_or_default(),
        order["updatedAt"].as_str().unwrap_or_default(),
        order["status"].as_str().unwrap_or_default(),
        order["boardStageId"].as_str().unwrap_or_default(),
        order["paymentStatus"].as_str().unwrap_or_default(),
        order["counterPaymentMethod"].as_str().unwrap_or_default(),
        served_item_ids(order).join(",")
    )
}

fn order_heading(order: &Value) -> String {
    let number = order["orderNumber"].as_str().unwrap_or_default();
    match order["tableNumber"].as_str().filter(|t| !t.is_empty()) {
        Some(table) => format!("テーブル {table}　#{number}"),
        None => match order["customerName"].as_str().filter(|n| !n.is_empty()) {
            Some(name) => format!("{name} 様　#{number}"),
            None => format!("お持ち帰り　#{number}"),
        },
    }
}

/// 品目 1 つの行。選んだ選択肢は 1 つずつ次の行に並べ、メモはその後に続ける。
///
/// パスタセットにパン・サラダ・ドリンクが付くように、1 品にいくつも付く店では、
/// 1 行につなげると厨房で読み落とす。1 つずつなら、作る物の数だけ行がある。
fn item_line(item: &Value) -> String {
    let mut line = item["name"].as_str().unwrap_or("商品").to_owned();
    if let Some(variant) = item["variantName"].as_str() {
        line.push_str(&format!("（{variant}）"));
    }
    line.push_str(&format!(" × {}", item["quantity"].as_u64().unwrap_or(1)));
    for option in item["options"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        line.push_str(&format!("\n　＋ {option}"));
    }
    if let Some(note) = item["note"].as_str().filter(|n| !n.is_empty()) {
        line.push_str(&format!("\n　📝 {note}"));
    }
    line
}

fn order_items(order: &Value) -> impl Iterator<Item = &Value> {
    order["items"].as_array().into_iter().flatten()
}

#[cfg(test)]
fn order_lines(order: &Value) -> String {
    order_items(order)
        .map(item_line)
        .collect::<Vec<_>>()
        .join("\n")
}

/// 店が作った品目のまとめ（例: ドリンク・フード）。割り当てたカテゴリの品目を
/// この見出しの下に出す。
#[derive(Clone, Debug, PartialEq)]
struct ItemGroup {
    label: String,
    categories: Vec<String>,
}

/// `GET /v1/order-board` のまとめを読む。無ければ空（分けずに出す）。
fn item_groups(settings: &Value) -> Vec<ItemGroup> {
    settings["groups"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|group| {
            Some(ItemGroup {
                label: group["label"].as_str()?.to_owned(),
                categories: group["categories"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect(),
            })
        })
        .collect()
}

/// 商品 ID ごとのカテゴリ名。
fn product_categories(menu: &[MenuEntry]) -> HashMap<String, String> {
    menu.iter()
        .flat_map(|entry| {
            std::iter::once(&entry.id)
                .chain(&entry.sold_as)
                .map(|id| (id.clone(), entry.category.clone()))
        })
        .collect()
}

/// カードの 1 行。まとめの見出しか、品目。品目の行を押すと「出した」を切り替える。
#[derive(Clone, Debug, PartialEq)]
struct CardRow {
    key: String,
    text: String,
    /// 品目の ID。見出しの行と、ID を返さない古いサーバーの品目は None。
    item_id: Option<String>,
    served: bool,
}

/// 注文で「出した」にした品目の ID。
fn served_item_ids(order: &Value) -> Vec<&str> {
    order["servedItemIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect()
}

/// 品目をまとめの見出しごとに分けた行。まとめが無ければ分けずに並べる。
/// どのまとめにも入らない品目は最後に「その他」として出す。品目の無いまとめは出さない。
fn card_rows(
    order: &Value,
    groups: &[ItemGroup],
    categories: &HashMap<String, String>,
) -> Vec<CardRow> {
    let served = served_item_ids(order);
    // 全部の品目に同じメモなら、品目ごとには出さず、最後に 1 回だけ出す。
    let memo = shared_memo(order);
    let memo = (!memo.is_empty() && order_items(order).count() > 1).then_some(memo);
    let row = |index: usize, item: &Value, indent: &str| {
        let item_id = item["itemId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
        let line = if memo.is_some() {
            let mut bare = item.clone();
            bare["note"] = Value::Null;
            item_line(&bare)
        } else {
            item_line(item)
        };
        CardRow {
            key: format!("item-{index}"),
            text: format!("{indent}{line}"),
            served: item_id.as_deref().is_some_and(|id| served.contains(&id)),
            item_id,
        }
    };
    let memo_row = memo.as_ref().map(|memo| CardRow {
        key: "memo".to_owned(),
        text: format!("📝 {memo}"),
        item_id: None,
        served: false,
    });
    if groups.is_empty() {
        return order_items(order)
            .enumerate()
            .map(|(index, item)| row(index, item, ""))
            .chain(memo_row)
            .collect();
    }
    let group_of = |item: &Value| {
        let category = item["productId"]
            .as_str()
            .and_then(|id| categories.get(id))?;
        groups
            .iter()
            .position(|group| group.categories.iter().any(|name| name == category))
    };
    let mut sections: Vec<Vec<CardRow>> = vec![Vec::new(); groups.len() + 1];
    for (index, item) in order_items(order).enumerate() {
        sections[group_of(item).unwrap_or(groups.len())].push(row(index, item, "　"));
    }
    let labels = groups
        .iter()
        .map(|group| group.label.as_str())
        .chain(std::iter::once(UNCATEGORISED));
    labels
        .zip(sections)
        .enumerate()
        .filter(|(_, (_, rows))| !rows.is_empty())
        .flat_map(|(index, (label, rows))| {
            std::iter::once(CardRow {
                key: format!("group-{index}"),
                text: format!("■ {label}"),
                item_id: None,
                served: false,
            })
            .chain(rows)
        })
        .chain(memo_row)
        .collect()
}

#[cfg(test)]
fn grouped_order_lines(
    order: &Value,
    groups: &[ItemGroup],
    categories: &HashMap<String, String>,
) -> String {
    card_rows(order, groups, categories)
        .into_iter()
        .map(|row| row.text)
        .collect::<Vec<_>>()
        .join("\n")
}

fn placed_time(order: &Value) -> String {
    order["placedAt"]
        .as_str()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .map(|t| {
            t.with_timezone(&chrono::FixedOffset::east_opt(9 * 3600).unwrap())
                .format("%H:%M")
                .to_string()
        })
        .unwrap_or_default()
}

/// 前に読んだときには無かった、まだ誰も確認していない注文（`placed`）と、前からある注文に
/// 品目が足された注文の数。調理中の注文にも足せるので、足された分に気づけるよう鳴らす。
/// 昨日お渡しした注文は一覧に無いので、足されて戻ってきたときに初めて見る。それも数える。
/// 読んだ注文と品目は `seen` に覚える。
fn count_fresh(seen: &mut HashSet<String>, orders: &[Value]) -> usize {
    let mut fresh = 0;
    for order in orders {
        let id = order["orderId"].as_str().unwrap_or_default();
        let first_time = seen.insert(id.to_owned());
        let mut new_items = false;
        for item in order_items(order) {
            if let Some(item_id) = item["itemId"].as_str() {
                new_items |= seen.insert(format!("{id}/{item_id}"));
            }
        }
        let counts = if first_time {
            order["status"] == "placed" || has_late_items(order)
        } else {
            new_items
        };
        if counts {
            fresh += 1;
        }
    }
    fresh
}

/// 「注文の修正・追加」を出す注文か。調理中でも、お渡しや会計のあとでも、同じボタンから
/// 足せるようにする。出さないのは、取り消した注文と、支払いの確認を待っている注文だけ。
fn can_amend(order: &Value) -> bool {
    matches!(
        order["status"].as_str(),
        Some("placed" | "confirmed" | "preparing" | "ready" | "picked_up")
    )
}

/// 訂正ダイアログで開いている注文の、直し方が変わるところ。
#[derive(Clone, Debug, Default, PartialEq)]
struct EditTarget {
    /// 会計済み。受け取った金額が変わらないよう今の品目は直さず、足した品目を
    /// 同じテーブルの新しい注文として送る。
    paid: bool,
    /// お渡し済み。Field は、お渡しした注文をまるごとは取り消せない。
    handed_over: bool,
    table: String,
    store_id: String,
}

/// `GET /v1/orders/{id}/counter` から読む。テーブル番号は入っていない。
fn edit_target(counter: &Value) -> EditTarget {
    EditTarget {
        paid: counter["paymentStatus"] != "unpaid",
        handed_over: counter["status"] == "picked_up",
        table: String::new(),
        store_id: counter["storeId"].as_str().unwrap_or_default().to_owned(),
    }
}

/// 会計済みの注文に足した品目を、同じテーブルの新しい注文にする本文（`POST /v1/orders`）。
/// 来店区分と客層は元の注文で数えてあるので付けない。
fn follow_up_body(session_id: &str, target: &EditTarget, lines: &[AmendLine]) -> Value {
    let added: Vec<CartLine> = lines
        .iter()
        .filter(|line| line.quantity > 0)
        .filter_map(|line| {
            Some(CartLine {
                quantity: line.quantity,
                ..line.addition.clone()?
            })
        })
        .collect();
    let mut body = order_body(
        session_id,
        &added,
        &target.table,
        "",
        None,
        &GuestTally::default(),
    );
    if !target.store_id.is_empty() {
        body["storeId"] = json!(target.store_id);
    }
    body
}

/// 訂正ダイアログの 1 行。`original` は読んだときの数量、`quantity` は直したあとの数量。
/// メニューから足した行は `addition` を持ち、`original` は 0、`item_id` は `new:` で始まる。
#[derive(Clone, Debug, PartialEq)]
struct AmendLine {
    item_id: String,
    name: String,
    original: u32,
    quantity: u32,
    addition: Option<CartLine>,
}

/// 訂正にメニューの品目を足す（追加注文）。同じ商品・同じ選択肢をもう一度選んだら、
/// 行を増やさずに数を 1 つ増やす。
fn add_amend_line(lines: &mut Vec<AmendLine>, line: CartLine) {
    let same = |added: &CartLine| {
        added.product_id == line.product_id
            && added.variant_id == line.variant_id
            && added.option_ids == line.option_ids
    };
    if let Some(existing) = lines
        .iter_mut()
        .find(|existing| existing.addition.as_ref().is_some_and(same))
    {
        existing.quantity = (existing.quantity + 1).min(MAX_LINE_QUANTITY);
        return;
    }
    // 数を 0 にした行も一覧に残すので、数え直しても番号はかぶらない。
    let number = lines.iter().filter(|l| l.addition.is_some()).count();
    let name = if line.choice_names.is_empty() {
        line.name.clone()
    } else {
        format!("{}（{}）", line.name, line.choice_names.join("・"))
    };
    lines.push(AmendLine {
        item_id: format!("new:{number}"),
        name,
        original: 0,
        quantity: 1,
        addition: Some(line),
    });
}

/// 訂正ダイアログの 1 行の高さ。一覧の枠の高さを決めるのに使う。
const AMEND_ROW_HEIGHT: f32 = 52.0;

/// 1 明細の数量の上限（desktop の数量欄と同じ）。
const MAX_LINE_QUANTITY: u32 = 99;

/// `GET /v1/orders/{id}/counter` の明細を、訂正ダイアログの行にする。
fn amend_lines(counter: &Value) -> Vec<AmendLine> {
    counter["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let quantity = u32::try_from(item["quantity"].as_u64()?).ok()?;
            Some(AmendLine {
                item_id: item["itemId"].as_str()?.to_owned(),
                name: item["name"].as_str().unwrap_or("商品").to_owned(),
                original: quantity,
                quantity,
                addition: None,
            })
        })
        .collect()
}

/// 訂正の本文（`POST /v1/orders/{id}/amend`）。変えていない明細も今の数量で送る。
/// `version` が読んだときから進んでいれば Field が断るので、二重に効くことはない。
/// メニューから足した品目は `additions` で送る（数を 0 に戻した行は送らない）。値段は送らず、
/// Field がメニューの値段で付ける。
fn amend_body(request_key: &str, version: u64, lines: &[AmendLine]) -> Value {
    let items: Vec<Value> = lines
        .iter()
        .filter(|line| line.addition.is_none())
        .map(|line| json!({ "itemId": line.item_id, "quantity": line.quantity }))
        .collect();
    let additions: Vec<Value> = lines
        .iter()
        .filter(|line| line.quantity > 0)
        .filter_map(|line| {
            let added = line.addition.as_ref()?;
            let mut body = json!({ "productId": added.product_id, "quantity": line.quantity });
            if let Some(id) = &added.variant_id {
                body["variantId"] = json!(id);
            }
            if !added.option_ids.is_empty() {
                body["optionIds"] = json!(added.option_ids);
            }
            Some(body)
        })
        .collect();
    let mut body = json!({
        "requestKey": request_key,
        "expectedVersion": version,
        "reason": AMEND_REASON,
        "amount": 0,
        "items": items,
    });
    if !additions.is_empty() {
        body["additions"] = json!(additions);
    }
    body
}

/// Field の操作履歴に残す理由。スマホでは毎回の入力を求めず、決まった文言にする。
const AMEND_REASON: &str = "スタッフアプリで注文内容を訂正";

fn stepper_style(enabled: bool) -> Css {
    css!(
        width: px(36),
        height: px(36),
        border_radius: px(18),
        background_color: hex(FILL),
        display: Display::Flex,
        justify_content: JustifyContent::Center,
        align_items: AlignItems::Center,
        opacity: if enabled { 1.0 } else { 0.4 },
    )
}

/// 今の時刻（日本時間）を「12:34:56 更新」の形で。
fn now_jst() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
        + 9 * 3600;
    let day = secs % 86_400;
    format!(
        "{:02}:{:02}:{:02} 更新",
        day / 3600,
        day % 3600 / 60,
        day % 60
    )
}

/// 進行中の注文と、その操作（進める・出した・数量の訂正）。
///
/// iPad では左の一覧と右の詳細が同じ注文を見るので、画面ではなくホームが 1 つ持って配る。
#[derive(Clone, Copy)]
pub struct Board {
    token: RwSignal<Option<String>>,
    tenant: RwSignal<Option<Tenant>>,
    orders: RwSignal<Vec<Value>>,
    loaded: RwSignal<bool>,
    error: RwSignal<String>,
    updated: RwSignal<String>,
    /// 画面を先に変えて、保存を待っている注文（注文 ID → 待っている保存の数）。
    /// 待っている間は、5 秒ごとの読み直しで画面を前の状態に戻さない。
    pending: RwSignal<HashMap<String, u32>>,
    /// 保存できずに画面を元に戻したときの知らせ。次の保存がうまくいくまで出しておく
    /// （読み直しのたびに消える `error` とは分ける）。
    failure: RwSignal<String>,
    /// これまでに読んだ注文（店舗ごと）。最初に読んだ分は、もとからあった注文として鳴らさない。
    seen: RwSignal<Option<(String, HashSet<String>)>>,
    /// 新しい注文が入るたびに 1 増やす。増えると通知音が鳴る。
    chime: RwSignal<u32>,
    /// 訂正中の注文（注文 ID, 見出し）。None ならダイアログは閉じている。
    editing: RwSignal<Option<(String, String)>>,
    edit_lines: RwSignal<Vec<AmendLine>>,
    edit_version: RwSignal<Option<u64>>,
    edit_discount: RwSignal<Option<(String, i64)>>,
    edit_review: RwSignal<Option<(Vec<AmendLine>, i64, i64)>>,
    edit_target: RwSignal<EditTarget>,
    edit_busy: RwSignal<bool>,
    edit_error: RwSignal<String>,
    /// 送ったが、成立したか分からない訂正の本文。Some の間は数量を変えさせず、
    /// 同じ本文（同じ requestKey）で送り直す。
    edit_pending: RwSignal<Option<Value>>,
    /// 訂正で足せるメニュー（注文入力と同じもの）。開いたときに覚えておいた分を出し、読み直す。
    edit_menu: RwSignal<Vec<MenuEntry>>,
    /// 足すメニューを選んでいる最中か。
    edit_picking: RwSignal<bool>,
    /// 選択肢（HOT・ICE など）を選んでいる商品。
    edit_choosing: RwSignal<Option<(MenuEntry, ProductSelections)>>,
    /// 足す商品の選択肢を読んでいる最中か。
    edit_loading_choices: RwSignal<bool>,
    /// テーブル番号・来店・客層・メモを入れている注文（注文 ID, 見出し）。None なら閉じている。
    detailing: RwSignal<Option<(String, String)>>,
    detail_table: RwSignal<String>,
    detail_memo: RwSignal<String>,
    detail_visit: RwSignal<Option<&'static str>>,
    detail_guests: RwSignal<GuestTally>,
    /// 開いたときのメモ。変えていなければ送らない（品目ごとに違うメモを消さないため）。
    detail_memo_before: RwSignal<String>,
    /// 今の内容を読み終えたか。読み終えるまで保存させない（空で上書きしないため）。
    detail_ready: RwSignal<bool>,
    detail_busy: RwSignal<bool>,
    detail_error: RwSignal<String>,
    /// 値引きを入れている注文（注文 ID, 見出し）。None なら閉じている。
    discounting: RwSignal<Option<(String, String)>>,
    /// 値引きを % で入れるか。false なら円。
    discount_percent: RwSignal<bool>,
    discount_value: RwSignal<String>,
    discount_reason: RwSignal<String>,
    /// 開いたときに読んだ今の小計・値引き・合計。読み終えるまで値引きさせない。
    discount_info: RwSignal<Option<CounterDiscount>>,
    discount_busy: RwSignal<bool>,
    discount_error: RwSignal<String>,
    /// 店の段階。読み終えるまでは、これまでの段階で出す。
    stages: RwSignal<Vec<BoardStage>>,
    /// 品目のまとめと、商品ごとのカテゴリ名。まとめが無い店は分けずに出す。
    groups: RwSignal<Vec<ItemGroup>>,
    categories: RwSignal<HashMap<String, String>>,
    /// iPad で右に詳細を出している注文の ID。
    selected: RwSignal<Option<String>>,
    /// 今日の件数・客数・金額。読めないとき（古い Field など）は None で、出さない。
    today: RwSignal<Option<DayTotals>>,
    /// 会社が「今日」に出すと決めた項目（`orders`・`guests`・`sales`・`methods`）。
    summary: RwSignal<Vec<String>>,
    /// iPad で右に「注文ボードの設定」を出しているか。
    pub settings_open: RwSignal<bool>,
    /// 働いているお店。選んでいれば、そのお店の注文だけ出す。
    store: OrderStore,
    /// 送信の持ち主（ホーム）。カードの中で始めると、5 秒ごとの読み直しで更新時刻が
    /// 変わってカードが作り直されたとき、送信の処理まで一緒に捨てられて
    /// 「送信中…」が消えなくなる。
    owner: Option<whisker::Owner>,
}

impl Board {
    /// ホームの中で 1 回だけ呼ぶ。読み直しは `BoardSync` を置いている間だけ動く。
    pub fn new(
        token: RwSignal<Option<String>>,
        tenant: RwSignal<Option<Tenant>>,
        store: OrderStore,
    ) -> Self {
        Self {
            store,
            token,
            tenant,
            orders: signal(Vec::new()),
            loaded: signal(false),
            error: signal(String::new()),
            updated: signal(String::new()),
            pending: signal(HashMap::new()),
            failure: signal(String::new()),
            seen: signal(None),
            chime: signal(0),
            editing: signal(None),
            edit_lines: signal(Vec::new()),
            edit_version: signal(None),
            edit_discount: signal(None),
            edit_review: signal(None),
            edit_target: signal(EditTarget::default()),
            edit_busy: signal(false),
            edit_error: signal(String::new()),
            edit_pending: signal(None),
            edit_menu: signal(Vec::new()),
            edit_picking: signal(false),
            edit_choosing: signal(None),
            edit_loading_choices: signal(false),
            detailing: signal(None),
            detail_table: signal(String::new()),
            detail_memo: signal(String::new()),
            detail_visit: signal(None),
            detail_guests: signal(GuestTally::default()),
            detail_memo_before: signal(String::new()),
            detail_ready: signal(false),
            detail_busy: signal(false),
            detail_error: signal(String::new()),
            discounting: signal(None),
            discount_percent: signal(false),
            discount_value: signal(String::new()),
            discount_reason: signal(String::new()),
            discount_info: signal(None),
            discount_busy: signal(false),
            discount_error: signal(String::new()),
            stages: signal(default_board_stages()),
            groups: signal(Vec::new()),
            categories: signal(HashMap::new()),
            selected: signal(None),
            today: signal(None),
            summary: signal(crate::board::summary_items(&Value::Null)),
            settings_open: signal(false),
            owner: whisker::Owner::current(),
        }
    }

    fn edit_changed(self) -> bool {
        self.edit_lines
            .get()
            .iter()
            .any(|line| line.quantity != line.original)
    }

    /// 全部を 0 にしたら、数量の訂正ではなく注文の取り消しになる。
    fn edit_cancels(self) -> bool {
        let lines = self.edit_lines.get();
        !lines.is_empty() && lines.iter().all(|line| line.quantity == 0)
    }

    /// お渡しした注文を全部 0 にしているか。取り消せないので保存させない。
    fn edit_empties_handed_over(self) -> bool {
        self.edit_target.with(|target| target.handed_over) && self.edit_cancels()
    }

    /// 追加注文を送ったが、届いたか分からないままか。送り直すと注文が 2 つできるかも
    /// しれないので、このダイアログからはもう送らせず、注文ボードで確かめてもらう。
    fn follow_up_unsettled(self) -> bool {
        self.edit_target.with(|target| target.paid)
            && self.edit_pending.with(Option::is_some)
            && !self.edit_busy.get()
    }

    /// 進行中の注文を読み直す。
    fn reload(self) {
        let Board {
            token,
            tenant,
            orders,
            loaded,
            error,
            updated,
            seen,
            chime,
            owner,
            ..
        } = self;
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        let store = self.store.current_untracked().map(|s| s.id);
        // 通知音の「もう見た注文」はお店ごと。お店を切り替えたときに鳴りっぱなしにしない。
        let tenant_id = format!("{}:{}", current.id, store.as_deref().unwrap_or_default());
        spawn_owned_by(owner, async move {
            let for_cache = current.clone();
            let result = authed(token, move |access| {
                api::fetch_todays_orders(access, &current)
            })
            .await;
            loaded.set(true);
            // 読んでいる間にお店を切り替えていたら捨てる（次の読み直しで新しいお店の分を出す）。
            if self.store.current_untracked().map(|s| s.id) != store {
                return;
            }
            match result {
                Ok(all) => {
                    let list: Vec<Value> = all
                        .iter()
                        .filter(|order| order_store::shows_order(order, store.as_deref()))
                        .cloned()
                        .collect();
                    let mut known = seen.get_untracked().filter(|(id, _)| *id == tenant_id);
                    let fresh = match known.as_mut() {
                        Some((_, ids)) => count_fresh(ids, &list),
                        None => {
                            let mut ids = HashSet::new();
                            count_fresh(&mut ids, &list);
                            known = Some((tenant_id, ids));
                            0
                        }
                    };
                    seen.set(known);
                    // 保存を待っている注文は、画面に出している（先に変えた）ほうを残す。
                    let mut list = list;
                    self.pending.with_untracked(|pending| {
                        if pending.is_empty() {
                            return;
                        }
                        orders.with_untracked(|shown| {
                            for order in &mut list {
                                let Some(id) = order["orderId"].as_str() else {
                                    continue;
                                };
                                if pending.contains_key(id) {
                                    if let Some(now) =
                                        shown.iter().find(|o| o["orderId"].as_str() == Some(id))
                                    {
                                        *order = now.clone();
                                    }
                                }
                            }
                        });
                    });
                    if fresh > 0 {
                        chime.update(|n| *n += 1);
                    }
                    error.set(String::new());
                    // 5 秒ごとに読むので、変わったときだけ覚え直す。
                    if orders.with_untracked(|shown| *shown != list) {
                        cache::put(&for_cache, TODAY_ORDERS_PATH, &Value::Array(all));
                        orders.set(list);
                        self.load_today();
                    }
                    updated.set(now_jst());
                }
                Err(message) => error.set(message),
            }
        });
    }

    /// お店を切り替えたとき。前のお店の注文と数字を消して読み直す。
    pub fn refresh_for_store(self) {
        self.orders.set(Vec::new());
        self.today.set(None);
        self.selected.set(None);
        self.loaded.set(false);
        self.reload();
        self.load_today();
    }

    /// 今日の集計を読む。読めなければ前の数字のまま出す。
    fn load_today(self) {
        let Board {
            token,
            tenant,
            today,
            owner,
            ..
        } = self;
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        if self.store.undecided_untracked() {
            today.set(None);
            return;
        }
        let tenant_id = current.id.clone();
        let store = self.store.current_untracked().map(|s| s.id);
        let for_request = store.clone().unwrap_or_default();
        spawn_owned_by(owner, async move {
            let date = today_jst();
            let result = authed(token, move |access| {
                api::fetch_day(access, &current, &date, &for_request)
            })
            .await;
            // 待っている間に会社やお店を切り替えたら、前の数字は出さない。
            if tenant.with_untracked(|now| now.as_ref().map(|t| &t.id) != Some(&tenant_id))
                || self.store.current_untracked().map(|s| s.id) != store
            {
                return;
            }
            if let Ok(day) = result {
                today.set(day_totals(&day));
            }
        });
    }

    /// 店の段階を読む。読めなければこれまでの段階のまま出す（注文は進められる）。
    fn load_stages(self) {
        let Board {
            token,
            tenant,
            stages,
            groups,
            categories,
            owner,
            ..
        } = self;
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        spawn_owned_by(owner, async move {
            let for_board = current.clone();
            let Ok(settings) = authed(token, move |access| {
                api::fetch_order_board(access, &for_board)
            })
            .await
            else {
                return;
            };
            cache::put(&current, crate::board::BOARD_PATH, &settings);
            stages.set(board_stages(&settings));
            self.summary.set(crate::board::summary_items(&settings));
            let found = item_groups(&settings);
            let wants_categories = !found.is_empty();
            groups.set(found);
            if !wants_categories {
                return;
            }
            // 品目のカテゴリはメニューから引く。前に読んだメニューがあれば先にそれを使う。
            let cached_admin = match cache::get(&current, MENU_ITEMS_PATH) {
                Some(Value::Array(admin)) => admin,
                _ => Vec::new(),
            };
            if let Some(body) = cache::get(&current, MENU_PATH) {
                categories.set(product_categories(&with_categories(
                    parse_menu(&body),
                    &cached_admin,
                )));
            }
            let loaded = authed(token, move |access| {
                let body = api::fetch_menu(access, &current)?;
                cache::put(&current, MENU_PATH, &body);
                let parsed = parse_menu(&body);
                let admin = if parsed.iter().any(|entry| entry.category.is_empty()) {
                    let admin = api::fetch_list(access, &current, MENU_ITEMS_PATH, "items")?;
                    cache::put(&current, MENU_ITEMS_PATH, &Value::Array(admin.clone()));
                    admin
                } else {
                    Vec::new()
                };
                Ok(with_categories(parsed, &admin))
            })
            .await;
            if let Ok(menu) = loaded {
                categories.set(product_categories(&menu));
            }
        });
    }

    /// 注文を次の段階へ進める。
    /// 画面の注文を先に変える。保存が終わるまで（`finish`）読み直しで上書きしない。
    fn begin(self, order_id: &str, change: impl FnOnce(&mut Value)) {
        self.pending
            .update(|pending| *pending.entry(order_id.to_owned()).or_default() += 1);
        self.orders.update(|list| {
            if let Some(order) = list
                .iter_mut()
                .find(|o| o["orderId"].as_str() == Some(order_id))
            {
                change(order);
            }
        });
    }

    /// 保存が終わった（うまくいってもいかなくても）。
    fn finish(self, order_id: &str, saved: bool) {
        self.pending.update(|pending| {
            if let Some(count) = pending.get_mut(order_id) {
                *count -= 1;
                if *count == 0 {
                    pending.remove(order_id);
                }
            }
        });
        if saved {
            self.failure.set(String::new());
        }
    }

    /// 保存できなかった。先に変えた画面を元に戻して知らせる。
    fn revert(self, order_id: &str, undo: impl FnOnce(&mut Value), message: &str) {
        self.orders.update(|list| {
            if let Some(order) = list
                .iter_mut()
                .find(|o| o["orderId"].as_str() == Some(order_id))
            {
                undo(order);
            }
        });
        self.failure.set(failure_text(message));
    }

    /// 今の画面の一覧を、次に開いたときのために覚える。
    fn remember(self, tenant: &Tenant) {
        self.orders.with_untracked(|list| {
            cache::put(tenant, TODAY_ORDERS_PATH, &Value::Array(list.clone()));
        });
    }

    /// 注文を次の段階へ進める。画面は先に進め、保存できなければ戻す。
    fn advance(self, order_id: String, from_stage_id: String) {
        let next = self.stages.with_untracked(|list| {
            let index = list.iter().position(|stage| stage.id == from_stage_id)?;
            list.get(index + 1).cloned()
        });
        let Some(next) = next else {
            return;
        };
        self.move_stage(order_id, from_stage_id, next, false);
    }

    /// 注文を前の段階へ戻す（押し間違いを直す）。お渡し済みから戻すと、在庫も取り置きに戻る。
    fn back(self, order_id: String, from_stage_id: String) {
        let previous = self.stages.with_untracked(|list| {
            let index = list.iter().position(|stage| stage.id == from_stage_id)?;
            list.get(index.checked_sub(1)?).cloned()
        });
        let Some(previous) = previous else {
            return;
        };
        self.move_stage(order_id, from_stage_id, previous, true);
    }

    fn move_stage(self, order_id: String, from_stage_id: String, to: BoardStage, back: bool) {
        let Board {
            token,
            tenant,
            orders,
            owner,
            ..
        } = self;
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        let mut before = None;
        self.begin(&order_id, |order| {
            before = Some(stage_fields(order));
            order["status"] = json!(to.status);
            order["boardStageId"] = json!(to.id);
        });
        let run = async move {
            let id = order_id.clone();
            let for_cache = current.clone();
            let result = authed(token, move |access| {
                if back {
                    api::back_board_stage(access, &current, &id, &from_stage_id)
                } else {
                    api::advance_board_stage(access, &current, &id, &from_stage_id)
                }
            })
            .await;
            self.finish(&order_id, result.is_ok());
            match result {
                Ok(order) if order.is_object() => {
                    orders.update(|list| apply_advance(list, order));
                    // 次の取り直しは画面と同じ内容を返すので、ここで覚え直す。
                    self.remember(&for_cache);
                }
                Ok(_) => self.reload(),
                Err(message) => {
                    if let Some(before) = before {
                        self.revert(&order_id, |order| restore_stage(order, before), &message);
                    }
                    // 段階の設定が変わった・ほかの端末が進めたなどで断られた。読み直す。
                    self.load_stages();
                    self.reload();
                }
            }
        };
        spawn_owned_by(owner, run);
    }

    /// 品目 1 つの「出した」を付ける・外す。画面は先に変え、保存できなければ戻す。
    fn toggle_served(self, order_id: String, item_id: String, served: bool) {
        let Board {
            token,
            tenant,
            orders,
            owner,
            ..
        } = self;
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        self.begin(&order_id, |order| set_served(order, &item_id, served));
        let run = async move {
            let for_cache = current.clone();
            let (id, item) = (order_id.clone(), item_id.clone());
            let result = authed(token, move |access| {
                api::mark_item_served(access, &current, &id, &item, served)
            })
            .await;
            self.finish(&order_id, result.is_ok());
            match result {
                Ok(body) if body["servedItemIds"].is_array() => {
                    // ほかの品目のチェックも送っている途中なら、画面のほうを残す（最後の応答でそろう）。
                    if self
                        .pending
                        .with_untracked(|pending| !pending.contains_key(&order_id))
                    {
                        orders.update(|list| {
                            if let Some(order) = list
                                .iter_mut()
                                .find(|o| o["orderId"].as_str() == Some(order_id.as_str()))
                            {
                                order["servedItemIds"] = body["servedItemIds"].clone();
                            }
                        });
                    }
                    self.remember(&for_cache);
                    if served {
                        self.hand_over_when_served(order_id);
                    }
                }
                Ok(_) => self.reload(),
                Err(message) => {
                    self.revert(
                        &order_id,
                        |order| set_served(order, &item_id, !served),
                        &message,
                    );
                }
            }
        };
        spawn_owned_by(owner, run);
    }

    /// 次の段階が「お渡し済み」か。お渡しは全部の品目にチェックを付けてから。
    fn next_is_handover(self, order: &Value) -> bool {
        let stages = self.stages.get();
        board_step(&stages, order)
            .and_then(|(_, next)| next)
            .is_some_and(|next| next.status == "picked_up")
    }

    /// 全部の品目にチェックが付いたら、お渡し済みまで進める。画面は先にお渡し済みにし、
    /// 段階を 1 つずつ保存する。途中で断られたら、画面を元に戻す。
    fn hand_over_when_served(self, order_id: String) {
        let Board {
            token,
            tenant,
            orders,
            stages,
            owner,
            ..
        } = self;
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        let Some(order) = orders.with_untracked(|list| {
            list.iter()
                .find(|o| o["orderId"].as_str() == Some(order_id.as_str()))
                .cloned()
        }) else {
            return;
        };
        if is_closed(&order)
            || !all_served(&order)
            || self.pending.with_untracked(|p| p.contains_key(&order_id))
        {
            return;
        }
        let Some(last) =
            stages.with_untracked(|list| list.iter().find(|s| s.status == "picked_up").cloned())
        else {
            return;
        };
        let before = stage_fields(&order);
        self.begin(&order_id, |shown| {
            shown["status"] = json!(last.status);
            shown["boardStageId"] = json!(last.id);
        });
        let run = async move {
            // 保存した側の注文。段階は店ごとに違うので、1 段ずつお渡し済みまで進める。
            let mut saved = order;
            let mut failed = None;
            for _ in 0..stages.with_untracked(Vec::len) {
                let from = stages.with_untracked(|list| {
                    board_step(list, &saved).and_then(|(now, next)| next.map(|_| now.id.clone()))
                });
                let Some(from) = from else {
                    break;
                };
                let (id, tenant) = (order_id.clone(), current.clone());
                match authed(token, move |access| {
                    api::advance_board_stage(access, &tenant, &id, &from)
                })
                .await
                {
                    Ok(next) if next.is_object() => {
                        let done = next["status"] == "picked_up";
                        saved = next;
                        if done {
                            break;
                        }
                    }
                    Ok(_) => break,
                    Err(message) => {
                        failed = Some(message);
                        break;
                    }
                }
            }
            self.finish(&order_id, failed.is_none());
            match failed {
                None => {
                    orders.update(|list| apply_advance(list, saved));
                    self.remember(&current);
                }
                Some(message) => {
                    self.revert(&order_id, |order| restore_stage(order, before), &message);
                    self.reload();
                }
            }
        };
        spawn_owned_by(owner, run);
    }

    /// 会計済みにする。画面は先に会計済みにし、今の版と金額を読んでから、その金額で記録する。
    fn pay(self, order_id: String, method: &'static str) {
        let Board {
            token,
            tenant,
            owner,
            ..
        } = self;
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        let mut before = None;
        self.begin(&order_id, |order| {
            before = Some(payment_fields(order));
            order["paymentStatus"] = json!("paid");
            order["counterPaymentMethod"] = json!(method);
        });
        let run = async move {
            let id = order_id.clone();
            let result = authed(token, move |access| {
                let counter = api::fetch_counter_order(access, &current, &id)?;
                let (Some(version), Some(total)) =
                    (counter["version"].as_u64(), counter["total"].as_i64())
                else {
                    return Err("応答の形が想定と違います".to_owned());
                };
                let body = payment_body(&request_key("mobile-pay"), version, total, method);
                api::pay_order(access, &current, &id, &body)
            })
            .await;
            self.finish(&order_id, result.is_ok());
            if let (Err(message), Some(before)) = (result, before) {
                self.revert(&order_id, |order| restore_payment(order, before), &message);
            }
            self.reload();
        };
        spawn_owned_by(owner, run);
    }

    /// 押し間違えた会計を取り消して、未会計に戻す。会計の記録は消さず、取り消しを記録する。
    fn void_payment(self, order_id: String) {
        let Board {
            token,
            tenant,
            owner,
            ..
        } = self;
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        let mut before = None;
        self.begin(&order_id, |order| {
            before = Some(payment_fields(order));
            order["paymentStatus"] = json!("unpaid");
            order["counterPaymentMethod"] = Value::Null;
        });
        let run = async move {
            let id = order_id.clone();
            let result = authed(token, move |access| {
                let counter = api::fetch_counter_order(access, &current, &id)?;
                let Some(version) = counter["version"].as_u64() else {
                    return Err("応答の形が想定と違います".to_owned());
                };
                let body = void_body(&request_key("mobile-void"), version);
                api::void_payment(access, &current, &id, &body)
            })
            .await;
            self.finish(&order_id, result.is_ok());
            if let (Err(message), Some(before)) = (result, before) {
                self.revert(&order_id, |order| restore_payment(order, before), &message);
            }
            self.reload();
        };
        spawn_owned_by(owner, run);
    }

    /// 数量の訂正ダイアログを開く。
    fn open_edit(self, order_id: String, heading: String) {
        let Board {
            token,
            tenant,
            editing,
            edit_lines,
            edit_version,
            edit_error,
            edit_pending,
            owner,
            ..
        } = self;
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        edit_lines.set(Vec::new());
        edit_version.set(None);
        self.edit_discount.set(None);
        self.edit_review.set(None);
        self.edit_target.set(EditTarget::default());
        edit_pending.set(None);
        edit_error.set(String::new());
        self.edit_picking.set(false);
        self.edit_choosing.set(None);
        self.edit_loading_choices.set(false);
        editing.set(Some((order_id.clone(), heading)));
        self.load_edit_menu();
        spawn_owned_by(owner, async move {
            let id = order_id.clone();
            let result = authed(token, move |access| {
                let counter = api::fetch_counter_order(access, &current, &id)?;
                let mut target = edit_target(&counter);
                if target.paid {
                    let details = api::fetch_order_details(access, &current, &id)?;
                    target.table = details["tableNumber"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned();
                }
                Ok((counter, target))
            })
            .await;
            // 読んでいる間に閉じたり、別の注文を開いたりしていたら捨てる。
            if editing.get_untracked().map(|(open, _)| open) != Some(order_id) {
                return;
            }
            match result {
                Ok((counter, target)) => match counter["version"].as_u64() {
                    Some(version) => {
                        self.edit_discount.set(
                            counter["registeredDiscount"]["rule"]["name"]
                                .as_str()
                                .map(|name| (name.to_owned(), counter_discount(&counter).total)),
                        );
                        self.edit_target.set(target);
                        edit_lines.set(amend_lines(&counter));
                        edit_version.set(Some(version));
                    }
                    None => edit_error.set("応答の形が想定と違います".to_owned()),
                },
                Err(message) => edit_error.set(message),
            }
        });
    }

    fn close_edit(self) {
        let Board {
            editing,
            edit_busy,
            edit_picking,
            edit_choosing,
            ..
        } = self;
        if !edit_busy.get_untracked() {
            edit_picking.set(false);
            edit_choosing.set(None);
            editing.set(None);
        }
    }

    /// 訂正で足せるメニュー。注文入力が覚えたメニューを先に出し、裏で読み直す。
    fn load_edit_menu(self) {
        let Board {
            token,
            tenant,
            edit_menu,
            owner,
            ..
        } = self;
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        let admin: Vec<Value> = cache::get(&current, MENU_ITEMS_PATH)
            .and_then(|body| body.as_array().cloned())
            .unwrap_or_default();
        if let Some(body) = cache::get(&current, MENU_PATH) {
            edit_menu.set(with_categories(parse_menu(&body), &admin));
        }
        spawn_owned_by(owner, async move {
            let for_menu = current.clone();
            let result = authed(token, move |access| {
                let body = api::fetch_menu(access, &for_menu)?;
                cache::put(&for_menu, MENU_PATH, &body);
                Ok(body)
            })
            .await;
            // 読めなくても、覚えていたメニューがあればそれで足せる。
            if let Ok(body) = result {
                edit_menu.set(with_categories(parse_menu(&body), &admin));
            }
        });
    }

    /// 訂正を送っていないときだけ、品目を変えられる。
    fn edit_locked(self) -> bool {
        self.edit_busy.get_untracked() || self.edit_pending.with_untracked(Option::is_some)
    }

    /// 「メニューを追加」。足すメニューの一覧を開く。
    fn start_picking(self) {
        if self.edit_locked() || self.edit_version.get_untracked().is_none() {
            return;
        }
        self.edit_error.set(String::new());
        self.edit_picking.set(true);
    }

    /// 選んだメニューを訂正に足す。選択肢がある商品は、選択肢を選んでから足す。
    fn pick_addition(self, entry: MenuEntry) {
        let Board {
            token,
            tenant,
            edit_lines,
            edit_error,
            edit_choosing,
            edit_loading_choices,
            owner,
            ..
        } = self;
        if self.edit_locked() || edit_loading_choices.get_untracked() {
            return;
        }
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        let id = entry.id.clone();
        edit_loading_choices.set(true);
        edit_error.set(String::new());
        spawn_owned_by(owner, async move {
            let result = authed(token, move |access| {
                let body = api::fetch_product_selections(access, &current, &id)?;
                serde_json::from_value::<ProductSelections>(body)
                    .map_err(|e| format!("商品の選択肢を読み込めません: {e}"))
            })
            .await;
            edit_loading_choices.set(false);
            match result {
                Ok(selections)
                    if selections.variants.is_empty() && selections.option_groups.is_empty() =>
                {
                    edit_lines.update(|lines| {
                        add_amend_line(
                            lines,
                            CartLine {
                                name: entry.name,
                                product_id: entry.id,
                                quantity: 1,
                                unit_price: entry.price,
                                ..CartLine::default()
                            },
                        )
                    });
                }
                Ok(selections) => edit_choosing.set(Some((entry, selections))),
                Err(message) => edit_error.set(message),
            }
        });
    }

    fn step_line(self, item_id: String, up: bool) {
        let Board {
            edit_lines,
            edit_busy,
            edit_pending,
            ..
        } = self;
        if edit_busy.get_untracked() || edit_pending.with_untracked(Option::is_some) {
            return;
        }
        let paid = self.edit_target.with_untracked(|target| target.paid);
        edit_lines.update(|lines| {
            if let Some(line) = lines
                .iter_mut()
                .find(|line| line.item_id == item_id && (!paid || line.addition.is_some()))
            {
                line.quantity = if up {
                    (line.quantity + 1).min(MAX_LINE_QUANTITY)
                } else {
                    line.quantity.saturating_sub(1)
                };
            }
        });
    }

    fn save_edit(self) {
        let Board {
            token,
            tenant,
            orders,
            editing,
            edit_lines,
            edit_version,
            edit_busy,
            edit_error,
            edit_pending,
            owner,
            ..
        } = self;
        let (Some(current), Some((order_id, _)), Some(version)) = (
            tenant.get_untracked(),
            editing.get_untracked(),
            edit_version.get_untracked(),
        ) else {
            return;
        };
        if edit_busy.get_untracked()
            || !self.edit_changed()
            || self.edit_empties_handed_over()
            || self.follow_up_unsettled()
        {
            return;
        }
        let target = self.edit_target.get_untracked();
        if target.paid {
            let body = follow_up_body(&session_id(), &target, &edit_lines.get_untracked());
            edit_pending.set(Some(body.clone()));
            edit_busy.set(true);
            edit_error.set(String::new());
            spawn_owned_by(owner, async move {
                let result = authed(token, move |access| {
                    api::place_follow_up(access, &current, &body)
                })
                .await;
                edit_busy.set(false);
                match result {
                    Ok(Ok(_)) => {
                        edit_pending.set(None);
                        editing.set(None);
                        self.reload();
                    }
                    // 失敗したらダイアログは開いたままにして、そこにエラーを出す。
                    Ok(Err(failure)) => {
                        // 断られたと確定したときだけ、直して送れるように戻す。
                        if !failure.uncertain {
                            edit_pending.set(None);
                        }
                        edit_error.set(failure.message);
                        self.reload();
                    }
                    // トークンを取り直せなかった。Field には届いていない。
                    Err(message) => {
                        edit_pending.set(None);
                        edit_error.set(message);
                    }
                }
            });
            return;
        }
        let mut body = match edit_pending.get_untracked() {
            // 結果が分からないままの訂正は、同じ本文をそのまま送り直す。
            Some(body) => body,
            None => {
                if self.edit_cancels() {
                    // 取り消しもダイアログを開いたまま送る。先に閉じると、ダイアログと一緒に
                    // この送信の処理まで捨てられ、ボタンが「送信中…」のまま戻らない。
                    edit_busy.set(true);
                    edit_error.set(String::new());
                    spawn_owned_by(owner, async move {
                        let id = order_id.clone();
                        let result = authed(token, move |access| {
                            api::advance_order(access, &current, &id, "cancel")
                        })
                        .await;
                        edit_busy.set(false);
                        match result {
                            Ok(_) => {
                                orders.update(|list| {
                                    list.retain(|o| o["orderId"] != order_id.as_str())
                                });
                                editing.set(None);
                                self.reload();
                            }
                            Err(message) => edit_error.set(message),
                        }
                    });
                    return;
                }
                let nanos = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or_default();
                amend_body(
                    &format!("mobile-amend-{nanos:x}"),
                    version,
                    &edit_lines.get_untracked(),
                )
            }
        };
        if self.edit_discount.with_untracked(Option::is_some)
            && edit_pending.with_untracked(Option::is_none)
        {
            let lines = edit_lines.get_untracked();
            if let Some((_, total, discount)) = self
                .edit_review
                .get_untracked()
                .filter(|(seen, _, _)| *seen == lines)
            {
                body["discountReview"] =
                    json!({"preview":false,"totalYen":total,"discountYen":discount});
            } else {
                body["discountReview"] = json!({"preview":true,"totalYen":0,"discountYen":0});
                edit_busy.set(true);
                edit_error.set(String::new());
                spawn_owned_by(owner, async move {
                    let id = order_id.clone();
                    let result = authed(token, move |access| {
                        api::amend_order(access, &current, &id, &body)
                    })
                    .await;
                    edit_busy.set(false);
                    if editing.get_untracked().map(|p| p.0) != Some(order_id) {
                        return;
                    }
                    match result {
                        Ok(Ok(quote)) => match (
                            nanodollar_yen(&quote["total"]),
                            nanodollar_yen(&quote["discount"]),
                        ) {
                            (Some(total), Some(discount)) => {
                                self.edit_review.set(Some((lines, total, discount)))
                            }
                            _ => edit_error.set("割引後の金額を確認できません".to_owned()),
                        },
                        Ok(Err(failure)) => edit_error.set(failure.message),
                        Err(message) => edit_error.set(message),
                    }
                });
                return;
            }
        }
        edit_pending.set(Some(body.clone()));
        edit_busy.set(true);
        edit_error.set(String::new());
        spawn_owned_by(owner, async move {
            let result = authed(token, move |access| {
                api::amend_order(access, &current, &order_id, &body)
            })
            .await;
            edit_busy.set(false);
            match result {
                Ok(Ok(_)) => {
                    edit_pending.set(None);
                    editing.set(None);
                    self.reload();
                }
                // 失敗したらダイアログは開いたままにして、そこにエラーを出す。
                Ok(Err(failure)) => {
                    // 断られたと確定したときだけ、数量を直せるように戻す。
                    if !failure.uncertain {
                        edit_pending.set(None);
                    }
                    edit_error.set(failure.message);
                }
                // トークンを取り直せなかった。Field には届いていない。
                Err(message) => {
                    edit_pending.set(None);
                    edit_error.set(message);
                }
            }
        });
    }

    /// 確定した注文の、テーブル番号・来店・客層・メモの入力を開く。
    fn open_details(self, order_id: String, heading: String) {
        let Board {
            token,
            tenant,
            orders,
            detailing,
            detail_ready,
            detail_error,
            detail_busy,
            owner,
            ..
        } = self;
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        if detail_busy.get_untracked() {
            return;
        }
        let memo = orders.with_untracked(|list| {
            list.iter()
                .find(|o| o["orderId"].as_str() == Some(order_id.as_str()))
                .map(shared_memo)
                .unwrap_or_default()
        });
        self.detail_table.set(String::new());
        self.detail_visit.set(None);
        self.detail_guests.set(GuestTally::default());
        self.detail_memo.set(memo.clone());
        self.detail_memo_before.set(memo);
        detail_ready.set(false);
        detail_error.set(String::new());
        detailing.set(Some((order_id.clone(), heading)));
        spawn_owned_by(owner, async move {
            let id = order_id.clone();
            let result = authed(token, move |access| {
                api::fetch_order_details(access, &current, &id)
            })
            .await;
            // 読んでいる間に閉じたり、別の注文を開いたりしていたら捨てる。
            if detailing.get_untracked().map(|(open, _)| open) != Some(order_id) {
                return;
            }
            match result {
                Ok(details) => {
                    self.detail_table.set(
                        details["tableNumber"]
                            .as_str()
                            .unwrap_or_default()
                            .to_owned(),
                    );
                    self.detail_visit
                        .set(visit_value(details["visitType"].as_str()));
                    self.detail_guests.set(guest_tally(&details["guestCounts"]));
                    detail_ready.set(true);
                }
                Err(message) => detail_error.set(message),
            }
        });
    }

    fn close_details(self) {
        if !self.detail_busy.get_untracked() {
            self.detailing.set(None);
        }
    }

    fn save_details(self) {
        let Board {
            token,
            tenant,
            orders,
            detailing,
            detail_ready,
            detail_busy,
            detail_error,
            owner,
            ..
        } = self;
        let (Some(current), Some((order_id, _))) =
            (tenant.get_untracked(), detailing.get_untracked())
        else {
            return;
        };
        if detail_busy.get_untracked() || !detail_ready.get_untracked() {
            return;
        }
        let memo = self.detail_memo.get_untracked();
        let body = details_body(
            &self.detail_table.get_untracked(),
            self.detail_visit.get_untracked(),
            &self.detail_guests.get_untracked(),
            (memo != self.detail_memo_before.get_untracked()).then_some(memo.as_str()),
        );
        detail_busy.set(true);
        detail_error.set(String::new());
        spawn_owned_by(owner, async move {
            let id = order_id.clone();
            let result = authed(token, move |access| {
                api::save_order_details(access, &current, &id, &body)
            })
            .await;
            detail_busy.set(false);
            match result {
                Ok(saved) => {
                    // 読み直しを待たずに、席の番号をすぐ一覧へ出す。
                    orders.update(|list| {
                        if let Some(order) = list
                            .iter_mut()
                            .find(|o| o["orderId"].as_str() == Some(order_id.as_str()))
                        {
                            order["tableNumber"] = saved["tableNumber"].clone();
                        }
                    });
                    detailing.set(None);
                    self.reload();
                    self.load_today();
                }
                // 失敗したらダイアログは開いたままにして、そこにエラーを出す。
                Err(message) => detail_error.set(message),
            }
        });
    }

    /// 未会計の注文の値引きを開く。今の小計と、手で入れた値引きを読んでから入れさせる。
    fn open_discount(self, order_id: String, heading: String) {
        let Board {
            token,
            tenant,
            discounting,
            discount_info,
            discount_busy,
            discount_error,
            owner,
            ..
        } = self;
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        if discount_busy.get_untracked() {
            return;
        }
        self.discount_percent.set(false);
        self.discount_value.set(String::new());
        self.discount_reason.set(DEFAULT_DISCOUNT_REASON.to_owned());
        discount_info.set(None);
        discount_error.set(String::new());
        discounting.set(Some((order_id.clone(), heading)));
        spawn_owned_by(owner, async move {
            let id = order_id.clone();
            let result = authed(token, move |access| {
                api::fetch_counter_order(access, &current, &id)
            })
            .await;
            // 読んでいる間に閉じたり、別の注文を開いたりしていたら捨てる。
            if discounting.get_untracked().map(|(open, _)| open) != Some(order_id) {
                return;
            }
            match result {
                Ok(counter) => discount_info.set(Some(counter_discount(&counter))),
                Err(message) => discount_error.set(message),
            }
        });
    }

    fn close_discount(self) {
        if !self.discount_busy.get_untracked() {
            self.discounting.set(None);
        }
    }

    /// 値引きを記録する。`remove` なら手で入れた値引きを外す。
    /// 送る直前に今の版を読み直すので、ほかの端末で変わっていても古い版では送らない。
    fn save_discount(self, remove: bool) {
        let Board {
            token,
            tenant,
            orders,
            discounting,
            discount_info,
            discount_busy,
            discount_error,
            owner,
            ..
        } = self;
        let (Some(current), Some((order_id, _))) =
            (tenant.get_untracked(), discounting.get_untracked())
        else {
            return;
        };
        if discount_busy.get_untracked() || discount_info.with_untracked(Option::is_none) {
            return;
        }
        let amount = if remove {
            None
        } else {
            match parse_discount(
                &self.discount_value.get_untracked(),
                self.discount_percent.get_untracked(),
            ) {
                Ok(amount) => Some(amount),
                Err(message) => {
                    discount_error.set(message);
                    return;
                }
            }
        };
        let reason = self.discount_reason.get_untracked();
        discount_busy.set(true);
        discount_error.set(String::new());
        spawn_owned_by(owner, async move {
            let id = order_id.clone();
            let result = authed(token, move |access| {
                let counter = api::fetch_counter_order(access, &current, &id)?;
                let Some(version) = counter["version"].as_u64() else {
                    return Err("応答の形が想定と違います".to_owned());
                };
                let body = discount_body(&request_key("mobile-discount"), version, &reason, amount);
                api::discount_order(access, &current, &id, &body)
            })
            .await;
            discount_busy.set(false);
            match result {
                Ok(saved) => {
                    // 読み直しを待たずに、値引きのあとの金額を一覧へ出す。
                    let info = counter_discount(&saved);
                    orders.update(|list| {
                        if let Some(order) = list
                            .iter_mut()
                            .find(|o| o["orderId"].as_str() == Some(order_id.as_str()))
                        {
                            order["totalAmount"] = json!(info.total);
                            order["discountAmount"] = json!(info.discount);
                        }
                    });
                    discounting.set(None);
                    self.reload();
                    self.load_today();
                }
                // 失敗したらダイアログは開いたままにして、そこにエラーを出す。
                Err(message) => discount_error.set(discount_error_message(&message)),
            }
        });
    }

    /// 注文の今の段階（ID・名前・色）と、次へ進めるボタンの文字。
    fn step(self, order: &Value) -> Option<(String, String, u32, Option<String>)> {
        let stages = self.stages.get();
        board_step(&stages, order).map(|(current, next)| {
            (
                current.id.clone(),
                current.label.clone(),
                stage_color(&current.status),
                next.map(|n| format!("「{}」にする", n.label)),
            )
        })
    }

    /// 戻せる前の段階（今の段階の ID, 前の段階の名前）。最初の段階・取り消した注文・
    /// お渡しのあとに会計した注文（先に会計を取り消す）は None。
    fn back_step(self, order: &Value) -> Option<(String, String)> {
        back_target(&self.stages.get(), order)
    }

    /// 今の段階の名前。段階にあたらない状態なら、状態の呼び方。お渡しのあとで足した品目が
    /// 残っていれば、そう分かるようにする。
    fn stage_label(self, order: &Value) -> String {
        let label = self
            .step(order)
            .map(|(_, label, _, _)| label)
            .unwrap_or_else(|| {
                features::status_label(order["status"].as_str().unwrap_or_default())
            });
        if has_late_items(order) {
            format!("{label}・追加あり")
        } else {
            label
        }
    }

    fn stage_color(self, order: &Value) -> u32 {
        self.step(order).map_or(TINT, |(_, _, color, _)| color)
    }
}

/// 進行中の注文を 5 秒ごとに読み直し、新しい注文が入ったら音で知らせる。
/// 見た目は無い。注文の一覧を出している間だけ置く。
#[component]
pub fn board_sync(board: Board) -> Element {
    // 置いていない間に入った注文は、次に置いたとき「もとからあった注文」として数える。
    board.seen.set(None);
    // 画面を閉じたら読み直しをやめる。
    let alive = Arc::new(AtomicBool::new(true));
    {
        let alive = alive.clone();
        on_cleanup(move || alive.store(false, Ordering::Relaxed));
    }
    // 前に読んだ注文があれば、取り直しを待たずにすぐ出す。新しい注文の通知音は、
    // これまでどおり最初に取り直した分を「もとからあった注文」として数える。
    if !board.loaded.get_untracked() {
        if let Some(current) = board.tenant.get_untracked() {
            if let Some(Value::Array(mut list)) = cache::get(&current, TODAY_ORDERS_PATH) {
                // 前の日に終わった注文は出さない。
                let today = today_jst();
                list.retain(|order| !is_closed(order) || placed_today(order, &today));
                let store = board.store.current_untracked().map(|s| s.id);
                list.retain(|order| order_store::shows_order(order, store.as_deref()));
                board.orders.set(list);
                board.loaded.set(true);
            }
        }
    }
    board.reload();
    board.load_stages();
    board.load_today();
    spawn_local(async move {
        let mut polls = 0_u32;
        loop {
            let _ = run_blocking(|| std::thread::sleep(POLL_INTERVAL)).await;
            if !alive.load(Ordering::Relaxed) {
                break;
            }
            board.reload();
            // 集計は注文が変わるたびに読む。日付が変わったときのために、1 分ごとにも読む。
            polls += 1;
            if polls % 12 == 0 {
                board.load_today();
            }
        }
    });
    let chime = board.chime;
    render! {
        View(style: css!(position: PositionKind::Absolute, width: px(0), height: px(0))) {
            field_glass::KeepAwake()
            field_glass::Chime(count: computed(move || chime.get()))
        }
    }
}

/// 注文の品目。左の四角を押すと「出した」を付け外しする。
/// スマホのカードと iPad の詳細で同じものを使う。
#[component]
fn order_items_list(board: Board, order: Value, font: f32) -> Element {
    let Board {
        groups, categories, ..
    } = board;
    let can_serve = !is_closed(&order);
    // お渡しのあとは、足した品目だけにチェックを付ける。お渡しした品目のチェックは外させない
    // （外すと、足した品目が残っているか分からなくなる）。
    let handed_over = order["status"] == "picked_up";
    let order_id = signal(order["orderId"].as_str().unwrap_or_default().to_owned());
    let order = order.clone();
    let rows = computed(move || {
        groups.with(|groups| categories.with(|categories| card_rows(&order, groups, categories)))
    });
    render! {
        View(
            style: css!(display: Display::Flex, flex_direction: FlexDirection::Column, gap: px(font * 0.3)),
        ) {
            ForEach(
                each: move || rows.get(),
                key: |row: &CardRow| row.key.clone(),
                children: move |row: ReadSignal<CardRow>| {
                    let row = row.get_untracked();
                    let served = row.served;
                    let item_id = row
                        .item_id
                        .clone()
                        .filter(|_| can_serve && !(handed_over && served));
                    let has_box = item_id.is_some();
                    let item_id = signal(item_id);
                    render! {
                        View(
                            style: css!(
                                display: Display::Flex,
                                flex_direction: FlexDirection::Row,
                                align_items: AlignItems::Center,
                                gap: px(12),
                            )
                            // 指で押しやすい高さにする。
                            .min_height(px(if has_box { 40.0 } else { 0.0 })),
                            on_tap: move |_| {
                                if let Some(item) = item_id.get_untracked() {
                                    board.toggle_served(order_id.get_untracked(), item, !served);
                                }
                            },
                        ) {
                            Show(when: move || has_box) {
                                View(style: check_box_style(served, 26.0, false)) {
                                    Text(value: if served { "✓" } else { "" }, style: check_mark_style(18.0))
                                }
                            }
                            Text(
                                value: row.text,
                                style: css!(
                                    color: hex(LABEL),
                                    opacity: served_opacity(served),
                                    font_size: px(font),
                                    flex_grow: 1.0,
                                    flex_shrink: 1.0,
                                )
                                .flex_basis(px(0)),
                            )
                        }
                    }
                },
            )
        }
    }
}

/// 品目の左に出す四角。付いていれば緑で塗る。
fn check_box_style(checked: bool, size: f32, sending: bool) -> Css {
    css!(
        width: px(size),
        height: px(size),
        border_radius: px(size * 0.25),
        display: Display::Flex,
        justify_content: JustifyContent::Center,
        align_items: AlignItems::Center,
        flex_shrink: 0.0,
        background_color: if checked { hex(SECONDARY_LABEL) } else { cell_color() },
        opacity: if sending { 0.4 } else { 1.0 },
    )
    .border(
        Border::new()
            .width(px(if size > 20.0 { 2.0 } else { 1.0 }))
            .color(hex(SECONDARY_LABEL))
            .style(BorderStyle::Solid),
    )
}

/// 出した品目の文字の薄さ。文字の色では分けない：Whisker は同じ文字・同じ大きさの
/// 描画を使い回すので、ほかの注文の同じ商品まで、出していないのに灰色になる。
/// 「今日」に並べる数字。会社が選んだ項目だけを、決まった順に。
fn summary_cells(t: &DayTotals, shown: &[String]) -> Vec<(&'static str, String)> {
    let wants = |key: &str| shown.iter().any(|k| k == key);
    let mut cells = Vec::new();
    if wants("orders") {
        cells.push(("注文", format!("{}件", t.orders)));
    }
    if wants("guests") {
        cells.push(("客数", guests_text(t.guests)));
    }
    if wants("sales") {
        cells.push(("金額", yen(t.yen)));
    }
    cells
}

/// 今日の件数・客数・金額。iPad の左の一覧の下に出す。
#[component]
fn today_totals(board: Board) -> Element {
    let cells = move || {
        board
            .today
            .get()
            .map(|t| board.summary.with(|shown| summary_cells(&t, shown)))
            .unwrap_or_default()
    };
    render! {
        View(
            style: css!(
                display: Display::Flex,
                flex_direction: FlexDirection::Column,
                gap: px(4),
                padding: (px(10), px(16), px(20), px(16)),
                flex_shrink: 0.0,
                background_color: cell_color(),
            ),
        ) {
            Text(value: "今日", style: css!(color: hex(SECONDARY_LABEL), font_size: px(12)))
            Show(when: move || {
                board.today.with(|t| t.is_some_and(|t| t.methods.is_some()))
                    && board.summary.with(|shown| shown.iter().any(|k| k == "methods"))
            }) {
                Text(
                    value: computed(move || {
                        board.today.get().and_then(|t| t.methods).map(methods_text).unwrap_or_default()
                    }),
                    max_lines: 1u32,
                    style: css!(color: hex(SECONDARY_LABEL), font_size: px(12)),
                )
            }
            View(
                style: css!(
                    display: Display::Flex,
                    flex_direction: FlexDirection::Row,
                    justify_content: JustifyContent::SpaceBetween,
                ),
            ) {
                ForEach(
                    each: cells,
                    key: |cell: &(&'static str, String)| format!("{}{}", cell.0, cell.1),
                    children: |cell: ReadSignal<(&'static str, String)>| {
                        let (label, value) = cell.get_untracked();
                        render! {
                            View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Column)) {
                                Text(value: label, style: css!(color: hex(SECONDARY_LABEL), font_size: px(12)))
                                Text(
                                    value: value,
                                    max_lines: 1u32,
                                    style: css!(color: hex(LABEL), font_size: px(18), font_weight: FontWeight::Numeric(600)),
                                )
                            }
                        }
                    },
                )
            }
        }
    }
}

/// 注文の品目を全部出し終えたか。
/// 会計を記録できる注文か（店頭払いで、まだ払っていない、取り消していない）。
fn can_pay(order: &Value) -> bool {
    order["paymentStatus"] == "unpaid"
        && !matches!(order["status"].as_str(), Some("cancelled" | "pending"))
}

/// 戻せる前の段階（今の段階の ID, 前の段階の名前）。`Board::back_step` を見る。
fn back_target(stages: &[BoardStage], order: &Value) -> Option<(String, String)> {
    let index = crate::board::board_index(stages, order)?;
    let previous = stages.get(index.checked_sub(1)?)?;
    if order["status"] == "picked_up" && order["paymentStatus"] != "unpaid" {
        return None;
    }
    Some((stages[index].id.clone(), previous.label.clone()))
}

/// 送り直しても同じ記録になるよう、1 回の操作ごとに作る鍵。
fn request_key(prefix: &str) -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    format!("{prefix}-{nanos:x}")
}

/// 会計の取り消しの本文。取り消す会計の金額と払い方は Field が記録から決める。
fn void_body(request_key: &str, version: u64) -> Value {
    json!({
        "requestKey": request_key,
        "expectedVersion": version,
        "reason": "スタッフ用アプリで会計を取り消し",
        "amount": 0,
    })
}

/// 保存できずに戻したときの知らせ。
fn failure_text(message: &str) -> String {
    format!("保存できなかったので、元に戻しました。{message}")
}

/// 段階を先に変える前の値（状態と、記録した段階）。
type StageFields = (Value, Value);

fn stage_fields(order: &Value) -> StageFields {
    (order["status"].clone(), order["boardStageId"].clone())
}

fn restore_stage(order: &mut Value, (status, stage): StageFields) {
    order["status"] = status;
    order["boardStageId"] = stage;
}

/// 会計を先に変える前の値（会計の状態と払い方）。
type PaymentFields = (Value, Value);

fn payment_fields(order: &Value) -> PaymentFields {
    (
        order["paymentStatus"].clone(),
        order["counterPaymentMethod"].clone(),
    )
}

fn restore_payment(order: &mut Value, (status, method): PaymentFields) {
    order["paymentStatus"] = status;
    order["counterPaymentMethod"] = method;
}

/// 品目 1 つの「出した」を付ける・外す（画面の注文だけ）。
fn set_served(order: &mut Value, item_id: &str, served: bool) {
    let mut ids: Vec<String> = served_item_ids(order)
        .into_iter()
        .filter(|id| *id != item_id)
        .map(str::to_owned)
        .collect();
    if served {
        ids.push(item_id.to_owned());
    }
    order["servedItemIds"] = json!(ids);
}

/// 会計した払い方の呼び方。Field の一覧が払い方を返さない注文（古い会計など）は None。
fn payment_method_label(order: &Value) -> Option<&'static str> {
    match order["counterPaymentMethod"].as_str()? {
        "cash" => Some("現金"),
        "card" => Some("クレジット"),
        "qr" => Some("コード"),
        "other" => Some("その他"),
        _ => None,
    }
}

/// 値引きの理由を空にしたときに送る言葉。Field は理由を必ず求める。
const DEFAULT_DISCOUNT_REASON: &str = "値引き";
/// Field が受け付ける理由の長さ。
const MAX_DISCOUNT_REASON_CHARS: usize = 500;

/// スタッフが入れた値引き。円か %。
#[derive(Clone, Copy, Debug, PartialEq)]
enum DiscountAmount {
    Yen(i64),
    Percent(u32),
}

/// 注文の小計・値引き・合計（円）。`manual` は手で入れた値引きで、`discount` はクーポンも含む。
/// 古い Field は小計や値引きを返さないので、そのときは値引きなし（小計 = 合計）とみなす。
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct CounterDiscount {
    subtotal: i64,
    discount: i64,
    manual: i64,
    total: i64,
}

/// Field の金額（円の 100 万倍）を円にする。
fn nanodollar_yen(value: &Value) -> Option<i64> {
    value.as_i64().map(|n| n / 1_000_000)
}

fn counter_discount(counter: &Value) -> CounterDiscount {
    let total = nanodollar_yen(&counter["total"]).unwrap_or_default();
    let discount = nanodollar_yen(&counter["discount"]).unwrap_or_default();
    CounterDiscount {
        subtotal: nanodollar_yen(&counter["subtotal"]).unwrap_or(total + discount),
        discount,
        manual: nanodollar_yen(&counter["manualDiscount"]).unwrap_or_default(),
        total,
    }
}

/// 入れた値引きを読む。カンマ・「円」・「%」・空白は無視し、全角の数字も読む。
fn parse_discount(text: &str, percent: bool) -> Result<DiscountAmount, String> {
    let digits: String = text
        .chars()
        .filter(|c| !matches!(c, ',' | '，' | '円' | '¥' | '￥' | '%' | '％') && !c.is_whitespace())
        .map(|c| match c {
            '０'..='９' => char::from_u32(c as u32 - '０' as u32 + '0' as u32).unwrap_or(c),
            _ => c,
        })
        .collect();
    if digits.is_empty() {
        return Err(if percent {
            "何 % 引くかを入れてください".to_owned()
        } else {
            "値引きする金額を入れてください".to_owned()
        });
    }
    let Ok(value) = digits.parse::<i64>() else {
        return Err("数字だけで入れてください".to_owned());
    };
    if value <= 0 {
        return Err("1 以上の数を入れてください".to_owned());
    }
    if percent {
        if value > 100 {
            return Err("% は 1〜100 で入れてください".to_owned());
        }
        return Ok(DiscountAmount::Percent(value as u32));
    }
    Ok(DiscountAmount::Yen(value))
}

/// 値引きの本文。`amount` が None なら、手で入れた値引きを外す（円も % も送らない）。
/// `discountYen` は円のまま送る（ほかの金額のような 100 万倍にはしない）。
fn discount_body(
    request_key: &str,
    version: u64,
    reason: &str,
    amount: Option<DiscountAmount>,
) -> Value {
    let reason: String = match reason.trim() {
        "" => DEFAULT_DISCOUNT_REASON.to_owned(),
        text => text.chars().take(MAX_DISCOUNT_REASON_CHARS).collect(),
    };
    let mut body = json!({
        "requestKey": request_key,
        "expectedVersion": version,
        "reason": reason,
    });
    match amount {
        Some(DiscountAmount::Yen(yen)) => body["discountYen"] = json!(yen),
        Some(DiscountAmount::Percent(percent)) => body["discountPercent"] = json!(percent),
        None => {}
    }
    body
}

/// Field が値引きを断ったときの英語の文を、店頭で分かる言葉にする。知らない文はそのまま出す。
fn discount_error_message(raw: &str) -> String {
    const KNOWN: [(&str, &str); 8] = [
        (
            "Give either discountYen or discountPercent",
            "円か % のどちらか一方で入れてください",
        ),
        (
            "Discount must be a positive whole-yen amount",
            "値引きは 1 円単位の金額で入れてください",
        ),
        (
            "Discount cannot exceed the order total",
            "値引きが合計より大きくなっています",
        ),
        (
            "Discount percent must be between 1 and 100",
            "% は 1〜100 で入れてください",
        ),
        (
            "Discount rounds to zero yen",
            "この % だと値引きが 0 円になります",
        ),
        (
            "Only an unpaid counter order can be discounted",
            "会計前の注文だけ値引きできます",
        ),
        (
            "Today's counter is closed",
            "今日のレジは締めたあとなので、値引きできません",
        ),
        (
            "Order changed; reload before retrying",
            "ほかの端末で注文が変わりました。もう一度お試しください",
        ),
    ];
    KNOWN
        .iter()
        .find(|(english, _)| raw.contains(english))
        .map_or_else(|| raw.to_owned(), |(_, japanese)| (*japanese).to_owned())
}

/// 一覧の注文に値引きがあるときの「小計 ¥X − 値引き ¥Y」。値引きが無ければ None。
fn discount_line(order: &Value) -> Option<String> {
    let discount = order["discountAmount"].as_i64().filter(|d| *d > 0)?;
    let total = order["totalAmount"].as_i64().unwrap_or_default();
    Some(format!(
        "小計 {} − {} {}",
        yen(total + discount),
        order["counterDiscountName"].as_str().unwrap_or("値引き"),
        yen(discount)
    ))
}

/// 店頭の会計の本文。`total` は円の 100 万倍。会計の画面と同じく、合計をそのまま受け取った額にする。
fn payment_body(request_key: &str, version: u64, total: i64, method: &str) -> Value {
    json!({
        "requestKey": request_key,
        "expectedVersion": version,
        "reason": "スタッフ用アプリで会計",
        "amount": total,
        "method": method,
    })
}

fn all_served(order: &Value) -> bool {
    let served = served_item_ids(order);
    let mut items = order_items(order).peekable();
    items.peek().is_some()
        && items.all(|item| {
            item["itemId"]
                .as_str()
                .is_some_and(|id| served.contains(&id))
        })
}

/// 会計まで済んだ注文か。取り消した注文も、もう手を付けないので同じに扱う。
/// 品目を出し終えただけの注文は、まだお会計が残っているので含めない。
/// iPad の左の一覧の見出し。一覧にはお渡し済みの注文も並ぶので、件数は一覧の全部と、
/// そのうち進行中・まだ会計していない数を出す（「進行中 0件」の下にカードが並ばないように）。
fn rail_heading(orders: &[Value]) -> String {
    let listed = orders
        .iter()
        .filter(|order| order["status"] != "cancelled")
        .count();
    let open = in_progress(orders).len();
    let unpaid = orders.iter().filter(|order| !is_settled(order)).count();
    let mut heading = format!("今日 {listed}件 · 進行中 {open}件");
    if unpaid > 0 {
        heading.push_str(&format!(" · 未会計 {unpaid}件"));
    }
    heading
}

fn is_settled(order: &Value) -> bool {
    order["paymentStatus"] == "paid" || order["status"] == "cancelled"
}

/// 注文カードの地の色。会計まで済んだ注文はグレーにし、残りが目に入るようにする。
fn card_color(done: bool) -> Color {
    if done { hex(DISABLED) } else { cell_color() }
}

fn served_opacity(served: bool) -> f32 {
    if served { 0.45 } else { 1.0 }
}

fn check_mark_style(size: f32) -> Css {
    css!(color: Color::hex(0xFFFFFF), font_size: px(size), font_weight: FontWeight::Bold)
}

/// 注文を進めるボタンと、数量の訂正のボタン。スマホのカードと iPad の詳細で同じものを使う。
#[component]
fn order_actions(board: Board, order: Value) -> Element {
    let amendable = can_amend(&order);
    let cancelled = order["status"] == "cancelled";
    let heading = signal(order_heading(&order));
    let id = signal(order["orderId"].as_str().unwrap_or_default().to_owned());
    let order_id = order["orderId"].as_str().unwrap_or_default().to_owned();
    // 今の注文（段階・チェック・会計は、保存を待たずに一覧の中で変わる）。
    let live = computed(move || {
        board.orders.with(|list| {
            list.iter()
                .find(|o| o["orderId"].as_str() == Some(order_id.as_str()))
                .cloned()
        })
    });
    // 段階は店の設定を読み終えると変わるので、設定に合わせて出し直す。
    let step = computed(move || live.get().and_then(|order| board.step(&order)));
    let has_step = computed(move || step.get().is_some_and(|(_, _, _, next)| next.is_some()));
    let color = computed(move || step.get().map_or(TINT, |(_, _, color, _)| color));
    let label = computed(move || {
        step.get()
            .and_then(|(_, _, _, next)| next)
            .unwrap_or_default()
    });
    // 一つ前の段階に戻すボタン。お渡しのあとの会計済みは、先に会計を取り消してから。
    let back = computed(move || live.get().and_then(|order| board.back_step(&order)));
    let back_label = computed(move || {
        back.get()
            .map(|(_, previous)| format!("↩ 「{previous}」に戻す"))
            .unwrap_or_default()
    });
    // お渡し済みは、全部の品目にチェックを付けてから。
    let waiting_serve = computed(move || {
        live.get()
            .is_some_and(|order| board.next_is_handover(&order) && !all_served(&order))
    });
    let unpaid = computed(move || live.get().is_some_and(|order| can_pay(&order)));
    // 値引きがあれば「小計 ¥X − 値引き ¥Y」を合計の近くに出す。
    let discounted = computed(move || {
        live.get()
            .and_then(|order| discount_line(&order))
            .unwrap_or_default()
    });
    let paid = computed(move || {
        live.get()
            .is_some_and(|order| order["paymentStatus"] == "paid")
    });
    let paid_label = computed(move || {
        live.get()
            .and_then(|order| payment_method_label(&order))
            .map_or_else(
                || "✓ 会計済み".to_owned(),
                |method| format!("✓ 会計済み（{method}）"),
            )
    });
    render! {
        View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Column, gap: px(8))) {
            Show(when: move || has_step.get()) {
                View(
                    style: computed(move || button_style(color.get(), !waiting_serve.get())),
                    on_tap: move |_| {
                        if waiting_serve.get_untracked() {
                            return;
                        }
                        if let Some((from, _, _, _)) = step.get_untracked() {
                            board.advance(id.get_untracked(), from);
                        }
                    },
                ) {
                    Text(
                        value: computed(move || {
                            if waiting_serve.get() {
                                "全部チェックするとお渡し済みにできます".to_owned()
                            } else {
                                label.get()
                            }
                        }),
                        style: button_text_style(),
                    )
                }
            }
            Show(when: move || !discounted.get().is_empty()) {
                Text(value: discounted, style: css!(color: hex(SECONDARY_LABEL), font_size: px(15)))
            }
            // 店頭の会計。払い方を押すと、その金額で会計済みにする。
            Show(when: move || unpaid.get()) {
                View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Row, align_items: AlignItems::Center, gap: px(8))) {
                    Text(value: "会計済みにする", style: css!(color: hex(SECONDARY_LABEL), font_size: px(15)))
                    View(style: on_card_button_style().flex_grow(1.0).flex_basis(px(0)), on_tap: move |_| board.pay(id.get_untracked(), "cash")) {
                        Text(value: "現金", style: css!(color: hex(LABEL), font_size: px(17)))
                    }
                    View(style: on_card_button_style().flex_grow(1.0).flex_basis(px(0)), on_tap: move |_| board.pay(id.get_untracked(), "card")) {
                        Text(value: "クレジット", style: css!(color: hex(LABEL), font_size: px(17)))
                    }
                    View(style: on_card_button_style().flex_grow(1.0).flex_basis(px(0)), on_tap: move |_| board.pay(id.get_untracked(), "qr")) {
                        Text(value: "コード", style: css!(color: hex(LABEL), font_size: px(17)))
                    }
                }
                // 登録割引との併用はできない。
                Show(when: move || live.with(|order| order.as_ref().is_some_and(|o| o["counterDiscountName"].is_null()))) {
                View(
                    style: on_card_button_style(),
                    on_tap: move |_| board.open_discount(id.get_untracked(), heading.get_untracked()),
                ) {
                    Text(value: "値引き", style: css!(color: hex(LABEL), font_size: px(17)))
                }
                }
            }
            // 押し間違えた段階を戻す。
            Show(when: move || back.with(Option::is_some)) {
                View(
                    style: on_card_button_style(),
                    on_tap: move |_| {
                        if let Some((from, _)) = back.get_untracked() {
                            board.back(id.get_untracked(), from);
                        }
                    },
                ) {
                    Text(value: back_label, style: css!(color: hex(LABEL), font_size: px(17)))
                }
            }
            Show(when: move || paid.get()) {
                View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Row, align_items: AlignItems::Center, gap: px(8))) {
                    Text(
                        value: paid_label,
                        style: css!(color: hex(GREEN), font_size: px(17), font_weight: FontWeight::Numeric(600), flex_grow: 1.0, text_align: TextAlign::Center),
                    )
                    // 押し間違えた会計を取り消して、未会計に戻す。
                    View(style: on_card_button_style(), on_tap: move |_| board.void_payment(id.get_untracked())) {
                        Text(value: "会計を取り消す", style: css!(color: hex(LABEL), font_size: px(15)))
                    }
                }
            }
            // 席や客層は、確定したあと（お渡しのあとも）に入れ直せる。
            Show(when: move || !cancelled) {
                View(
                    style: on_card_button_style(),
                    on_tap: move |_| board.open_details(id.get_untracked(), heading.get_untracked()),
                ) {
                    Text(
                        value: "テーブル番号・客層・メモを入力",
                        style: css!(color: hex(LABEL), font_size: px(17)),
                    )
                }
            }
            // 入れ間違いを直す・品目を足す。どの段階でも、会計のあとでも同じ場所に出す。
            Show(when: move || amendable) {
                View(
                    style: on_card_button_style(),
                    on_tap: move |_| board.open_edit(id.get_untracked(), heading.get_untracked()),
                ) {
                    Text(
                        value: "注文の修正・追加",
                        style: css!(color: hex(LABEL), font_size: px(17)),
                    )
                }
            }
        }
    }
}

/// スマホの注文ボード。進行中の注文をカードで縦に並べる。
#[component]
pub fn order_board(board: Board) -> Element {
    let Board {
        token,
        tenant,
        orders,
        loaded,
        error,
        updated,
        stages,
        ..
    } = board;
    // 段階を決める画面を開いているか。
    let editing_stages = signal(false);
    // 「お渡し済み」は、終わった今日の注文を見て、テーブル番号や客層をあとから入れるため。
    let finished = signal(false);
    let open = computed(move || orders.with(|list| in_progress(list)));
    let shown = computed(move || {
        if finished.get() {
            newest_first(orders.with(|list| {
                list.iter()
                    .filter(|order| is_closed(order))
                    .cloned()
                    .collect()
            }))
        } else {
            open.get()
        }
    });
    render! {
        View(style: screen_style().position(PositionKind::Relative)) {
            NavBar(
                title: "注文ボード",
                back_label: "",
                on_back: |_| {},
                action_label: "段階".to_owned(),
                on_action: move |_| editing_stages.set(true),
            )
            Text(
                value: computed(move || {
                    format!("進行中 {}件 · 5秒ごとに自動更新 · {}", open.with(Vec::len), updated.get())
                }),
                style: css!(
                    color: hex(SECONDARY_LABEL),
                    font_size: px(13),
                    text_align: TextAlign::Center,
                    padding: (px(4), px(16), px(8), px(16)),
                ),
            )
            View(
                style: css!(
                    display: Display::Flex,
                    flex_direction: FlexDirection::Row,
                    justify_content: JustifyContent::Center,
                    gap: px(8),
                    padding: (px(0), px(16), px(8), px(16)),
                    flex_shrink: 0.0,
                ),
            ) {
                View(style: computed(move || chip_style(!finished.get())), on_tap: move |_| finished.set(false)) {
                    Text(value: "進行中", style: computed(move || chip_text_style(!finished.get())))
                }
                View(style: computed(move || chip_style(finished.get())), on_tap: move |_| finished.set(true)) {
                    Text(value: "今日のお渡し済み", style: computed(move || chip_text_style(finished.get())))
                }
            }
            Show(when: move || !error.get().is_empty()) {
                ErrorNotice(message: computed(move || error.get()))
            }
            Show(when: move || !board.failure.get().is_empty()) {
                ErrorNotice(message: computed(move || board.failure.get()))
            }
            ScrollView(style: scroll_style()) {
                View(
                    style: scroll_content_style().gap(px(12)).padding((px(4), px(16))),
                ) {
                    Show(when: move || loaded.get() && shown.with(Vec::is_empty) && error.get().is_empty()) {
                        Show(when: move || !finished.get()) {
                            Notice(message: "進行中の注文はありません")
                        }
                        Show(when: move || finished.get()) {
                            Notice(message: "今日お渡しした注文はまだありません")
                        }
                    }
                    ForEach(
                        each: move || table_groups(shown.get()),
                        key: group_key,
                        children: move |group: ReadSignal<Vec<Value>>| {
                            let group = group.get_untracked();
                            let done = group.iter().all(is_settled);
                            let lead = group_lead(&group).unwrap_or(&group[0]).clone();
                            render! {
                                View(
                                    style: computed(move || {
                                        css!(
                                            display: Display::Flex,
                                            flex_direction: FlexDirection::Column,
                                            gap: px(8),
                                            padding: px(14),
                                            border_radius: px(14),
                                            background_color: card_color(done),
                                        )
                                        .border(
                                            Border::new()
                                                .width(px(2))
                                                .color(hex(if done { SEPARATOR } else { board.stage_color(&lead) }))
                                                .style(BorderStyle::Solid),
                                        )
                                    }),
                                ) {
                                    ForEach(
                                        each: move || entries(group.clone()),
                                        key: entry_key,
                                        children: move |entry: ReadSignal<GroupEntry>| {
                                            let (index, order) = entry.get_untracked();
                                            let added = index > 0;
                                            let heading = if added {
                                                format!("追加注文　#{}", order["orderNumber"].as_str().unwrap_or_default())
                                            } else {
                                                order_heading(&order)
                                            };
                                            let for_meta = order.clone();
                                            let time_and_total = time_and_total(&order);
                                            render! {
                                                View(
                                                    style: css!(
                                                        display: Display::Flex,
                                                        flex_direction: FlexDirection::Column,
                                                        gap: px(8),
                                                    ),
                                                ) {
                                                    Show(when: move || added) {
                                                        View(style: css!(height: px(1), background_color: hex(SEPARATOR), margin: (px(4), px(0))))
                                                    }
                                                    Text(
                                                        value: heading,
                                                        style: css!(
                                                            color: hex(LABEL),
                                                            font_size: px(if added { 17.0 } else { 20.0 }),
                                                            font_weight: FontWeight::Numeric(700),
                                                        ),
                                                    )
                                                    Text(
                                                        value: computed(move || format!("{} · {time_and_total}", board.stage_label(&for_meta))),
                                                        style: css!(color: hex(SECONDARY_LABEL), font_size: px(13)),
                                                    )
                                                    OrderItemsList(board: board, order: order.clone(), font: 17.0_f32)
                                                    OrderActions(board: board, order: order.clone())
                                                }
                                            }
                                        },
                                    )
                                }
                            }
                        },
                    )
                    View(style: css!(height: px(TAB_BAR_SPACE)))
                }
            }
            AmendDialog(board: board)
            DetailsDialog(board: board)
            DiscountDialog(board: board)
            // 段階を決める画面は注文ボードの上に重ねる。保存したらすぐボードに出す。
            Show(when: move || editing_stages.get()) {
                View(
                    style: css!(
                        position: PositionKind::Absolute,
                        top: px(0),
                        bottom: px(0),
                        left: px(0),
                        right: px(0),
                        display: Display::Flex,
                        flex_direction: FlexDirection::Column,
                    )
                    .z_index(20),
                ) {
                    crate::stage_editor::StageEditor(
                        token: token,
                        tenant: tenant,
                        on_close: move |_| editing_stages.set(false),
                        on_saved: move |settings: Value| {
                            stages.set(board_stages(&settings));
                            board.summary.set(crate::board::summary_items(&settings));
                            editing_stages.set(false);
                        },
                    )
                }
            }
        }
    }
}

/// iPad の右に出す「注文ボードの設定」。保存したらすぐ左の一覧と「今日」に出す。
#[component]
pub fn board_settings(board: Board) -> Element {
    let Board {
        token,
        tenant,
        stages,
        ..
    } = board;
    render! {
        crate::stage_editor::StageEditor(
            token: token,
            tenant: tenant,
            on_close: move |_| board.settings_open.set(false),
            on_saved: move |settings: Value| {
                stages.set(board_stages(&settings));
                board.summary.set(crate::board::summary_items(&settings));
                board.settings_open.set(false);
            },
        )
    }
}

/// 今日（日本時間）の日付。`YYYY-MM-DD`。
fn today_jst() -> String {
    chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now())
        .with_timezone(&chrono::FixedOffset::east_opt(9 * 3600).unwrap())
        .format("%Y-%m-%d")
        .to_string()
}

/// 今日受けた注文の集計。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DayTotals {
    orders: i64,
    guests: i64,
    yen: i64,
    /// 会計した金額の払い方ごとの内訳（現金・クレジット・コード・その他、返金と取消を
    /// 引いた円）。古い Field は返さないので None。
    methods: Option<[i64; 4]>,
}

/// GET /v1/counter/day の応答から読む。古い Field は件数を返さないので None。
fn day_totals(day: &Value) -> Option<DayTotals> {
    Some(DayTotals {
        orders: day["orderCount"].as_i64()?,
        guests: day["guestCount"].as_i64()?,
        // Field の金額は 1 円 = 1,000,000。
        yen: day["orderTotal"].as_i64()? / 1_000_000,
        methods: day["byMethod"].as_object().map(|by| {
            ["cash", "card", "qr", "other"].map(|method| {
                by.get(method).and_then(|m| m["net"].as_i64()).unwrap_or(0) / 1_000_000
            })
        }),
    })
}

/// 払い方ごとの会計の行。「現金 ¥1,200 · クレジット ¥0 · コード ¥800」。
/// 「その他」は、前の版で記録した分があるときだけ出す。
fn methods_text(methods: [i64; 4]) -> String {
    let [cash, card, qr, other] = methods;
    let mut parts = vec![
        format!("現金 {}", yen(cash)),
        format!("クレジット {}", yen(card)),
        format!("コード {}", yen(qr)),
    ];
    if other != 0 {
        parts.push(format!("その他 {}", yen(other)));
    }
    parts.join(" · ")
}

/// 客数の表示。人数を入れた注文が 1 つも無い日は「0名」ではなく「–」。
fn guests_text(guests: i64) -> String {
    if guests == 0 {
        "–".to_owned()
    } else {
        format!("{guests}名")
    }
}

/// 注文の客数。「 · 3名」の形。入れていない注文では空。
fn guests_suffix(order: &Value) -> String {
    order["guestCount"]
        .as_u64()
        .map(|n| format!(" · {n}名"))
        .unwrap_or_default()
}

fn time_and_total(order: &Value) -> String {
    format!(
        "{} · {}{}",
        placed_time(order),
        yen(order["totalAmount"].as_i64().unwrap_or_default()),
        guests_suffix(order),
    )
}

/// 左の一覧に並べる順：新しい注文が上。
fn newest_first(mut orders: Vec<Value>) -> Vec<Value> {
    let placed = |order: &Value| {
        order["placedAt"]
            .as_str()
            .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
            .map(|t| t.timestamp_millis())
    };
    orders.sort_by_key(|order| std::cmp::Reverse(placed(order)));
    orders
}

/// お客さまが卓上 QR の「追加注文」で送った注文を、同じテーブルのまだ会計していない
/// 元の注文と 1 枚のカードにまとめる。卓上 QR の追加注文は Field では別の注文になるが、
/// お客さまから見れば同じ席の 1 つの注文なので分けて出さない。
/// スタッフが入れた注文は、同じテーブルでもまとめない。スタッフの追加は「注文の修正・追加」で
/// 同じ注文に入るので、別の注文として送ったものは別の注文として 1 件ずつ出す。
/// まとまりは並びの中でいちばん前にあった注文の位置に置き、中は受けた順（元の注文が先）。
/// テーブル番号が無い注文・会計済み・取り消した注文も 1 件ずつ。
fn table_groups(orders: Vec<Value>) -> Vec<Vec<Value>> {
    let mut groups: Vec<Vec<Value>> = Vec::new();
    let mut by_table: HashMap<String, usize> = HashMap::new();
    for order in orders {
        let from_guest = order["channel"].as_str() == Some("self");
        let table = order["tableNumber"]
            .as_str()
            .map(str::trim)
            .filter(|t| from_guest && !t.is_empty() && !is_settled(&order))
            .map(str::to_owned);
        match table {
            Some(table) => match by_table.get(&table) {
                Some(&index) => groups[index].push(order),
                None => {
                    by_table.insert(table, groups.len());
                    groups.push(vec![order]);
                }
            },
            None => groups.push(vec![order]),
        }
    }
    for group in &mut groups {
        group.sort_by_key(|order| {
            order["placedAt"]
                .as_str()
                .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
                .map(|t| t.timestamp_millis())
        });
    }
    groups
}

/// 会計まで済んだカードを下にまとめる。会計の残る注文（お渡し済みでも）が会計済みに
/// 押し出されて見えなくならないよう、上に寄せる。どちらの中も元の並び（新しい順）のまま。
fn unsettled_first(groups: Vec<Vec<Value>>) -> Vec<Vec<Value>> {
    let (mut open, done): (Vec<_>, Vec<_>) = groups
        .into_iter()
        .partition(|group| !group.iter().all(is_settled));
    open.extend(done);
    open
}

/// まとめたカードの鍵。中のどれかが変わったら出し直す。
fn group_key(group: &Vec<Value>) -> String {
    group.iter().map(order_key).collect::<Vec<_>>().join("|")
}

/// まとめたカードの中の 1 件。`index` が 0 なら元の注文、1 からは追加注文。
type GroupEntry = (usize, Value);

fn entry_key(entry: &GroupEntry) -> String {
    order_key(&entry.1)
}

fn entries(group: Vec<Value>) -> Vec<GroupEntry> {
    group.into_iter().enumerate().collect()
}

/// まとめたカードの枠の色。まだ会計していない最初の注文の段階の色。
fn group_lead(group: &[Value]) -> Option<&Value> {
    group.iter().find(|order| !is_settled(order))
}

/// 四角で囲んで出す、注文の行き先。席の番号か、持ち帰り。
fn order_badge(order: &Value) -> String {
    order["tableNumber"]
        .as_str()
        .filter(|t| !t.is_empty())
        .unwrap_or("持帰")
        .to_owned()
}

/// 左の一覧の 1 枚に出す品目の行の上限。残りは「ほか n 品」にまとめる。
const RAIL_LINES: usize = 4;

/// 左の一覧に出す品目（名前と数量、出したか）と、出しきれなかった数。
/// 左の一覧に 1 行だけ出すメモ。全品目で同じならそれ、違えば最初のメモ（ほかもある印つき）。
fn rail_memo(order: &Value) -> String {
    let notes: Vec<&str> = order_items(order)
        .filter_map(|item| {
            item["note"]
                .as_str()
                .map(str::trim)
                .filter(|note| !note.is_empty())
        })
        .collect();
    match notes.as_slice() {
        [] => String::new(),
        [first, rest @ ..] if rest.iter().all(|note| note == first) => format!("📝 {first}"),
        [first, ..] => format!("📝 {first} ほか"),
    }
}

fn rail_lines(order: &Value) -> (Vec<(String, bool)>, usize) {
    let served = served_item_ids(order);
    let lines: Vec<(String, bool)> = order_items(order)
        .map(|item| {
            (
                format!(
                    "{} × {}",
                    item["name"].as_str().unwrap_or("商品"),
                    item["quantity"].as_u64().unwrap_or(1)
                ),
                item["itemId"]
                    .as_str()
                    .is_some_and(|id| served.contains(&id)),
            )
        })
        .collect();
    // 1 品だけ残るなら、まとめずにそのまま出す。
    if lines.len() <= RAIL_LINES + 1 {
        return (lines, 0);
    }
    let rest = lines.len() - RAIL_LINES;
    (lines.into_iter().take(RAIL_LINES).collect(), rest)
}

fn badge_style(size: f32) -> Css {
    css!(
        height: px(size),
        padding: (px(0), px(size * 0.2)),
        border_radius: px(size * 0.2),
        display: Display::Flex,
        justify_content: JustifyContent::Center,
        align_items: AlignItems::Center,
        flex_shrink: 0.0,
    )
    .min_width(px(size))
    .border(
        Border::new()
            .width(px(2))
            .color(hex(LABEL))
            .style(BorderStyle::Solid),
    )
}

/// iPad の左の一覧。どの画面を開いていても、今日の注文が新しい順に見える。会計まで
/// 済んだ注文も、その日のうちはグレーにして「会計済み」を付け、一覧の下にまとめて残す。
/// 押すと、右にその注文の詳細を出す。
#[component]
pub fn order_rail(board: Board, on_open: Callback<()>) -> Element {
    let Board {
        orders,
        loaded,
        error,
        selected,
        ..
    } = board;
    render! {
        View(style: screen_style()) {
            View(
                style: css!(
                    display: Display::Flex,
                    flex_direction: FlexDirection::Row,
                    align_items: AlignItems::Center,
                    height: px(44),
                    padding: (px(0), px(16)),
                    flex_shrink: 0.0,
                ),
            ) {
                Text(
                    value: computed(move || orders.with(|list| rail_heading(list))),
                    max_lines: 1u32,
                    style: css!(color: hex(LABEL), font_size: px(17), font_weight: FontWeight::Numeric(600), flex_grow: 1.0, flex_shrink: 1.0),
                )
                // 段階と「今日」に出す数字を決める画面を、右に開く。
                View(
                    style: css!(padding: (px(8), px(0), px(8), px(12)), flex_shrink: 0.0),
                    on_tap: move |_| {
                        board.close_edit();
                        board.close_details();
                        board.settings_open.set(true);
                        on_open.run(());
                    },
                ) {
                    Text(value: "設定", style: css!(color: hex(TINT), font_size: px(17)))
                }
            }
            Show(when: move || !error.get().is_empty()) {
                ErrorNotice(message: computed(move || error.get()))
            }
            Show(when: move || !board.failure.get().is_empty()) {
                ErrorNotice(message: computed(move || board.failure.get()))
            }
            ScrollView(style: scroll_style()) {
                View(
                    style: scroll_content_style().gap(px(10)).padding((px(4), px(12), px(24), px(12))),
                ) {
                    Show(when: move || loaded.get() && orders.with(Vec::is_empty) && error.get().is_empty()) {
                        Notice(message: "今日の注文はまだありません")
                    }
                    ForEach(
                        each: move || unsettled_first(table_groups(newest_first(orders.get()))),
                        key: group_key,
                        children: move |group: ReadSignal<Vec<Value>>| {
                            let group = group.get_untracked();
                            let ids: Vec<String> = group
                                .iter()
                                .map(|order| order["orderId"].as_str().unwrap_or_default().to_owned())
                                .collect();
                            let first = signal(ids[0].clone());
                            let done = group.iter().all(is_settled);
                            render! {
                                View(
                                    style: computed(move || {
                                        let open = selected.with(|id| id.as_ref().is_some_and(|id| ids.contains(id)));
                                        css!(
                                            display: Display::Flex,
                                            flex_direction: FlexDirection::Column,
                                            gap: px(6),
                                            padding: px(12),
                                            border_radius: px(12),
                                            background_color: card_color(done),
                                        )
                                        .border(
                                            Border::new()
                                                .width(px(2))
                                                .color(hex(if open { TINT } else { SEPARATOR }))
                                                .style(BorderStyle::Solid),
                                        )
                                    }),
                                    on_tap: move |_| {
                                        // 訂正の途中で別の注文を開いたら、前の訂正は閉じる。
                                        board.close_edit();
                                        board.close_details();
                                        board.settings_open.set(false);
                                        selected.set(Some(first.get_untracked()));
                                        on_open.run(());
                                    },
                                ) {
                                    ForEach(
                                        each: move || entries(group.clone()),
                                        key: entry_key,
                                        children: move |entry: ReadSignal<GroupEntry>| {
                                            let (index, order) = entry.get_untracked();
                                            render! { RailEntry(board: board, order: order, added: index > 0) }
                                        },
                                    )
                                }
                            }
                        },
                    )
                }
            }
            Show(when: move || board.today.with(Option::is_some) && board.summary.with(|shown| !shown.is_empty())) {
                TodayTotals(board: board)
            }
        }
    }
}

/// 左の一覧のカードの中の 1 件。追加注文は席の番号の代わりに「追加」を出し、上に線を引く。
#[component]
fn rail_entry(board: Board, order: Value, added: bool) -> Element {
    let badge = if added {
        "追加".to_owned()
    } else {
        order_badge(&order)
    };
    let meta = format!(
        "#{} · {}{}",
        order["orderNumber"].as_str().unwrap_or_default(),
        placed_time(&order),
        guests_suffix(&order),
    );
    let (lines, rest) = rail_lines(&order);
    let memo = rail_memo(&order);
    let has_memo = !memo.is_empty();
    let paid = order["paymentStatus"] == "paid";
    let paid_text = payment_method_label(&order).map_or_else(
        || "会計済み".to_owned(),
        |method| format!("会計済み・{method}"),
    );
    let lines: Vec<(usize, String, bool)> = lines
        .into_iter()
        .enumerate()
        .map(|(i, (text, served))| (i, text, served))
        .collect();
    let for_label = order.clone();
    render! {
        View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Column, gap: px(6))) {
            Show(when: move || added) {
                View(style: css!(height: px(1), background_color: hex(SEPARATOR), margin: (px(2), px(0))))
            }
            View(
                style: css!(
                    display: Display::Flex,
                    flex_direction: FlexDirection::Row,
                    align_items: AlignItems::Center,
                    gap: px(10),
                ),
            ) {
                View(style: badge_style(34.0)) {
                    Text(
                        value: badge,
                        style: css!(color: hex(LABEL), font_size: px(17), font_weight: FontWeight::Bold),
                    )
                }
                View(
                    style: css!(
                        display: Display::Flex,
                        flex_direction: FlexDirection::Column,
                        flex_grow: 1.0,
                        flex_shrink: 1.0,
                    ),
                ) {
                    OrderStage(board: board, order: for_label, font: 17.0_f32)
                    Text(
                        value: meta,
                        max_lines: 1u32,
                        style: css!(color: hex(SECONDARY_LABEL), font_size: px(12)),
                    )
                }
                Show(when: move || paid) {
                    Text(
                        value: paid_text.clone(),
                        style: css!(
                            color: hex(GREEN),
                            font_size: px(13),
                            font_weight: FontWeight::Numeric(600),
                            flex_shrink: 0.0,
                        ),
                    )
                }
            }
            ForEach(
                each: move || lines.clone(),
                key: |line: &(usize, String, bool)| line.0,
                children: |line: ReadSignal<(usize, String, bool)>| {
                    let (_, text, served) = line.get_untracked();
                    render! {
                        View(
                            style: css!(
                                display: Display::Flex,
                                flex_direction: FlexDirection::Row,
                                align_items: AlignItems::Center,
                                gap: px(8),
                            ),
                        ) {
                            View(style: check_box_style(served, 14.0, false)) {
                                Text(value: if served { "✓" } else { "" }, style: check_mark_style(10.0))
                            }
                            Text(
                                value: text,
                                max_lines: 1u32,
                                style: css!(
                                    color: hex(LABEL),
                                    opacity: served_opacity(served),
                                    font_size: px(15),
                                    flex_grow: 1.0,
                                    flex_shrink: 1.0,
                                    text_overflow: TextOverflow::Ellipsis,
                                )
                                .flex_basis(px(0)),
                            )
                        }
                    }
                },
            )
            Show(when: move || rest > 0) {
                Text(
                    value: format!("ほか {rest} 品"),
                    style: css!(color: hex(SECONDARY_LABEL), font_size: px(13)),
                )
            }
            Show(when: move || has_memo) {
                Text(
                    value: memo.clone(),
                    max_lines: 1u32,
                    style: css!(color: hex(SECONDARY_LABEL), font_size: px(13)),
                )
            }
        }
    }
}

/// 注文の今の段階を、段階の色で出す。
#[component]
fn order_stage(board: Board, order: Value, font: f32) -> Element {
    let for_color = order.clone();
    let done = is_settled(&order);
    let order = order.clone();
    render! {
        Text(
            value: computed(move || board.stage_label(&order)),
            max_lines: 1u32,
            style: computed(move || css!(
                color: hex(if done { SECONDARY_LABEL } else { board.stage_color(&for_color) }),
                font_size: px(font),
                font_weight: FontWeight::Numeric(600),
            )),
        )
    }
}

/// iPad の右に出す、左の一覧で選んだ注文の詳細。
#[component]
pub fn order_detail(board: Board) -> Element {
    let Board {
        orders, selected, ..
    } = board;
    // お渡しまで進めた注文もそのまま出しておく。続けて押しても別の注文を進めて
    // しまわないよう、次の注文は自動では選ばない。
    // 同じテーブルの追加注文も、元の注文といっしょに出す。
    let shown = computed(move || {
        let id = selected.get()?;
        table_groups(orders.get()).into_iter().find(|group| {
            group
                .iter()
                .any(|o| o["orderId"].as_str() == Some(id.as_str()))
        })
    });
    render! {
        View(style: screen_style()) {
            NavBar(
                title: "注文の詳細",
                back_label: "",
                on_back: |_| {},
                action_label: "".to_owned(),
                on_action: |_| {},
            )
            Show(when: move || shown.with(Option::is_none)) {
                Notice(message: "左の一覧から注文を選ぶと、ここに中身が出ます")
            }
            ScrollView(style: scroll_style()) {
                View(style: scroll_content_style().padding((px(8), px(24)))) {
                    ForEach(
                        each: move || shown.get().map(entries).unwrap_or_default(),
                        key: entry_key,
                        children: move |entry: ReadSignal<GroupEntry>| {
                            let (index, order) = entry.get_untracked();
                            let added = index > 0;
                            let heading = if added {
                                format!("追加注文　#{}", order["orderNumber"].as_str().unwrap_or_default())
                            } else {
                                order_heading(&order)
                            };
                            let time_and_total = time_and_total(&order);
                            let badge = if added { "追加".to_owned() } else { order_badge(&order) };
                            let (for_stage, for_items, for_actions) = (order.clone(), order.clone(), order);
                            render! {
                                View(
                                    style: css!(
                                        display: Display::Flex,
                                        flex_direction: FlexDirection::Column,
                                        gap: px(20),
                                    ),
                                ) {
                                    Show(when: move || added) {
                                        View(style: css!(height: px(1), background_color: hex(SEPARATOR), margin: (px(8), px(0))))
                                    }
                                    View(
                                        style: css!(
                                            display: Display::Flex,
                                            flex_direction: FlexDirection::Row,
                                            align_items: AlignItems::Center,
                                            gap: px(16),
                                        ),
                                    ) {
                                        View(style: badge_style(60.0)) {
                                            Text(
                                                value: badge,
                                                style: css!(color: hex(LABEL), font_size: px(28), font_weight: FontWeight::Bold),
                                            )
                                        }
                                        View(
                                            style: css!(
                                                display: Display::Flex,
                                                flex_direction: FlexDirection::Column,
                                                gap: px(2),
                                                flex_grow: 1.0,
                                                flex_shrink: 1.0,
                                            ),
                                        ) {
                                            OrderStage(board: board, order: for_stage, font: 22.0_f32)
                                            Text(value: heading, style: css!(color: hex(LABEL), font_size: px(17)))
                                            Text(
                                                value: time_and_total,
                                                style: css!(color: hex(SECONDARY_LABEL), font_size: px(15)),
                                            )
                                        }
                                    }
                                    OrderItemsList(board: board, order: for_items, font: 22.0_f32)
                                    OrderActions(board: board, order: for_actions)
                                }
                            }
                        },
                    )
                    View(style: css!(height: px(TAB_BAR_SPACE)))
                }
            }
            AmendDialog(board: board)
            DetailsDialog(board: board)
            DiscountDialog(board: board)
        }
    }
}

/// 数量の訂正ダイアログ。注文入力の送信ダイアログと同じ見た目にする。
#[component]
fn amend_dialog(board: Board) -> Element {
    let Board {
        editing,
        edit_lines,
        edit_version,
        edit_busy,
        edit_error,
        edit_pending,
        ..
    } = board;
    // ほかの画面へ移ったら閉じる。開いたままにすると、戻ったときに古い中身が出る。
    on_cleanup(move || board.close_edit());
    let edit_changed = computed(move || board.edit_changed());
    let edit_cancels = computed(move || board.edit_cancels());
    let follow_up_unsettled = computed(move || board.follow_up_unsettled());
    let Board {
        edit_choosing,
        edit_loading_choices,
        edit_target,
        ..
    } = board;
    let paid = computed(move || edit_target.with(|target| target.paid));
    let review = computed(move || {
        board
            .edit_review
            .get()
            .filter(|(seen, _, _)| *seen == edit_lines.get())
    });
    let empties_handed_over = computed(move || board.edit_empties_handed_over());
    render! {
        Show(when: move || editing.get().is_some()) {
            View(
                style: css!(
                    position: PositionKind::Absolute,
                    top: px(0),
                    bottom: px(0),
                    left: px(0),
                    right: px(0),
                    background_color: Color::rgba(0, 0, 0, 0.4),
                )
                .z_index(20),
                // 裏の一覧は触れないようにする。
                on_tap_catch: |_| {},
            ) {
                View(
                    style: css!(
                        position: PositionKind::Absolute,
                        top: px(72),
                        left: px(24),
                        right: px(24),
                        bottom: px(TAB_BAR_SPACE),
                        display: Display::Flex,
                        flex_direction: FlexDirection::Column,
                    ),
                ) {
                    View(
                        style: css!(
                            display: Display::Flex,
                            flex_direction: FlexDirection::Column,
                            gap: px(12),
                            padding: (px(20), px(16), px(16), px(16)),
                            border_radius: px(28),
                            flex_shrink: 1.0,
                        )
                        .min_height(px(0)),
                        on_tap_catch: |_| {},
                    ) {
                        Glass(
                            corner_radius: 28.0_f32,
                            style: css!(
                                position: PositionKind::Absolute,
                                top: px(0),
                                bottom: px(0),
                                left: px(0),
                                right: px(0),
                            ),
                        )
                        Text(
                            value: computed(move || {
                                editing.get().map(|(_, heading)| heading).unwrap_or_default()
                            }),
                            style: css!(
                                color: hex(LABEL),
                                font_size: px(17),
                                font_weight: FontWeight::Numeric(600),
                                text_align: TextAlign::Center,
                                flex_shrink: 0.0,
                            ),
                        )
                        Show(when: move || edit_version.get().is_none() && edit_error.get().is_empty()) {
                            Notice(message: "注文を読み込んでいます…")
                        }
                        ScrollView(
                            style: computed(move || {
                                let lines = edit_lines.with(Vec::len);
                                css!(height: px(lines as f32 * AMEND_ROW_HEIGHT), flex_shrink: 1.0)
                                    .min_height(px(0))
                            }),
                        ) {
                            // ScrollView の直下は 1 つにする（複数並べると一部が表示されないことがある）。
                            View(style: scroll_content_style()) {
                                ForEach(
                                    each: move || edit_lines.get(),
                                    key: |line: &AmendLine| line.item_id.clone(),
                                    children: move |line: ReadSignal<AmendLine>| {
                                        let line = line.get_untracked();
                                        let id = line.item_id.clone();
                                        let id_for_down = signal(line.item_id.clone());
                                        let id_for_up = signal(line.item_id.clone());
                                        let original = line.original;
                                        let added = line.addition.is_some();
                                        let quantity = computed(move || {
                                            edit_lines
                                                .get()
                                                .iter()
                                                .find(|l| l.item_id == id)
                                                .map_or(0, |l| l.quantity)
                                        });
                                        render! {
                                            View(
                                                style: css!(
                                                    display: Display::Flex,
                                                    flex_direction: FlexDirection::Row,
                                                    align_items: AlignItems::Center,
                                                    gap: px(10),
                                                    height: px(AMEND_ROW_HEIGHT),
                                                ),
                                            ) {
                                                View(
                                                    style: css!(
                                                        display: Display::Flex,
                                                        flex_direction: FlexDirection::Column,
                                                        gap: px(2),
                                                        flex_grow: 1.0,
                                                        flex_shrink: 1.0,
                                                    ),
                                                ) {
                                                    Text(
                                                        value: line.name,
                                                        max_lines: 1u32,
                                                        style: css!(color: hex(LABEL), font_size: px(17)),
                                                    )
                                                    Text(
                                                        value: computed(move || match quantity.get() {
                                                            0 if added => "追加しません".to_owned(),
                                                            _ if added => "追加".to_owned(),
                                                            0 => "削除します".to_owned(),
                                                            n if n != original => format!("{original} → {n}"),
                                                            _ => String::new(),
                                                        }),
                                                        style: computed(move || css!(
                                                            color: hex(if added && quantity.get() > 0 { TINT } else if quantity.get() == 0 { RED } else { SECONDARY_LABEL }),
                                                            font_size: px(13),
                                                        )),
                                                    )
                                                }
                                                View(
                                                    style: computed(move || stepper_style(quantity.get() > 0 && (added || !paid.get()))),
                                                    on_tap_catch: move |_| board.step_line(id_for_down.get_untracked(), false),
                                                ) {
                                                    Text(value: "−", style: css!(color: hex(LABEL), font_size: px(20)))
                                                }
                                                Text(
                                                    value: computed(move || quantity.get().to_string()),
                                                    style: css!(
                                                        width: px(28),
                                                        text_align: TextAlign::Center,
                                                        color: hex(TINT),
                                                        font_size: px(17),
                                                        font_weight: FontWeight::Numeric(600),
                                                    ),
                                                )
                                                View(
                                                    style: computed(move || stepper_style(quantity.get() < MAX_LINE_QUANTITY && (added || !paid.get()))),
                                                    on_tap_catch: move |_| board.step_line(id_for_up.get_untracked(), true),
                                                ) {
                                                    Text(value: "＋", style: css!(color: hex(LABEL), font_size: px(20)))
                                                }
                                            }
                                        }
                                    },
                                )
                            }
                        }
                        // 追加注文：同じ注文にメニューの品目を足す。
                        Show(when: move || edit_version.get().is_some() && edit_pending.with(Option::is_none)) {
                            View(
                                style: computed(move || {
                                    let enabled = !edit_busy.get() && !edit_loading_choices.get();
                                    on_card_button_style().opacity(if enabled { 1.0 } else { 0.4 }).flex_shrink(0.0)
                                }),
                                on_tap_catch: move |_| board.start_picking(),
                            ) {
                                Text(
                                    value: computed(move || {
                                        if edit_loading_choices.get() { "選択肢を読み込んでいます…" } else { "＋ メニューを追加" }.to_owned()
                                    }),
                                    style: css!(color: hex(TINT), font_size: px(17), font_weight: FontWeight::Numeric(600)),
                                )
                            }
                        }
                        Show(when: move || paid.get()) {
                            Notice(message: "会計済みの品目は変えられません。足した品目は、同じテーブルの新しい注文として送ります。")
                        }
                        Show(when: move || empties_handed_over.get()) {
                            Notice(message: "お渡しした注文は、まるごとは取り消せません。1 品は残してください。")
                        }
                        Show(when:move||!paid.get() && !edit_cancels.get() && board.edit_discount.with(Option::is_some)){
                            Text(value:computed(move||{
                                let (name, original) = board.edit_discount.get().unwrap_or_default();
                                match review.get() {
                                    Some((_, total, 0)) => format!("{name} は対象外のため解除されます。合計 {} → {}", yen(original), yen(total)),
                                    Some((_, total, discount)) => format!("{name} −{}　合計 {} → {}", yen(discount), yen(original), yen(total)),
                                    None => format!("{name} ・ 訂正前の合計 {}", yen(original)),
                                }
                            }),style:css!(color:hex(LABEL),font_size:px(15)))
                        }
                        Show(when: move || !edit_error.get().is_empty()) {
                            ErrorNotice(message: computed(move || edit_error.get()))
                        }
                        Show(when: move || follow_up_unsettled.get()) {
                            Notice(message: "送れたか分かりません。閉じて、進行中にこのテーブルの新しい注文があれば送れています。無ければ、もう一度足してください。")
                        }
                        Show(when: move || edit_pending.with(Option::is_some) && !edit_busy.get() && !paid.get()) {
                            Notice(message: "訂正できたか分かりません。同じ内容で再送するか、閉じて注文を確かめてください。")
                        }
                        View(
                            style: css!(
                                display: Display::Flex,
                                flex_direction: FlexDirection::Row,
                                gap: px(12),
                                flex_shrink: 0.0,
                            ),
                        ) {
                            View(
                                style: computed(move || {
                                    button_style(FILL, !edit_busy.get()).flex_grow(1.0).flex_basis(px(0))
                                }),
                                on_tap: move |_| board.close_edit(),
                            ) {
                                Text(
                                    value: "閉じる",
                                    style: css!(color: hex(LABEL), font_size: px(17)),
                                )
                            }
                            View(
                                style: computed(move || {
                                    let cancels = edit_cancels.get() && !empties_handed_over.get();
                                    let enabled = edit_changed.get()
                                        && !edit_busy.get()
                                        && !empties_handed_over.get()
                                        && !follow_up_unsettled.get();
                                    button_style(if cancels { RED } else { TINT }, enabled)
                                        .flex_grow(1.0)
                                        .flex_basis(px(0))
                                }),
                                on_tap: move |_| board.save_edit(),
                            ) {
                                Text(
                                    value: computed(move || {
                                        if edit_busy.get() {
                                            "送信中…"
                                        } else if paid.get() {
                                            "追加注文を送る"
                                        } else if edit_pending.with(Option::is_some) {
                                            "同じ内容で再送"
                                        } else if edit_cancels.get() && !empties_handed_over.get() {
                                            "注文を取り消す"
                                        } else if board.edit_discount.with(Option::is_some) && review.with(Option::is_none) {
                                            "金額を確認"
                                        } else {
                                            "訂正を保存"
                                        }
                                        .to_owned()
                                    }),
                                    style: button_text_style(),
                                )
                            }
                        }
                    }
                }
                // 足すメニューの一覧と、選択肢の選び方。ダイアログより手前に出す。
                AmendMenuPicker(board: board)
                Show(when: move || edit_choosing.get().is_some()) {
                    OptionPicker(
                        entry: edit_choosing.get_untracked().expect("open picker").0,
                        selections: edit_choosing.get_untracked().expect("open picker").1,
                        on_add: move |line: CartLine| {
                            edit_lines.update(|lines| add_amend_line(lines, line));
                            edit_choosing.set(None);
                        },
                        on_close: move |_| edit_choosing.set(None),
                    )
                }
            }
        }
    }
}

/// 訂正で足せるメニュー（売り切れは除く）を、カテゴリごとにまとめる。
fn addable_sections(menu: &[MenuEntry]) -> Vec<(String, Vec<(usize, MenuEntry)>)> {
    let mut sections: Vec<(String, Vec<(usize, MenuEntry)>)> = Vec::new();
    for (index, entry) in menu.iter().enumerate().filter(|(_, e)| e.orderable) {
        match sections
            .iter_mut()
            .find(|(name, _)| *name == entry.category)
        {
            Some((_, rows)) => rows.push((index, entry.clone())),
            None => sections.push((entry.category.clone(), vec![(index, entry.clone())])),
        }
    }
    sections
}

/// 訂正ダイアログの「メニューを追加」で開く一覧。押した商品を訂正に足す。
#[component]
fn amend_menu_picker(board: Board) -> Element {
    let Board {
        edit_menu,
        edit_picking,
        ..
    } = board;
    let pick = move |index: usize| {
        let Some(entry) = edit_menu.with_untracked(|menu| menu.get(index).cloned()) else {
            return;
        };
        edit_picking.set(false);
        board.pick_addition(entry);
    };

    #[cfg(target_os = "ios")]
    {
        let sections = computed(move || {
            edit_menu.with(|menu| {
                let sections: Vec<Value> = addable_sections(menu)
                    .into_iter()
                    .map(|(title, rows)| {
                        let rows: Vec<Value> = rows
                            .into_iter()
                            .map(|(index, entry)| {
                                json!({
                                    "key": format!("menu:{index}"),
                                    "title": entry.name,
                                    "subtitle": yen(entry.price),
                                    "accessory": "none",
                                })
                            })
                            .collect();
                        json!({ "title": title, "rows": rows })
                    })
                    .collect();
                Value::Array(sections).to_string()
            })
        });
        render! {
            SystemSheet(
                open: edit_picking,
                title: computed(|| "メニューを追加".to_owned()),
                sections: sections,
                search: computed(|| "メニューを検索".to_owned()),
                on_select: move |key: String| {
                    if let Some(index) = key.strip_prefix("menu:").and_then(|i| i.parse().ok()) {
                        pick(index);
                    }
                },
                on_dismiss: move |_| edit_picking.set(false),
            )
        }
    }

    #[cfg(not(target_os = "ios"))]
    render! {
        Show(when: move || edit_picking.get()) {
            View(
                style: css!(
                    position: PositionKind::Absolute,
                    top: px(0), bottom: px(0), left: px(0), right: px(0),
                    background_color: Color::rgba(0, 0, 0, 0.4),
                    padding: (px(72), px(24)),
                    display: Display::Flex,
                    flex_direction: FlexDirection::Column,
                ).z_index(20),
                on_tap_catch: |_| {},
            ) {
                View(style: css!(
                    background_color: hex(FILL),
                    border_radius: px(24),
                    padding: px(16),
                    gap: px(12),
                    min_height: px(0),
                    flex_shrink: 1.0,
                    display: Display::Flex,
                    flex_direction: FlexDirection::Column,
                )) {
                    Text(value: "メニューを追加", style: css!(color: hex(LABEL), font_size: px(20)))
                    Show(when: move || edit_menu.with(Vec::is_empty)) {
                        Notice(message: "メニューを読み込んでいます…")
                    }
                    ScrollView(style: css!(flex_shrink: 1.0, min_height: px(0))) {
                        View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Column, gap: px(8))) {
                            ForEach(
                                each: move || edit_menu.with(|menu| {
                                    addable_sections(menu).into_iter().flat_map(|(_, rows)| rows).collect::<Vec<_>>()
                                }),
                                key: |row: &(usize, MenuEntry)| row.1.id.clone(),
                                children: move |row: ReadSignal<(usize, MenuEntry)>| {
                                    let (index, entry) = row.get_untracked();
                                    render! {
                                        View(
                                            style: chip_style(false),
                                            on_tap: move |_| pick(index),
                                        ) {
                                            Text(
                                                value: format!("{}  {}", entry.name, yen(entry.price)),
                                                style: chip_text_style(false),
                                            )
                                        }
                                    }
                                },
                            )
                        }
                    }
                    View(
                        style: chip_style(false),
                        on_tap: move |_| edit_picking.set(false),
                    ) {
                        Text(value: "キャンセル", style: chip_text_style(false))
                    }
                }
            }
        }
    }
}

/// 確定した注文に、テーブル番号・来店・客層・メモを入れるダイアログ。
/// 入力欄は、注文を送るときのダイアログと同じ。
#[component]
fn details_dialog(board: Board) -> Element {
    let Board {
        detailing,
        detail_table,
        detail_memo,
        detail_visit,
        detail_guests,
        detail_ready,
        detail_busy,
        detail_error,
        ..
    } = board;
    // ほかの画面へ移ったら閉じる。開いたままにすると、戻ったときに古い中身が出る。
    on_cleanup(move || board.close_details());
    let table_input = InputRef::new();
    let memo_input = InputRef::new();
    let keyboard = signal(0.0_f32);
    let can_save = computed(move || detail_ready.get() && !detail_busy.get());
    render! {
        Show(when: move || detailing.get().is_some()) {
            View(
                style: css!(
                    position: PositionKind::Absolute,
                    top: px(0),
                    bottom: px(0),
                    left: px(0),
                    right: px(0),
                    background_color: Color::rgba(0, 0, 0, 0.4),
                )
                .z_index(20),
                // 裏の一覧は触れないようにする。暗いところを押したらキーボードだけ閉じる。
                on_tap_catch: move |_| {
                    table_input.blur();
                    memo_input.blur();
                },
            ) {
                KeyboardObserver(on_change: move |height: f32| keyboard.set(height))
                View(
                    style: computed(move || {
                        css!(
                            position: PositionKind::Absolute,
                            top: px(72),
                            left: px(24),
                            right: px(24),
                            bottom: px(keyboard.get().max(0.0) + 12.0),
                            display: Display::Flex,
                            flex_direction: FlexDirection::Column,
                        )
                    }),
                ) {
                    View(
                        style: css!(
                            display: Display::Flex,
                            flex_direction: FlexDirection::Column,
                            gap: px(12),
                            padding: (px(20), px(16), px(16), px(16)),
                            border_radius: px(28),
                            flex_shrink: 1.0,
                        )
                        .min_height(px(0)),
                        on_tap_catch: |_| {},
                    ) {
                        Glass(
                            corner_radius: 28.0_f32,
                            style: css!(
                                position: PositionKind::Absolute,
                                top: px(0),
                                bottom: px(0),
                                left: px(0),
                                right: px(0),
                            ),
                        )
                        Text(
                            value: computed(move || detailing.get().map(|(_, heading)| heading).unwrap_or_default()),
                            style: css!(
                                color: hex(LABEL),
                                font_size: px(17),
                                font_weight: FontWeight::Numeric(600),
                                text_align: TextAlign::Center,
                                flex_shrink: 0.0,
                            ),
                        )
                        Show(when: move || !detail_ready.get() && detail_error.get().is_empty()) {
                            Notice(message: "今の内容を読み込んでいます…")
                        }
                        Show(when: move || detail_ready.get()) {
                            ScrollView(
                                style: css!(height: px(DETAILS_FORM_HEIGHT), flex_shrink: 1.0).min_height(px(0)),
                            ) {
                                View(
                                    style: css!(
                                        display: Display::Flex,
                                        flex_direction: FlexDirection::Column,
                                        gap: px(12),
                                    ),
                                ) {
                                    Input(
                                        text: detail_table,
                                        input_ref: table_input,
                                        placeholder: "テーブル番号",
                                        keyboard_type: KeyboardType::Number,
                                        style: dialog_input_style(),
                                    )
                                    Input(
                                        text: detail_memo,
                                        input_ref: memo_input,
                                        placeholder: "メモ（任意）",
                                        max_length: MAX_MEMO_CHARS,
                                        return_key: ReturnKey::Done,
                                        on_submit: move |_| memo_input.blur(),
                                        style: dialog_input_style(),
                                    )
                                    VisitAndGuests(visit: detail_visit, guests: detail_guests)
                                }
                            }
                        }
                        Show(when: move || !detail_error.get().is_empty()) {
                            ErrorNotice(message: computed(move || detail_error.get()))
                        }
                        View(
                            style: css!(
                                display: Display::Flex,
                                flex_direction: FlexDirection::Row,
                                gap: px(12),
                                flex_shrink: 0.0,
                            ),
                        ) {
                            View(
                                style: computed(move || {
                                    button_style(FILL, !detail_busy.get()).flex_grow(1.0).flex_basis(px(0))
                                }),
                                on_tap: move |_| board.close_details(),
                            ) {
                                Text(value: "閉じる", style: css!(color: hex(LABEL), font_size: px(17)))
                            }
                            View(
                                style: computed(move || {
                                    button_style(TINT, can_save.get()).flex_grow(1.0).flex_basis(px(0))
                                }),
                                on_tap: move |_| board.save_details(),
                            ) {
                                Text(
                                    value: computed(move || if detail_busy.get() { "保存中…" } else { "保存" }.to_owned()),
                                    style: button_text_style(),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/// 未会計の注文全体の値引きを入れるダイアログ。円か % を選んで数を入れる。
/// 入れ直すと前の値引きと置き換わる（重ねがけはしない）。
#[component]
fn discount_dialog(board: Board) -> Element {
    let Board {
        discounting,
        discount_percent,
        discount_value,
        discount_reason,
        discount_info,
        discount_busy,
        discount_error,
        ..
    } = board;
    // ほかの画面へ移ったら閉じる。開いたままにすると、戻ったときに古い中身が出る。
    on_cleanup(move || board.close_discount());
    let value_input = InputRef::new();
    let reason_input = InputRef::new();
    let keyboard = signal(0.0_f32);
    let ready = computed(move || discount_info.with(Option::is_some));
    let can_save = computed(move || ready.get() && !discount_busy.get());
    let has_manual = computed(move || discount_info.get().is_some_and(|info| info.manual > 0));
    let summary = computed(move || {
        discount_info
            .get()
            .map(|info| {
                if info.discount > 0 {
                    format!(
                        "小計 {} − 値引き {} ＝ 合計 {}",
                        yen(info.subtotal),
                        yen(info.discount),
                        yen(info.total)
                    )
                } else {
                    format!("合計 {}", yen(info.total))
                }
            })
            .unwrap_or_default()
    });
    let blur = move || {
        value_input.blur();
        reason_input.blur();
    };
    render! {
        Show(when: move || discounting.get().is_some()) {
            View(
                style: css!(
                    position: PositionKind::Absolute,
                    top: px(0),
                    bottom: px(0),
                    left: px(0),
                    right: px(0),
                    background_color: Color::rgba(0, 0, 0, 0.4),
                )
                .z_index(20),
                // 裏の一覧は触れないようにする。暗いところを押したらキーボードだけ閉じる。
                on_tap_catch: move |_| blur(),
            ) {
                KeyboardObserver(on_change: move |height: f32| keyboard.set(height))
                View(
                    style: computed(move || {
                        css!(
                            position: PositionKind::Absolute,
                            top: px(72),
                            left: px(24),
                            right: px(24),
                            bottom: px(keyboard.get().max(0.0) + 12.0),
                            display: Display::Flex,
                            flex_direction: FlexDirection::Column,
                        )
                    }),
                ) {
                    View(
                        style: css!(
                            display: Display::Flex,
                            flex_direction: FlexDirection::Column,
                            gap: px(12),
                            padding: (px(20), px(16), px(16), px(16)),
                            border_radius: px(28),
                            flex_shrink: 1.0,
                        )
                        .min_height(px(0)),
                        on_tap_catch: |_| {},
                    ) {
                        Glass(
                            corner_radius: 28.0_f32,
                            style: css!(
                                position: PositionKind::Absolute,
                                top: px(0),
                                bottom: px(0),
                                left: px(0),
                                right: px(0),
                            ),
                        )
                        Text(
                            value: computed(move || {
                                discounting
                                    .get()
                                    .map(|(_, heading)| format!("値引き　{heading}"))
                                    .unwrap_or_default()
                            }),
                            style: css!(
                                color: hex(LABEL),
                                font_size: px(17),
                                font_weight: FontWeight::Numeric(600),
                                text_align: TextAlign::Center,
                                flex_shrink: 0.0,
                            ),
                        )
                        Show(when: move || !ready.get() && discount_error.get().is_empty()) {
                            Notice(message: "今の金額を読み込んでいます…")
                        }
                        Show(when: move || ready.get()) {
                            View(
                                style: css!(
                                    display: Display::Flex,
                                    flex_direction: FlexDirection::Column,
                                    gap: px(12),
                                    flex_shrink: 0.0,
                                ),
                            ) {
                                Text(
                                    value: summary,
                                    style: css!(color: hex(SECONDARY_LABEL), font_size: px(15), text_align: TextAlign::Center),
                                )
                                // 円か % か。
                                View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Row, gap: px(8))) {
                                    View(
                                        style: computed(move || chip_style(!discount_percent.get())),
                                        on_tap: move |_| discount_percent.set(false),
                                    ) {
                                        Text(value: "円", style: computed(move || chip_text_style(!discount_percent.get())))
                                    }
                                    View(
                                        style: computed(move || chip_style(discount_percent.get())),
                                        on_tap: move |_| discount_percent.set(true),
                                    ) {
                                        Text(value: "%", style: computed(move || chip_text_style(discount_percent.get())))
                                    }
                                }
                                Input(
                                    text: discount_value,
                                    input_ref: value_input,
                                    placeholder: computed(move || {
                                        if discount_percent.get() { "何 % 引くか（例：10）" } else { "値引きする金額（円）" }.to_owned()
                                    }),
                                    keyboard_type: KeyboardType::Number,
                                    style: dialog_input_style(),
                                )
                                Input(
                                    text: discount_reason,
                                    input_ref: reason_input,
                                    placeholder: "理由（任意）",
                                    max_length: MAX_DISCOUNT_REASON_CHARS as u32,
                                    return_key: ReturnKey::Done,
                                    on_submit: move |_| reason_input.blur(),
                                    style: dialog_input_style(),
                                )
                            }
                        }
                        Show(when: move || !discount_error.get().is_empty()) {
                            ErrorNotice(message: computed(move || discount_error.get()))
                        }
                        Show(when: move || has_manual.get()) {
                            View(
                                style: computed(move || button_style(FILL, can_save.get())),
                                on_tap: move |_| {
                                    if can_save.get_untracked() {
                                        board.save_discount(true);
                                    }
                                },
                            ) {
                                Text(value: "値引きを外す", style: css!(color: hex(LABEL), font_size: px(17)))
                            }
                        }
                        View(
                            style: css!(
                                display: Display::Flex,
                                flex_direction: FlexDirection::Row,
                                gap: px(12),
                                flex_shrink: 0.0,
                            ),
                        ) {
                            View(
                                style: computed(move || {
                                    button_style(FILL, !discount_busy.get()).flex_grow(1.0).flex_basis(px(0))
                                }),
                                on_tap: move |_| board.close_discount(),
                            ) {
                                Text(value: "閉じる", style: css!(color: hex(LABEL), font_size: px(17)))
                            }
                            View(
                                style: computed(move || {
                                    button_style(TINT, can_save.get()).flex_grow(1.0).flex_basis(px(0))
                                }),
                                on_tap: move |_| {
                                    if can_save.get_untracked() {
                                        board.save_discount(false);
                                    }
                                },
                            ) {
                                Text(
                                    value: computed(move || if discount_busy.get() { "保存中…" } else { "値引きする" }.to_owned()),
                                    style: button_text_style(),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_day_shows_only_the_numbers_the_company_chose() {
        let day = super::DayTotals {
            orders: 12,
            guests: 20,
            yen: 9800,
            methods: None,
        };
        let labels = |shown: &[&str]| {
            let shown: Vec<String> = shown.iter().map(|s| (*s).to_owned()).collect();
            super::summary_cells(&day, &shown)
                .into_iter()
                .map(|(l, _)| l)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            labels(&["orders", "guests", "sales", "methods"]),
            ["注文", "客数", "金額"]
        );
        assert_eq!(labels(&["sales", "orders"]), ["注文", "金額"]);
        assert!(labels(&["methods"]).is_empty());
    }

    #[test]
    fn the_rail_heading_counts_every_card_it_shows() {
        let orders = vec![
            serde_json::json!({"status": "picked_up", "paymentStatus": "unpaid"}),
            serde_json::json!({"status": "picked_up", "paymentStatus": "paid"}),
            serde_json::json!({"status": "preparing", "paymentStatus": "unpaid"}),
            serde_json::json!({"status": "cancelled", "paymentStatus": "unpaid"}),
        ];
        assert_eq!(
            super::rail_heading(&orders),
            "今日 3件 · 進行中 1件 · 未会計 2件"
        );
        let paid = vec![serde_json::json!({"status": "picked_up", "paymentStatus": "paid"})];
        assert_eq!(super::rail_heading(&paid), "今日 1件 · 進行中 0件");
    }

    fn recommendation_menu() -> Vec<MenuEntry> {
        vec![
            MenuEntry {
                id: "pd_latte".into(),
                name: "抹茶ラテ".into(),
                price: 600,
                category: "ドリンク".into(),
                orderable: true,
                sold_as: None,
            },
            MenuEntry {
                id: "pd_cake".into(),
                name: "チーズケーキ".into(),
                price: 500,
                category: "スイーツ".into(),
                orderable: true,
                sold_as: None,
            },
            MenuEntry {
                id: "pd_gone".into(),
                name: "スコーン".into(),
                price: 400,
                category: "スイーツ".into(),
                orderable: false,
                sold_as: None,
            },
        ]
    }

    fn line(product_id: &str, name: &str, quantity: u32) -> CartLine {
        CartLine {
            name: name.into(),
            product_id: product_id.into(),
            quantity,
            ..CartLine::default()
        }
    }

    #[test]
    fn add_on_orders_share_the_table_card() {
        let order = |id: &str, table: &str, at: &str, paid: &str| {
            json!({
                "orderId": id,
                "channel": "self",
                "tableNumber": table,
                "placedAt": at,
                "paymentStatus": paid,
                "status": "confirmed",
            })
        };
        let ids = |groups: &[Vec<Value>]| -> Vec<Vec<String>> {
            groups
                .iter()
                .map(|g| {
                    g.iter()
                        .map(|o| o["orderId"].as_str().unwrap().to_owned())
                        .collect()
                })
                .collect()
        };
        // 新しい順に並んでいても、カードの中は元の注文が先。
        let groups = table_groups(vec![
            order("add", "3", "2026-12-14T12:30:00+09:00", "unpaid"),
            order("other", "5", "2026-12-14T12:10:00+09:00", "unpaid"),
            order("first", " 3 ", "2026-12-14T12:00:00+09:00", "unpaid"),
            order("takeout", "", "2026-12-14T11:50:00+09:00", "unpaid"),
            order("takeout2", "", "2026-12-14T11:40:00+09:00", "unpaid"),
            // 会計の済んだ前のお客さまの注文は、同じテーブルでもまとめない。
            order("before", "3", "2026-12-14T10:00:00+09:00", "paid"),
        ]);
        assert_eq!(
            ids(&groups),
            [
                vec!["first", "add"],
                vec!["other"],
                vec!["takeout"],
                vec!["takeout2"],
                vec!["before"],
            ]
        );
    }

    #[test]
    fn staff_orders_at_the_same_table_stay_separate() {
        let order = |id: &str, channel: &str, at: &str| {
            json!({
                "orderId": id,
                "channel": channel,
                "tableNumber": "3",
                "placedAt": at,
                "paymentStatus": "unpaid",
                "status": "confirmed",
            })
        };
        // スタッフの追加は同じ注文に入るので、スタッフが別に送った注文は「追加注文」にしない。
        // 卓上 QR でお客さまが送った注文も、スタッフの注文とはまとめない。
        let groups = table_groups(vec![
            order("second", "staff", "2026-12-14T12:30:00+09:00"),
            order("guest", "self", "2026-12-14T12:20:00+09:00"),
            order("first", "staff", "2026-12-14T12:00:00+09:00"),
            order("kiosk", "kiosk", "2026-12-14T11:50:00+09:00"),
        ]);
        let ids: Vec<Vec<&str>> = groups
            .iter()
            .map(|g| g.iter().map(|o| o["orderId"].as_str().unwrap()).collect())
            .collect();
        assert_eq!(
            ids,
            [vec!["second"], vec!["guest"], vec!["first"], vec!["kiosk"]]
        );
    }

    #[test]
    fn recommendation_request_sends_the_cart_once_per_product_and_only_orderable_candidates() {
        let cart = [
            line("pd_cake", "チーズケーキ", 1),
            line("pd_cake", "チーズケーキ", 2),
        ];
        let body = recommendation_request(&recommendation_menu(), &cart, 3);
        assert_eq!(
            body["cart"],
            json!([{"name": "チーズケーキ", "category": "スイーツ", "quantity": 3}])
        );
        let ids: Vec<&str> = body["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["pd_latte", "pd_cake"]);
        assert_eq!(body["guestCount"], 3);
    }

    #[test]
    fn recommendations_are_asked_again_only_when_the_products_or_guests_change() {
        let one = [line("pd_cake", "チーズケーキ", 1)];
        let more = [line("pd_cake", "チーズケーキ", 4)];
        assert_eq!(recommendation_key(&one, 2), recommendation_key(&more, 2));
        assert_ne!(recommendation_key(&one, 2), recommendation_key(&one, 3));
        assert_ne!(recommendation_key(&one, 2), recommendation_key(&[], 2));
    }

    #[test]
    fn recommended_entries_skip_the_cart_and_items_that_cannot_be_ordered() {
        let ids = [
            "pd_cake".to_owned(),
            "pd_gone".to_owned(),
            "pd_latte".to_owned(),
            "pd_missing".to_owned(),
        ];
        let shown = recommended_entries(
            &recommendation_menu(),
            &[line("pd_cake", "チーズケーキ", 1)],
            &ids,
        );
        let names: Vec<&str> = shown.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, ["抹茶ラテ"]);
    }

    fn cafe_stages() -> Vec<BoardStage> {
        board_stages(&json!({ "stages": [
            { "id": "new", "label": "受付", "status": "placed" },
            { "id": "cooking", "label": "調理中", "status": "preparing" },
            { "id": "plating", "label": "盛り付け", "status": "preparing" },
            { "id": "served", "label": "提供済み", "status": "picked_up" },
        ]}))
    }

    #[test]
    fn 店で決めた段階で次の段階を出す() {
        let stages = cafe_stages();
        let next = |order: Value| {
            board_step(&stages, &order)
                .and_then(|(_, next)| next)
                .map(|n| n.id.clone())
        };
        assert_eq!(
            next(json!({ "status": "placed" })).as_deref(),
            Some("cooking")
        );
        assert_eq!(
            next(json!({ "status": "preparing" })).as_deref(),
            Some("plating")
        );
        assert_eq!(
            next(json!({ "status": "preparing", "boardStageId": "plating" })).as_deref(),
            Some("served")
        );
        // 記録した段階と状態が合わない（ほかの画面で進めた）なら状態に従う。
        assert_eq!(
            next(json!({ "status": "preparing", "boardStageId": "new" })).as_deref(),
            Some("plating")
        );
        // 飛ばす状態（できあがり）にいる注文は、その手前の段階に置く。
        assert_eq!(
            next(json!({ "status": "ready" })).as_deref(),
            Some("served")
        );
        assert!(board_step(&stages, &json!({ "status": "cancelled" })).is_none());
    }

    #[test]
    fn 段階を読めなければこれまでの段階で出す() {
        assert_eq!(board_stages(&json!({})), default_board_stages());
        assert_eq!(
            board_stages(&json!({ "stages": [{ "id": "x", "label": "X", "status": "shipped" }] })),
            default_board_stages()
        );
    }

    /// 1 回目は待ち、2 回目で終わる（返事を待っている送信の代わり）。
    struct Later(bool);
    impl std::future::Future for Later {
        type Output = ();
        fn poll(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<()> {
            if self.0 {
                return std::task::Poll::Ready(());
            }
            self.0 = true;
            cx.waker().wake_by_ref();
            std::task::Poll::Pending
        }
    }

    #[test]
    fn 注文カードが作り直されても送信は最後まで終わる() {
        use std::cell::Cell;
        use std::rc::Rc;
        let runtime =
            whisker::runtime::RuntimeContext::new(whisker::runtime::RuntimeWakeHandle::new(|| {}));
        runtime.enter(|| {
            let screen = whisker::Owner::new(None);
            let card = whisker::Owner::new(Some(screen));
            let finished = Rc::new(Cell::new(false));
            let lost = Rc::new(Cell::new(false));
            let (f, l) = (finished.clone(), lost.clone());
            card.with(|| {
                spawn_owned_by(Some(screen), async move {
                    Later(false).await;
                    f.set(true);
                });
                // カードの下で始めた仕事は、カードと一緒に捨てられる（直す前の動き）。
                spawn_local(async move {
                    Later(false).await;
                    l.set(true);
                });
            });
            // 5 秒ごとの読み直しで、更新時刻の変わった注文のカードが作り直される。
            card.dispose();
            whisker::runtime::tasks::run_until_stalled();
            assert!(finished.get());
            assert!(!lost.get());
            screen.dispose();
        });
    }
    use super::*;

    /// A set with several things on it shows one line per thing, so the
    /// kitchen sees bread, salad and drink each as something to make.
    #[test]
    fn each_chosen_option_gets_its_own_board_line() {
        let item = serde_json::json!({
            "name": "パスタセット", "variantName": "L", "quantity": 2,
            "options": ["パン", "サラダ", "ドリンクなし"], "note": "辛さ控えめ",
        });
        assert_eq!(
            item_line(&item),
            "パスタセット（L） × 2\n　＋ パン\n　＋ サラダ\n　＋ ドリンクなし\n　📝 辛さ控えめ"
        );
        let plain = serde_json::json!({"name": "ラテ", "quantity": 1, "options": []});
        assert_eq!(item_line(&plain), "ラテ × 1");
    }

    fn entry(id: &str, name: &str, category: &str) -> MenuEntry {
        MenuEntry {
            id: id.to_owned(),
            name: name.to_owned(),
            price: 500,
            category: category.to_owned(),
            orderable: true,
            sold_as: None,
        }
    }

    fn menu() -> Vec<MenuEntry> {
        vec![
            entry("1", "アイスコーヒー", "ドリンク"),
            entry("2", "抹茶ラテ", "ドリンク"),
            entry("3", "パンケーキ", "フード"),
            entry("4", "コーヒーゼリー", "デザート"),
        ]
    }

    fn ids(entries: &[MenuEntry]) -> Vec<&str> {
        entries.iter().map(|entry| entry.id.as_str()).collect()
    }

    #[test]
    fn categories_keep_menu_order_without_duplicates() {
        assert_eq!(category_names(&menu()), ["ドリンク", "フード", "デザート"]);
    }

    #[test]
    fn missing_categories_come_from_menu_management() {
        let menu = vec![
            entry("1", "ガトーショコラ", ""),
            entry("2", "カフェラテ", ""),
            entry("3", "謎の商品", ""),
            entry("4", "チーズケーキ", ""),
            entry("5", "季節のパフェ", "期間限定"),
        ];
        let admin = vec![
            json!({ "storefrontProductId": "1", "category": "デザート" }),
            json!({ "storefrontProductId": "2", "category": " ドリンク " }),
            json!({ "storefrontProductId": "3", "category": "" }),
            json!({ "storefrontProductId": "4", "category": "デザート" }),
        ];
        let menu = with_categories(menu, &admin);
        assert_eq!(ids(&menu), ["1", "4", "2", "5", "3"]);
        assert_eq!(
            category_names(&menu),
            ["デザート", "ドリンク", "期間限定", "その他"]
        );
    }

    fn test_line(id: &str, quantity: u32) -> CartLine {
        CartLine {
            name: id.into(),
            product_id: id.into(),
            quantity,
            ..CartLine::default()
        }
    }

    #[test]
    fn order_body_carries_table_and_memo() {
        let cart = vec![test_line("p1", 2), test_line("p2", 1)];
        let body = order_body(
            "s",
            &cart,
            " 12 ",
            " 氷少なめ ",
            None,
            &GuestTally::default(),
        );
        assert_eq!(body["fulfillmentMethod"], "dine_in");
        assert_eq!(body["tableNumber"], "12");
        assert_eq!(body["items"][0]["note"], "氷少なめ");
        assert_eq!(body["items"][1]["note"], "氷少なめ");

        // テーブル番号が空ならお持ち帰り。メモが空なら備考は付けない。
        let body = order_body("s", &cart, "", "  ", None, &GuestTally::default());
        assert_eq!(body["fulfillmentMethod"], "pickup");
        assert!(body["tableNumber"].is_null());
        assert!(body["items"][0].get("note").is_none());
        assert!(body["items"][1].get("note").is_none());
    }

    #[test]
    fn required_temperature_switches_between_hot_and_ice() {
        let group = ChoiceGroup {
            id: "temperature".into(),
            name: "温度".into(),
            selection_type: "single".into(),
            required: true,
            min_select: 1,
            max_select: 1,
            options: Vec::new(),
        };
        let mut selected = Vec::new();
        assert!(selected.len() < group.minimum());
        group.toggle(&mut selected, "hot");
        group.toggle(&mut selected, "ice");
        group.toggle(&mut selected, "ice");
        assert_eq!(selected, ["ice"]);
    }

    #[test]
    fn temperature_choices_are_sent_as_separate_lines() {
        let mut cart = Vec::new();
        for temperature in ["HOT", "ICE", "HOT"] {
            add_cart_line(
                &mut cart,
                CartLine {
                    option_ids: vec![format!("opt_{temperature}")],
                    name: "抹茶ラテ".into(),
                    choice_names: vec![temperature.into()],
                    ..test_line("2", 1)
                },
            );
        }

        let labels: Vec<String> = cart.iter().map(cart_line_label).collect();
        assert_eq!(labels, ["抹茶ラテ（HOT）", "抹茶ラテ（ICE）"]);
        let body = order_body("s", &cart, "", "", None, &GuestTally::default());
        assert_eq!(
            body["items"],
            json!([
                { "productId": "2", "quantity": 2, "optionIds": ["opt_HOT"] },
                { "productId": "2", "quantity": 1, "optionIds": ["opt_ICE"] },
            ])
        );
    }

    #[test]
    fn 送信ダイアログで数を減らし0で行を消す() {
        let line = |product: &str, option: &str| CartLine {
            name: product.into(),
            product_id: product.into(),
            quantity: 2,
            option_ids: if option.is_empty() {
                vec![]
            } else {
                vec![option.into()]
            },
            ..CartLine::default()
        };
        let mut cart = vec![line("latte", "hot"), line("latte", "ice")];
        let ice = cart_line_key(&cart[1]);
        change_cart_line(&mut cart, &ice, -1);
        assert_eq!(cart[1].quantity, 1);
        assert_eq!(cart[0].quantity, 2, "HOT の行は変えない");
        change_cart_line(&mut cart, &ice, -1);
        assert_eq!(cart.len(), 1);
        assert_eq!(cart[0].option_ids, ["hot"]);
        let hot = cart_line_key(&cart[0]);
        change_cart_line(&mut cart, &hot, 1);
        assert_eq!(cart[0].quantity, 3);
    }

    #[test]
    fn filters_by_query_and_category() {
        let menu = menu();
        assert_eq!(ids(&filter_menu(&menu, "", None)), ["1", "2", "3", "4"]);
        assert_eq!(ids(&filter_menu(&menu, "こーひー", None)), ["1", "4"]);
        assert_eq!(
            ids(&filter_menu(&menu, "こーひー", Some("ドリンク"))),
            ["1"]
        );
        assert_eq!(ids(&filter_menu(&menu, "", Some("フード"))), ["3"]);
        // カテゴリ名でも引ける。
        assert_eq!(ids(&filter_menu(&menu, "でざーと", None)), ["4"]);
        assert!(filter_menu(&menu, "紅茶", None).is_empty());
    }

    #[test]
    fn 品目を店のまとめごとに分けて出す() {
        let order = json!({ "items": [
            { "productId": "p_cake", "name": "チーズケーキ", "quantity": 1 },
            { "productId": "p_latte", "name": "カフェラテ", "quantity": 2, "note": "氷少なめ" },
            { "productId": "p_new", "name": "新商品", "quantity": 1 },
        ]});
        let settings = json!({ "groups": [
            { "id": "drink", "label": "ドリンク", "categories": ["コーヒー"] },
            { "id": "food", "label": "フード", "categories": ["ケーキ"] },
            { "id": "empty", "label": "物販", "categories": ["グッズ"] },
        ]});
        let categories: HashMap<String, String> = [
            ("p_cake".to_owned(), "ケーキ".to_owned()),
            ("p_latte".to_owned(), "コーヒー".to_owned()),
        ]
        .into_iter()
        .collect();
        assert_eq!(
            grouped_order_lines(&order, &item_groups(&settings), &categories),
            "■ ドリンク\n　カフェラテ × 2\n　📝 氷少なめ\n■ フード\n　チーズケーキ × 1\n■ その他\n　新商品 × 1",
        );
        // まとめの無い店は、これまでどおり分けずに並べる。
        assert_eq!(
            grouped_order_lines(&order, &[], &categories),
            order_lines(&order)
        );
    }

    #[test]
    fn 左の一覧は新しい注文を上に並べる() {
        let order = |id: &str, at: &str| json!({ "orderId": id, "placedAt": at });
        let sorted = newest_first(vec![
            order("昼前", "2026-12-12T11:00:00+09:00"),
            order("いま", "2026-12-12T03:30:00+00:00"),
            order("日時なし", ""),
            order("昼", "2026-12-12T12:00:00+09:00"),
        ]);
        let ids: Vec<&str> = sorted
            .iter()
            .filter_map(|o| o["orderId"].as_str())
            .collect();
        assert_eq!(ids, ["いま", "昼", "昼前", "日時なし"]);
    }

    #[test]
    fn 左の一覧は長い注文をまとめる() {
        let order = |count: usize| {
            let items: Vec<Value> =
                (0..count).map(|i| json!({ "itemId": format!("oi_{i}"), "name": format!("品{i}"), "quantity": 2 })).collect();
            json!({ "items": items, "servedItemIds": ["oi_0"] })
        };
        let (lines, rest) = rail_lines(&order(5));
        assert_eq!((lines.len(), rest), (5, 0));
        assert_eq!(lines[0], ("品0 × 2".to_owned(), true));
        assert!(!lines[1].1);
        let (lines, rest) = rail_lines(&order(7));
        assert_eq!((lines.len(), rest), (4, 3));
    }

    #[test]
    fn a_check_is_put_on_and_taken_off_on_screen_first() {
        let mut order = json!({ "servedItemIds": ["oi_1"] });
        set_served(&mut order, "oi_2", true);
        assert_eq!(order["servedItemIds"], json!(["oi_1", "oi_2"]));
        set_served(&mut order, "oi_1", false);
        assert_eq!(order["servedItemIds"], json!(["oi_2"]));
        // 同じ品目を 2 回付けても 1 つ。
        set_served(&mut order, "oi_2", true);
        assert_eq!(order["servedItemIds"], json!(["oi_2"]));
    }

    #[test]
    fn a_failed_save_puts_the_stage_and_payment_back() {
        let mut order =
            json!({ "status": "ready", "boardStageId": "ready", "paymentStatus": "unpaid" });
        let stage = stage_fields(&order);
        let payment = payment_fields(&order);
        order["status"] = json!("picked_up");
        order["boardStageId"] = json!("picked_up");
        order["paymentStatus"] = json!("paid");
        order["counterPaymentMethod"] = json!("qr");
        restore_stage(&mut order, stage);
        restore_payment(&mut order, payment);
        assert_eq!(order["status"], "ready");
        assert_eq!(order["boardStageId"], "ready");
        assert_eq!(order["paymentStatus"], "unpaid");
        assert!(order["counterPaymentMethod"].is_null());
        assert!(
            failure_text("Order changed").starts_with("保存できなかったので、元に戻しました。")
        );
    }

    #[test]
    fn a_stage_goes_back_one_step_but_not_a_paid_handover() {
        let stages = default_board_stages();
        let ready = json!({ "status": "ready", "paymentStatus": "unpaid" });
        assert_eq!(
            back_target(&stages, &ready),
            Some(("ready".into(), "準備中".into()))
        );
        let first = json!({ "status": "placed", "paymentStatus": "unpaid" });
        assert_eq!(back_target(&stages, &first), None);
        let handed = json!({ "status": "picked_up", "paymentStatus": "unpaid" });
        assert_eq!(
            back_target(&stages, &handed),
            Some(("picked_up".into(), "できあがり".into()))
        );
        // 会計したお渡し済みは、先に会計を取り消す。
        let paid = json!({ "status": "picked_up", "paymentStatus": "paid" });
        assert_eq!(back_target(&stages, &paid), None);
        let cancelled = json!({ "status": "cancelled", "paymentStatus": "unpaid" });
        assert_eq!(back_target(&stages, &cancelled), None);
    }

    #[test]
    fn a_payment_is_cancelled_by_version_without_an_amount() {
        let body = void_body("k", 4);
        assert_eq!(body["expectedVersion"], 4);
        assert_eq!(body["amount"], 0);
        assert!(body.get("method").is_none());
    }

    #[test]
    fn the_card_is_redrawn_when_the_stage_or_method_changes_on_screen() {
        let order = json!({ "orderId": "o", "status": "ready", "paymentStatus": "unpaid" });
        let mut moved = order.clone();
        moved["status"] = json!("picked_up");
        assert_ne!(order_key(&order), order_key(&moved));
        let mut paid = order.clone();
        paid["counterPaymentMethod"] = json!("cash");
        assert_ne!(order_key(&order), order_key(&paid));
    }

    #[test]
    fn paid_cards_go_below_cards_still_to_be_paid() {
        let order = |id: &str, payment: &str, status: &str| json!({ "orderId": id, "paymentStatus": payment, "status": status });
        let groups = vec![
            vec![order("paid-new", "paid", "picked_up")],
            vec![order("handed-unpaid", "unpaid", "picked_up")],
            vec![order("cancelled", "unpaid", "cancelled")],
            vec![order("cooking", "unpaid", "preparing")],
        ];
        let ids: Vec<String> = unsettled_first(groups)
            .iter()
            .map(|g| g[0]["orderId"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ids, ["handed-unpaid", "cooking", "paid-new", "cancelled"]);
    }

    #[test]
    fn the_payment_method_is_named_in_plain_words() {
        for (method, label) in [
            ("cash", "現金"),
            ("card", "クレジット"),
            ("qr", "コード"),
            ("other", "その他"),
        ] {
            assert_eq!(
                payment_method_label(&json!({ "counterPaymentMethod": method })),
                Some(label)
            );
        }
        assert_eq!(payment_method_label(&json!({})), None);
    }

    #[test]
    fn todays_totals_need_the_new_field() {
        let day = json!({ "orderCount": 42, "guestCount": 88, "orderTotal": 61_200_000_000_i64 });
        assert_eq!(
            day_totals(&day),
            Some(DayTotals {
                orders: 42,
                guests: 88,
                yen: 61_200,
                methods: None,
            })
        );
        let by_method = json!({
            "orderCount": 3, "guestCount": 3, "orderTotal": 3_000_000_000_i64,
            "byMethod": {
                "cash": { "net": 1_200_000_000_i64 },
                "card": { "net": 0 },
                "qr": { "net": 800_000_000_i64 },
                "other": { "net": 0 },
            },
        });
        let methods = day_totals(&by_method).and_then(|t| t.methods).unwrap();
        assert_eq!(methods, [1_200, 0, 800, 0]);
        assert_eq!(
            methods_text(methods),
            "現金 ¥1,200 · クレジット ¥0 · コード ¥800"
        );
        assert!(methods_text([0, 0, 0, 500]).ends_with("その他 ¥500"));
        assert_eq!(
            day_totals(&json!({ "netTotal": 0, "paymentCount": 0 })),
            None
        );
        assert_eq!(guests_text(88), "88名");
        assert_eq!(guests_text(0), "–");
        assert_eq!(guests_suffix(&json!({ "guestCount": 3 })), " · 3名");
        assert_eq!(guests_suffix(&json!({})), "");
    }

    #[test]
    fn an_order_is_done_only_when_every_item_is_served() {
        let order = |served: Value| {
            json!({
                "items": [{ "itemId": "oi_a", "name": "ラテ" }, { "itemId": "oi_b", "name": "ケーキ" }],
                "servedItemIds": served,
            })
        };
        assert!(all_served(&order(json!(["oi_a", "oi_b"]))));
        assert!(!all_served(&order(json!(["oi_a"]))));
        assert!(!all_served(&order(Value::Null)));
        assert!(!all_served(&json!({ "items": [], "servedItemIds": [] })));
    }

    #[test]
    fn 行き先は席の番号か持ち帰り() {
        assert_eq!(order_badge(&json!({ "tableNumber": "2" })), "2");
        assert_eq!(order_badge(&json!({ "tableNumber": "" })), "持帰");
        assert_eq!(order_badge(&json!({})), "持帰");
    }

    #[test]
    fn 二列にするのはiPadの大きさだけ() {
        // iPad mini（縦）、iPad 13 インチ（横）
        assert!(is_split(744.0, 1100.0));
        assert!(is_split(1366.0, 990.0));
        // iPhone（縦・横）、iPad で細く分割したとき
        assert!(!is_split(440.0, 900.0));
        assert!(!is_split(956.0, 420.0));
        assert!(!is_split(375.0, 1000.0));
        // 右の注文入力に、左の一覧より広い幅を残す。
        assert!(744.0 - rail_width(744.0) > 2.0 * rail_width(744.0) - 20.0);
        assert_eq!(rail_width(1366.0), 340.0);
    }

    #[test]
    fn 出した品目に印を付ける() {
        let order = json!({
            "servedItemIds": ["oi_latte"],
            "items": [
                { "itemId": "oi_latte", "productId": "p_latte", "name": "カフェラテ", "quantity": 1 },
                { "itemId": "oi_cake", "productId": "p_cake", "name": "チーズケーキ", "quantity": 1 },
                { "productId": "p_old", "name": "古い品目", "quantity": 1 },
            ],
        });
        let rows = card_rows(&order, &[], &HashMap::new());
        let served: Vec<(Option<&str>, bool)> = rows
            .iter()
            .map(|row| (row.item_id.as_deref(), row.served))
            .collect();
        assert_eq!(
            served,
            [
                (Some("oi_latte"), true),
                (Some("oi_cake"), false),
                (None, false)
            ]
        );
        // 出した品目が変わると、カードを出し直す。
        assert_ne!(order_key(&order), order_key(&json!({ "items": [] })));
    }

    #[test]
    fn 新しく入った未確認の注文だけを数える() {
        let order = |id: &str, status: &str| json!({ "orderId": id, "status": status });
        let mut seen = HashSet::new();
        // 最初に読んだ分は覚えるだけ（呼ぶ側が数を捨てる）。
        count_fresh(&mut seen, &[order("a", "placed"), order("b", "preparing")]);
        // 同じ注文をもう一度読んでも、段階が進んでも数えない。
        assert_eq!(
            count_fresh(&mut seen, &[order("a", "confirmed"), order("b", "ready")]),
            0
        );
        // 新しい注文は数える。ただし、すでに誰かが確認したものは数えない。
        let next = [
            order("a", "confirmed"),
            order("c", "placed"),
            order("d", "confirmed"),
            order("e", "placed"),
        ];
        assert_eq!(count_fresh(&mut seen, &next), 2);
        // 一覧から消えたあとに同じ番号が戻ってきても、もう数えない。
        assert_eq!(count_fresh(&mut seen, &[order("c", "placed")]), 0);
        // お渡ししたあとに足されて戻ってきた注文は、初めて見たものでも数える。
        let handed_over = |id: &str, served: &[&str]| {
            json!({
                "orderId": id, "status": "picked_up", "servedItemIds": served,
                "items": [{ "itemId": "latte" }, { "itemId": "cake" }],
            })
        };
        let next = [
            handed_over("f", &["latte", "cake"]),
            handed_over("g", &["latte"]),
        ];
        assert_eq!(count_fresh(&mut seen, &next), 1);
    }

    #[test]
    fn amend_is_offered_at_every_stage_and_after_payment() {
        let order =
            |status: &str, payment: &str| json!({ "status": status, "paymentStatus": payment });
        for status in ["placed", "confirmed", "preparing", "ready", "picked_up"] {
            for payment in ["unpaid", "paid"] {
                assert!(can_amend(&order(status, payment)), "{status}/{payment}");
            }
        }
        assert!(!can_amend(&order("cancelled", "unpaid")));
        assert!(!can_amend(&order("pending", "unpaid")));
    }

    #[test]
    fn items_added_after_handover_bring_the_order_back_until_served() {
        let order = |status: &str, served: &[&str]| {
            json!({
                "orderId": "o",
                "status": status,
                "items": [{ "itemId": "latte" }, { "itemId": "cake" }],
                "servedItemIds": served,
            })
        };
        assert!(!is_closed(&order("picked_up", &["latte"])));
        assert!(has_late_items(&order("picked_up", &["latte"])));
        assert!(is_closed(&order("picked_up", &["latte", "cake"])));
        assert!(is_closed(&order("cancelled", &["latte"])));
        assert!(!has_late_items(&order("preparing", &["latte"])));
        // お渡しした品目を消して、足した品目だけになった注文も進行中に残す。
        assert!(!is_closed(&order("picked_up", &["removed"])));
    }

    #[test]
    fn a_paid_order_keeps_its_lines_and_sends_additions_as_a_new_order() {
        let counter = json!({
            "version": 3, "status": "preparing", "paymentStatus": "paid", "storeId": "sto_1",
            "items": [{ "itemId": "oi_1", "name": "ラテ", "quantity": 2 }],
        });
        let mut target = edit_target(&counter);
        assert!(target.paid && !target.handed_over);
        target.table = "3".to_owned();
        let mut lines = amend_lines(&counter);
        add_amend_line(&mut lines, test_line("cake", 1));
        add_amend_line(&mut lines, test_line("cake", 1));
        add_amend_line(&mut lines, test_line("tea", 1));
        lines[2].quantity = 0;
        let body = follow_up_body("s", &target, &lines);
        assert_eq!(body["tableNumber"], "3");
        assert_eq!(body["fulfillmentMethod"], "dine_in");
        assert_eq!(body["storeId"], "sto_1");
        assert_eq!(
            body["items"],
            json!([{ "productId": "cake", "quantity": 2 }])
        );
        let unpaid = edit_target(&json!({ "status": "picked_up", "paymentStatus": "unpaid" }));
        assert!(!unpaid.paid && unpaid.handed_over);
    }

    #[test]
    fn an_item_added_to_a_known_order_rings_once() {
        let order = |items: &[&str]| {
            let items: Vec<Value> = items.iter().map(|id| json!({ "itemId": id })).collect();
            json!({ "orderId": "a", "status": "preparing", "items": items })
        };
        let mut seen = HashSet::new();
        count_fresh(&mut seen, &[order(&["latte"])]);
        assert_eq!(count_fresh(&mut seen, &[order(&["latte"])]), 0);
        assert_eq!(
            count_fresh(&mut seen, &[order(&["latte", "cake", "tea"])]),
            1
        );
        assert_eq!(
            count_fresh(&mut seen, &[order(&["latte", "cake", "tea"])]),
            0
        );
        // 品目が減っただけでは鳴らさない。
        assert_eq!(count_fresh(&mut seen, &[order(&["latte"])]), 0);
    }

    #[test]
    fn amend_body_sends_every_line_with_the_version_read() {
        let counter = json!({ "version": 7, "items": [
            { "itemId": "a", "name": "ラテ", "quantity": 2 },
            { "itemId": "b", "name": "ケーキ", "quantity": 1 },
        ] });
        let mut lines = amend_lines(&counter);
        assert_eq!(lines.len(), 2);
        lines[0].quantity = 3;
        lines[1].quantity = 0;
        let body = amend_body("key", 7, &lines);
        assert_eq!(body["requestKey"], "key");
        assert_eq!(body["expectedVersion"], 7);
        assert_eq!(body["amount"], 0);
        assert!(!body["reason"].as_str().unwrap().is_empty());
        assert_eq!(
            body["items"],
            json!([
                { "itemId": "a", "quantity": 3 },
                { "itemId": "b", "quantity": 0 },
            ])
        );
    }

    #[test]
    fn amendment_adds_menu_items_as_additions_merging_the_same_choice() {
        let counter = json!({ "version": 4, "items": [
            { "itemId": "a", "name": "ラテ", "quantity": 1 },
        ] });
        let mut lines = amend_lines(&counter);
        let iced = CartLine {
            name: "ラテ".into(),
            product_id: "pd_latte".into(),
            quantity: 1,
            unit_price: 550,
            option_ids: vec!["opt_ice".into()],
            choice_names: vec!["ICE".into()],
            ..CartLine::default()
        };
        let cake = CartLine {
            name: "ケーキ".into(),
            product_id: "pd_cake".into(),
            quantity: 1,
            unit_price: 400,
            ..CartLine::default()
        };
        add_amend_line(&mut lines, iced.clone());
        add_amend_line(&mut lines, iced);
        add_amend_line(&mut lines, cake);
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[1].name, "ラテ（ICE）");
        assert_eq!((lines[1].original, lines[1].quantity), (0, 2));
        assert_ne!(lines[1].item_id, lines[2].item_id);
        // 足したあとで 0 に戻したケーキは送らない。元の品目は今の数量で送る。
        lines[2].quantity = 0;
        let body = amend_body("key", 4, &lines);
        assert_eq!(body["items"], json!([{ "itemId": "a", "quantity": 1 }]));
        assert_eq!(
            body["additions"],
            json!([{ "productId": "pd_latte", "quantity": 2, "optionIds": ["opt_ice"] }])
        );
        // 何も足していなければ、これまでと同じ本文（additions なし）。
        assert!(
            amend_body("key", 4, &amend_lines(&counter))
                .get("additions")
                .is_none()
        );
    }

    #[test]
    fn addable_menu_skips_sold_out_items_and_keeps_category_order() {
        let entry = |id: &str, category: &str, orderable: bool| MenuEntry {
            id: id.into(),
            name: id.into(),
            price: 100,
            category: category.into(),
            orderable,
            sold_as: None,
        };
        let menu = vec![
            entry("latte", "ドリンク", true),
            entry("soldout", "ドリンク", false),
            entry("cake", "フード", true),
            entry("tea", "ドリンク", true),
        ];
        let sections = addable_sections(&menu);
        let names: Vec<(&str, Vec<usize>)> = sections
            .iter()
            .map(|(name, rows)| (name.as_str(), rows.iter().map(|(i, _)| *i).collect()))
            .collect();
        assert_eq!(names, vec![("ドリンク", vec![0, 3]), ("フード", vec![2])]);
    }

    #[test]
    fn order_body_carries_visit_type_and_guests_only_when_entered() {
        let cart = vec![test_line("p1", 1)];
        let empty = order_body("s", &cart, "", "", None, &GuestTally::default());
        assert!(empty.get("visitType").is_none());
        assert!(empty.get("guestCounts").is_none());

        let mut guests = GuestTally::default();
        guests[0][0] = 1;
        guests[1][3] = 2;
        let body = order_body("s", &cart, "", "", Some("repeat"), &guests);
        assert_eq!(body["visitType"], "repeat");
        assert_eq!(
            body["guestCounts"],
            json!([
                { "gender": "male", "ageBand": "child", "count": 1 },
                { "gender": "female", "ageBand": "30s", "count": 2 },
            ])
        );
    }

    #[test]
    fn 入力中の注文は端末に残り次の日には出さない() {
        let mut guests = GuestTally::default();
        guests[1][3] = 2;
        let draft = Draft {
            discount: None,
            date: "2026-12-12".into(),
            cart: vec![CartLine {
                option_ids: vec!["opt_ICE".into()],
                ..test_line("p1", 2)
            }],
            table: "5".into(),
            memo: "氷少なめ".into(),
            visit: Some("repeat".into()),
            guests,
            sending: false,
        };
        let saved = serde_json::to_value(&draft).unwrap();
        assert_eq!(Draft::read(Some(saved.clone()), "2026-12-12"), draft);
        assert_eq!(Draft::read(Some(saved), "2026-12-13"), Draft::default());
        assert_eq!(
            Draft::read(Some(json!("壊れた中身")), "2026-12-12"),
            Draft::default()
        );
        assert_eq!(Draft::read(None, "2026-12-12"), Draft::default());
        assert_eq!(visit_value(Some("repeat")), Some("repeat"));
        assert_eq!(visit_value(Some("regular")), None);
    }

    #[test]
    fn 注文入力の画面を閉じても入力中の注文は消えない() {
        let runtime =
            whisker::runtime::RuntimeContext::new(whisker::runtime::RuntimeWakeHandle::new(|| {}));
        runtime.enter(|| {
            let home = whisker::Owner::new(None);
            let shop = Tenant {
                id: "tn_draft_test".into(),
                name: "店".into(),
                environment: "sandbox".into(),
                platform_id: "tn_p".into(),
            };
            let pad = home.with(|| {
                let (token, tenant) = (signal(None), signal(Some(shop.clone())));
                Pad::new(token, tenant, OrderStore::new(token, tenant))
            });
            let screen = whisker::Owner::new(Some(home));
            screen.with(|| pad.open());
            pad.cart.set(vec![test_line("p1", 2)]);
            pad.table.set("5".into());
            whisker::runtime::reactive::flush();
            // ほかの画面へ移り、戻ってくる。
            screen.dispose();
            whisker::Owner::new(Some(home)).with(|| pad.open());
            assert_eq!(pad.cart.get_untracked(), vec![test_line("p1", 2)]);
            // ホームごと作り直されても（明るい・暗い表示の切り替えなど）、端末から読み直す。
            home.dispose();
            let next = whisker::Owner::new(None);
            let pad = next.with(|| {
                let (token, tenant) = (signal(None), signal(Some(shop.clone())));
                Pad::new(token, tenant, OrderStore::new(token, tenant))
            });
            next.with(|| pad.open());
            assert_eq!(pad.cart.get_untracked(), vec![test_line("p1", 2)]);
            assert_eq!(pad.table.get_untracked(), "5");
            // アプリを開いたまま日をまたいだら、直していても前の日の入力は出さない。
            whisker::runtime::reactive::flush();
            pad.started_on.set("2000-01-01".into());
            pad.table.set("6".into());
            whisker::runtime::reactive::flush();
            next.with(|| pad.open());
            whisker::runtime::reactive::flush();
            assert!(pad.cart.get_untracked().is_empty());
            assert_eq!(pad.table.get_untracked(), "");
            assert_eq!(pad.started_on.get_untracked(), today_jst());
            // 送り終えたら、次に開いても空。
            pad.cart.set(vec![test_line("p1", 1)]);
            pad.clear();
            whisker::runtime::reactive::flush();
            assert!(
                Draft::read(cache::get(&shop, DRAFT_KEY), &today_jst())
                    .cart
                    .is_empty()
            );
            next.dispose();
        });
    }

    #[test]
    fn お渡しまで進めても今日の一覧に残す() {
        let mut list = vec![
            json!({ "orderId": "a", "status": "ready", "servedItemIds": ["oi_1"], "guestCount": 3 }),
            json!({ "orderId": "b", "status": "placed", "servedItemIds": ["oi_9"] }),
        ];
        // チェックの付いていない品目があってもお渡しできる。応答では全部が「出した」になる。
        let items = json!([{ "itemId": "oi_1" }, { "itemId": "oi_2" }]);
        apply_advance(
            &mut list,
            json!({ "orderId": "a", "status": "picked_up", "items": items, "servedItemIds": ["oi_1", "oi_2"] }),
        );
        apply_advance(
            &mut list,
            json!({ "orderId": "b", "status": "confirmed", "servedItemIds": [] }),
        );
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["status"], "picked_up");
        assert!(!has_late_items(&list[0]));
        assert_eq!(list[1]["servedItemIds"], json!(["oi_9"]));
        assert_eq!(list[0]["guestCount"], 3);
        assert_eq!(in_progress(&list).len(), 1);
    }

    #[test]
    fn 今日の注文かは日本時間で見る() {
        let order = |at: &str| json!({ "placedAt": at });
        assert!(placed_today(
            &order("2026-12-11T15:00:00+00:00"),
            "2026-12-12"
        ));
        assert!(!placed_today(
            &order("2026-12-11T14:59:59+00:00"),
            "2026-12-12"
        ));
        assert!(!placed_today(&json!({}), "2026-12-12"));
    }

    #[test]
    fn 確定したあとの入力は読んだ内容をそのまま返せる() {
        let counts = json!([
            { "gender": "male", "ageBand": "30s", "count": 2 },
            { "gender": "female", "ageBand": "child", "count": 1 },
        ]);
        let tally = guest_tally(&counts);
        assert_eq!(guest_total(&tally), 3);
        let body = details_body(" 5 ", Some("new"), &tally, None);
        assert_eq!(body["tableNumber"], "5");
        assert_eq!(body["visitType"], "new");
        assert_eq!(body["guestCounts"], counts);
        // メモを変えていなければ送らない。消したときは空で送る。
        assert!(body.get("note").is_none());
        let body = details_body("", None, &GuestTally::default(), Some(" "));
        assert!(body["tableNumber"].is_null());
        assert!(body["visitType"].is_null());
        assert_eq!(body["note"], "");
    }

    #[test]
    fn メモは全部の品目で同じときだけ出す() {
        let order = |notes: [Value; 2]| json!({ "items": notes.map(|note| json!({ "name": "ラテ", "note": note })) });
        assert_eq!(
            shared_memo(&order([json!("氷少なめ"), json!("氷少なめ")])),
            "氷少なめ"
        );
        assert_eq!(shared_memo(&order([json!("氷少なめ"), Value::Null])), "");
        assert_eq!(shared_memo(&order([Value::Null, Value::Null])), "");
    }

    #[test]
    fn 公開していない商品もカテゴリを引ける() {
        let menu = parse_menu(&json!({
            "categories": [{ "id": "cat_run", "name": "ドッグラン" }],
            "items": [{ "id": "prod_day", "name": "一日利用コース", "price": 1600, "categoryId": "cat_run",
                        "orderable": true, "storefrontProductId": "pd_day" }],
        }));
        let categories = product_categories(&menu);
        assert_eq!(categories["prod_day"], "ドッグラン");
        assert_eq!(categories["pd_day"], "ドッグラン");
    }

    #[test]
    fn 必須の選択は任意の選択より先に並べる() {
        let group = |name: &str, required: bool| ChoiceGroup {
            id: name.into(),
            name: name.into(),
            selection_type: if required { "single" } else { "multiple" }.into(),
            required,
            min_select: usize::from(required),
            max_select: 1,
            options: Vec::new(),
        };
        let sorted = required_first(vec![
            group("カスタマイズ", false),
            group("サイズ", true),
            group("温度", true),
        ]);
        let names: Vec<_> = sorted.iter().map(|group| group.name.as_str()).collect();
        assert_eq!(names, ["サイズ", "温度", "カスタマイズ"]);
    }

    #[test]
    fn 注文履歴の見出しは日本時間の日付() {
        assert_eq!(
            placed_day_label(&json!({ "placedAt": "2026-12-12T15:30:00Z" })),
            "2026年12月13日（日）"
        );
        assert_eq!(
            placed_day_label(&json!({ "placedAt": "2026-12-12T14:59:00Z" })),
            "2026年12月12日（土）"
        );
        assert_eq!(placed_day_label(&json!({})), "");
    }

    #[test]
    fn 同じメモは最後に1回だけ出す() {
        let order = json!({ "items": [
            { "itemId": "a", "name": "ラテ", "quantity": 1, "note": "氷少なめ" },
            { "itemId": "b", "name": "モカ", "quantity": 1, "note": "氷少なめ" },
        ] });
        let rows = card_rows(&order, &[], &HashMap::new());
        let texts: Vec<&str> = rows.iter().map(|row| row.text.as_str()).collect();
        assert_eq!(texts, ["ラテ × 1", "モカ × 1", "📝 氷少なめ"]);
        assert_eq!(rail_memo(&order), "📝 氷少なめ");
        let mixed = json!({ "items": [
            { "name": "ラテ", "quantity": 1, "note": "熱め" },
            { "name": "モカ", "quantity": 1, "note": "氷少なめ" },
        ] });
        assert_eq!(
            card_rows(&mixed, &[], &HashMap::new())[0].text,
            "ラテ × 1\n　📝 熱め"
        );
        assert_eq!(rail_memo(&mixed), "📝 熱め ほか");
        assert_eq!(rail_memo(&json!({ "items": [{ "name": "ラテ" }] })), "");
    }

    #[test]
    fn 会計は今の金額と版で送る() {
        let body = payment_body("k1", 3, 580_000_000, "cash");
        assert_eq!(body["expectedVersion"], 3);
        assert_eq!(body["amount"], 580_000_000);
        assert_eq!(body["method"], "cash");
        assert!(can_pay(
            &json!({ "status": "ready", "paymentStatus": "unpaid" })
        ));
        assert!(!can_pay(
            &json!({ "status": "cancelled", "paymentStatus": "unpaid" })
        ));
        assert!(!can_pay(
            &json!({ "status": "ready", "paymentStatus": "paid" })
        ));
    }

    #[test]
    fn 値引きは円か_percent_のどちらか1つを送る() {
        let yen = discount_body("k1", 4, "常連さん", Some(DiscountAmount::Yen(100)));
        assert_eq!(
            yen,
            json!({ "requestKey": "k1", "expectedVersion": 4, "reason": "常連さん", "discountYen": 100 })
        );
        let percent = discount_body("k2", 5, "  ", Some(DiscountAmount::Percent(10)));
        assert_eq!(
            percent,
            json!({ "requestKey": "k2", "expectedVersion": 5, "reason": "値引き", "discountPercent": 10 })
        );
        // 外すときは円も % も送らない。
        let remove = discount_body("k3", 6, "値引き", None);
        assert_eq!(
            remove,
            json!({ "requestKey": "k3", "expectedVersion": 6, "reason": "値引き" })
        );
        let long = "あ".repeat(600);
        let body = discount_body("k4", 1, &long, Some(DiscountAmount::Yen(1)));
        assert_eq!(body["reason"].as_str().unwrap().chars().count(), 500);
    }

    #[test]
    fn 値引きの入力を読む() {
        assert_eq!(parse_discount("100", false), Ok(DiscountAmount::Yen(100)));
        assert_eq!(
            parse_discount("1,200円", false),
            Ok(DiscountAmount::Yen(1200))
        );
        assert_eq!(
            parse_discount("１５０", false),
            Ok(DiscountAmount::Yen(150))
        );
        assert_eq!(
            parse_discount(" 10 % ", true),
            Ok(DiscountAmount::Percent(10))
        );
        assert_eq!(
            parse_discount("100", true),
            Ok(DiscountAmount::Percent(100))
        );
        assert!(parse_discount("", false).is_err());
        assert!(parse_discount("0", false).is_err());
        assert!(parse_discount("abc", false).is_err());
        assert!(parse_discount("-5", false).is_err());
        assert!(parse_discount("101", true).is_err());
    }

    #[test]
    fn 値引きの断りは店頭の言葉で出す() {
        assert_eq!(
            discount_error_message(
                "Field API がエラーを返しました（400）Discount cannot exceed the order total"
            ),
            "値引きが合計より大きくなっています"
        );
        assert_eq!(
            discount_error_message(
                "Field API がエラーを返しました（409）Order changed; reload before retrying"
            ),
            "ほかの端末で注文が変わりました。もう一度お試しください"
        );
        assert_eq!(
            discount_error_message("Only an unpaid counter order can be discounted"),
            "会計前の注文だけ値引きできます"
        );
        assert_eq!(
            discount_error_message("通信できません: timeout"),
            "通信できません: timeout"
        );
    }

    #[test]
    fn 値引きの金額は古い応答でも読める() {
        let new = json!({
            "total": 900_000_000_i64,
            "subtotal": 1_000_000_000_i64,
            "discount": 100_000_000_i64,
            "manualDiscount": 100_000_000_i64,
        });
        assert_eq!(
            counter_discount(&new),
            CounterDiscount {
                subtotal: 1000,
                discount: 100,
                manual: 100,
                total: 900
            }
        );
        // 小計・値引きを返さない古い Field は、値引きなしとみなす。
        let old = json!({ "total": 580_000_000_i64, "version": 3 });
        assert_eq!(
            counter_discount(&old),
            CounterDiscount {
                subtotal: 580,
                discount: 0,
                manual: 0,
                total: 580
            }
        );
        assert_eq!(
            discount_line(&json!({ "totalAmount": 900, "discountAmount": 100 })).as_deref(),
            Some("小計 ¥1,000 − 値引き ¥100")
        );
        assert_eq!(discount_line(&json!({ "totalAmount": 900 })), None);
        assert_eq!(
            discount_line(&json!({ "totalAmount": 900, "discountAmount": 0 })),
            None
        );
    }

    #[test]
    fn 全部出しても会計前はグレーにしない() {
        let served = json!({
            "status": "picked_up",
            "paymentStatus": "unpaid",
            "items": [{ "itemId": "a" }],
            "servedItemIds": ["a"],
        });
        assert!(all_served(&served));
        assert!(!is_settled(&served));
        assert!(is_settled(
            &json!({ "status": "preparing", "paymentStatus": "paid" })
        ));
        assert!(is_settled(
            &json!({ "status": "cancelled", "paymentStatus": "unpaid" })
        ));
        // 会計すると一覧のカードを作り直す。
        assert_ne!(
            order_key(&json!({ "orderId": "o", "paymentStatus": "unpaid" })),
            order_key(&json!({ "orderId": "o", "paymentStatus": "paid" }))
        );
    }
}
