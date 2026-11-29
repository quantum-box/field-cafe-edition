//! スタッフ画面の要約。
//!
//! 集計するのはこのアプリが持つ来場記録だけにする。登録済みのお客さま総数は
//! TACHYON Field の台帳の話であり、こちらから数えに行くと台帳の全件取得に
//! なってしまうため扱わない。

use axum::{extract::State, http::HeaderMap, Json};
use chrono::NaiveDate;
use serde::Serialize;

use crate::{
    clock,
    gateway::{resolve_credentials, ApiError},
    AppState,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardResponse {
    pub business_date: NaiveDate,
    pub today: TodaySummary,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TodaySummary {
    pub reception_count: u64,
    pub dog_count: u64,
    pub total_amount: u64,
    /// 本日ご来場のお客さま。同じ方が2回受付しても1名として数える。
    pub guest_count: u64,
    /// うち、当店の受付が本日はじめての方。
    pub first_visit_count: u64,
    /// スマートフォンで事前受付を済ませ、まだ店頭で受付コードを入力していない件数。
    pub pending_pre_reception_count: u64,
}

pub async fn dashboard(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<DashboardResponse>, ApiError> {
    // 今日の集計もこの店舗のものだけを数える。
    let credentials = resolve_credentials(&state, &headers).await?;
    let tenant_id = credentials.tenant_id();
    let business_date = clock::business_date();

    let (reception_count, dog_count, total_amount, guest_count): (u64, u64, u64, u64) =
        sqlx::query_as(
            r"SELECT CAST(COUNT(*) AS UNSIGNED),
                     CAST(COALESCE(SUM(dog_count), 0) AS UNSIGNED),
                     CAST(COALESCE(SUM(total_amount), 0) AS UNSIGNED),
                     CAST(COUNT(DISTINCT field_customer_id) AS UNSIGNED)
              FROM receptions WHERE tenant_id = ? AND business_date = ? AND field_usage_request IS NULL",
        )
        .bind(tenant_id)
        .bind(business_date)
        .fetch_one(&state.pool)
        .await?;

    let (first_visit_count,): (u64,) = sqlx::query_as(
        r"SELECT CAST(COUNT(*) AS UNSIGNED) FROM (
              SELECT field_customer_id FROM receptions
              WHERE tenant_id = ? AND field_usage_request IS NULL
              GROUP BY field_customer_id
              HAVING MIN(business_date) = ?
          ) AS first_visits",
    )
    .bind(tenant_id)
    .bind(business_date)
    .fetch_one(&state.pool)
    .await?;

    let (pending_pre_reception_count,): (u64,) = sqlx::query_as(
        r"SELECT CAST(COUNT(*) AS UNSIGNED) FROM pre_receptions
          WHERE tenant_id = ? AND status = 'pending' AND expires_at > ?",
    )
    .bind(tenant_id)
    .bind(clock::naive_now())
    .fetch_one(&state.pool)
    .await?;

    Ok(Json(DashboardResponse {
        business_date,
        today: TodaySummary {
            reception_count,
            dog_count,
            total_amount,
            guest_count,
            first_visit_count,
            pending_pre_reception_count,
        },
    }))
}
