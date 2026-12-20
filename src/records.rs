//! 参照系 API が返すレコード。受付・顧客の双方から使う。

use chrono::{NaiveDate, NaiveDateTime};
use serde::Serialize;
use sqlx::FromRow;

use crate::db::Db;

#[derive(Debug, Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DogRecord {
    pub dog_id: u64,
    pub name: String,
    pub breed: String,
    pub age_years: Option<u8>,
    pub sex: String,
}

/// 受付時点のお客さま。Field の顧客台帳の複製ではなく、その回の控えである。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceptionGuest {
    pub customer_id: String,
    pub name: String,
    pub name_kana: String,
    pub phone: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceptionRecord {
    pub reception_id: u64,
    pub reception_number: String,
    pub business_date: NaiveDate,
    pub received_at: NaiveDateTime,
    pub dog_count: u8,
    pub total_amount: u32,
    pub confirmed_rules: Vec<String>,
    pub customer: ReceptionGuest,
    pub dogs: Vec<DogRecord>,
    /// 飲食割引券を注文で使い済みか（確保中も含む）。
    pub meal_voucher_used: bool,
}

/// `receptions` を読むときの中間行。`dogs` は別クエリでまとめて解決する。
#[derive(Debug, FromRow)]
pub struct ReceptionRow {
    pub reception_id: u64,
    pub reception_number: String,
    pub business_date: NaiveDate,
    pub received_at: NaiveDateTime,
    pub dog_count: u8,
    pub total_amount: u32,
    pub confirmed_rules: String,
    pub field_customer_id: String,
    pub customer_name: String,
    pub customer_name_kana: String,
    pub customer_phone: String,
    pub meal_voucher_order_id: Option<String>,
}

impl ReceptionRow {
    pub fn into_record(self, dogs: Vec<DogRecord>) -> ReceptionRecord {
        ReceptionRecord {
            reception_id: self.reception_id,
            reception_number: self.reception_number,
            business_date: self.business_date,
            received_at: self.received_at,
            dog_count: self.dog_count,
            total_amount: self.total_amount,
            // 保存済みの値が壊れていても一覧全体を落とさない。
            confirmed_rules: serde_json::from_str(&self.confirmed_rules).unwrap_or_default(),
            customer: ReceptionGuest {
                customer_id: self.field_customer_id,
                name: self.customer_name,
                name_kana: self.customer_name_kana,
                phone: self.customer_phone,
            },
            dogs,
            meal_voucher_used: self.meal_voucher_order_id.is_some(),
        }
    }
}

pub const RECEPTION_SELECT: &str = r"SELECT
        r.id AS reception_id,
        r.reception_number AS reception_number,
        r.business_date AS business_date,
        r.received_at AS received_at,
        r.dog_count AS dog_count,
        r.total_amount AS total_amount,
        r.confirmed_rules AS confirmed_rules,
        r.field_customer_id AS field_customer_id,
        r.customer_name AS customer_name,
        r.customer_name_kana AS customer_name_kana,
        r.customer_phone AS customer_phone,
        r.meal_voucher_order_id AS meal_voucher_order_id
    FROM receptions r";

/// 受付行に愛犬を紐付けて返す。受付ごとに問い合わせず、1回のクエリで解決する。
pub async fn attach_dogs(
    pool: &Db,
    rows: Vec<ReceptionRow>,
) -> Result<Vec<ReceptionRecord>, sqlx::Error> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }

    let mut builder = sqlx::QueryBuilder::new(
        r"SELECT rd.reception_id AS reception_id,
                 d.id AS dog_id,
                 d.name AS name,
                 d.breed AS breed,
                 d.age_years AS age_years,
                 d.sex AS sex
          FROM reception_dogs rd
          JOIN dogs d ON d.id = rd.dog_id
          WHERE rd.reception_id IN (",
    );
    let mut separated = builder.separated(", ");
    for row in &rows {
        separated.push_bind(row.reception_id);
    }
    builder.push(") ORDER BY rd.reception_id, rd.position");

    let dog_rows: Vec<(u64, u64, String, String, Option<u8>, String)> =
        builder.build_query_as().fetch_all(pool).await?;

    Ok(rows
        .into_iter()
        .map(|row| {
            let dogs = dog_rows
                .iter()
                .filter(|dog| dog.0 == row.reception_id)
                .map(|dog| DogRecord {
                    dog_id: dog.1,
                    name: dog.2.clone(),
                    breed: dog.3.clone(),
                    age_years: dog.4,
                    sex: dog.5.clone(),
                })
                .collect();
            row.into_record(dogs)
        })
        .collect())
}

/// 顧客ごとの愛犬を1回のクエリで解決する。
pub async fn dogs_for_customers(
    pool: &Db,
    tenant_id: &str,
    customer_ids: &[String],
) -> Result<Vec<(String, DogRecord)>, sqlx::Error> {
    if customer_ids.is_empty() {
        return Ok(Vec::new());
    }

    let mut builder = sqlx::QueryBuilder::new(
        r"SELECT field_customer_id, id AS dog_id, name, breed, age_years, sex
          FROM dogs WHERE tenant_id = ",
    );
    builder.push_bind(tenant_id);
    builder.push(" AND field_customer_id IN (");
    let mut separated = builder.separated(", ");
    for id in customer_ids {
        separated.push_bind(id);
    }
    builder.push(") ORDER BY field_customer_id, id");

    let rows: Vec<(String, u64, String, String, Option<u8>, String)> =
        builder.build_query_as().fetch_all(pool).await?;

    Ok(rows
        .into_iter()
        .map(|row| {
            (
                row.0,
                DogRecord {
                    dog_id: row.1,
                    name: row.2,
                    breed: row.3,
                    age_years: row.4,
                    sex: row.5,
                },
            )
        })
        .collect())
}

/// 愛犬の名前がすべて一致する飼い主を返す。上限を超えたことが分かるよう、1件多く読む。
pub async fn customers_for_dog_name(
    pool: &Db,
    tenant_id: &str,
    dog_name: &str,
) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT DISTINCT field_customer_id FROM dogs
         WHERE tenant_id = ? AND name = ? ORDER BY field_customer_id LIMIT 21",
    )
    .bind(tenant_id)
    .bind(dog_name)
    .fetch_all(pool)
    .await
}

/// 顧客ごとに Cafe で発行した受付票の件数、最終日時、料金を集計する。
#[derive(Debug, Clone, Default, FromRow)]
pub struct VisitStats {
    pub visit_count: u64,
    pub last_visited_at: Option<NaiveDateTime>,
    pub total_amount: u64,
}

pub async fn visits_for_customers(
    pool: &Db,
    tenant_id: &str,
    customer_ids: &[String],
) -> Result<Vec<(String, VisitStats)>, sqlx::Error> {
    if customer_ids.is_empty() {
        return Ok(Vec::new());
    }

    let mut builder = sqlx::QueryBuilder::new(
        r"SELECT field_customer_id,
                 CAST(COUNT(*) AS UNSIGNED) AS visit_count,
                 MAX(received_at) AS last_visited_at,
                 CAST(COALESCE(SUM(total_amount), 0) AS UNSIGNED) AS total_amount
          FROM receptions WHERE tenant_id = ",
    );
    builder.push_bind(tenant_id);
    builder.push(" AND field_customer_id IN (");
    let mut separated = builder.separated(", ");
    for id in customer_ids {
        separated.push_bind(id);
    }
    builder.push(") AND field_usage_request IS NULL GROUP BY field_customer_id");

    let rows: Vec<(String, u64, Option<NaiveDateTime>, u64)> =
        builder.build_query_as().fetch_all(pool).await?;

    Ok(rows
        .into_iter()
        .map(|row| {
            (
                row.0,
                VisitStats {
                    visit_count: row.1,
                    last_visited_at: row.2,
                    total_amount: row.3,
                },
            )
        })
        .collect())
}
