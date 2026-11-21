//! スタッフ向けの 2 画面。
//!
//! - 注文入力：メニューを押してカートに入れ、テーブル番号を添えて注文を出す
//!   （desktop の OrderPad をスマホ向けに絞ったもの。サイズやトッピングの選択はまだ無い）。
//! - 注文ボード：進行中の注文を 5 秒ごとに読み直し、ボタン 1 つで次の段階へ進める
//!   （desktop の OrderQueue と同じ。開きっぱなしで使う）。

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{Value, json};

use super::*;

/// 注文ボードを読み直す間隔（desktop の POLL_INTERVAL_MS と同じ）。
const POLL_INTERVAL: Duration = Duration::from_secs(5);

fn yen(amount: i64) -> String {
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

fn button_style(color: u32, enabled: bool) -> Css {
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

fn button_text_style() -> Css {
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
}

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
                    .unwrap_or_else(|| "その他".to_owned()),
                orderable: item["orderable"].as_bool().unwrap_or(true),
            })
        })
        .collect()
}

#[component]
pub fn order_pad(token: RwSignal<Option<String>>, tenant: RwSignal<Option<Tenant>>) -> Element {
    let menu = signal(Vec::<MenuEntry>::new());
    let loading = signal(true);
    let error = signal(String::new());
    // (商品 ID, 個数)。入れた順に並べる。
    let cart = signal(Vec::<(String, u32)>::new());
    let table = signal(String::new());
    let busy = signal(false);
    let placed = signal(String::new());

    if let Some(current) = tenant.get_untracked() {
        spawn_local(async move {
            let result = authed(token, move |access| api::fetch_menu(access, &current)).await;
            loading.set(false);
            match result {
                Ok(body) => menu.set(parse_menu(&body)),
                Err(message) => error.set(message),
            }
        });
    }

    let add = move |id: String| {
        placed.set(String::new());
        cart.update(|cart| match cart.iter_mut().find(|(i, _)| *i == id) {
            Some((_, n)) => *n += 1,
            None => cart.push((id, 1)),
        });
    };
    let remove = move |id: String| {
        cart.update(|cart| {
            if let Some(pos) = cart.iter().position(|(i, _)| *i == id) {
                if cart[pos].1 > 1 {
                    cart[pos].1 -= 1;
                } else {
                    cart.remove(pos);
                }
            }
        });
    };
    let total = computed(move || {
        menu.with(|menu| {
            cart.get()
                .iter()
                .map(|(id, n)| {
                    menu.iter()
                        .find(|m| m.id == *id)
                        .map_or(0, |m| m.price * i64::from(*n))
                })
                .sum::<i64>()
        })
    });
    let count = computed(move || cart.get().iter().map(|(_, n)| *n).sum::<u32>());

    let submit = move || {
        if busy.get_untracked() || cart.with_untracked(Vec::is_empty) {
            return;
        }
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        let table_number = table.get_untracked().trim().to_owned();
        let body = json!({
            "sessionId": session_id(),
            "channel": "staff",
            "fulfillmentMethod": if table_number.is_empty() { "pickup" } else { "dine_in" },
            "tableNumber": if table_number.is_empty() { Value::Null } else { Value::String(table_number) },
            "items": cart.get_untracked().iter().map(|(id, n)| json!({ "productId": id, "quantity": n })).collect::<Vec<_>>(),
        });
        busy.set(true);
        error.set(String::new());
        spawn_local(async move {
            let result = authed(token, move |access| api::place_order(access, &current, &body)).await;
            busy.set(false);
            match result {
                Ok(order) => {
                    let number = order["orderNumber"].as_str().unwrap_or_default().to_owned();
                    placed.set(format!("注文 {number} を受け付けました"));
                    cart.set(Vec::new());
                    table.set(String::new());
                }
                Err(message) => error.set(message),
            }
        });
    };

    // カテゴリごとに見出しを挟む。
    let rows = computed(move || {
        let mut rows: Vec<(String, Option<MenuEntry>)> = Vec::new();
        let mut last = String::new();
        for entry in menu.get() {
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
                action_label: "",
                on_action: |_| {},
            )
            ScrollView(style: scroll_style()) {
                View(style: scroll_content_style()) {
                    Show(when: move || loading.get()) {
                        Notice(message: "メニューを読み込んでいます…")
                    }
                    Show(when: move || !error.get().is_empty()) {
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
                                    let id_for_add = id.clone();
                                    let id_for_remove = signal(id.clone());
                                    let orderable = entry.orderable;
                                    let qty = computed(move || {
                                        cart.get().iter().find(|(i, _)| *i == id).map_or(0, |(_, n)| *n)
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
                                            on_tap: move |_| if orderable { add(id_for_add.clone()) },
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
                    View(style: css!(height: px(TAB_BAR_SPACE + 140.0)))
                }
            }
            // 下にカートのまとめ。テーブル番号と「注文する」。
            Show(when: move || count.get() > 0) {
                View(
                    style: css!(
                        position: PositionKind::Absolute,
                        left: px(0),
                        right: px(0),
                        bottom: px(TAB_BAR_SPACE - 20.0),
                        display: Display::Flex,
                        flex_direction: FlexDirection::Column,
                        gap: px(10),
                        padding: (px(12), px(16)),
                        background_color: hex(SYSTEM_BACKGROUND),
                    )
                    .border_top(hairline())
                    .z_index(5),
                ) {
                    View(
                        style: css!(
                            display: Display::Flex,
                            flex_direction: FlexDirection::Row,
                            align_items: AlignItems::Center,
                            gap: px(12),
                        ),
                    ) {
                        Input(
                            text: table,
                            placeholder: "テーブル番号（空ならお持ち帰り）",
                            keyboard_type: KeyboardType::Number,
                            style: css!(
                                flex_grow: 1.0,
                                height: px(40),
                                padding: (px(0), px(12)),
                                border_radius: px(10),
                                background_color: hex(FILL),
                                color: hex(LABEL),
                                font_size: px(16),
                            ),
                        )
                        Text(
                            value: computed(move || format!("{}点 {}", count.get(), yen(total.get()))),
                            style: css!(color: hex(LABEL), font_size: px(17), font_weight: FontWeight::Numeric(600)),
                        )
                    }
                    View(
                        style: computed(move || button_style(TINT, !busy.get())),
                        on_tap: move |_| submit(),
                    ) {
                        Text(
                            value: computed(move || if busy.get() { "送信中…" } else { "注文する" }.to_owned()),
                            style: button_text_style(),
                        )
                    }
                }
            }
        }
    }
}

// ------------------------------------------------------------------ 注文ボード

/// 次へ進める操作（transition, ボタンの文字, 色）。
fn next_step(status: &str) -> Option<(&'static str, &'static str, u32)> {
    match status {
        "placed" => Some(("confirm", "注文を確認", RED)),
        "confirmed" => Some(("prepare", "準備をはじめる", ORANGE)),
        "preparing" => Some(("ready", "できあがり", TINT)),
        "ready" => Some(("pickup", "お渡し完了", GREEN)),
        _ => None,
    }
}

fn order_key(order: &Value) -> String {
    format!(
        "{}:{}",
        order["orderId"].as_str().unwrap_or_default(),
        order["updatedAt"].as_str().unwrap_or_default()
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

fn order_lines(order: &Value) -> String {
    order["items"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|item| {
            let mut line = item["name"].as_str().unwrap_or("商品").to_owned();
            if let Some(variant) = item["variantName"].as_str() {
                line.push_str(&format!("（{variant}）"));
            }
            let options: Vec<&str> = item["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            if !options.is_empty() {
                line.push_str(&format!(" + {}", options.join("・")));
            }
            line.push_str(&format!(" × {}", item["quantity"].as_u64().unwrap_or(1)));
            if let Some(note) = item["note"].as_str().filter(|n| !n.is_empty()) {
                line.push_str(&format!("\n　📝 {note}"));
            }
            line
        })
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

/// 今の時刻（日本時間）を「12:34:56 更新」の形で。
fn now_jst() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
        + 9 * 3600;
    let day = secs % 86_400;
    format!("{:02}:{:02}:{:02} 更新", day / 3600, day % 3600 / 60, day % 60)
}

#[component]
pub fn order_board(token: RwSignal<Option<String>>, tenant: RwSignal<Option<Tenant>>) -> Element {
    let orders = signal(Vec::<Value>::new());
    let loaded = signal(false);
    let error = signal(String::new());
    let updated = signal(String::new());
    let busy = signal(None::<String>);

    // 画面を閉じたら読み直しをやめる。
    let alive = Arc::new(AtomicBool::new(true));
    {
        let alive = alive.clone();
        on_cleanup(move || alive.store(false, Ordering::Relaxed));
    }

    let reload = move || {
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        spawn_local(async move {
            let result = authed(token, move |access| api::fetch_open_orders(access, &current)).await;
            loaded.set(true);
            match result {
                Ok(list) => {
                    error.set(String::new());
                    orders.set(list);
                    updated.set(now_jst());
                }
                Err(message) => error.set(message),
            }
        });
    };

    reload();
    {
        let alive = alive.clone();
        spawn_local(async move {
            loop {
                let _ = run_blocking(|| std::thread::sleep(POLL_INTERVAL)).await;
                if !alive.load(Ordering::Relaxed) {
                    break;
                }
                reload();
            }
        });
    }

    let advance = move |order_id: String, transition: &'static str| {
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        if busy.get_untracked().is_some() {
            return;
        }
        busy.set(Some(order_id.clone()));
        spawn_local(async move {
            let id = order_id.clone();
            let result =
                authed(token, move |access| api::advance_order(access, &current, &id, transition)).await;
            busy.set(None);
            match result {
                Ok(order) if order.is_object() => {
                    orders.update(|list| {
                        let closed = matches!(
                            order["status"].as_str(),
                            Some("picked_up" | "cancelled" | "completed")
                        );
                        if let Some(pos) = list.iter().position(|o| o["orderId"] == order["orderId"]) {
                            if closed {
                                list.remove(pos);
                            } else {
                                list[pos] = order.clone();
                            }
                        }
                    });
                }
                Ok(_) => reload(),
                Err(message) => error.set(message),
            }
        });
    };

    render! {
        View(style: screen_style()) {
            NavBar(
                title: "注文ボード",
                back_label: "",
                on_back: |_| {},
                action_label: "",
                on_action: |_| {},
            )
            field_glass::KeepAwake()
            Text(
                value: computed(move || {
                    format!("進行中 {}件 · 5秒ごとに自動更新 · {}", orders.get().len(), updated.get())
                }),
                style: css!(
                    color: hex(SECONDARY_LABEL),
                    font_size: px(13),
                    text_align: TextAlign::Center,
                    padding: (px(4), px(16), px(8), px(16)),
                ),
            )
            Show(when: move || !error.get().is_empty()) {
                ErrorNotice(message: computed(move || error.get()))
            }
            ScrollView(style: scroll_style()) {
                View(
                    style: scroll_content_style().gap(px(12)).padding((px(4), px(16))),
                ) {
                    Show(when: move || loaded.get() && orders.get().is_empty() && error.get().is_empty()) {
                        Notice(message: "進行中の注文はありません")
                    }
                    ForEach(
                        each: move || orders.get(),
                        key: order_key,
                        children: move |order: ReadSignal<Value>| {
                            let order = order.get_untracked();
                            let id = order["orderId"].as_str().unwrap_or_default().to_owned();
                            let status = order["status"].as_str().unwrap_or_default().to_owned();
                            let step = next_step(&status);
                            let has_step = step.is_some();
                            let (transition, label, color) = step.unwrap_or(("", "", TINT));
                            let heading = order_heading(&order);
                            let lines = order_lines(&order);
                            let meta = format!(
                                "{} · {} · {}",
                                features::status_label(&status),
                                placed_time(&order),
                                yen(order["totalAmount"].as_i64().unwrap_or_default()),
                            );
                            let id_for_busy = id.clone();
                            let id = signal(id);
                            let working = computed(move || busy.get().as_deref() == Some(id_for_busy.as_str()));
                            render! {
                                View(
                                    style: css!(
                                        display: Display::Flex,
                                        flex_direction: FlexDirection::Column,
                                        gap: px(8),
                                        padding: px(14),
                                        border_radius: px(14),
                                        background_color: cell_color(),
                                    )
                                    .border(Border::new().width(px(2)).color(hex(color)).style(BorderStyle::Solid)),
                                ) {
                                    Text(
                                        value: heading,
                                        style: css!(color: hex(LABEL), font_size: px(20), font_weight: FontWeight::Numeric(700)),
                                    )
                                    Text(
                                        value: meta,
                                        style: css!(color: hex(SECONDARY_LABEL), font_size: px(13)),
                                    )
                                    Text(
                                        value: lines,
                                        style: css!(color: hex(LABEL), font_size: px(17)),
                                    )
                                    Show(when: move || has_step) {
                                        View(
                                            style: computed(move || button_style(color, !working.get())),
                                            on_tap: move |_| advance(id.get_untracked(), transition),
                                        ) {
                                            Text(
                                                value: computed(move || if working.get() { "送信中…".to_owned() } else { label.to_owned() }),
                                                style: button_text_style(),
                                            )
                                        }
                                    }
                                }
                            }
                        },
                    )
                    View(style: css!(height: px(TAB_BAR_SPACE)))
                }
            }
        }
    }
}
