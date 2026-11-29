//! 顧客管理。
//!
//! お客さま本体は TACHYON Field の顧客台帳にあり、このモジュールはそれを引いて
//! きて、このアプリだけが持つ愛犬と来場履歴を重ねて返す。台帳の値は複製せず、
//! 表示のたびに Field から取り直す。

use std::collections::HashMap;

use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    Json,
};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};

use crate::{
    db,
    field::{Customer, CustomerQuery},
    gateway::{resolve_credentials, ApiError},
    receptions,
    records::{self, DogRecord, ReceptionRecord, ReceptionRow, VisitStats, RECEPTION_SELECT},
    AppState,
};

/// 顧客詳細に添える来場履歴の上限。
const HISTORY_LIMIT: u32 = 100;

/// これ以上の数字を含む検索語は電話番号として Field へ渡す。
const PHONE_QUERY_MIN_DIGITS: usize = 3;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomerRecord {
    pub customer_id: String,
    pub name: String,
    pub name_kana: Option<String>,
    pub phone: Option<String>,
    pub email: Option<String>,
    pub visit_count: u64,
    pub last_visited_at: Option<NaiveDateTime>,
    pub total_amount: u64,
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

pub async fn list_customers(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<SearchQuery>,
) -> Result<Json<CustomerListResponse>, ApiError> {
    let limit = receptions::list_limit(query.limit)?;
    let credentials = resolve_credentials(&state, &headers).await?;

    let search = query
        .query
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let mut field_query = CustomerQuery {
        limit: Some(limit),
        ..CustomerQuery::default()
    };
    // Field は項目ごとに別のパラメータで照合する。画面の検索欄はひとつなので、
    // 入力の形から宛先を決める。メールは完全一致、氏名と電話は部分一致。
    if let Some(search) = search {
        if search.contains('@') {
            field_query.email = Some(search);
        } else if db::phone_key(search).len() >= PHONE_QUERY_MIN_DIGITS {
            field_query.phone = Some(search);
        } else {
            field_query.name = Some(search);
        }
    }

    let customers = state
        .field
        .list_customers(credentials.as_field(), field_query)
        .await?;
    let mut records = enrich(&state, credentials.tenant_id(), customers).await?;

    // Cafe の受付票を発行した最終日時で並べる。
    records.sort_by(|left, right| {
        right
            .last_visited_at
            .cmp(&left.last_visited_at)
            .then_with(|| left.name.cmp(&right.name))
    });

    Ok(Json(CustomerListResponse { customers: records }))
}

pub async fn get_customer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(customer_id): Path<String>,
) -> Result<Json<CustomerDetailResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;

    let customer = state
        .field
        .get_customer(credentials.as_field(), &customer_id)
        .await
        .map_err(|error| match error {
            crate::field::FieldError::NotFound(_) => {
                ApiError::not_found("該当する顧客が見つかりませんでした。")
            }
            other => other.into(),
        })?;

    let customer = enrich(&state, credentials.tenant_id(), vec![customer])
        .await?
        .pop()
        .expect("enrich preserves the single customer it was given");

    let mut builder = sqlx::QueryBuilder::new(RECEPTION_SELECT);
    builder
        .push(" WHERE r.tenant_id = ")
        .push_bind(credentials.tenant_id().to_owned())
        .push(" AND r.field_usage_request IS NULL")
        .push(" AND r.field_customer_id = ")
        .push_bind(&customer_id);
    builder.push(" ORDER BY r.received_at DESC, r.id DESC LIMIT ");
    builder.push_bind(HISTORY_LIMIT);
    let reception_rows: Vec<ReceptionRow> = builder.build_query_as().fetch_all(&state.pool).await?;
    let receptions = records::attach_dogs(&state.pool, reception_rows).await?;

    Ok(Json(CustomerDetailResponse {
        customer,
        receptions,
    }))
}

/// Field から引いたお客さまに、このアプリが持つ愛犬と来場実績を重ねる。
/// 顧客ごとに問い合わせず、それぞれ1回のクエリでまとめて解決する。
async fn enrich(
    state: &AppState,
    tenant_id: &str,
    customers: Vec<Customer>,
) -> Result<Vec<CustomerRecord>, ApiError> {
    let ids: Vec<String> = customers.iter().map(|entry| entry.id.clone()).collect();

    let mut dogs: HashMap<String, Vec<DogRecord>> = HashMap::new();
    for (customer_id, dog) in records::dogs_for_customers(&state.pool, tenant_id, &ids).await? {
        dogs.entry(customer_id).or_default().push(dog);
    }
    let visits: HashMap<String, VisitStats> =
        records::visits_for_customers(&state.pool, tenant_id, &ids)
            .await?
            .into_iter()
            .collect();

    Ok(customers
        .into_iter()
        .map(|customer| {
            let stats = visits.get(&customer.id).cloned().unwrap_or_default();
            CustomerRecord {
                email: customer.email().map(str::to_owned),
                dogs: dogs.remove(&customer.id).unwrap_or_default(),
                visit_count: stats.visit_count,
                last_visited_at: stats.last_visited_at,
                total_amount: stats.total_amount,
                customer_id: customer.id,
                name: customer.name,
                name_kana: customer.name_kana,
                phone: customer.phone,
            }
        })
        .collect())
}
