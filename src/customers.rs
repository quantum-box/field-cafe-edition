//! 顧客管理。受付のたびに電話番号で名寄せされた顧客と、その愛犬・来場履歴を返す。

use axum::{
    extract::{Path, Query, State},
    Json,
};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::{
    db::{self, Db},
    error::ApiError,
    receptions,
    records::{self, DogRecord, ReceptionRecord, ReceptionRow, RECEPTION_SELECT},
    AppState,
};

/// 顧客詳細に添える来場履歴の上限。
const HISTORY_LIMIT: u32 = 100;

#[derive(Debug, Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CustomerRow {
    pub customer_id: u64,
    pub name: String,
    pub name_kana: String,
    pub phone: String,
    pub email: Option<String>,
    pub address: Option<String>,
    pub created_at: NaiveDateTime,
    pub updated_at: NaiveDateTime,
    pub visit_count: u64,
    pub last_visited_at: Option<NaiveDateTime>,
    pub total_amount: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomerRecord {
    #[serde(flatten)]
    pub customer: CustomerRow,
    pub dogs: Vec<DogRecord>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomerListResponse {
    pub customers: Vec<CustomerRecord>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomerDetailResponse {
    #[serde(flatten)]
    pub customer: CustomerRecord,
    pub receptions: Vec<ReceptionRecord>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    pub query: Option<String>,
    pub limit: Option<u32>,
}

const CUSTOMER_SELECT: &str = r"SELECT
        c.id AS customer_id,
        c.name AS name,
        c.name_kana AS name_kana,
        c.phone AS phone,
        c.email AS email,
        c.address AS address,
        c.created_at AS created_at,
        c.updated_at AS updated_at,
        CAST(COUNT(r.id) AS UNSIGNED) AS visit_count,
        MAX(r.received_at) AS last_visited_at,
        CAST(COALESCE(SUM(r.total_amount), 0) AS UNSIGNED) AS total_amount
    FROM customers c
    LEFT JOIN receptions r ON r.customer_id = c.id";

const CUSTOMER_GROUP_BY: &str = " GROUP BY c.id, c.name, c.name_kana, c.phone, c.email,
        c.address, c.created_at, c.updated_at";

pub async fn list_customers(
    State(state): State<AppState>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<CustomerListResponse>, ApiError> {
    let limit = receptions::list_limit(query.limit)?;
    let search = query
        .query
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let mut builder = sqlx::QueryBuilder::new(CUSTOMER_SELECT);
    if let Some(search) = search {
        let pattern = format!("%{}%", escape_like(search));
        builder
            .push(" WHERE (c.name LIKE ")
            .push_bind(pattern.clone());
        builder
            .push(" ESCAPE '\\\\' OR c.name_kana LIKE ")
            .push_bind(pattern);
        builder.push(" ESCAPE '\\\\'");

        // 数字を含む検索語は電話番号としても照合する（ハイフン有無を問わない）。
        let digits = db::phone_key(search);
        if !digits.is_empty() {
            builder
                .push(" OR c.phone_key LIKE ")
                .push_bind(format!("%{digits}%"));
        }
        builder.push(")");
    }
    builder.push(CUSTOMER_GROUP_BY);
    builder.push(" ORDER BY last_visited_at IS NULL, last_visited_at DESC, c.id DESC LIMIT ");
    builder.push_bind(limit);

    let rows: Vec<CustomerRow> = builder.build_query_as().fetch_all(&state.pool).await?;
    let customers = attach_dogs(&state.pool, rows).await?;

    Ok(Json(CustomerListResponse { customers }))
}

pub async fn get_customer(
    State(state): State<AppState>,
    Path(customer_id): Path<u64>,
) -> Result<Json<CustomerDetailResponse>, ApiError> {
    let mut builder = sqlx::QueryBuilder::new(CUSTOMER_SELECT);
    builder.push(" WHERE c.id = ").push_bind(customer_id);
    builder.push(CUSTOMER_GROUP_BY);

    let row: Option<CustomerRow> = builder.build_query_as().fetch_optional(&state.pool).await?;
    let Some(row) = row else {
        return Err(ApiError::not_found("該当する顧客が見つかりませんでした。"));
    };

    let customer = attach_dogs(&state.pool, vec![row])
        .await?
        .pop()
        .expect("attach_dogs preserves the single row it was given");

    let mut builder = sqlx::QueryBuilder::new(RECEPTION_SELECT);
    builder
        .push(" WHERE r.customer_id = ")
        .push_bind(customer_id);
    builder.push(" ORDER BY r.received_at DESC, r.id DESC LIMIT ");
    builder.push_bind(HISTORY_LIMIT);
    let reception_rows: Vec<ReceptionRow> = builder.build_query_as().fetch_all(&state.pool).await?;
    let receptions = records::attach_dogs(&state.pool, reception_rows).await?;

    Ok(Json(CustomerDetailResponse {
        customer,
        receptions,
    }))
}

/// 顧客ごとに問い合わせず、1回のクエリで愛犬を解決する。
async fn attach_dogs(
    pool: &Db,
    rows: Vec<CustomerRow>,
) -> Result<Vec<CustomerRecord>, sqlx::Error> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }

    let mut builder = sqlx::QueryBuilder::new(
        r"SELECT customer_id, id AS dog_id, name, breed, age_years, sex
          FROM dogs WHERE customer_id IN (",
    );
    let mut separated = builder.separated(", ");
    for row in &rows {
        separated.push_bind(row.customer_id);
    }
    builder.push(") ORDER BY customer_id, id");

    let dog_rows: Vec<(u64, u64, String, String, u8, String)> =
        builder.build_query_as().fetch_all(pool).await?;

    Ok(rows
        .into_iter()
        .map(|row| {
            let dogs = dog_rows
                .iter()
                .filter(|dog| dog.0 == row.customer_id)
                .map(|dog| DogRecord {
                    dog_id: dog.1,
                    name: dog.2.clone(),
                    breed: dog.3.clone(),
                    age_years: dog.4,
                    sex: dog.5.clone(),
                })
                .collect();
            CustomerRecord {
                customer: row,
                dogs,
            }
        })
        .collect())
}

/// `LIKE` のワイルドカードを検索語として扱う。
fn escape_like(value: &str) -> String {
    value
        .replace('\\', r"\\")
        .replace('%', r"\%")
        .replace('_', r"\_")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_like_wildcards_in_search_terms() {
        assert_eq!(escape_like("100%"), r"100\%");
        assert_eq!(escape_like("a_b"), r"a\_b");
        assert_eq!(escape_like(r"a\b"), r"a\\b");
    }
}
