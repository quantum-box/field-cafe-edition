//! スタッフ画面の要約。本日の受付状況と顧客数を返す。

use axum::{extract::State, Json};
use chrono::NaiveDate;
use serde::Serialize;

use crate::{clock, error::ApiError, AppState};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardResponse {
    pub business_date: NaiveDate,
    pub today: TodaySummary,
    pub customer_count: u64,
    pub new_customer_count: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TodaySummary {
    pub reception_count: u64,
    pub dog_count: u64,
    pub total_amount: u64,
}

pub async fn dashboard(State(state): State<AppState>) -> Result<Json<DashboardResponse>, ApiError> {
    let business_date = clock::business_date();

    let (reception_count, dog_count, total_amount): (u64, u64, u64) = sqlx::query_as(
        r"SELECT CAST(COUNT(*) AS UNSIGNED),
                 CAST(COALESCE(SUM(dog_count), 0) AS UNSIGNED),
                 CAST(COALESCE(SUM(total_amount), 0) AS UNSIGNED)
          FROM receptions WHERE business_date = ?",
    )
    .bind(business_date)
    .fetch_one(&state.pool)
    .await?;

    let (customer_count,): (u64,) =
        sqlx::query_as("SELECT CAST(COUNT(*) AS UNSIGNED) FROM customers")
            .fetch_one(&state.pool)
            .await?;

    let (new_customer_count,): (u64,) = sqlx::query_as(
        "SELECT CAST(COUNT(*) AS UNSIGNED) FROM customers WHERE DATE(created_at) = ?",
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
        },
        customer_count,
        new_customer_count,
    }))
}
