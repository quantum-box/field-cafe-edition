//! 注文入力の「おすすめ」。
//!
//! Tachyon の Decision API（`POST /v1/ai/field/decisions`、Field の前払い残高で
//! 払う）に、いま入力中の注文と時刻、選べる商品を渡し、「このお客さまが次に
//! 頼みそうな商品はどれか」を 1 問の `choice` で聞く。答えの確率が高い順に
//! 3 品まで返す。
//!
//! - 商品の候補は画面が読み込んだメニューから送る。メニューを読み直さないので
//!   Field への呼び出しは増えない。おすすめは注文そのものに使わないので、
//!   候補を画面から受け取ってよい。
//! - 呼び出しはスタッフ本人のトークンで行い、権限と残高も本人の店のものになる。
//! - AI が使えない（残高・権限・障害）ときは空の一覧を返す。おすすめが無くても
//!   注文入力は止めない。

use std::{collections::BTreeMap, time::Duration};

use axum::{extract::State, http::HeaderMap, Json};
use chrono::{DateTime, Datelike, FixedOffset, Timelike};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::gateway::{resolve_credentials, ApiError, AppState};

pub const DECISIONS_PATH: &str = "/v1/ai/field/decisions";
const MODEL: &str = "typesafe/jev-latest";
/// 返すおすすめの数。
pub const MAX_RECOMMENDATIONS: usize = 3;
/// これより低い確率の商品はおすすめしない（当てずっぽうを出さない）。
pub const MIN_PROBABILITY: f64 = 0.05;
/// 送る候補の上限。多すぎると AI の読む量（＝料金）が増える。
pub const MAX_CANDIDATES: usize = 60;
const MAX_CART_LINES: usize = 30;
const MAX_TEXT_CHARS: usize = 80;
const TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationRequest {
    #[serde(default)]
    pub cart: Vec<CartLine>,
    pub candidates: Vec<Candidate>,
    /// 大人・子どもなどの人数（入力していれば）。
    #[serde(default)]
    pub guest_count: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CartLine {
    pub name: String,
    #[serde(default)]
    pub category: Option<String>,
    pub quantity: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    /// 円。
    pub price: i64,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationResponse {
    pub items: Vec<Recommendation>,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Recommendation {
    pub id: String,
    /// 0〜1。画面には出さず、並び順だけに使う。
    pub probability: f64,
}

fn clip(text: &str) -> String {
    text.trim().chars().take(MAX_TEXT_CHARS).collect()
}

/// AI に見せる選択肢の名前。同じ名前の商品があれば番号を付けて分ける。
/// 戻り値は（選択肢の名前 → 商品 ID）と Decision API の本文。
pub fn decisions_request(
    request: &RecommendationRequest,
    now: DateTime<FixedOffset>,
) -> Option<(BTreeMap<String, String>, Value)> {
    let mut options = BTreeMap::new();
    let mut criteria = BTreeMap::new();
    for candidate in request.candidates.iter().take(MAX_CANDIDATES) {
        let base = clip(&candidate.name);
        if base.is_empty() {
            continue;
        }
        let mut label = base.clone();
        let mut n = 2;
        while options.contains_key(&label) {
            label = format!("{base}（{n}）");
            n += 1;
        }
        let mut description = format!("{}円", candidate.price);
        if let Some(category) = candidate
            .category
            .as_deref()
            .map(clip)
            .filter(|c| !c.is_empty())
        {
            description = format!("{category}・{description}");
        }
        if let Some(text) = candidate
            .description
            .as_deref()
            .map(clip)
            .filter(|d| !d.is_empty())
        {
            description = format!("{description}・{text}");
        }
        criteria.insert(label.clone(), Some(description));
        options.insert(label, candidate.id.clone());
    }
    if options.is_empty() {
        return None;
    }

    let cart: Vec<Value> = request
        .cart
        .iter()
        .take(MAX_CART_LINES)
        .map(|line| {
            json!({
                "name": clip(&line.name),
                "category": line.category.as_deref().map(clip),
                "quantity": line.quantity,
            })
        })
        .collect();
    let weekdays = ["月", "火", "水", "木", "金", "土", "日"];
    let state = json!({
        "now": {
            "time": format!("{:02}:{:02}", now.hour(), now.minute()),
            "weekday": weekdays[now.weekday().num_days_from_monday() as usize],
            "month": now.month(),
        },
        "guestCount": request.guest_count,
        "cart": cart,
    });
    let instructions = if cart.is_empty() {
        "A café staff member is starting an order. Given the time of day, weekday and month in `now` and the number of guests in `guestCount`, which menu item is this guest most likely to order?"
    } else {
        "A café staff member is taking the order in `cart`. Given what is already in `cart`, the time of day, weekday and month in `now` and the number of guests in `guestCount`, which menu item is this guest most likely to add next? Prefer items that go well with the cart (a drink with food, a sweet with a drink) over items like the ones already in it."
    };
    let body = json!({
        "model": MODEL,
        "state": state,
        "questions": {
            "next": {
                "type": "choice",
                "instructions": instructions,
                "criteria": criteria,
            },
        },
    });
    Some((options, body))
}

/// 答えの確率の高い順に、カートにある商品を除いて [`MAX_RECOMMENDATIONS`] 件まで。
pub fn read_answer(
    answer: &Value,
    options: &BTreeMap<String, String>,
    exclude: &[String],
) -> Vec<Recommendation> {
    let Some(probabilities) = answer["answers"]["next"]["probabilities"].as_object() else {
        return Vec::new();
    };
    let mut ranked: Vec<Recommendation> = probabilities
        .iter()
        .filter_map(|(label, probability)| {
            let id = options.get(label)?;
            let probability = probability.as_f64()?;
            (probability >= MIN_PROBABILITY && !exclude.contains(id)).then(|| Recommendation {
                id: id.clone(),
                probability,
            })
        })
        .collect();
    ranked.sort_by(|a, b| b.probability.total_cmp(&a.probability));
    ranked.truncate(MAX_RECOMMENDATIONS);
    ranked
}

fn client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(TIMEOUT)
            .build()
            .unwrap_or_default()
    })
}

/// `POST /v1/menu/recommendations`
pub async fn recommend(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<RecommendationRequest>,
) -> Result<Json<RecommendationResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let empty = || Ok(Json(RecommendationResponse { items: Vec::new() }));
    let Some((options, body)) = decisions_request(&request, crate::clock::now()) else {
        return empty();
    };
    let field = credentials.as_field();
    let mut call = client()
        .post(format!(
            "{}{DECISIONS_PATH}",
            state.config.auth_api_base_url.trim_end_matches('/')
        ))
        .header(reqwest::header::AUTHORIZATION, field.authorization)
        .header("x-operator-id", field.operator_id)
        .json(&body);
    if let Some(platform_id) = field.platform_id {
        call = call.header("x-platform-id", platform_id);
    }
    let response = match call.send().await {
        Ok(response) => response,
        Err(error) => {
            tracing::warn!(%error, "recommendations: decision API unreachable");
            return empty();
        }
    };
    let status = response.status();
    if !status.is_success() {
        tracing::warn!(
            status = status.as_u16(),
            "recommendations: decision API refused"
        );
        return empty();
    }
    let answer: Value = match response.json().await {
        Ok(answer) => answer,
        Err(error) => {
            tracing::warn!(%error, "recommendations: unreadable decision API answer");
            return empty();
        }
    };
    // 同じ名前の商品がカートにあれば、それも除く。
    let exclude: Vec<String> = request
        .candidates
        .iter()
        .filter(|candidate| request.cart.iter().any(|line| line.name == candidate.name))
        .map(|candidate| candidate.id.clone())
        .collect();
    Ok(Json(RecommendationResponse {
        items: read_answer(&answer, &options, &exclude),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn candidate(id: &str, name: &str) -> Candidate {
        Candidate {
            id: id.into(),
            name: name.into(),
            category: Some("ドリンク".into()),
            description: None,
            price: 600,
        }
    }

    fn afternoon() -> DateTime<FixedOffset> {
        crate::clock::jst()
            .with_ymd_and_hms(2026, 12, 13, 15, 4, 0)
            .unwrap()
    }

    #[test]
    fn asks_one_choice_over_the_candidates_with_the_cart_and_time() {
        let request = RecommendationRequest {
            cart: vec![CartLine {
                name: "チーズケーキ".into(),
                category: Some("スイーツ".into()),
                quantity: 1,
            }],
            candidates: vec![candidate("pd_1", "抹茶ラテ"), candidate("pd_2", "抹茶ラテ")],
            guest_count: Some(2),
        };
        let (options, body) = decisions_request(&request, afternoon()).unwrap();
        assert_eq!(options["抹茶ラテ"], "pd_1");
        assert_eq!(options["抹茶ラテ（2）"], "pd_2");
        assert_eq!(body["model"], MODEL);
        assert_eq!(body["state"]["now"]["time"], "15:04");
        assert_eq!(body["state"]["now"]["weekday"], "日");
        assert_eq!(body["state"]["cart"][0]["name"], "チーズケーキ");
        let question = &body["questions"]["next"];
        assert_eq!(question["type"], "choice");
        assert_eq!(question["criteria"]["抹茶ラテ"], "ドリンク・600円");
    }

    #[test]
    fn no_candidates_means_no_call() {
        let request = RecommendationRequest {
            cart: vec![],
            candidates: vec![candidate("pd_1", "  ")],
            guest_count: None,
        };
        assert!(decisions_request(&request, afternoon()).is_none());
    }

    #[test]
    fn reads_the_top_three_likely_items_and_skips_the_cart_and_long_shots() {
        let options: BTreeMap<String, String> = [
            ("抹茶ラテ", "pd_1"),
            ("カフェラテ", "pd_2"),
            ("紅茶", "pd_3"),
            ("スコーン", "pd_4"),
            ("水", "pd_5"),
        ]
        .into_iter()
        .map(|(label, id)| (label.to_owned(), id.to_owned()))
        .collect();
        let answer = json!({"answers": {"next": {"type": "choice", "choice": "抹茶ラテ",
            "probabilities": {"抹茶ラテ": 0.4, "カフェラテ": 0.3, "紅茶": 0.15, "スコーン": 0.12, "水": 0.03},
            "confidence": 0.5}}});
        let items = read_answer(&answer, &options, &["pd_2".to_owned()]);
        let ids: Vec<&str> = items.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, ["pd_1", "pd_3", "pd_4"]);
    }

    #[test]
    fn an_unexpected_answer_recommends_nothing() {
        assert!(read_answer(&json!({}), &BTreeMap::new(), &[]).is_empty());
    }
}
