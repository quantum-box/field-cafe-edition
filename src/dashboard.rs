//! スタッフ画面の要約。
//!
//! 集計するのはこのアプリが持つ来場記録だけにする。登録済みのお客さま総数は
//! TACHYON Field の台帳の話であり、こちらから数えに行くと台帳の全件取得に
//! なってしまうため扱わない。

use axum::{extract::State, Json};
use chrono::NaiveDate;
use serde::Serialize;

use crate::{clock, gateway::ApiError, AppState};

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
}

pub async fn dashboard(State(state): State<AppState>) -> Result<Json<DashboardResponse>, ApiError> {
    let business_date = clock::business_date();

    let (reception_count, dog_count, total_amount, guest_count): (u64, u64, u64, u64) =
        sqlx::query_as(
            r"SELECT CAST(COUNT(*) AS UNSIGNED),
                     CAST(COALESCE(SUM(dog_count), 0) AS UNSIGNED),
                     CAST(COALESCE(SUM(total_amount), 0) AS UNSIGNED),
                     CAST(COUNT(DISTINCT field_customer_id) AS UNSIGNED)
              FROM receptions WHERE business_date = ?",
        )
        .bind(business_date)
        .fetch_one(&state.pool)
        .await?;

    let (first_visit_count,): (u64,) = sqlx::query_as(
        r"SELECT CAST(COUNT(*) AS UNSIGNED) FROM (
              SELECT field_customer_id FROM receptions
              GROUP BY field_customer_id
              HAVING MIN(business_date) = ?
          ) AS first_visits",
    )
    .bind(business_date)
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
        },
    }))
}
