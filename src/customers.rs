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
    field::{Customer, CustomerProfile, CustomerQuery, FieldCredentials},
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

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReceptionCustomerLookup {
    contact: String,
    membership: Option<MembershipMatch>,
}

/// The contact must already match before either of these fields is checked.
#[derive(Debug, Deserialize)]
#[serde(tag = "by", content = "value", rename_all = "camelCase")]
enum MembershipMatch {
    DogName(String),
    MemberNumber(String),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReturningCustomer {
    customer_id: String,
    owner: receptions::OwnerInput,
    last_visited_at: Option<NaiveDateTime>,
    dogs: Vec<DogRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    membership_plan: Option<String>,
}

pub(crate) enum ExactContact<'a> {
    Phone(String),
    Email(&'a str),
}

impl ExactContact<'_> {
    fn matches(&self, customer: &Customer) -> bool {
        match self {
            Self::Phone(digits) => customer
                .phone
                .as_deref()
                .is_some_and(|phone| db::phone_key(phone) == *digits),
            Self::Email(email) => customer
                .email()
                .is_some_and(|value| value.to_lowercase() == *email),
        }
    }
}

/// Field can return partial phone matches for older records. Filter each page
/// here before any candidate can be shown or linked to a reception.
pub(crate) async fn exact_contact_candidates(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    contact: ExactContact<'_>,
) -> Result<Vec<CustomerProfile>, ApiError> {
    const PAGE_SIZE: u32 = 100;
    const MAX_PAGES: u32 = 20;
    let mut matches = Vec::new();
    for page in 0..MAX_PAGES {
        let mut query = CustomerQuery {
            limit: Some(PAGE_SIZE),
            offset: Some(page * PAGE_SIZE),
            ..CustomerQuery::default()
        };
        match &contact {
            ExactContact::Phone(digits) => query.phone = Some(digits),
            ExactContact::Email(email) => query.email = Some(email),
        }
        let (candidates, has_more) = state
            .field
            .customer_candidates_page(credentials, query)
            .await?;
        if has_more && candidates.len() != PAGE_SIZE as usize {
            return Err(ApiError::conflict(
                "顧客候補をすべて確認できません。もう一度お試しください。",
            ));
        }
        matches.extend(
            candidates
                .into_iter()
                .filter(|candidate| contact.matches(&candidate.customer)),
        );
        if !has_more {
            return Ok(matches);
        }
    }
    Err(ApiError::conflict(
        "顧客候補が多すぎるため、確認できません。別の連絡先で検索してください。",
    ))
}

pub async fn lookup_reception_customer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<ReceptionCustomerLookup>,
) -> Result<Json<Vec<ReturningCustomer>>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    if input.membership.as_ref().is_some_and(|criteria| {
        criteria.input().is_empty() || criteria.input().chars().count() > 100
    }) {
        return Err(ApiError::bad_request(
            "愛犬の名前または会員番号を100文字以内で入力してください。",
        ));
    }
    let value = input.contact.trim();
    let email = value.to_lowercase();
    let contact = if value.contains('@') {
        if value.chars().count() > receptions::MAX_EMAIL_LEN || !receptions::is_email_like(value) {
            return Err(ApiError::bad_request(
                "メールアドレスをすべて入力してください。",
            ));
        }
        ExactContact::Email(&email)
    } else {
        let digits = db::phone_key(value);
        if !crate::limits::LIMITS
            .phone_digits
            .contains(digits.len() as i64)
            || !value
                .chars()
                .all(|c| c.is_ascii_digit() || c.is_whitespace() || matches!(c, '-' | '(' | ')'))
        {
            return Err(ApiError::bad_request(
                "市外局番から電話番号をすべて入力してください。",
            ));
        }
        ExactContact::Phone(digits)
    };
    let customers = exact_contact_candidates(&state, credentials.as_field(), contact).await?;
    let mut candidates = Vec::with_capacity(customers.len());
    for profile in customers {
        let membership_plan = if let Some(criteria) = &input.membership {
            let Some(plan) = match_membership(
                &state,
                credentials.as_field(),
                &profile.customer.id,
                criteria,
            )
            .await?
            else {
                continue;
            };
            Some(plan)
        } else {
            None
        };
        candidates.push((profile, membership_plan));
    }
    let ids: Vec<_> = candidates
        .iter()
        .map(|(profile, _)| profile.customer.id.clone())
        .collect();
    let tenant = credentials.tenant_id();
    let visits: HashMap<_, _> = records::visits_for_customers(&state.pool, tenant, &ids)
        .await?
        .into_iter()
        .collect();
    let mut dogs = dogs_by_customer(&state, tenant, &ids).await?;
    let mut candidates: Vec<_> = candidates
        .into_iter()
        .map(
            |(
                CustomerProfile {
                    customer,
                    address,
                    birth_date,
                    sex,
                },
                membership_plan,
            )| ReturningCustomer {
                last_visited_at: visits
                    .get(&customer.id)
                    .and_then(|visit| visit.last_visited_at),
                dogs: dogs.remove(&customer.id).unwrap_or_default(),
                owner: receptions::OwnerInput {
                    email: customer.email().map(str::to_owned),
                    name: customer.name,
                    name_kana: customer.name_kana.unwrap_or_default(),
                    phone: customer.phone.unwrap_or_default(),
                    address,
                    birth_date,
                    sex,
                    custom_fields: Default::default(),
                },
                customer_id: customer.id,
                membership_plan,
            },
        )
        .collect();
    candidates.sort_by(|left, right| {
        right
            .last_visited_at
            .cmp(&left.last_visited_at)
            .then_with(|| left.owner.name.cmp(&right.owner.name))
    });
    Ok(Json(candidates))
}

impl MembershipMatch {
    fn input(&self) -> &str {
        match self {
            Self::DogName(value) | Self::MemberNumber(value) => value.trim(),
        }
    }
}

async fn match_membership(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    customer_id: &str,
    criteria: &MembershipMatch,
) -> Result<Option<String>, ApiError> {
    let membership = state
        .field
        .customer_membership(credentials, customer_id)
        .await?;
    let Some(plan) = membership.active_plan else {
        return Ok(None);
    };
    let input = criteria.input();
    let matched = match criteria {
        MembershipMatch::DogName(_) => membership.subjects.iter().any(|subject| {
            !subject.archived && subject.subject_type == "dog" && subject.name.trim() == input
        }),
        MembershipMatch::MemberNumber(_) => {
            let values = crate::reception_definition::read_values(
                &state.field,
                credentials,
                "consumer",
                customer_id,
            )
            .await?;
            values
                .get("member_number")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|stored| stored.trim() == input)
        }
    };
    Ok(matched.then_some(plan.name))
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

    let mut dogs = dogs_by_customer(state, tenant_id, &ids).await?;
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

async fn dogs_by_customer(
    state: &AppState,
    tenant_id: &str,
    ids: &[String],
) -> Result<HashMap<String, Vec<DogRecord>>, ApiError> {
    let mut dogs: HashMap<String, Vec<DogRecord>> = HashMap::new();
    for (customer_id, dog) in records::dogs_for_customers(&state.pool, tenant_id, ids).await? {
        dogs.entry(customer_id).or_default().push(dog);
    }
    Ok(dogs)
}
