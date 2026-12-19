//! メニューを 1 件足す・直す・消す画面（desktop の MenuAdmin と同じ操作）。
//!
//! 名前・価格・カテゴリ・説明・公開と、種類（ブルーベリー・キウイなど）・選択肢（HOT・ICE、
//! サイズなど）・販売期間・写真を扱う。写真は選んだときにすぐ上げる（保存を待たない）。種類と選択肢も、読み込んだものから
//! 変えたときだけ送る。送らなければ Field 側のものがそのまま残るので、desktop で設定した内容を
//! この画面の保存が消すことはない。

use serde_json::{Value, json};

use super::*;
use crate::category_editor::{CategoryEditor, SavedCategories};
use crate::menu_import::MenuImport;
use crate::option_preset_editor::OptionPresetEditor;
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
        price: item["price"]
            .as_i64()
            .map(|yen| yen.to_string())
            .unwrap_or_default(),
        category: text("category"),
        description: text("description"),
        published: item["published"].as_bool().unwrap_or(true),
    }
}

/// 打った価格を円の整数にする。「¥1,200」「１２００円」も読む。
pub(crate) fn parse_price(raw: &str) -> Option<i64> {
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

/// 種類 1 つ（フルーツスムージーの「ブルーベリー」など）。注文では 1 つだけ選ぶ。
#[derive(Clone, Debug, Default, PartialEq)]
struct Variant {
    /// 画面の中だけの番号。名前を打っている間に行が作り直されないようにする。
    key: usize,
    /// Field に登録済みの行。これから足すものは `Null`。
    source: Value,
    name: String,
    /// この種類の値段（円）。打ったままの文字で持つ。空はメニューの価格と同じ。
    price: String,
}

/// 登録済みの種類を、入力欄の形にする。止めた（ARCHIVED）ものは出さない。
/// メニューの価格と同じ値段の種類は空にしておき、メニューの価格を直したら一緒に変わるようにする。
fn variants_of(saved: &Value, item_price: Option<i64>) -> Result<Vec<Variant>, String> {
    let rows = saved
        .as_array()
        .ok_or_else(|| "種類を読み取れませんでした".to_owned())?;
    Ok(rows
        .iter()
        .filter(|row| row["status"] == "ACTIVE")
        .map(|row| Variant {
            key: new_key(),
            source: row.clone(),
            name: row["name"].as_str().unwrap_or_default().to_owned(),
            price: match row["unitAmount"].as_i64() {
                Some(yen) if Some(yen) != item_price => yen.to_string(),
                _ => String::new(),
            },
        })
        .collect())
}

/// 保存で送る種類。画面から外した登録済みの行は、止める（ARCHIVED）で送る。
/// Field は送った行だけを足す・直すので、送らないと消えずに注文画面に残る。
/// 種類を送るかどうか。行を変えたときに加えて、メニューの価格を変えたときも、価格が空の
/// 種類があれば送る。Field には種類ごとの値段で入っているので、送らないと前の価格のまま残る。
fn variants_need_saving(
    variants: &[Variant],
    saved: &[Variant],
    saved_price: Option<i64>,
    new_price: Option<i64>,
) -> bool {
    variants != saved
        || (saved_price != new_price && variants.iter().any(|row| row.price.trim().is_empty()))
}

fn variants_body(variants: &[Variant], saved: &[Variant]) -> Result<Value, String> {
    let mut body = Vec::new();
    for variant in variants {
        let name = variant.name.trim();
        if name.is_empty() {
            return Err("名前のない種類があります".into());
        }
        let price =
            match variant.price.trim() {
                "" => Value::Null,
                raw => json!(parse_price(raw).ok_or_else(|| format!(
                    "「{name}」の価格は 0 円以上の数字で入力してください"
                ))?),
            };
        body.push(json!({
            "id": variant.source["id"],
            "code": variant.source["code"],
            "name": name,
            "price": price,
            "status": "ACTIVE",
        }));
    }
    for removed in saved.iter().filter(|old| {
        !variants
            .iter()
            .any(|kept| kept.source["id"] == old.source["id"])
    }) {
        body.push(json!({
            "id": removed.source["id"],
            "code": removed.source["code"],
            "name": removed.source["name"],
            "price": removed.source["unitAmount"],
            "status": "ARCHIVED",
        }));
    }
    Ok(Value::Array(body))
}

/// 選択肢のまとまり 1 つ（「温度」など）。
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct ChoiceGroup {
    /// 画面の中だけの番号。名前を打っている間に行が作り直されないようにする。
    key: usize,
    /// Field に登録済みの行。これから足すものは `Null`。知らない項目もここに残して送り返す。
    source: Value,
    name: String,
    required: bool,
    multiple: bool,
    options: Vec<ChoiceOption>,
    /// 選択肢セット（`opp_…`）から当てたまとまり。中身はセットの画面で直すので、
    /// ここでは見せるだけ。そのメニューだけの選択肢は `None`。
    preset: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct ChoiceOption {
    key: usize,
    source: Value,
    name: String,
    /// 価格に足す円。打ったままの文字で持つ。空は 0 円。
    delta: String,
}

/// 「HOT / ICE」のボタンで足すまとまりの名前。
const TEMPERATURE: &str = "温度";

/// 登録済みの選択肢を、入力欄の形にする。
pub(crate) fn choice_groups(saved: &Value) -> Result<Vec<ChoiceGroup>, String> {
    let unreadable = || "選択肢を読み取れませんでした".to_owned();
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let mut groups = Vec::new();
    for group in saved.as_array().ok_or_else(unreadable)? {
        let options = group["options"].as_array().ok_or_else(unreadable)?;
        groups.push(ChoiceGroup {
            key: new_key(),
            source: group.clone(),
            name: text(&group["name"]),
            required: group["minSelect"].as_u64().unwrap_or_default() > 0,
            multiple: group["selectionType"] == "multiple",
            preset: group["presetId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned),
            options: options
                .iter()
                .map(|option| ChoiceOption {
                    key: new_key(),
                    source: option.clone(),
                    name: text(&option["name"]),
                    delta: match option["priceDelta"].as_i64().unwrap_or_default() {
                        0 => String::new(),
                        yen => yen.to_string(),
                    },
                })
                .collect(),
        });
    }
    Ok(groups)
}

fn new_key() -> usize {
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// `key` の行を `step`（-1 で上、1 で下）だけ動かす。端なら動かさない。
fn shift<T>(rows: &mut [T], key: usize, step: isize, key_of: impl Fn(&T) -> usize) {
    if let Some(index) = rows.iter().position(|row| key_of(row) == key) {
        let target = index as isize + step;
        if (0..rows.len() as isize).contains(&target) {
            rows.swap(index, target as usize);
        }
    }
}

/// ほかのメニューの種類を、このメニューに新しく足す形にする（Field の id は付けない）。
/// 値段はそのメニューの価格と同じなら空（このメニューの価格になる）、違えばその値段。
fn copied_variants(saved: &Value, source_price: Option<i64>) -> Result<Vec<Variant>, String> {
    Ok(variants_of(saved, source_price)?
        .into_iter()
        .map(|variant| Variant {
            key: new_key(),
            source: Value::Null,
            ..variant
        })
        .collect())
}

/// ほかのメニューの選択肢を、このメニューに新しく足す形にする。必須や「2 つまで」の決まりは残す。
fn copied_choices(saved: &Value) -> Result<Vec<ChoiceGroup>, String> {
    Ok(choice_groups(saved)?
        .into_iter()
        .map(|group| {
            let limits = json!({
                "minSelect": group.source["minSelect"],
                "maxSelect": group.source["maxSelect"],
                "selectionType": group.source["selectionType"],
                "options": group.source["options"],
            });
            ChoiceGroup {
                key: new_key(),
                source: limits,
                options: group
                    .options
                    .into_iter()
                    .map(|option| ChoiceOption {
                        key: new_key(),
                        source: Value::Null,
                        ..option
                    })
                    .collect(),
                ..group
            }
        })
        .collect())
}

/// 選択肢セット 1 つ（Field の `optionGroups` つき）を、このメニューに当てるまとまりにする。
/// 中身は見せるためだけに持つ。保存ではセットの id だけを送り、中身は Field がセットから入れる。
fn preset_groups(preset: &Value) -> Result<Vec<ChoiceGroup>, String> {
    let id = preset["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| "選択肢セットを読み取れませんでした".to_owned())?;
    let mut groups = choice_groups(&preset["optionGroups"])?;
    for group in &mut groups {
        group.source = Value::Null;
        group.preset = Some(id.to_owned());
        for option in &mut group.options {
            option.source = Value::Null;
        }
    }
    Ok(groups)
}

/// セットの名前と、画面に出す中身の要約（「サイズ：ショート／トール +50円」）。
/// このメニューにそのセットが付いているか。
fn uses_preset(groups: Option<&[ChoiceGroup]>, preset_id: &str) -> bool {
    groups
        .into_iter()
        .flatten()
        .any(|group| group.preset.as_deref() == Some(preset_id))
}

/// チェックの行に出すセットの中身（「サイズ：トール・グランデ／ショット追加：+¥50」など）。
fn preset_contents(preset: &Value) -> String {
    preset_groups(preset)
        .map(|groups| {
            groups
                .iter()
                .map(preset_summary)
                .collect::<Vec<_>>()
                .join("｜")
        })
        .unwrap_or_default()
}

pub(crate) fn preset_summary(group: &ChoiceGroup) -> String {
    let options = group
        .options
        .iter()
        .map(|option| match option.delta.trim() {
            "" | "0" => option.name.trim().to_owned(),
            delta if delta.starts_with('-') => format!("{} {delta}円", option.name.trim()),
            delta => format!("{} +{delta}円", option.name.trim()),
        })
        .collect::<Vec<_>>()
        .join("／");
    format!("{}：{options}", group.name.trim())
}

/// 写すときに、同じ名前のものは重ねない。
fn merge_by_name<T: Clone>(into: &mut Vec<T>, more: Vec<T>, name_of: impl Fn(&T) -> String) {
    for row in more {
        let name = name_of(&row);
        if !into
            .iter()
            .any(|known| name_of(known).trim() == name.trim())
        {
            into.push(row);
        }
    }
}

/// 足したばかりのまとまり。`options` は最初から入れておく選択肢の名前。
fn new_group(name: &str, required: bool, options: &[&str]) -> ChoiceGroup {
    ChoiceGroup {
        key: new_key(),
        name: name.to_owned(),
        required,
        options: options
            .iter()
            .map(|name| ChoiceOption {
                key: new_key(),
                name: (*name).to_owned(),
                ..ChoiceOption::default()
            })
            .collect(),
        ..ChoiceGroup::default()
    }
}

/// 差額が引く金額（値引き）か。
fn is_minus(raw: &str) -> bool {
    raw.trim_start().starts_with(['-', '－', '−'])
}

/// 差額の「足す・引く」を入れ替える。数字はそのまま残す。
fn flip_sign(raw: &str) -> String {
    let trimmed = raw.trim_start();
    match trimmed.strip_prefix(['-', '－', '−']) {
        Some(rest) => rest.trim_start().to_owned(),
        None => format!("-{}", trimmed.trim_start_matches(['+', '＋'])),
    }
}

/// 足す金額。空は 0 円。引く金額（-50）も読む。
fn parse_delta(raw: &str) -> Option<i64> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Some(0);
    }
    match raw.strip_prefix(['-', '－', '−']) {
        Some(rest) if rest.trim().is_empty() => Some(0),
        Some(rest) => parse_price(rest).map(|yen| -yen),
        None => parse_price(raw.trim_start_matches(['+', '＋'])),
    }
}

/// 保存で送る選択肢。足りない入力は、画面に出す文言で断る。
pub(crate) fn choices_body(groups: &[ChoiceGroup]) -> Result<Value, String> {
    let mut body = Vec::new();
    for group in groups {
        // セットのまとまりは、どのセットかだけを送る。名前と選択肢は Field がセットから入れる。
        if let Some(preset) = &group.preset {
            body.push(json!({
                "id": group.source["id"],
                "presetId": preset,
                "name": group.name.trim(),
                "options": [],
            }));
            continue;
        }
        let name = group.name.trim();
        if name.is_empty() {
            return Err("選択肢のまとまりの名前を入力してください（例：温度）".into());
        }
        if group.options.is_empty() {
            return Err(format!("「{name}」に選択肢がありません"));
        }
        let mut options = Vec::new();
        for option in &group.options {
            let option_name = option.name.trim();
            if option_name.is_empty() {
                return Err(format!("「{name}」に名前のない選択肢があります"));
            }
            let delta = parse_delta(&option.delta)
                .ok_or_else(|| format!("「{option_name}」の追加料金は数字で入力してください"))?;
            options.push(json!({
                "id": option.source["id"],
                "currency": option.source["currency"],
                "status": option.source["status"],
                "name": option_name,
                "priceDelta": delta,
            }));
        }
        let saved_min = group.source["minSelect"].as_u64().unwrap_or_default();
        let saved_max = group.source["maxSelect"].as_u64().unwrap_or_default();
        let saved_count = group.source["options"].as_array().map_or(0, Vec::len) as u64;
        let was_multiple = group.source["selectionType"] == "multiple";
        // desktop などで「2 つまで」のように決めてあれば残す。ほかは送らず、個数から決めてもらう。
        let limited = group.multiple && was_multiple && saved_max < saved_count;
        body.push(json!({
            "id": group.source["id"],
            "status": group.source["status"],
            "name": name,
            "selectionType": if group.multiple { "multiple" } else { "single" },
            "required": group.required,
            "minSelect": match (group.required, group.multiple) {
                (false, _) => 0,
                (true, true) => saved_min.max(1),
                (true, false) => 1,
            },
            "maxSelect": if limited { json!(saved_max) } else { Value::Null },
            "options": options,
        }));
    }
    Ok(Value::Array(body))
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

/// 日本時間。夏時間が無いので +09:00 固定で正しい。
fn jst() -> chrono::FixedOffset {
    chrono::FixedOffset::east_opt(9 * 3600).expect("+09:00")
}

fn today_in_japan() -> chrono::NaiveDate {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs() as i64);
    chrono::DateTime::from_timestamp(secs, 0)
        .unwrap_or_default()
        .with_timezone(&jst())
        .date_naive()
}

/// 打った日付を読む。「2026-12-20」「2026/12/20」「12/20」「12月20日」、全角も読む。
/// 年を省いたら `default_year` の年にし、省いたかどうかも返す。空は `Ok(None)`（制限なし）。
fn parse_day(raw: &str, default_year: i32) -> Result<Option<(chrono::NaiveDate, bool)>, ()> {
    let text: String = raw
        .trim()
        .chars()
        .map(|c| match c {
            '０'..='９' => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
            '／' | '-' | '－' | '.' | '年' | '月' => '/',
            '日' => ' ',
            other => other,
        })
        .collect();
    let text = text.trim();
    if text.is_empty() {
        return Ok(None);
    }
    let parts: Vec<&str> = text.split('/').map(str::trim).collect();
    let number = |part: &str| part.parse::<u32>().map_err(|_| ());
    let (year, month, day, year_given) = match parts.as_slice() {
        [month, day] => (default_year, number(month)?, number(day)?, false),
        [year, month, day] => (number(year)? as i32, number(month)?, number(day)?, true),
        _ => return Err(()),
    };
    chrono::NaiveDate::from_ymd_opt(year, month, day)
        .map(|date| Some((date, year_given)))
        .ok_or(())
}

/// 入力欄に出す形（2026/12/20）。
fn show_day(day: chrono::NaiveDate) -> String {
    day.format("%Y/%-m/%-d").to_string()
}

/// `saleStartsAt` → 開始日（日本時間）。
fn sale_start_day(value: &Value) -> String {
    value
        .as_str()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .map(|t| show_day(t.with_timezone(&jst()).date_naive()))
        .unwrap_or_default()
}

/// `saleEndsAt`（この時刻を含まない）→ 終了日（この日まで販売、日本時間）。
fn sale_end_day(value: &Value) -> String {
    value
        .as_str()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .map(|t| {
            show_day(
                (t - chrono::Duration::seconds(1))
                    .with_timezone(&jst())
                    .date_naive(),
            )
        })
        .unwrap_or_default()
}

/// 販売期間を Field の形にする。開始日はその日の 0:00、終了日は翌日の 0:00（日本時間）。
/// 年を省いた開始日は今年、年を省いた終了日は開始日の年とし、それでも開始日より前なら
/// 翌年のこととして読む（12/20〜1/10）。年を書いた終了日が開始日より前なら断る。
fn sale_period_body(
    start: &str,
    end: &str,
    today: chrono::NaiveDate,
) -> Result<(Value, Value), String> {
    use chrono::Datelike;
    let start_day = parse_day(start, today.year())
        .map_err(|_| "販売開始日は「12/20」のように入力してください".to_owned())?
        .map(|(day, _)| day);
    let end_default_year = start_day.map_or(today.year(), |day| day.year());
    // 年を省いた終了日は、開始日の年に無い日（2/29）でも翌年ならある。先に翌年でも読んでみる。
    let end_parsed = parse_day(end, end_default_year)
        .or_else(|_| match start_day {
            Some(_) => parse_day(end, end_default_year + 1)
                .map(|found| found.filter(|(_, year_given)| !year_given)),
            None => Err(()),
        })
        .map_err(|_| "販売終了日は「12/31」のように入力してください".to_owned())?;
    let end_day = match end_parsed {
        None => None,
        Some((day, year_given)) => match start_day {
            Some(from) if day < from && !year_given => Some(
                day.with_year(day.year() + 1)
                    .ok_or_else(|| "販売終了日を読み取れませんでした".to_owned())?,
            ),
            Some(from) if !year_given && day.year() > from.year() + 1 => {
                return Err("販売終了日を読み取れませんでした".into());
            }
            Some(from) if day < from => return Err("販売終了日が開始日より前になっています".into()),
            _ => Some(day),
        },
    };
    let midnight = |day: chrono::NaiveDate| {
        Value::String(format!("{}T00:00:00+09:00", day.format("%Y-%m-%d")))
    };
    Ok((
        start_day.map_or(Value::Null, midnight),
        end_day.map_or(Value::Null, |day| midnight(day + chrono::Duration::days(1))),
    ))
}

/// Cafe API が受ける写真の種類と大きさ（10MB まで）。iPhone の写真は選んだときに JPEG になっている。
fn photo_problem(content_type: &str, size: usize) -> Option<&'static str> {
    let accepted = matches!(
        content_type,
        "image/jpeg" | "image/png" | "image/webp" | "image/gif"
    );
    (!accepted || size == 0 || size > 10 * 1024 * 1024)
        .then_some("写真は10MB以下のJPEG・PNG・WebP・GIFを選んでください")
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
    /// 種類と選択肢を写せる、ほかのメニュー（一覧の 1 件ずつ）。
    others: Vec<Value>,
    on_close: Callback<()>,
    on_saved: Callback<Value>,
    /// 写真からまとめて足したメニュー。
    on_imported: Callback<Vec<Value>>,
    on_deleted: Callback<String>,
) -> Element {
    // メニュー表の写真からまとめて足す画面を重ねているか（新しく足すときだけ）。
    let importing = signal(false);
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
    // 選択肢。登録済みの商品は読み込みが終わるまで None で、その間の保存では送らない。
    let choices = signal(is_new.then(Vec::<ChoiceGroup>::new));
    let saved_choices = signal(Vec::<ChoiceGroup>::new());
    let choices_error = signal(String::new());
    // 種類。選択肢と同じく、登録済みの商品は読み込みが終わるまで None で、その間の保存では送らない。
    let variants = signal(is_new.then(Vec::<Variant>::new));
    let saved_variants = signal(Vec::<Variant>::new());
    let variants_error = signal(String::new());
    let variants_id = id.clone();
    let item_price = item["price"].as_i64();
    let load_variants = Callback::new(move |_: ()| {
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        variants_error.set(String::new());
        let id = variants_id.clone();
        spawn_local(async move {
            let result = authed(token, move |access| {
                api::fetch_menu_item_variants(access, &current, &id)
            })
            .await;
            match result.and_then(|saved| variants_of(&saved, item_price)) {
                Ok(rows) => {
                    saved_variants.set(rows.clone());
                    variants.set(Some(rows));
                }
                Err(message) => variants_error.set(message),
            }
        });
    });
    if !is_new {
        load_variants.call();
    }
    let choices_id = id.clone();
    let load_choices = Callback::new(move |_: ()| {
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        choices_error.set(String::new());
        let id = choices_id.clone();
        spawn_local(async move {
            let result = authed(token, move |access| {
                api::fetch_menu_item_choices(access, &current, &id)
            })
            .await;
            match result.and_then(|saved| choice_groups(&saved)) {
                Ok(groups) => {
                    saved_choices.set(groups.clone());
                    choices.set(Some(groups));
                }
                Err(message) => choices_error.set(message),
            }
        });
    });
    if !is_new {
        load_choices.call();
    }
    // 選択肢セット。読めない会社（機能が開いていない）では欄ごと出さない。
    let presets = signal(None::<Vec<Value>>);
    let preset_names = signal(Vec::<(String, String)>::new());
    let preset_note = signal(String::new());
    // セットを作る・直す画面を重ねているか。
    let editing_presets = signal(false);
    let load_presets = Callback::new(move |_: ()| {
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        spawn_local(async move {
            let result = authed(token, move |access| {
                api::fetch_option_presets(access, &current)
            })
            .await;
            if let Ok(list) = result {
                let items = list["items"].as_array().cloned().unwrap_or_default();
                preset_names.set(
                    items
                        .iter()
                        .map(|preset| {
                            (
                                preset["id"].as_str().unwrap_or_default().to_owned(),
                                preset["name"].as_str().unwrap_or_default().to_owned(),
                            )
                        })
                        .collect(),
                );
                presets.set(Some(items));
            }
        });
    });
    load_presets.call();
    // チェックを入れると当て、外すとそのセットのまとまりをまとめて外す。
    let toggle_preset = Callback::new(move |preset: Value| {
        let name = preset["name"].as_str().unwrap_or_default().to_owned();
        let id = preset["id"].as_str().unwrap_or_default().to_owned();
        if choices.with_untracked(Option::is_none) {
            return preset_note.set("読み込みが終わってから選んでください".to_owned());
        }
        if choices.with_untracked(|groups| uses_preset(groups.as_deref(), &id)) {
            choices.update(|groups| {
                if let Some(groups) = groups {
                    groups.retain(|group| group.preset.as_deref() != Some(id.as_str()));
                }
            });
            return preset_note.set(format!("「{name}」を外しました。保存すると変わります"));
        }
        match preset_groups(&preset) {
            Ok(more) => {
                choices.update(|groups| groups.get_or_insert_with(Vec::new).extend(more));
                preset_note.set(format!("「{name}」を付けました。保存すると入ります"));
            }
            Err(message) => preset_note.set(message),
        }
    });
    // ほかのメニューから種類と選択肢を写す。写すのは画面の中だけで、保存で Field に入る。
    let others: Vec<(String, String, Option<i64>)> = others
        .iter()
        .map(|other| {
            (
                features::id(other),
                other["name"].as_str().unwrap_or_default().trim().to_owned(),
                other["price"].as_i64(),
            )
        })
        .filter(|(other_id, name, _)| !other_id.is_empty() && *other_id != id && !name.is_empty())
        .collect();
    let has_others = !others.is_empty();
    let others = signal(others);
    let copy_note = signal(String::new());
    let copying = signal(false);
    let copy_from = Callback::new(
        move |(source_id, source_name, source_price): (String, String, Option<i64>)| {
            let Some(current) = tenant.get_untracked() else {
                return;
            };
            // 自分の種類・選択肢を読み終わる前に写すと、読み終わったときに上書きされる。
            if copying.get_untracked()
                || variants.with_untracked(Option::is_none)
                || choices.with_untracked(Option::is_none)
            {
                return copy_note.set("読み込みが終わってから写してください".to_owned());
            }
            copying.set(true);
            copy_note.set(format!("「{source_name}」から写しています…"));
            spawn_local(async move {
                let result = authed(token, move |access| {
                    let saved_variants =
                        api::fetch_menu_item_variants(access, &current, &source_id)?;
                    let saved_choices = api::fetch_menu_item_choices(access, &current, &source_id)?;
                    Ok((
                        copied_variants(&saved_variants, source_price)?,
                        copied_choices(&saved_choices)?,
                    ))
                })
                .await;
                copying.set(false);
                match result {
                    Ok((more_variants, more_choices)) => {
                        let counts = (more_variants.len(), more_choices.len());
                        variants.update(|rows| {
                            merge_by_name(rows.get_or_insert_with(Vec::new), more_variants, |row| {
                                row.name.clone()
                            })
                        });
                        choices.update(|groups| {
                            merge_by_name(
                                groups.get_or_insert_with(Vec::new),
                                more_choices,
                                |group| group.name.clone(),
                            )
                        });
                        copy_note.set(match counts {
                        (0, 0) => format!("「{source_name}」には種類も選択肢もありません"),
                        (v, c) => format!("「{source_name}」から種類 {v} 件・選択肢 {c} まとまりを写しました。保存すると入ります"),
                    });
                    }
                    Err(message) => copy_note.set(message),
                }
            });
        },
    );
    // 写真。登録済みの品だけ。選んだらすぐ上げて、付いた枚数を出し直す。
    let photo_count = signal(item["imageUrls"].as_array().map_or(0, Vec::len));
    let photo_busy = signal(false);
    let photo_error = signal(String::new());
    let photo_id = id.clone();
    let on_photo = Callback::new(move |file: field_glass::PickedFile| {
        let Some(current) = tenant.get_untracked() else {
            return;
        };
        if photo_busy.get_untracked() {
            return;
        }
        photo_error.set(String::new());
        photo_busy.set(true);
        let id = photo_id.clone();
        spawn_local(async move {
            let result = authed(token, move |access| {
                let bytes = std::fs::read(&file.path)
                    .map_err(|e| format!("写真を読めませんでした: {e}"))?;
                if let Some(problem) = photo_problem(&file.content_type, bytes.len()) {
                    return Err(problem.to_owned());
                }
                api::upload_menu_photo(access, &current, &id, &file.content_type, &bytes)
            })
            .await;
            photo_busy.set(false);
            match result {
                Ok(saved) => {
                    photo_count.set(saved["imageUrls"].as_array().map_or(1, Vec::len).max(1))
                }
                Err(message) => photo_error.set(message),
            }
        });
    });
    // 販売期間。読み込んだ値から変えたときだけ送る。
    let saved_start = sale_start_day(&item["saleStartsAt"]);
    let saved_end = sale_end_day(&item["saleEndsAt"]);
    let sale_start = signal(saved_start.clone());
    let sale_end = signal(saved_end.clone());
    // 売り切れ。保存を待たずに、押したときにすぐ切り替える。店頭にまだ出ていない品
    // （公開前・保存したばかり）は切り替えられないので出さない。
    let storefront_id = item["storefrontProductId"]
        .as_str()
        .filter(|id| id.starts_with("pd_"))
        .map(str::to_owned);
    let has_storefront = storefront_id.is_some();
    let sold_out = signal(None::<bool>);
    let sold_out_busy = signal(false);
    let sold_out_error = signal(String::new());
    let reload_id = storefront_id.clone();
    let reload_sold_out = Callback::new(move |_: ()| {
        let (Some(product_id), Some(current)) = (reload_id.clone(), tenant.get_untracked()) else {
            return;
        };
        spawn_local(async move {
            let result = authed(token, move |access| {
                api::fetch_sold_out(access, &current, &product_id)
            })
            .await;
            match result {
                Ok(value) => sold_out.set(Some(value)),
                Err(message) => sold_out_error.set(message),
            }
        });
    });
    reload_sold_out.call();
    let toggle_sold_out = Callback::new(move |next: bool| {
        let (Some(product_id), Some(current)) = (storefront_id.clone(), tenant.get_untracked())
        else {
            return;
        };
        // 読み込みが終わるまでは切り替えない。終わる前に書くと、あとから届いた古い読み込みが
        // 画面を上書きし、本当の状態と逆を出してしまう。
        if sold_out_busy.get_untracked() || sold_out.get_untracked().is_none_or(|now| now == next) {
            return;
        }
        sold_out_busy.set(true);
        sold_out_error.set(String::new());
        spawn_local(async move {
            let result = authed(token, move |access| {
                api::set_sold_out(access, &current, &product_id, next)
            })
            .await;
            match result {
                Ok(value) => {
                    sold_out.set(Some(value));
                    sold_out_busy.set(false);
                }
                Err(message) => {
                    // 届いたのに返事だけが失われたかもしれない。本当の状態を読み直すまで切り替えさせない。
                    sold_out_error.set(message);
                    sold_out.set(None);
                    reload_sold_out.call();
                    sold_out_busy.set(false);
                }
            }
        });
    });
    let categories = signal(categories.clone());
    let has_categories = computed(move || categories.with(|names| !names.is_empty()));
    // カテゴリそのものを整える画面を重ねているか。
    let arranging = signal(false);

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
        let mut body = match save_body(&Draft {
            name: name.get_untracked(),
            price: price.get_untracked(),
            category: category.get_untracked(),
            description: description.get_untracked(),
            published: published.get_untracked(),
        }) {
            Ok(body) => body,
            Err(message) => return error.set(message),
        };
        let (start, end) = (sale_start.get_untracked(), sale_end.get_untracked());
        if start.trim() != saved_start || end.trim() != saved_end {
            match sale_period_body(&start, &end, today_in_japan()) {
                Ok((starts_at, ends_at)) => {
                    body["saleStartsAt"] = starts_at;
                    body["saleEndsAt"] = ends_at;
                }
                Err(message) => return error.set(message),
            }
        }
        if let Some(rows) = variants.get_untracked()
            && variants_need_saving(
                &rows,
                &saved_variants.get_untracked(),
                item_price,
                body["price"].as_i64(),
            )
        {
            match variants_body(&rows, &saved_variants.get_untracked()) {
                Ok(rows) => body["variants"] = rows,
                Err(message) => return error.set(message),
            }
        }
        if let Some(groups) = choices.get_untracked()
            && groups != saved_choices.get_untracked()
        {
            match choices_body(&groups) {
                Ok(groups) => body["optionGroups"] = groups,
                Err(message) => return error.set(message),
            }
        }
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
            let result = authed(token, move |access| {
                api::delete_menu_item(access, &current, &for_call)
            })
            .await;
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
                action_label: "保存".to_owned(),
                on_action: move |_| save.call(),
            )
            KeyboardObserver(on_change: move |height: f32| keyboard.set(height))
            Show(when: move || importing.get()) {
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
                    MenuImport(
                        token: token,
                        tenant: tenant,
                        on_close: move |_| importing.set(false),
                        on_registered: move |saved: Vec<Value>| on_imported.run(saved),
                    )
                }
            }
            Show(when: move || editing_presets.get()) {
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
                    OptionPresetEditor(
                        token: token,
                        tenant: tenant,
                        on_close: move |_| {
                            editing_presets.set(false);
                            load_presets.call();
                            // セットを直すと、当てているメニューの選択肢も変わる。まだ何も
                            // 変えていなければ、読み直して新しい中身を見せる。
                            if !is_new && choices.get_untracked() == Some(saved_choices.get_untracked()) {
                                load_choices.call();
                            }
                        },
                    )
                }
            }
            Show(when: move || arranging.get()) {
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
                    CategoryEditor(
                        token: token,
                        tenant: tenant,
                        on_close: move |_| arranging.set(false),
                        on_saved: move |saved: SavedCategories| {
                            // 開いているメニューのカテゴリも新しい名前にする。古い名前のまま保存すると、
                            // 古い名前のカテゴリが作り直される。
                            let typed = category.get_untracked();
                            if let Some((_, new)) = saved.renamed.iter().find(|(old, _)| old == typed.trim()) {
                                category.set(new.clone());
                            }
                            categories.set(saved.names);
                            arranging.set(false);
                        },
                    )
                }
            }
            ScrollView(style: scroll_style()) {
                View(style: scroll_content_style()) {
                    Show(when: move || busy.get()) {
                        Notice(message: "送信中…")
                    }
                    Show(when: move || !error.get().is_empty()) {
                        ErrorNotice(message: computed(move || error.get()))
                    }
                    Show(when: move || has_storefront) {
                        SectionHeader(title: "今日の販売")
                        Show(when: move || !sold_out_error.get().is_empty()) {
                            ErrorNotice(message: computed(move || sold_out_error.get()))
                        }
                        View(
                            style: css!(
                                display: Display::Flex,
                                flex_direction: FlexDirection::Row,
                                gap: px(8),
                                padding: (px(0), px(16)),
                            ),
                        ) {
                            View(
                                style: computed(move || chip_style(sold_out.get() == Some(false))),
                                on_tap: move |_| toggle_sold_out.run(false),
                            ) {
                                Text(value: "販売中", style: computed(move || chip_text_style(sold_out.get() == Some(false))))
                            }
                            View(
                                style: computed(move || chip_style(sold_out.get() == Some(true))),
                                on_tap: move |_| toggle_sold_out.run(true),
                            ) {
                                Text(value: "売り切れ", style: computed(move || chip_text_style(sold_out.get() == Some(true))))
                            }
                        }
                        Text(
                            value: computed(move || match (sold_out_busy.get(), sold_out.get()) {
                                (true, _) => "切り替えています…".to_owned(),
                                (false, None) => "読み込んでいます…".to_owned(),
                                (false, Some(true)) => "注文画面で選べません。押すとすぐ切り替わります。".to_owned(),
                                (false, Some(false)) => "押すとすぐ切り替わります（保存は要りません）。".to_owned(),
                            }),
                            style: css!(color: hex(SECONDARY_LABEL), font_size: px(13), padding: (px(6), px(16), px(0), px(16))),
                        )
                    }
                    Show(when: move || is_new) {
                        View(
                            style: css!(display: Display::Flex, flex_direction: FlexDirection::Row, padding: (px(16), px(16), px(0), px(16))),
                        ) {
                            View(style: chip_style(false), on_tap: move |_| importing.set(true)) {
                                Text(value: "メニュー表の写真からまとめて追加", style: chip_text_style(false))
                            }
                        }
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
                    SectionHeader(title: "写真")
                    Show(when: move || !photo_error.get().is_empty()) {
                        ErrorNotice(message: computed(move || photo_error.get()))
                    }
                    View(style: choice_row_style().gap(px(12)).padding((px(8), px(16)))) {
                        Show(when: move || !is_new) {
                            AttachButton(
                                on_pick: move |file: field_glass::PickedFile| on_photo.run(file),
                                style: css!(width: px(40), height: px(40), flex_shrink: 0.0),
                            )
                        }
                        Text(
                            value: computed(move || match (is_new, photo_busy.get(), photo_count.get()) {
                                (true, _, _) => "いちど保存すると、写真を付けられます".to_owned(),
                                (false, true, _) => "写真を上げています…".to_owned(),
                                (false, false, 0) => "写真なし。＋で撮るか選ぶと、すぐ付きます".to_owned(),
                                (false, false, _) => "写真あり。＋で選び直すと差し替わります".to_owned(),
                            }),
                            style: css!(color: hex(SECONDARY_LABEL), font_size: px(15), flex_grow: 1.0),
                        )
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
                    View(
                        style: css!(display: Display::Flex, flex_direction: FlexDirection::Row, padding: (px(8), px(16), px(0), px(16))),
                    ) {
                        View(style: chip_style(false), on_tap: move |_| arranging.set(true)) {
                            Text(value: "カテゴリを足す・名前や順番を変える", style: chip_text_style(false))
                        }
                    }
                    Show(when: move || has_categories.get()) {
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
                    Show(when: move || has_others) {
                        SectionHeader(title: "ほかのメニューから種類・選択肢を写す")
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
                                ForEach(
                                    each: move || others.get(),
                                    key: |other: &(String, String, Option<i64>)| other.0.clone(),
                                    children: move |other: ReadSignal<(String, String, Option<i64>)>| {
                                        let other = other.get_untracked();
                                        let label = other.1.clone();
                                        render! {
                                            View(style: chip_style(false), on_tap: move |_| copy_from.run(other.clone())) {
                                                Text(value: label, max_lines: 1u32, style: chip_text_style(false))
                                            }
                                        }
                                    },
                                )
                            }
                        }
                        Show(when: move || !copy_note.get().is_empty()) {
                            Text(
                                value: computed(move || copy_note.get()),
                                style: css!(color: hex(SECONDARY_LABEL), font_size: px(13), padding: (px(6), px(16), px(0), px(16))),
                            )
                        }
                    }
                    SectionHeader(title: "種類（味など、1 つだけ選ぶもの）")
                    Show(when: move || variants.with(Option::is_none) && variants_error.get().is_empty()) {
                        Notice(message: "種類を読み込んでいます…")
                    }
                    Show(when: move || !variants_error.get().is_empty()) {
                        ErrorNotice(message: computed(move || {
                            format!("{}。ほかの項目は保存できます。種類は今のまま残ります。", variants_error.get())
                        }))
                        View(
                            style: css!(display: Display::Flex, flex_direction: FlexDirection::Row, padding: (px(0), px(16))),
                        ) {
                            View(style: chip_style(false), on_tap: move |_| load_variants.call()) {
                                Text(value: "もう一度読み込む", style: chip_text_style(false))
                            }
                        }
                    }
                    Show(when: move || variants.with(Option::is_some)) {
                        VariantsForm(variants: variants)
                    }
                    Show(when: move || presets.with(Option::is_some)) {
                        SectionHeader(title: "選択肢セット（チェックしたものを、このメニューに付ける）")
                        ForEach(
                            each: move || presets.get().unwrap_or_default(),
                            key: |preset: &Value| preset["id"].as_str().unwrap_or_default().to_owned(),
                            children: move |preset: ReadSignal<Value>| {
                                let preset = preset.get_untracked();
                                let id = preset["id"].as_str().unwrap_or_default().to_owned();
                                let name = preset["name"].as_str().unwrap_or_default().to_owned();
                                let summary = preset_contents(&preset);
                                let on = computed(move || choices.with(|groups| uses_preset(groups.as_deref(), &id)));
                                render! {
                                    View(
                                        style: choice_row_style().border_bottom(hairline()).min_height(px(52)),
                                        on_tap: move |_| toggle_preset.run(preset.clone()),
                                    ) {
                                        Text(
                                            value: computed(move || if on.get() { "☑" } else { "☐" }.to_owned()),
                                            style: css!(color: hex(TINT), font_size: px(22), width: px(36), flex_shrink: 0.0),
                                        )
                                        View(style: css!(flex_grow: 1.0, flex_basis: px(0))) {
                                            Text(value: name, style: css!(font_size: px(17)))
                                            Text(value: summary, style: css!(color: hex(SECONDARY_LABEL), font_size: px(13)))
                                        }
                                    }
                                }
                            },
                        )
                        View(
                            style: choice_row_style().height(px(48)),
                            on_tap: move |_| editing_presets.set(true),
                        ) {
                            Text(value: "＋ セットを作る・直す", style: css!(color: hex(TINT), font_size: px(17)))
                        }
                        Text(
                            value: computed(move || {
                                let note = preset_note.get();
                                if note.is_empty() {
                                    "セットの中身を直すと、チェックしているメニューすべてで変わります。".to_owned()
                                } else {
                                    note
                                }
                            }),
                            style: css!(color: hex(SECONDARY_LABEL), font_size: px(13), padding: (px(6), px(16), px(0), px(16))),
                        )
                    }
                    SectionHeader(title: "選択肢（HOT・ICE、サイズなど）")
                    Show(when: move || choices.with(Option::is_none) && choices_error.get().is_empty()) {
                        Notice(message: "選択肢を読み込んでいます…")
                    }
                    Show(when: move || !choices_error.get().is_empty()) {
                        ErrorNotice(message: computed(move || {
                            format!("{}。ほかの項目は保存できます。選択肢は今のまま残ります。", choices_error.get())
                        }))
                        View(
                            style: css!(display: Display::Flex, flex_direction: FlexDirection::Row, padding: (px(0), px(16))),
                        ) {
                            View(style: chip_style(false), on_tap: move |_| load_choices.call()) {
                                Text(value: "もう一度読み込む", style: chip_text_style(false))
                            }
                        }
                    }
                    Show(when: move || choices.with(Option::is_some)) {
                        ChoiceGroupsForm(choices: choices, preset_names: preset_names)
                    }
                    SectionHeader(title: "販売期間（期間限定メニュー）")
                    View(style: group_style()) {
                        View(style: form_row_style().border_bottom(hairline())) {
                            Input(
                                text: sale_start,
                                placeholder: "開始日（例：12/20、空なら今すぐ）",
                                style: field_style(),
                            )
                        }
                        View(style: form_row_style()) {
                            Input(
                                text: sale_end,
                                placeholder: "終了日（この日まで、空ならずっと）",
                                style: field_style(),
                            )
                        }
                    }
                    View(
                        style: css!(
                            display: Display::Flex,
                            flex_direction: FlexDirection::Row,
                            gap: px(8),
                            padding: (px(8), px(16), px(0), px(16)),
                        ),
                    ) {
                        View(
                            style: chip_style(false),
                            on_tap: move |_| sale_start.set(show_day(today_in_japan())),
                        ) {
                            Text(value: "今日から", style: chip_text_style(false))
                        }
                        View(
                            style: chip_style(false),
                            on_tap: move |_| {
                                use chrono::Datelike;
                                let today = today_in_japan();
                                let next_month = today.with_day(1).and_then(|d| d.checked_add_months(chrono::Months::new(1)));
                                if let Some(last) = next_month.and_then(|d| d.pred_opt()) {
                                    sale_end.set(show_day(last));
                                }
                            },
                        ) {
                            Text(value: "今月末まで", style: chip_text_style(false))
                        }
                        View(
                            style: chip_style(false),
                            on_tap: move |_| {
                                sale_start.set(String::new());
                                sale_end.set(String::new());
                            },
                        ) {
                            Text(value: "期間なし", style: chip_text_style(false))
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

/// 種類の入力欄。1 行に名前と値段。値段が空ならメニューの価格と同じ。
#[component]
fn variants_form(variants: RwSignal<Option<Vec<Variant>>>) -> Element {
    render! {
        View(style: group_style()) {
            ForEach(
                each: move || variants.get().unwrap_or_default(),
                key: |variant: &Variant| variant.key,
                children: move |variant: ReadSignal<Variant>| {
                    render! { VariantRow(variants: variants, variant: variant.get_untracked()) }
                },
            )
            View(
                style: choice_row_style().height(px(48)),
                on_tap: move |_| variants.update(|rows| {
                    rows.get_or_insert_with(Vec::new).push(Variant { key: new_key(), ..Variant::default() });
                }),
            ) {
                Text(value: "＋ 種類を足す（例：ブルーベリー）", style: css!(color: hex(TINT), font_size: px(17)))
            }
        }
    }
}

#[component]
fn variant_row(variants: RwSignal<Option<Vec<Variant>>>, variant: Variant) -> Element {
    let key = variant.key;
    let fresh = variant.source.is_null() && variant.name.is_empty();
    let name = signal(variant.name.clone());
    let price = signal(variant.price.clone());
    effect(move || {
        let (name, price) = (name.get(), price.get());
        variants.update(|rows| {
            if let Some(row) = rows.iter_mut().flatten().find(|row| row.key == key) {
                row.name = name;
                row.price = price;
            }
        });
    });
    render! {
        View(style: choice_row_style().border_bottom(hairline())) {
            Input(
                text: name,
                placeholder: "名前（例：キウイ）",
                return_key: ReturnKey::Next,
                auto_focus: fresh,
                style: field_style().flex_grow(1.0).flex_basis(px(0)),
            )
            Input(
                text: price,
                placeholder: "同じ価格",
                keyboard_type: KeyboardType::Number,
                style: field_style().width(px(100)).flex_shrink(0.0),
            )
            View(
                style: choice_remove_style(),
                on_tap: move |_| variants.update(|rows| {
                    if let Some(rows) = rows {
                        rows.retain(|row| row.key != key);
                    }
                }),
            ) {
                Text(value: "外す", style: css!(color: hex(RED), font_size: px(15)))
            }
        }
    }
}

/// 選択肢のまとまり 1 つを書き換える。
fn edit_group(
    choices: RwSignal<Option<Vec<ChoiceGroup>>>,
    key: usize,
    edit: impl FnOnce(&mut ChoiceGroup),
) {
    choices.update(|groups| {
        if let Some(group) = groups.iter_mut().flatten().find(|group| group.key == key) {
            edit(group);
        }
    });
}

/// 選択肢の入力欄。まとまり（温度）ごとに 1 枚のカードで、中に HOT・ICE などを並べる。
/// セットから当てたまとまりは、中身を見せて「外す」だけを置く。`preset_names` は
/// セットの（id, 名前）。
#[component]
pub(crate) fn choice_groups_form(
    choices: RwSignal<Option<Vec<ChoiceGroup>>>,
    preset_names: RwSignal<Vec<(String, String)>>,
) -> Element {
    let has_temperature = computed(move || {
        choices.with(|groups| {
            groups
                .iter()
                .flatten()
                .any(|group| group.name.trim() == TEMPERATURE)
        })
    });
    let add = move |group: ChoiceGroup| {
        choices.update(|groups| groups.get_or_insert_with(Vec::new).push(group));
    };
    render! {
        View(style: css!(display: Display::Flex, flex_direction: FlexDirection::Column, gap: px(12))) {
            ForEach(
                each: move || choices.get().unwrap_or_default(),
                key: |group: &ChoiceGroup| group.key,
                children: move |group: ReadSignal<ChoiceGroup>| {
                    let group = group.get_untracked();
                    match group.preset.clone() {
                        Some(preset) => render! {
                            PresetGroupCard(choices: choices, preset_names: preset_names, preset: preset, group: group)
                        },
                        None => render! { ChoiceGroupCard(choices: choices, group: group) },
                    }
                },
            )
            View(
                style: css!(
                    display: Display::Flex,
                    flex_direction: FlexDirection::Row,
                    gap: px(8),
                    padding: (px(0), px(16)),
                ),
            ) {
                Show(when: move || !has_temperature.get()) {
                    View(
                        style: chip_style(false),
                        on_tap: move |_| add(new_group(TEMPERATURE, true, &["HOT", "ICE"])),
                    ) {
                        Text(value: "＋ HOT / ICE", style: chip_text_style(false))
                    }
                }
                View(
                    style: chip_style(false),
                    on_tap: move |_| add(new_group("", false, &[""])),
                ) {
                    Text(value: "＋ ほかの選択肢", style: chip_text_style(false))
                }
            }
        }
    }
}

/// セットから当てたまとまり。中身はセットの画面で直すので、ここでは見せて外すだけ。
/// 「外す」は、同じセットのまとまりをまとめて外す。
#[component]
fn preset_group_card(
    choices: RwSignal<Option<Vec<ChoiceGroup>>>,
    preset_names: RwSignal<Vec<(String, String)>>,
    preset: String,
    group: ChoiceGroup,
) -> Element {
    let summary = signal(preset_summary(&group));
    let label_id = preset.clone();
    let preset = signal(preset.clone());
    let label = computed(move || {
        preset_names.with(|names| {
            names.iter().find(|(id, _)| *id == label_id).map_or_else(
                || "セットから".to_owned(),
                |(_, name)| format!("セット「{name}」から"),
            )
        })
    });
    render! {
        View(style: group_style()) {
            View(style: choice_row_style().border_bottom(hairline())) {
                Text(
                    value: label,
                    style: css!(color: hex(SECONDARY_LABEL), font_size: px(13), flex_grow: 1.0).flex_basis(px(0)),
                )
                View(
                    style: choice_remove_style(),
                    on_tap: move |_| {
                        let preset = preset.get_untracked();
                        choices.update(|groups| {
                            if let Some(groups) = groups {
                                groups.retain(|group| group.preset.as_deref() != Some(preset.as_str()));
                            }
                        })
                    },
                ) {
                    Text(value: "外す", style: css!(color: hex(RED), font_size: px(15)))
                }
            }
            View(style: form_row_style().padding((px(12), px(16)))) {
                Text(value: computed(move || summary.get()), style: css!(color: hex(LABEL), font_size: px(16)))
            }
        }
    }
}

fn choice_row_style() -> Css {
    form_row_style()
        .flex_direction(FlexDirection::Row)
        .align_items(AlignItems::Center)
}

fn choice_remove_style() -> Css {
    css!(
        display: Display::Flex,
        flex_direction: FlexDirection::Row,
        justify_content: JustifyContent::Center,
        align_items: AlignItems::Center,
        width: px(64),
        height: px(48),
        flex_shrink: 0.0,
    )
}

#[component]
fn choice_group_card(choices: RwSignal<Option<Vec<ChoiceGroup>>>, group: ChoiceGroup) -> Element {
    let key = group.key;
    let name = signal(group.name.clone());
    effect(move || {
        let name = name.get();
        edit_group(choices, key, |group| group.name = name);
    });
    let required = signal(group.required);
    let multiple = signal(group.multiple);
    render! {
        View(style: group_style()) {
            View(style: choice_row_style().border_bottom(hairline())) {
                Input(
                    text: name,
                    placeholder: "まとまりの名前（例：サイズ）",
                    return_key: ReturnKey::Next,
                    style: field_style().flex_grow(1.0).flex_basis(px(0)),
                )
                View(
                    style: choice_remove_style().width(px(40)),
                    on_tap: move |_| choices.update(|groups| {
                        if let Some(groups) = groups {
                            shift(groups, key, -1, |group| group.key);
                        }
                    }),
                ) {
                    Text(value: "↑", style: css!(color: hex(TINT), font_size: px(20)))
                }
                View(
                    style: choice_remove_style().width(px(40)),
                    on_tap: move |_| choices.update(|groups| {
                        if let Some(groups) = groups {
                            shift(groups, key, 1, |group| group.key);
                        }
                    }),
                ) {
                    Text(value: "↓", style: css!(color: hex(TINT), font_size: px(20)))
                }
                View(
                    style: choice_remove_style(),
                    on_tap: move |_| choices.update(|groups| {
                        if let Some(groups) = groups {
                            groups.retain(|group| group.key != key);
                        }
                    }),
                ) {
                    Text(value: "削除", style: css!(color: hex(RED), font_size: px(15)))
                }
            }
            View(
                style: choice_row_style()
                    .gap(px(8))
                    .padding((px(10), px(16), px(10), px(0)))
                    .border_bottom(hairline()),
            ) {
                View(
                    style: computed(move || chip_style(required.get())),
                    on_tap: move |_| {
                        let next = !required.get_untracked();
                        required.set(next);
                        edit_group(choices, key, |group| group.required = next);
                    },
                ) {
                    Text(value: "必ず選ぶ", style: computed(move || chip_text_style(required.get())))
                }
                View(
                    style: computed(move || chip_style(multiple.get())),
                    on_tap: move |_| {
                        let next = !multiple.get_untracked();
                        multiple.set(next);
                        edit_group(choices, key, |group| group.multiple = next);
                    },
                ) {
                    Text(value: "いくつでも選べる", style: computed(move || chip_text_style(multiple.get())))
                }
            }
            ForEach(
                each: move || choices.with(|groups| {
                    groups
                        .iter()
                        .flatten()
                        .find(|group| group.key == key)
                        .map(|group| group.options.clone())
                        .unwrap_or_default()
                }),
                key: |option: &ChoiceOption| option.key,
                children: move |option: ReadSignal<ChoiceOption>| {
                    render! { ChoiceOptionRow(choices: choices, group_key: key, option: option.get_untracked()) }
                },
            )
            View(
                style: choice_row_style().height(px(48)),
                on_tap: move |_| edit_group(choices, key, |group| {
                    group.options.push(ChoiceOption { key: new_key(), ..ChoiceOption::default() });
                }),
            ) {
                Text(value: "＋ 選択肢を足す", style: css!(color: hex(TINT), font_size: px(17)))
            }
        }
    }
}

#[component]
fn choice_option_row(
    choices: RwSignal<Option<Vec<ChoiceGroup>>>,
    group_key: usize,
    option: ChoiceOption,
) -> Element {
    let key = option.key;
    let name = signal(option.name.clone());
    let delta = signal(option.delta.clone());
    effect(move || {
        let (name, delta) = (name.get(), delta.get());
        edit_group(choices, group_key, |group| {
            if let Some(option) = group.options.iter_mut().find(|option| option.key == key) {
                option.name = name;
                option.delta = delta;
            }
        });
    });
    render! {
        View(style: choice_row_style().border_bottom(hairline())) {
            Input(
                text: name,
                placeholder: "名前（例：L）",
                return_key: ReturnKey::Next,
                style: field_style().flex_grow(1.0).flex_basis(px(0)),
            )
            // 数字のキーボードにはマイナスが無い。引く金額（値引き）はここで切り替える。
            View(
                style: choice_remove_style().width(px(40)),
                on_tap: move |_| delta.update(|value| *value = flip_sign(value)),
            ) {
                Text(
                    value: computed(move || if is_minus(&delta.get()) { "−" } else { "＋" }.to_owned()),
                    style: css!(color: hex(TINT), font_size: px(22)),
                )
            }
            Input(
                text: delta,
                placeholder: "0円",
                keyboard_type: KeyboardType::Number,
                style: field_style().width(px(80)).flex_shrink(0.0),
            )
            View(
                style: choice_remove_style().width(px(40)),
                on_tap: move |_| edit_group(choices, group_key, |group| {
                    shift(&mut group.options, key, -1, |option| option.key);
                }),
            ) {
                Text(value: "↑", style: css!(color: hex(TINT), font_size: px(20)))
            }
            View(
                style: choice_remove_style(),
                on_tap: move |_| edit_group(choices, group_key, |group| {
                    group.options.retain(|option| option.key != key);
                }),
            ) {
                Text(value: "外す", style: css!(color: hex(RED), font_size: px(15)))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(name: &str, price: &str) -> Draft {
        Draft {
            name: name.to_owned(),
            price: price.to_owned(),
            published: true,
            ..Draft::default()
        }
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
        assert_eq!(
            draft_of(&Value::Null),
            Draft {
                published: true,
                ..Draft::default()
            }
        );
    }

    #[test]
    fn a_saved_item_replaces_its_row_or_joins_the_list() {
        let mut items = vec![
            json!({ "id": "a", "name": "旧" }),
            json!({ "id": "b", "name": "B" }),
        ];
        upsert(&mut items, json!({ "id": "a", "name": "新" }));
        upsert(&mut items, json!({ "id": "c", "name": "C" }));
        let names: Vec<&str> = items
            .iter()
            .filter_map(|item| item["name"].as_str())
            .collect();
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

    /// Field に入っている形（GET /v1/menu/items/{id}/selections）。
    fn saved_latte() -> Value {
        json!([
            {
                "id": "opg_custom", "name": "カスタマイズ", "selectionType": "multiple",
                "minSelect": 0, "maxSelect": 2, "status": "ACTIVE",
                "options": [
                    { "id": "opo_shot", "name": "ショット追加", "priceDelta": 50, "currency": "JPY", "status": "ACTIVE" },
                    { "id": "opo_soy", "name": "豆乳", "priceDelta": 50, "currency": "JPY", "status": "ACTIVE" },
                    { "id": "opo_less", "name": "少なめ", "priceDelta": -30, "currency": null, "status": "ACTIVE" },
                ],
            },
        ])
    }

    #[test]
    fn hot_ice_becomes_a_required_single_choice() {
        let body = choices_body(&[new_group(TEMPERATURE, true, &["HOT", "ICE"])]).unwrap();
        assert_eq!(
            body,
            json!([{
                "id": null, "status": null, "name": "温度", "selectionType": "single",
                "required": true, "minSelect": 1, "maxSelect": null,
                "options": [
                    { "id": null, "currency": null, "status": null, "name": "HOT", "priceDelta": 0 },
                    { "id": null, "currency": null, "status": null, "name": "ICE", "priceDelta": 0 },
                ],
            }])
        );
    }

    #[test]
    fn saved_choices_keep_their_ids_and_limits() {
        let mut groups = choice_groups(&saved_latte()).unwrap();
        groups.push(new_group(TEMPERATURE, true, &["HOT", "ICE"]));
        let body = choices_body(&groups).unwrap();
        assert_eq!(body[0]["id"], "opg_custom");
        assert_eq!(body[0]["maxSelect"], 2);
        assert_eq!(body[0]["options"][0]["id"], "opo_shot");
        assert_eq!(body[0]["options"][2]["priceDelta"], -30);
        assert_eq!(body[1]["name"], "温度");
        // 1 つだけに変えたら、前の上限は送らない。
        groups[0].multiple = false;
        assert_eq!(choices_body(&groups).unwrap()[0]["maxSelect"], Value::Null);
    }

    /// Field に入っている形（GET /v1/menu/items/{id}/variants）。
    fn saved_smoothie() -> Value {
        json!([
            { "id": "var_blue", "code": "VAR-blue", "name": "ブルーベリー", "status": "ACTIVE", "unitAmount": 650, "currency": "JPY" },
            { "id": "var_kiwi", "code": "VAR-kiwi", "name": "キウイ", "status": "ACTIVE", "unitAmount": 700, "currency": "JPY" },
            { "id": "var_old", "code": "VAR-old", "name": "バナナ", "status": "ARCHIVED", "unitAmount": 650, "currency": "JPY" },
        ])
    }

    #[test]
    fn saved_variants_fill_the_form_without_stopped_ones() {
        let rows = variants_of(&saved_smoothie(), Some(650)).unwrap();
        let shown: Vec<(&str, &str)> = rows
            .iter()
            .map(|row| (row.name.as_str(), row.price.as_str()))
            .collect();
        // メニューと同じ値段は空にして、メニューの価格に付いていくようにする。
        assert_eq!(shown, [("ブルーベリー", ""), ("キウイ", "700")]);
        assert!(variants_of(&json!({ "error": "x" }), None).is_err());
    }

    #[test]
    fn a_new_flavour_is_added_and_a_removed_one_is_stopped() {
        let saved = variants_of(&saved_smoothie(), Some(650)).unwrap();
        let mut rows = saved.clone();
        rows.remove(0);
        rows.push(Variant {
            key: new_key(),
            name: " マンゴー ".to_owned(),
            price: "７２０円".to_owned(),
            ..Variant::default()
        });
        let body = variants_body(&rows, &saved).unwrap();
        assert_eq!(
            body,
            json!([
                { "id": "var_kiwi", "code": "VAR-kiwi", "name": "キウイ", "price": 700, "status": "ACTIVE" },
                { "id": null, "code": null, "name": "マンゴー", "price": 720, "status": "ACTIVE" },
                { "id": "var_blue", "code": "VAR-blue", "name": "ブルーベリー", "price": 650, "status": "ARCHIVED" },
            ])
        );
    }

    #[test]
    fn a_new_menu_price_carries_the_same_price_flavours_along() {
        let saved = variants_of(&saved_smoothie(), Some(650)).unwrap();
        // 何も変えなければ送らない。
        assert!(!variants_need_saving(&saved, &saved, Some(650), Some(650)));
        // メニューを 680 円にしたら、空欄のブルーベリーも 680 円になるよう送る。
        assert!(variants_need_saving(&saved, &saved, Some(650), Some(680)));
        let body = variants_body(&saved, &saved).unwrap();
        assert_eq!(body[0]["price"], Value::Null);
        assert_eq!(body[1]["price"], 700);
        // 全部の種類に価格が入っていれば、メニューの価格を変えても送らない。
        let priced: Vec<Variant> = saved
            .into_iter()
            .filter(|row| !row.price.is_empty())
            .collect();
        assert!(!variants_need_saving(
            &priced,
            &priced,
            Some(650),
            Some(680)
        ));
    }

    fn day(y: i32, m: u32, d: u32) -> chrono::NaiveDate {
        chrono::NaiveDate::from_ymd_opt(y, m, d).unwrap()
    }

    #[test]
    fn sale_days_read_what_staff_type() {
        assert_eq!(
            parse_day("12/20", 2026),
            Ok(Some((day(2026, 12, 20), false)))
        );
        assert_eq!(
            parse_day("１２月２０日", 2026),
            Ok(Some((day(2026, 12, 20), false)))
        );
        assert_eq!(
            parse_day("2027-01-05", 2026),
            Ok(Some((day(2027, 1, 5), true)))
        );
        assert_eq!(
            parse_day("2026年12月1日", 2027),
            Ok(Some((day(2026, 12, 1), true)))
        );
        assert_eq!(
            parse_day("２０２６－１２－１", 2027),
            Ok(Some((day(2026, 12, 1), true)))
        );
        assert_eq!(parse_day(" ", 2026), Ok(None));
        assert!(parse_day("2/30", 2026).is_err());
        assert!(parse_day("来週", 2026).is_err());
    }

    #[test]
    fn a_sale_period_becomes_japan_midnights() {
        let today = day(2026, 12, 13);
        let (start, end) = sale_period_body("12/20", "1/10", today).unwrap();
        assert_eq!(start, "2026-12-20T00:00:00+09:00");
        // 終了日はその日まで売るので、翌日 0:00。年を省いて開始より前なら翌年。
        assert_eq!(end, "2027-01-11T00:00:00+09:00");
        // 開始が来年の冬なら、年を省いた終了日はその次の年。
        let (_, end) = sale_period_body("2027/12/20", "1/10", today).unwrap();
        assert_eq!(end, "2028-01-11T00:00:00+09:00");
        assert_eq!(
            sale_period_body("", "", today).unwrap(),
            (Value::Null, Value::Null)
        );
        // 年を書いた終了日が前なら、どの書き方でも断る。
        assert!(sale_period_body("2026/12/20", "2026/12/1", today).is_err());
        assert!(sale_period_body("2026/12/20", "2026年12月1日", today).is_err());
        assert!(sale_period_body("2026/12/20", "2026.12.1", today).is_err());
        // 開始の年に無い 2/29 も、年を省けば翌年（うるう年）として読む。
        let (_, end) = sale_period_body("2027/12/20", "2/29", today).unwrap();
        assert_eq!(end, "2028-03-01T00:00:00+09:00");
        assert!(sale_period_body("2026/12/20", "2/30", today).is_err());
        // 年を書けば、2 年先までの期間も入れられる。
        let (_, end) = sale_period_body("2026/12/20", "2028/1/10", today).unwrap();
        assert_eq!(end, "2028-01-11T00:00:00+09:00");
    }

    #[test]
    fn a_saved_sale_period_shows_as_japan_days() {
        assert_eq!(sale_start_day(&json!("2026-12-19T15:00:00Z")), "2026/12/20");
        assert_eq!(
            sale_end_day(&json!("2027-01-11T00:00:00+09:00")),
            "2027/1/10"
        );
        assert_eq!(sale_start_day(&Value::Null), "");
    }

    #[test]
    fn only_photos_the_api_takes_are_sent() {
        assert_eq!(photo_problem("image/jpeg", 2_000_000), None);
        assert!(photo_problem("image/heic", 2_000_000).is_some());
        assert!(photo_problem("application/pdf", 10).is_some());
        assert!(photo_problem("image/png", 0).is_some());
        assert!(photo_problem("image/png", 11 * 1024 * 1024).is_some());
    }

    #[test]
    fn rows_shift_but_not_past_the_ends() {
        let mut keys = vec![1, 2, 3];
        shift(&mut keys, 3, -1, |k| *k);
        assert_eq!(keys, [1, 3, 2]);
        shift(&mut keys, 1, -1, |k| *k);
        assert_eq!(keys, [1, 3, 2]);
        shift(&mut keys, 2, 1, |k| *k);
        assert_eq!(keys, [1, 3, 2]);
    }

    #[test]
    fn a_preset_is_saved_as_the_preset_and_the_menus_own_choices_stay() {
        let preset = json!({
            "id": "opp_coffee",
            "name": "コーヒー",
            "optionGroups": [{"id": "oppg_size", "name": "サイズ", "selectionType": "single",
                "minSelect": 1, "maxSelect": 1,
                "options": [{"id": "oppo_t", "name": "トール", "priceDelta": 50}]}],
        });
        let mut groups = vec![new_group("ミルク", false, &["牛乳"])];
        groups.extend(preset_groups(&preset).unwrap());
        assert_eq!(preset_summary(&groups[1]), "サイズ：トール +50円");
        let body = choices_body(&groups).unwrap();
        assert!(body[0]["presetId"].is_null());
        assert_eq!(body[1]["presetId"], "opp_coffee");
        assert!(body[1]["id"].is_null());
        assert_eq!(body[1]["options"], json!([]));
    }

    /// The menu editor lists every preset with a check: on when one of its
    /// groups is on this menu, showing what is in it.
    #[test]
    fn a_preset_is_checked_when_its_groups_are_on_the_menu() {
        let preset = json!({
            "id": "opp_pasta",
            "name": "パスタセット",
            "optionGroups": [
                {"id": "oppg_side", "name": "付け合わせ", "selectionType": "multiple",
                    "options": [{"id": "oppo_b", "name": "パン", "priceDelta": 0},
                                {"id": "oppo_s", "name": "サラダ", "priceDelta": 0}]},
                {"id": "oppg_drink", "name": "ドリンク", "selectionType": "single",
                    "options": [{"id": "oppo_n", "name": "なし", "priceDelta": -100}]},
            ],
        });
        assert_eq!(
            preset_contents(&preset),
            "付け合わせ：パン／サラダ｜ドリンク：なし -100円"
        );
        let mut groups = vec![new_group("ミルク", false, &["牛乳"])];
        assert!(!uses_preset(Some(&groups), "opp_pasta"));
        groups.extend(preset_groups(&preset).unwrap());
        assert!(uses_preset(Some(&groups), "opp_pasta"));
        assert!(!uses_preset(None, "opp_pasta"));
    }

    #[test]
    fn a_saved_preset_group_is_read_as_the_preset() {
        let saved = json!([{"id": "opg_1", "name": "サイズ", "selectionType": "single",
            "minSelect": 1, "maxSelect": 1, "presetId": "opp_coffee",
            "options": [{"id": "opo_1", "name": "トール", "priceDelta": 50}]}]);
        let groups = choice_groups(&saved).unwrap();
        assert_eq!(groups[0].preset.as_deref(), Some("opp_coffee"));
        let body = choices_body(&groups).unwrap();
        assert_eq!(body[0]["id"], "opg_1");
        assert_eq!(body[0]["presetId"], "opp_coffee");
    }

    #[test]
    fn copied_choices_become_new_rows_that_keep_their_rules() {
        let groups = copied_choices(&saved_latte()).unwrap();
        let body = choices_body(&groups).unwrap();
        // 写し元の id は持ってこない（同じ行を 2 つの商品で取り合わない）。
        assert_eq!(body[0]["id"], Value::Null);
        assert_eq!(body[0]["options"][0]["id"], Value::Null);
        assert_eq!(body[0]["status"], Value::Null);
        // 「2 つまで」は残す。
        assert_eq!(body[0]["maxSelect"], 2);
        assert_eq!(body[0]["options"][2]["priceDelta"], -30);
    }

    #[test]
    fn copied_variants_are_new_and_follow_this_menus_price() {
        let rows = copied_variants(&saved_smoothie(), Some(650)).unwrap();
        let body = variants_body(&rows, &[]).unwrap();
        assert_eq!(
            body[0],
            json!({ "id": null, "code": null, "name": "ブルーベリー", "price": null, "status": "ACTIVE" })
        );
        assert_eq!(body[1]["price"], 700);
        assert_eq!(body.as_array().unwrap().len(), 2);
    }

    #[test]
    fn copying_twice_does_not_double_up() {
        let mut rows = copied_variants(&saved_smoothie(), Some(650)).unwrap();
        merge_by_name(
            &mut rows,
            copied_variants(&saved_smoothie(), Some(650)).unwrap(),
            |row| row.name.clone(),
        );
        assert_eq!(rows.len(), 2);
    }

    #[test]
    fn incomplete_variants_are_refused() {
        let blank = Variant {
            key: new_key(),
            price: "500".to_owned(),
            ..Variant::default()
        };
        assert!(variants_body(&[blank], &[]).is_err());
        let priced = Variant {
            key: new_key(),
            name: "キウイ".to_owned(),
            price: "高め".to_owned(),
            ..Variant::default()
        };
        assert!(variants_body(&[priced], &[]).is_err());
        let same = Variant {
            key: new_key(),
            name: "キウイ".to_owned(),
            ..Variant::default()
        };
        assert_eq!(
            variants_body(&[same], &[]).unwrap()[0]["price"],
            Value::Null
        );
    }

    #[test]
    fn incomplete_choices_are_refused() {
        assert!(choices_body(&[new_group("", false, &["L"])]).is_err());
        assert!(choices_body(&[new_group("サイズ", false, &[])]).is_err());
        assert!(choices_body(&[new_group("サイズ", false, &[" "])]).is_err());
        let mut group = new_group("サイズ", false, &["L"]);
        group.options[0].delta = "百円".to_owned();
        assert!(choices_body(&[group]).is_err());
        assert!(choice_groups(&json!({ "error": "x" })).is_err());
        assert_eq!(parse_delta(" "), Some(0));
        assert_eq!(parse_delta("＋100"), Some(100));
        assert_eq!(parse_delta("-50"), Some(-50));
        assert_eq!(flip_sign("100"), "-100");
        assert_eq!(flip_sign("＋100"), "-100");
        assert_eq!(flip_sign("-100"), "100");
        assert_eq!(flip_sign("−100"), "100");
        assert_eq!(flip_sign(""), "-");
        assert_eq!(parse_delta("-"), Some(0));
        assert_eq!(parse_delta(&flip_sign("150")), Some(-150));
        assert!(is_minus("−50") && !is_minus("50"));
    }
}
