//! 注文ボードの段階。店ごとの段階の名前と並びは Field にあり、ここはスタッフの
//! Bearer で読み書きを中継する。
//!
//! Field がまだ段階を扱えない間（古い Field）は、これまでの決まりの段階を返し、
//! 注文の段階は状態から決める。
use axum::{
    extract::{Path, State},
    http::{HeaderMap, Method},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

use crate::{
    field::{FieldCredentials, FieldError, Order},
    gateway::{resolve_credentials, ApiError, AppState},
    orders::{into_order_response, OrderResponse},
};

const SETTINGS_PATH: &str = "/v1/storekit/order-board";
const POSITIONS_PATH: &str = "/v1/storekit/order-board/positions";

/// 一度に段階を読む注文の数。Field の上限（200 件）と URL の長さに収める。
const POSITIONS_PER_READ: usize = 100;

/// Field が段階を扱えないときの段階。これまでの注文ボードと同じ並び。
fn default_settings() -> Value {
    json!({
        "stages": [
            { "id": "placed", "label": "受付済み", "status": "placed" },
            { "id": "confirmed", "label": "確認済み", "status": "confirmed" },
            { "id": "preparing", "label": "準備中", "status": "preparing" },
            { "id": "ready", "label": "できあがり", "status": "ready" },
            { "id": "picked_up", "label": "お渡し済み", "status": "picked_up" },
        ],
        "groups": [],
        "summaryItems": ["orders", "guests", "sales", "methods"],
        "revision": 0,
    })
}

pub async fn get_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    match state
        .field
        .request::<Value>(Method::GET, SETTINGS_PATH, credentials.as_field(), None)
        .await
    {
        Ok(settings) => Ok(Json(settings)),
        Err(FieldError::NotFound(_)) => Ok(Json(default_settings())),
        Err(error) => Err(error.into()),
    }
}

pub async fn put_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    Ok(Json(
        state
            .field
            .request(
                Method::PUT,
                SETTINGS_PATH,
                credentials.as_field(),
                Some(body),
            )
            .await?,
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdvanceRequest {
    pub from_stage_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FieldAdvance {
    order: Order,
    stage_id: String,
}

/// Field の注文 ID の形（`co_` で始まる英数字）。パスや問い合わせに入れても崩れない。
pub(crate) fn is_order_id(id: &str) -> bool {
    id.starts_with("co_")
        && id.len() <= 64
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

pub async fn advance(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(order_id): Path<String>,
    Json(input): Json<AdvanceRequest>,
) -> Result<Json<OrderResponse>, ApiError> {
    move_stage(state, headers, order_id, input, "board-advance").await
}

/// 注文を前の段階へ戻す。押し間違いを直す。
pub async fn back(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(order_id): Path<String>,
    Json(input): Json<AdvanceRequest>,
) -> Result<Json<OrderResponse>, ApiError> {
    move_stage(state, headers, order_id, input, "board-back").await
}

async fn move_stage(
    state: AppState,
    headers: HeaderMap,
    order_id: String,
    input: AdvanceRequest,
    action: &str,
) -> Result<Json<OrderResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    if !is_order_id(&order_id) {
        return Err(ApiError::bad_request("注文を確認できません。"));
    }
    let path = format!("/v1/storekit/orders/{order_id}/{action}");
    let result: FieldAdvance = state
        .field
        .request(
            Method::POST,
            &path,
            credentials.as_field(),
            Some(json!({ "fromStageId": input.from_stage_id })),
        )
        .await?;
    let mut order = into_order_response(result.order);
    // 段階の応答には「出した」が含まれない。次のポーリングまで印が消えないようにする。
    attach_positions(
        &state,
        credentials.as_field(),
        std::slice::from_mut(&mut order),
    )
    .await;
    order.board_stage_id = Some(result.stage_id);
    Ok(Json(order))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServeRequest {
    pub item_id: String,
    #[serde(default)]
    pub part_id: Option<String>,
    pub served: bool,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ServingPart {
    pub id: String,
    pub name: String,
    pub served: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServeResponse {
    pub served_item_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub serving_parts: Option<BTreeMap<String, Vec<ServingPart>>>,
}

/// Field の品目 ID の形（`oi_` で始まる英数字）。
fn is_item_id(id: &str) -> bool {
    id.starts_with("oi_")
        && id.len() <= 64
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

/// 注文の品目 1 つを「出した」にする、または取り消す。
pub async fn serve(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(order_id): Path<String>,
    Json(input): Json<ServeRequest>,
) -> Result<Json<ServeResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    if !is_order_id(&order_id) || !is_item_id(&input.item_id) {
        return Err(ApiError::bad_request("注文を確認できません。"));
    }
    let mut body = json!({ "itemId": input.item_id, "served": input.served });
    if let Some(part) = input.part_id {
        if part.trim().is_empty() || part.chars().count() > 64 {
            return Err(ApiError::bad_request("提供する品を確認できません。"));
        }
        body["partId"] = Value::String(part);
    }
    let path = format!("/v1/storekit/orders/{order_id}/board-served");
    Ok(Json(
        state
            .field
            .request(Method::POST, &path, credentials.as_field(), Some(body))
            .await?,
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FieldPositions {
    positions: BTreeMap<String, String>,
    /// 古い Field は返さない。
    #[serde(default)]
    served: BTreeMap<String, Vec<String>>,
    /// 明細 ID ごとの本体と付け合わせ。旧版の Field は品目の印だけ。
    #[serde(default)]
    serving_parts: Option<BTreeMap<String, Vec<ServingPart>>>,
    /// 古い Field は返さない。
    #[serde(default)]
    guests: BTreeMap<String, u32>,
}

/// 注文ごとに、Field に記録した段階を付ける。読めなくても注文ボードは止めない
/// （段階は状態から決まる）。全部読めたら true。
pub(crate) async fn attach_positions(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    orders: &mut [OrderResponse],
) -> bool {
    // お渡し済みの注文にも、出した品目と客数を付ける（今日の一覧に残るため）。
    let mut batches = orders.chunks_mut(POSITIONS_PER_READ);
    while let Some(orders) = batches.next() {
        let ids: Vec<&str> = orders
            .iter()
            .map(|order| order.order_id.as_str())
            .filter(|id| is_order_id(id))
            .collect();
        if ids.is_empty() {
            continue;
        }
        let path = format!("{POSITIONS_PATH}?orderIds={}", ids.join(","));
        let mut found = match state
            .field
            .request::<FieldPositions>(Method::GET, &path, credentials, None)
            .await
        {
            Ok(found) => found,
            // まだ注文ボードを持たない旧版は従来どおり状態だけで進める。
            Err(FieldError::NotFound(_)) => return false,
            Err(_) => {
                for order in orders.iter_mut().chain(batches.flatten()) {
                    order.serving_unavailable = true;
                }
                return false;
            }
        };
        for order in orders.iter_mut() {
            order.board_stage_id = found.positions.get(&order.order_id).cloned();
            order.served_item_ids = found
                .served
                .get(&order.order_id)
                .cloned()
                .unwrap_or_default();
            order.serving_parts = found.serving_parts.as_mut().map(|parts| {
                order
                    .items
                    .iter()
                    .filter_map(|item| parts.remove_entry(&item.item_id))
                    .collect()
            });
            order.guest_count = found.guests.get(&order.order_id).copied();
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_field_order_ids_go_into_the_path() {
        assert!(is_order_id("co_01JXYZ"));
        assert!(!is_order_id("co_1/../x"));
        assert!(!is_order_id("co_1,co_2"));
        assert!(!is_order_id("ord_1"));
        assert!(is_item_id("oi_01JXYZ"));
        assert!(!is_item_id("oi_1/../x"));
        assert!(!is_item_id("co_1"));
    }

    #[test]
    fn positions_from_an_old_field_have_no_served_items() {
        let old: FieldPositions =
            serde_json::from_value(json!({ "positions": { "co_1": "cooking" } })).unwrap();
        assert!(old.served.is_empty());
        assert!(old.serving_parts.is_none());
        assert!(old.guests.is_empty());
        let new: FieldPositions = serde_json::from_value(json!({
            "positions": {}, "served": { "co_1": ["oi_1"] }, "guests": { "co_1": 3 }
        }))
        .unwrap();
        assert_eq!(new.served["co_1"], ["oi_1"]);
        assert_eq!(new.guests["co_1"], 3);
    }

    #[test]
    fn default_settings_match_the_old_board() {
        let settings = default_settings();
        let ids: Vec<&str> = settings["stages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|stage| stage["id"].as_str().unwrap())
            .collect();
        assert_eq!(
            ids,
            ["placed", "confirmed", "preparing", "ready", "picked_up"]
        );
    }
}
