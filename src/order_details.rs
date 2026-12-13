//! 受けたあとの注文に足す情報。注文を確定したあとでも（お渡しのあとでも）、
//! スタッフがテーブル番号・来店区分・客層を入れ直せる。
//!
//! テーブル番号と客層は Field の注文に、来店区分はこの店の記録（`order_visits`）にある。
use axum::{
    extract::{Path, State},
    http::{HeaderMap, Method},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{
    db::Db,
    gateway::{resolve_credentials, ApiError, AppState},
    order_board::is_order_id,
    orders::{field_guest_counts, validate_guest_counts, GuestCount, VisitType, MAX_NOTE_CHARS},
};

/// 席の番号の長さの上限（文字数）。Field の列の幅と同じ。
const MAX_TABLE_CHARS: usize = 32;

/// 注文に足した情報。保存するときは、この内容に置き換える。
#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OrderDetails {
    #[serde(default)]
    pub table_number: Option<String>,
    #[serde(default)]
    pub visit_type: Option<VisitType>,
    #[serde(default)]
    pub guest_counts: Vec<GuestCount>,
    /// 注文全体のメモ。送ると、すべての品目の備考をこれに置き換える（空なら消す）。
    /// 省略すると今の備考のまま。読むときは入らない（備考は注文の品目にある）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Field が持つ分。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FieldDetails {
    #[serde(default)]
    table_number: Option<String>,
    #[serde(default)]
    guest_counts: Vec<GuestCount>,
}

fn path(order_id: &str) -> Result<String, ApiError> {
    if !is_order_id(order_id) {
        return Err(ApiError::bad_request("注文を確認できません。"));
    }
    Ok(format!("/v1/storekit/orders/{order_id}/board-details"))
}

pub async fn get(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(order_id): Path<String>,
) -> Result<Json<OrderDetails>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let saved: FieldDetails = state
        .field
        .request(Method::GET, &path(&order_id)?, credentials.as_field(), None)
        .await?;
    let visit_type = read_visit(&state.pool, credentials.tenant_id(), &order_id).await?;
    Ok(Json(OrderDetails {
        table_number: saved.table_number,
        visit_type,
        guest_counts: saved.guest_counts,
        note: None,
    }))
}

pub async fn put(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(order_id): Path<String>,
    Json(input): Json<OrderDetails>,
) -> Result<Json<OrderDetails>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let path = path(&order_id)?;
    validate_guest_counts(&input.guest_counts)?;
    let table_number = input
        .table_number
        .as_deref()
        .map(str::trim)
        .filter(|table| !table.is_empty());
    if table_number.is_some_and(|table| table.chars().count() > MAX_TABLE_CHARS) {
        return Err(ApiError::bad_request(
            "テーブル番号は32文字までで入力してください",
        ));
    }
    let note = input.note.as_deref().map(str::trim);
    if note.is_some_and(|note| note.chars().count() > MAX_NOTE_CHARS) {
        return Err(ApiError::bad_request("メモは200文字までで入力してください"));
    }
    // 来店区分は「その注文を受けた日」の記録なので、日付は注文から取る。
    let order = state
        .field
        .get_order(credentials.as_field(), &order_id)
        .await?;
    let saved: FieldDetails = state
        .field
        .request(
            Method::PUT,
            &path,
            credentials.as_field(),
            Some(json!({
                "tableNumber": table_number,
                "guestCounts": field_guest_counts(&input.guest_counts),
                "note": note,
            })),
        )
        .await?;
    write_visit(
        &state.pool,
        credentials.tenant_id(),
        &order_id,
        input.visit_type,
        placed_on(&order.created_at),
    )
    .await?;
    Ok(Json(OrderDetails {
        table_number: saved.table_number,
        visit_type: input.visit_type,
        guest_counts: saved.guest_counts,
        note: None,
    }))
}

/// 注文を受けた日（日本時間）。読めなければ今日。
fn placed_on(created_at: &str) -> chrono::NaiveDate {
    chrono::DateTime::parse_from_rfc3339(created_at).map_or_else(
        |_| crate::clock::business_date(),
        |placed| placed.with_timezone(&crate::clock::jst()).date_naive(),
    )
}

async fn read_visit(
    pool: &Db,
    tenant_id: &str,
    order_id: &str,
) -> Result<Option<VisitType>, ApiError> {
    let saved: Option<String> = sqlx::query_scalar(
        "SELECT visit_type FROM order_visits WHERE tenant_id = ? AND order_id = ?",
    )
    .bind(tenant_id)
    .bind(order_id)
    .fetch_optional(pool)
    .await?;
    Ok(saved.as_deref().and_then(VisitType::parse))
}

/// 来店区分を置き換える。`None` なら記録を消す。
async fn write_visit(
    pool: &Db,
    tenant_id: &str,
    order_id: &str,
    visit: Option<VisitType>,
    placed_on: chrono::NaiveDate,
) -> Result<(), ApiError> {
    match visit {
        Some(visit) => {
            sqlx::query(
                r"INSERT INTO order_visits (tenant_id, order_id, visit_type, business_date, created_at)
                  VALUES (?, ?, ?, ?, ?)
                  ON DUPLICATE KEY UPDATE visit_type = VALUES(visit_type)",
            )
            .bind(tenant_id)
            .bind(order_id)
            .bind(visit.as_str())
            .bind(placed_on)
            .bind(crate::clock::naive_now())
            .execute(pool)
            .await?;
        }
        None => {
            sqlx::query("DELETE FROM order_visits WHERE tenant_id = ? AND order_id = ?")
                .bind(tenant_id)
                .bind(order_id)
                .execute(pool)
                .await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_visit_belongs_to_the_day_the_order_was_placed_in_japan() {
        assert_eq!(
            placed_on("2026-12-11T15:30:00+00:00").to_string(),
            "2026-12-12"
        );
        assert_eq!(placed_on("2026-12-12T14:59:00Z").to_string(), "2026-12-12");
    }

    #[test]
    fn guests_are_read_from_and_sent_to_field_by_its_own_names() {
        // Field の応答（GET /v1/storekit/orders/{id}/board-details）の形。
        let saved: FieldDetails = serde_json::from_value(json!({
            "fulfillmentMethod": "dine_in",
            "guestCounts": [{ "age_band": "30s", "count": 2, "gender": "female" }],
            "tableNumber": "6",
        }))
        .unwrap();
        assert_eq!(
            field_guest_counts(&saved.guest_counts),
            json!([{ "gender": "female", "age_band": "30s", "count": 2 }])
        );
        // 画面へは `ageBand` で返す。
        assert_eq!(
            json!(saved.guest_counts),
            json!([{ "gender": "female", "ageBand": "30s", "count": 2 }])
        );
    }

    #[test]
    fn omitted_details_are_empty() {
        let read: OrderDetails = serde_json::from_value(json!({ "tableNumber": "5" })).unwrap();
        assert_eq!(read.table_number.as_deref(), Some("5"));
        assert_eq!(read.visit_type, None);
        assert!(read.guest_counts.is_empty());
        assert!(path("co_1/../x").is_err());
        assert!(path("co_1").is_ok());
    }
}
