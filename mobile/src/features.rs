//! アプリから開ける機能の一覧と、API の値を画面用の文字にする処理。
//!
//! どの機能も「一覧を取って、1 件を開くと詳細」という同じ形なので、
//! 機能ごとの違い（API の場所・見出しに使う項目など）だけをここに書く。

use chrono::{DateTime, FixedOffset, NaiveDate};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Feature {
    pub label: &'static str,
    /// API のパス。件数の上限などのクエリも含める。
    pub path: &'static str,
    /// 応答の中で一覧が入っている項目名（`items` / `data`）。
    pub list_key: &'static str,
    /// 1 行目に出す項目。先頭から順に、値のあるものを使う。
    pub title: &'static [&'static str],
    /// 2 行目に「 · 」でつないで出す項目。
    pub subtitle: &'static [&'static str],
    /// 右端に小さく出す項目（状態など）。
    pub trailing: Option<&'static str>,
    /// 人・会社のように名前の頭文字アイコンを出すか。
    pub avatar: bool,
    /// メニューの四角いアイコンの色。
    pub color: u32,
    /// 一覧の応答に無い項目があるとき、1 件を取り直すパス（`{id}` を置き換える）。
    pub detail_path: Option<&'static str>,
}

const BLUE: u32 = 0x007AFF;
const GREEN: u32 = 0x34C759;
const ORANGE: u32 = 0xFF9500;

pub const ALL_ORDERS: Feature = Feature {
    label: "注文履歴",
    path: "/v1/orders?scope=all",
    list_key: "orders",
    title: &["tableNumber", "customerName", "orderNumber"],
    subtitle: &["orderNumber", "totalAmount", "placedAt"],
    trailing: Some("status"),
    avatar: false,
    color: ORANGE,
    detail_path: Some("/v1/orders/{id}"),
};
pub const MENU_ITEMS: Feature = Feature {
    label: "メニュー",
    path: "/v1/menu/items",
    list_key: "items",
    title: &["name"],
    // カテゴリは一覧の見出しに出すので、行には値段だけ出す。
    subtitle: &["price"],
    trailing: None,
    avatar: false,
    color: GREEN,
    detail_path: None,
};
pub const CUSTOMERS: Feature = Feature {
    label: "顧客",
    path: "/v1/customers?limit=100",
    list_key: "customers",
    title: &["name"],
    subtitle: &["nameKana", "phone"],
    trailing: None,
    avatar: true,
    color: BLUE,
    detail_path: Some("/v1/customers/{id}"),
};

/// メニューの一覧か。この一覧だけ、アプリから足す・直す・消すができる。
/// 注文の一覧か（詳細に注文の操作を出す）。
pub fn is_order(feature: &Feature) -> bool {
    feature.path == ALL_ORDERS.path
}

pub fn is_menu(feature: &Feature) -> bool {
    feature.path == MENU_ITEMS.path
}

/// 裏のメニューの分野と、その下のタブ。
pub const MENU: &[(&str, &[Feature])] = &[
    ("注文", &[ALL_ORDERS]),
    ("メニュー・顧客", &[MENU_ITEMS, CUSTOMERS]),
];

#[derive(Clone, Copy)]
enum Kind {
    Text,
    Money,
    Date,
    DateTime,
    Status,
    Address,
    Bool,
    List,
    Count,
}

/// 詳細画面に出す項目と順番。ここに無い項目（ID など）は出さない。
const FIELDS: &[(&str, &str, Kind)] = &[
    ("clientName", "取引先", Kind::Text),
    ("customerName", "お客様", Kind::Text),
    ("vendorName", "仕入先", Kind::Text),
    ("payee", "支払先", Kind::Text),
    ("quotationNumber", "見積番号", Kind::Text),
    ("orderNumber", "注文番号", Kind::Text),
    ("tableNumber", "テーブル", Kind::Text),
    ("nameKana", "フリガナ", Kind::Text),
    ("phone", "電話", Kind::Text),
    ("email", "メール", Kind::Text),
    ("category", "カテゴリ", Kind::Text),
    ("price", "価格", Kind::Money),
    ("published", "公開", Kind::Bool),
    ("orderable", "注文可", Kind::Bool),
    ("visitCount", "来店回数", Kind::Count),
    ("lastVisitedAt", "最終来店", Kind::DateTime),
    ("placedAt", "注文日時", Kind::DateTime),
    ("description", "説明", Kind::Text),
    ("invoiceNumber", "請求番号", Kind::Text),
    ("purchaseOrderNumber", "発注番号", Kind::Text),
    ("contractNumber", "契約番号", Kind::Text),
    ("reservationNumber", "予約番号", Kind::Text),
    ("status", "状態", Kind::Status),
    ("paymentStatus", "支払い", Kind::Status),
    ("employmentStatus", "在籍", Kind::Status),
    ("publicationStatus", "公開", Kind::Status),
    ("priceAmount", "料金", Kind::Money),
    ("paidAmount", "支払済み額", Kind::Money),
    ("quantity", "数量", Kind::Count),
    ("cancelReason", "キャンセル理由", Kind::Text),
    ("subject", "件名", Kind::Text),
    ("payerName", "立替者", Kind::Text),
    ("stage", "段階", Kind::Status),
    ("pipeline", "パイプライン", Kind::Text),
    ("amount", "金額", Kind::Money),
    ("totalAmount", "合計", Kind::Money),
    ("subtotalAmount", "小計", Kind::Money),
    ("taxAmount", "税額", Kind::Money),
    ("listPrice", "定価", Kind::Money),
    ("monthlyAmountYen", "月額", Kind::Money),
    ("depositAmount", "前受金", Kind::Money),
    ("startsAt", "開始", Kind::DateTime),
    ("endsAt", "終了", Kind::DateTime),
    ("expenseDate", "日付", Kind::Date),
    ("expectedCloseOn", "受注予定日", Kind::Date),
    ("validUntil", "有効期限", Kind::Date),
    ("dueDate", "支払期日", Kind::Date),
    ("expectedDeliveryDate", "納品予定日", Kind::Date),
    ("startDate", "開始日", Kind::Date),
    ("endDate", "終了日", Kind::Date),
    ("hiredAt", "入社日", Kind::Date),
    ("ownerName", "担当", Kind::Text),
    ("jobTitle", "役職", Kind::Text),
    ("employmentType", "雇用形態", Kind::Status),
    ("kind", "種類", Kind::Status),
    ("skuCode", "SKU", Kind::Text),
    ("janCode", "JAN", Kind::Text),
    ("industry", "業種", Kind::Text),
    ("billingCycle", "請求周期", Kind::Status),
    ("phoneNumber", "電話", Kind::Text),
    ("customerPhone", "電話", Kind::Text),
    ("clientPhone", "電話", Kind::Text),
    ("faxNumber", "FAX", Kind::Text),
    ("clientEmail", "メール", Kind::Text),
    ("customerEmail", "メール", Kind::Text),
    ("website", "Web サイト", Kind::Text),
    ("representative", "代表者", Kind::Text),
    ("corporationNumber", "法人番号", Kind::Text),
    ("headOfficeAddress", "本社", Kind::Address),
    ("address", "住所", Kind::Address),
    ("birthDate", "生年月日", Kind::Date),
    ("member", "会員", Kind::Bool),
    ("orderCount", "注文回数", Kind::Count),
    ("lastOrderedAt", "最終注文", Kind::Date),
    ("publicQuestion", "内容", Kind::Text),
    ("tags", "タグ", Kind::List),
    ("memo", "メモ", Kind::Text),
    ("notes", "メモ", Kind::Text),
    ("sentAt", "送付", Kind::DateTime),
    ("paidAt", "入金日", Kind::Date),
    ("confirmedAt", "確定", Kind::DateTime),
    ("createdAt", "作成", Kind::DateTime),
    ("updatedAt", "更新", Kind::DateTime),
];

/// 1 件の ID。一覧の並びを保つためのキーに使う。
pub fn id(item: &Value) -> String {
    ["id", "orderId", "customerId"]
        .iter()
        .find_map(|key| item[*key].as_str())
        .unwrap_or_default()
        .to_owned()
}

pub fn title(feature: &Feature, item: &Value) -> String {
    feature
        .title
        .iter()
        .find_map(|key| format_field(key, item))
        .unwrap_or_else(|| "（名前なし）".into())
}

pub fn subtitle(feature: &Feature, item: &Value) -> String {
    let title = title(feature, item);
    feature
        .subtitle
        .iter()
        .filter_map(|key| format_field(key, item))
        .filter(|text| *text != title)
        .collect::<Vec<_>>()
        .join(" · ")
}

pub fn trailing(feature: &Feature, item: &Value) -> String {
    feature
        .trailing
        .and_then(|key| format_field(key, item))
        .unwrap_or_default()
}

/// 詳細画面の行（ラベルと値）。同じラベルが続く場合は最初の 1 つだけ。
pub fn detail_rows(feature: &Feature, item: &Value) -> Vec<(String, String)> {
    let title = title(feature, item);
    let mut rows: Vec<(String, String)> = Vec::new();
    if is_order(feature)
        && let Some(discount) = item["discountAmount"].as_i64().filter(|d| *d > 0)
        && let Some(total) = item["totalAmount"].as_i64()
    {
        rows.push(("小計".into(), crate::staff::yen(total + discount)));
        rows.push((
            item["counterDiscountName"]
                .as_str()
                .map_or_else(|| "値引き".to_owned(), |name| format!("割引（{name}）")),
            format!("−{}", crate::staff::yen(discount)),
        ));
    }
    for (key, label, _) in FIELDS {
        let Some(text) = format_field(key, item) else {
            continue;
        };
        // 状態は詳細画面の上に大きく出すので、行には出さない。
        let shown_above = feature.trailing == Some(*key);
        if shown_above || text == title || rows.iter().any(|(l, _)| l == label) {
            continue;
        }
        rows.push(((*label).to_owned(), text));
    }
    rows
}

/// 明細（`items` / `lineItems` / `lines`）を「品名 | 金額」の行にする。
pub fn line_rows(item: &Value) -> Vec<(String, String)> {
    let lines = ["items", "lineItems", "lines"]
        .iter()
        .find_map(|key| item[*key].as_array())
        .cloned()
        .unwrap_or_default();
    let currency = item["currency"].as_str();
    lines
        .iter()
        .filter(|line| line.is_object())
        .map(|line| {
            let name = ["name", "description", "productName", "title", "memo"]
                .iter()
                .find_map(|k| text(&line[*k]))
                .unwrap_or_else(|| "明細".into());
            // 請求書の明細は小数の数量を quantityDecimal に持つ（quantity は整数に切り捨て）。
            let quantity = line["quantityDecimal"]
                .as_str()
                .and_then(|q| q.trim().parse::<f64>().ok())
                .or_else(|| line["quantity"].as_f64())
                .filter(|q| *q != 1.0);
            let label = match quantity {
                Some(q) => format!("{name} × {}", trim_number(q)),
                None => name,
            };
            let amount = [
                "amount",
                "totalAmount",
                "subtotal",
                "lineTotal",
                "total",
                "unitPrice",
            ]
            .iter()
            .find_map(|k| money(&line[*k], currency))
            .unwrap_or_default();
            (label, amount)
        })
        .collect()
}

fn format_field(key: &str, item: &Value) -> Option<String> {
    let value = &item[key];
    let kind = FIELDS
        .iter()
        .find(|(k, _, _)| *k == key)
        .map(|(_, _, kind)| *kind)
        .unwrap_or(Kind::Text);
    let text = match kind {
        Kind::Text => text(value),
        Kind::Money => money(value, item["currency"].as_str()),
        Kind::Date => date(value, false),
        Kind::DateTime => date(value, true),
        // 注文は会社が決めた段階の名前（`stageLabel`、board::with_stage_labels で入れる）。
        // 段階の名前は注文の「状態」にだけ使う。ほかの状態の項目（在籍・公開など）は、その項目が
        // あるときだけ、その値で出す。
        Kind::Status if key == "status" => text(&item["stageLabel"])
            .filter(|_| value.is_string())
            .or_else(|| text(value).map(|s| status_label(&s))),
        Kind::Status => text(value).map(|s| status_label(&s)),
        Kind::Address => address(value),
        Kind::Bool => value
            .as_bool()
            .map(|b| if b { "はい" } else { "いいえ" }.into()),
        Kind::List => value
            .as_array()
            .map(|a| a.iter().filter_map(text).collect::<Vec<_>>().join("、")),
        Kind::Count if key == "orderCount" => value.as_i64().map(|n| format!("{n} 回")),
        Kind::Count => value.as_f64().map(trim_number),
    }?;
    let text = text.trim().to_owned();
    (!text.is_empty()).then_some(text)
}

/// 文字・数値・`{ name }` 形のオブジェクトを文字にする。
fn text(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
        Value::Number(n) => Some(n.to_string()),
        Value::Object(map) => ["name", "label", "displayName", "title"]
            .iter()
            .find_map(|k| map.get(*k).and_then(text)),
        _ => None,
    }
}

/// 金額を「¥1,234」「12.34 USD」の形にする。API の金額はその通貨の最小単位の整数
/// （円なら円、ドルならセント）なので、通貨ごとの小数の桁数で割ってから出す。
fn money(value: &Value, currency: Option<&str>) -> Option<String> {
    let (minor, currency) = match value {
        Value::Number(n) => (n.as_f64()?, currency),
        Value::String(s) => (s.trim().parse::<f64>().ok()?, currency),
        Value::Object(map) => (
            map.get("amount")
                .and_then(|a| a.as_f64().or_else(|| a.as_str()?.parse().ok()))?,
            map.get("currency").and_then(Value::as_str).or(currency),
        ),
        _ => return None,
    };
    let code = currency.map(|c| c.trim().to_uppercase());
    let digits = code.as_deref().map_or(0, minor_unit_digits);
    let number = with_commas(minor / 10_f64.powi(digits as i32), digits);
    Some(match code.as_deref() {
        None | Some("JPY") => format!("¥{number}"),
        Some(code) => format!("{number} {code}"),
    })
}

/// 通貨の小数の桁数（ISO 4217。Web 版の arApCurrencyMinorUnitExponent と同じ表）。
fn minor_unit_digits(currency: &str) -> usize {
    const ZERO: &[&str] = &[
        "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND",
        "VUV", "XAF", "XOF", "XPF",
    ];
    const THREE: &[&str] = &["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"];
    const FOUR: &[&str] = &["CLF", "UYW"];
    if ZERO.contains(&currency) {
        0
    } else if THREE.contains(&currency) {
        3
    } else if FOUR.contains(&currency) {
        4
    } else {
        2
    }
}

/// 3 桁ごとにカンマを入れ、小数は `decimals` 桁で出す。
fn with_commas(amount: f64, decimals: usize) -> String {
    let negative = amount < 0.0;
    let fixed = format!("{:.*}", decimals, amount.abs());
    let (whole, fraction) = fixed.split_once('.').unwrap_or((&fixed, ""));
    let mut out = String::new();
    for (i, c) in whole.chars().enumerate() {
        if i > 0 && (whole.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    if !fraction.is_empty() {
        out.push('.');
        out.push_str(fraction);
    }
    if negative { format!("-{out}") } else { out }
}

fn trim_number(n: f64) -> String {
    if n.fract() == 0.0 {
        format!("{}", n as i64)
    } else {
        n.to_string()
    }
}

/// 日付は「2026/11/13」、日時は日本時間で「2026/11/13 10:30」。
fn date(value: &Value, with_time: bool) -> Option<String> {
    let s = value.as_str()?.trim();
    let jst = FixedOffset::east_opt(9 * 3600)?;
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        let local = dt.with_timezone(&jst);
        return Some(if with_time {
            local.format("%Y/%m/%d %H:%M").to_string()
        } else {
            local.format("%Y/%m/%d").to_string()
        });
    }
    let day = s.get(..10).unwrap_or(s);
    NaiveDate::parse_from_str(day, "%Y-%m-%d")
        .ok()
        .map(|d| d.format("%Y/%m/%d").to_string())
        .or_else(|| Some(s.to_owned()))
}

fn address(value: &Value) -> Option<String> {
    if let Some(s) = value.as_str() {
        return Some(s.to_owned());
    }
    let part = |k: &str| value[k].as_str().unwrap_or_default().trim().to_owned();
    let country = part("country");
    if !country.is_empty() && country != "JP" {
        let region = [part("state"), part("postalCode")]
            .into_iter()
            .filter(|p| !p.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        let lines = [
            part("address1"),
            part("address2"),
            part("city"),
            region,
            country,
        ]
        .into_iter()
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>();
        return (lines.len() > 1).then(|| lines.join(", "));
    }
    let body = ["state", "city", "address1", "address2"]
        .iter()
        .map(|k| part(k))
        .collect::<String>();
    if body.is_empty() {
        return None;
    }
    let postal = part("postalCode");
    Some(if postal.is_empty() {
        body
    } else {
        format!("〒{postal} {body}")
    })
}

/// よく出る状態の英語を日本語にする。知らない値はそのまま出す。
pub fn status_label(raw: &str) -> String {
    let label = match raw.to_ascii_lowercase().as_str() {
        "draft" => "下書き",
        "pending" => "保留中",
        "open" => "対応中",
        "new" => "新規",
        "sent" => "送付済み",
        "issued" => "発行済み",
        "accepted" => "承諾",
        "rejected" | "declined" => "辞退",
        "expired" => "期限切れ",
        "confirmed" => "確認済み",
        "placed" => "新規",
        "preparing" => "準備中",
        "ready" => "できあがり",
        "picked_up" => "お渡し済み",
        "approved" => "承認済み",
        "submitted" => "申請中",
        "paid" => "入金済み",
        "unpaid" => "未入金",
        "overdue" => "期限超過",
        "partially_paid" => "一部入金",
        "shipped" => "出荷済み",
        "received" => "受領済み",
        "delivered" => "納品済み",
        "completed" | "done" => "完了",
        "cancelled" | "canceled" => "キャンセル",
        "closed" => "終了",
        "active" => "有効",
        "inactive" | "archived" => "無効",
        "published" => "公開中",
        "unpublished" => "非公開",
        "won" => "受注",
        "lost" => "失注",
        "full_time" => "正社員",
        "part_time" => "パート",
        "contract" => "契約社員",
        "monthly" => "毎月",
        "yearly" | "annual" => "毎年",
        "no_show" => "無断キャンセル",
        "requested" => "申込み",
        "payment_pending" => "支払い待ち",
        "change_requested" => "変更依頼",
        "cancel_requested" => "キャンセル依頼",
        "waiting" => "キャンセル待ち",
        "admin_review" => "確認中",
        "suspended" => "停止中",
        "terminated" => "解約済み",
        "not_required" => "不要",
        "partial" => "一部支払い",
        "refund_pending" => "返金待ち",
        "refunded" => "返金済み",
        "fee_due" => "料金未収",
        "fee_paid" => "料金受領",
        "on_leave" => "休職中",
        "retired" => "退職",
        "invoiced" => "請求済み",
        "void" | "voided" => "無効",
        "failed" => "失敗",
        "processing" => "処理中",
        "answered" => "回答済み",
        "in_progress" => "対応中",
        "public" => "公開",
        "private" => "非公開",
        "service" => "サービス",
        "physical" => "物販",
        "digital" => "デジタル",
        "subscription" => "定期",
        "one_time" => "単発",
        "checked_in" => "来店済み",
        _ => return raw.to_owned(),
    };
    label.to_owned()
}

/// カテゴリの入っていないメニューの見出し（注文を受ける画面と同じ「その他」）。
pub const UNCATEGORISED: &str = "その他";

fn category_of(item: &Value) -> &str {
    item["category"].as_str().map(str::trim).unwrap_or_default()
}

/// メニューをカテゴリの並び順（`order`、お客さまの画面と同じ）に並べ替える。
/// 並びに無いカテゴリはその後ろ、カテゴリの無いものは最後。同じカテゴリの中は元の順のまま。
pub fn sort_by_category(mut items: Vec<Value>, order: &[String]) -> Vec<Value> {
    items.sort_by_key(|item| {
        let name = category_of(item);
        (
            name.is_empty(),
            order
                .iter()
                .position(|known| known == name)
                .unwrap_or(order.len()),
        )
    });
    items
}

/// メニューをカテゴリごとにまとめる。見出しは出てきた順、カテゴリの無いものは最後の「その他」。
pub fn menu_groups(items: &[Value]) -> Vec<(String, Vec<Value>)> {
    let mut groups: Vec<(String, Vec<Value>)> = Vec::new();
    let mut loose: Vec<Value> = Vec::new();
    for item in items {
        let name = category_of(item);
        if name.is_empty() {
            loose.push(item.clone());
            continue;
        }
        match groups.iter_mut().find(|(label, _)| label == name) {
            Some((_, list)) => list.push(item.clone()),
            None => groups.push((name.to_owned(), vec![item.clone()])),
        }
    }
    if !loose.is_empty() {
        groups.push((UNCATEGORISED.to_owned(), loose));
    }
    groups
}

#[cfg(test)]
mod tests {
    #[test]
    fn order_history_separates_adjustments_from_products() {
        let order = serde_json::json!({"counterDiscountName":"ランチ","totalAmount":900,"discountAmount":100,"items":[{"name":"ラテ","quantity":2}]});
        let rows = detail_rows(&ALL_ORDERS, &order);
        assert!(rows.contains(&("割引（ランチ）".into(), "−¥100".into())));
        assert!(rows.contains(&("小計".into(), "¥1,000".into())));
        assert_eq!(line_rows(&order).len(), 1);
    }

    use super::{
        ALL_ORDERS, MENU_ITEMS, UNCATEGORISED, address, detail_rows, id, line_rows, menu_groups,
        money, sort_by_category, subtitle,
    };

    #[test]
    fn the_stage_name_only_names_the_order_status() {
        let order = serde_json::json!({
            "orderNumber": "SK-1",
            "status": "picked_up",
            "paymentStatus": "unpaid",
            "stageLabel": "お渡し済み",
        });
        let rows = detail_rows(&ALL_ORDERS, &order);
        let labels: Vec<&str> = rows.iter().map(|(l, _)| l.as_str()).collect();
        assert!(!labels.contains(&"在籍"), "{rows:?}");
        assert!(!labels.contains(&"雇用形態"), "{rows:?}");
        assert!(!labels.contains(&"段階"), "{rows:?}");
        let payment = rows
            .iter()
            .find(|(l, _)| l == "支払い")
            .map(|(_, v)| v.as_str());
        assert_ne!(payment, Some("お渡し済み"), "{rows:?}");
    }

    #[test]
    fn writes_each_address_the_way_its_country_does() {
        let japan = serde_json::json!({"postalCode": "1000001", "state": "東京都", "city": "千代田区", "address1": "千代田1-1"});
        assert_eq!(
            address(&japan).as_deref(),
            Some("〒1000001 東京都千代田区千代田1-1")
        );
        let us = serde_json::json!({"country": "US", "postalCode": "94105", "state": "CA", "city": "San Francisco", "address1": "1 Market St"});
        assert_eq!(
            address(&us).as_deref(),
            Some("1 Market St, San Francisco, CA 94105, US")
        );
        let hong_kong = serde_json::json!({"country": "HK", "postalCode": "", "state": "", "city": "Central", "address1": "1 Queen's Road Central"});
        assert_eq!(
            address(&hong_kong).as_deref(),
            Some("1 Queen's Road Central, Central, HK")
        );
    }
    use serde_json::json;

    #[test]
    fn line_quantity_prefers_the_precise_decimal() {
        let item = json!({ "lineItems": [
            { "name": "作業", "quantity": 0, "quantityDecimal": "0.5", "amount": 500 },
            { "name": "部品", "quantity": 3, "amount": 900 },
        ]});
        let labels: Vec<String> = line_rows(&item).into_iter().map(|row| row.0).collect();
        assert_eq!(labels, vec!["作業 × 0.5".to_owned(), "部品 × 3".to_owned()]);
    }

    #[test]
    fn money_divides_minor_units_by_currency() {
        assert_eq!(
            money(&json!(1234), Some("USD")).as_deref(),
            Some("12.34 USD")
        );
        assert_eq!(money(&json!(1234567), None).as_deref(), Some("¥1,234,567"));
        assert_eq!(money(&json!(1234), Some("jpy")).as_deref(), Some("¥1,234"));
        assert_eq!(
            money(&json!(1500), Some("KWD")).as_deref(),
            Some("1.500 KWD")
        );
        assert_eq!(
            money(&json!({ "amount": -250, "currency": "EUR" }), None).as_deref(),
            Some("-2.50 EUR")
        );
    }
    #[test]
    fn menu_items_are_grouped_by_category_in_the_shop_order() {
        let items = vec![
            serde_json::json!({"id": "1", "name": "オレンジジュース", "category": "ジュース"}),
            serde_json::json!({"id": "2", "name": "クッキー"}),
            serde_json::json!({"id": "3", "name": "ラテ", "category": "コーヒー"}),
            serde_json::json!({"id": "4", "name": "季節のケーキ", "category": "デザート"}),
            serde_json::json!({"id": "5", "name": "ブレンド", "category": " コーヒー "}),
        ];
        let order = vec!["コーヒー".to_owned(), "ジュース".to_owned()];
        let groups = menu_groups(&sort_by_category(items, &order));
        let shape: Vec<(String, Vec<String>)> = groups
            .iter()
            .map(|(label, list)| (label.clone(), list.iter().map(id).collect()))
            .collect();
        assert_eq!(
            shape,
            vec![
                ("コーヒー".to_owned(), vec!["3".to_owned(), "5".to_owned()]),
                ("ジュース".to_owned(), vec!["1".to_owned()]),
                ("デザート".to_owned(), vec!["4".to_owned()]),
                (UNCATEGORISED.to_owned(), vec!["2".to_owned()]),
            ]
        );
    }

    #[test]
    fn a_menu_row_shows_only_the_price_under_the_name() {
        let item =
            serde_json::json!({"id": "1", "name": "ラテ", "category": "コーヒー", "price": 550});
        assert!(!subtitle(&MENU_ITEMS, &item).contains("コーヒー"));
    }
}
