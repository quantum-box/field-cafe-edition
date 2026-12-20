//! 顧客管理。
//!
//! お客さま本体は TACHYON Field の顧客台帳にあり、このモジュールはそれを引いて
//! きて、このアプリだけが持つ愛犬と来場履歴を重ねて返す。台帳の値は複製せず、
//! 表示のたびに Field から取り直す。

use std::collections::{HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;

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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReceptionCustomerLookup {
    contact: Option<String>,
    name_kana: Option<String>,
    /// 愛犬の名前だけで探す。連絡先やフリガナとは併用しない。
    dog_name: Option<String>,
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

pub(crate) enum ExactContact {
    Phone(String),
    Email(String),
    NameKana(String),
}

fn kana_key(value: &str) -> String {
    value
        .nfkc()
        .filter(|c| !c.is_whitespace())
        .map(|c| match c {
            'ぁ'..='ゖ' | 'ゝ'..='ゞ' => char::from_u32(c as u32 + 0x60).unwrap_or(c),
            _ => c,
        })
        .collect()
}

impl ExactContact {
    fn phone(value: &str) -> Result<Self, &'static str> {
        crate::limits::normalize_phone(value)
            .map(|phone| Self::Phone(db::phone_key(&phone)))
            .ok_or("市外局番から電話番号をすべて入力してください。海外の番号は「+」と国番号から入力してください。")
    }

    fn email(value: &str) -> Result<Self, &'static str> {
        if value.chars().count() <= receptions::MAX_EMAIL_LEN && receptions::is_email_like(value) {
            Ok(Self::Email(value.to_lowercase()))
        } else {
            Err("メールアドレスをすべて入力してください。")
        }
    }

    fn name_kana(value: &str) -> Result<Self, &'static str> {
        let kana = kana_key(value);
        if value.chars().count() <= 100
            && kana.chars().any(|c| matches!(c, 'ァ'..='ヺ'))
            && kana
                .chars()
                .all(|c| matches!(c, 'ァ'..='ヺ' | 'ー' | '・' | 'ヽ' | 'ヾ'))
        {
            Ok(Self::NameKana(kana))
        } else {
            Err("お名前のフリガナをすべて入力してください。")
        }
    }

    pub(crate) fn from_returning_owner(
        owner: &receptions::OwnerInput,
    ) -> Result<Self, &'static str> {
        match (
            owner.phone.trim(),
            owner.email.as_deref().unwrap_or("").trim(),
            owner.name_kana.trim(),
        ) {
            (phone, "", "") if !phone.is_empty() => Self::phone(phone),
            ("", email, "") if !email.is_empty() => Self::email(email),
            ("", "", kana) if !kana.is_empty() => Self::name_kana(kana),
            _ => Err("電話番号、メールアドレス、お名前のフリガナから1つ入力してください。"),
        }
    }

    pub(crate) fn matches(&self, customer: &Customer) -> bool {
        match self {
            Self::Phone(digits) => customer
                .phone
                .as_deref()
                .is_some_and(|phone| db::phone_key(phone) == *digits),
            Self::Email(email) => customer
                .email()
                .is_some_and(|value| value.to_lowercase() == *email),
            Self::NameKana(kana) => customer
                .name_kana
                .as_deref()
                .is_some_and(|value| kana_key(value) == *kana),
        }
    }
}

/// Field's phone and name searches return partial matches. Retain exact matches
/// before showing candidates or linking a customer to a reception.
pub(crate) async fn exact_contact_candidates(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    contact: ExactContact,
) -> Result<Vec<CustomerProfile>, ApiError> {
    const PAGE_SIZE: u32 = 100;
    const MAX_PAGES: u32 = 20;
    let kana_prefixes = match &contact {
        ExactContact::NameKana(kana) => {
            let first = kana
                .chars()
                .find(|c| matches!(c, 'ァ'..='ヺ'))
                .expect("validated name kana");
            let hiragana = if matches!(first, 'ァ'..='ヶ') {
                char::from_u32(first as u32 - 0x60)
            } else {
                None
            };
            std::iter::once(first)
                .chain(hiragana)
                .map(|c| c.to_string())
                .collect::<Vec<_>>()
        }
        _ => Vec::new(),
    };
    let queries = match &contact {
        ExactContact::Phone(digits) => vec![CustomerQuery {
            phone: Some(digits),
            ..Default::default()
        }],
        ExactContact::Email(email) => vec![CustomerQuery {
            email: Some(email),
            ..Default::default()
        }],
        ExactContact::NameKana(_) => kana_prefixes
            .iter()
            .map(|prefix| CustomerQuery {
                name: Some(prefix),
                ..Default::default()
            })
            .collect(),
    };
    let mut matches = Vec::new();
    let mut seen = HashSet::new();
    for mut query in queries {
        query.limit = Some(PAGE_SIZE);
        for page in 0..MAX_PAGES {
            query.offset = Some(page * PAGE_SIZE);
            let (candidates, has_more) = state
                .field
                .customer_candidates_page(credentials, query.clone())
                .await?;
            if has_more && candidates.len() != PAGE_SIZE as usize {
                return Err(ApiError::conflict(
                    "顧客候補をすべて確認できません。もう一度お試しください。",
                ));
            }
            matches.extend(candidates.into_iter().filter(|candidate| {
                contact.matches(&candidate.customer) && seen.insert(candidate.customer.id.clone())
            }));
            if !has_more {
                break;
            }
            if page + 1 == MAX_PAGES {
                return Err(ApiError::conflict(
                    "顧客候補が多すぎるため、確認できません。別の情報で検索してください。",
                ));
            }
        }
    }
    Ok(matches)
}

const LOOKUP_ONE_FIELD: &str = "検索する項目を1つ入力してください。";

/// 愛犬の名前だけで探すときに Field へ問い合わせる飼い主の上限。
const DOG_NAME_OWNER_LIMIT: usize = 20;

/// 愛犬はこのアプリだけが持つので、名前から飼い主を引いてから Field の台帳を読む。
/// 名前はすべて一致したものだけを返す（照合順序により、かなの種別と大文字小文字は区別しない）。
async fn customers_by_dog_name(
    state: &AppState,
    credentials: &crate::gateway::CallerCredentials,
    dog_name: &str,
) -> Result<Vec<CustomerProfile>, ApiError> {
    if dog_name.is_empty() || dog_name.chars().count() > receptions::MAX_DOG_TEXT_LEN {
        return Err(ApiError::bad_request(
            "愛犬の名前をすべて入力してください。",
        ));
    }
    let owner_ids =
        records::customers_for_dog_name(&state.pool, credentials.tenant_id(), dog_name).await?;
    if owner_ids.len() > DOG_NAME_OWNER_LIMIT {
        return Err(ApiError::conflict(
            "同じ名前の愛犬が多すぎるため、確認できません。別の情報で検索してください。",
        ));
    }
    let mut customers = Vec::with_capacity(owner_ids.len());
    for customer_id in owner_ids {
        match state
            .field
            .get_customer_profile(credentials.as_field(), &customer_id)
            .await
        {
            Ok(profile) => customers.push(profile),
            // Field の台帳から消えたお客さまは候補にしない。
            Err(crate::field::FieldError::NotFound(_)) => {}
            Err(other) => return Err(other.into()),
        }
    }
    Ok(customers)
}

/// 店頭の電話番号候補。連絡先や住所、愛犬、来店履歴は端末に返さない。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PhoneLookup {
    contact: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceptionName {
    customer_id: String,
    name: String,
}

pub(crate) async fn reception_names(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    phone: &str,
) -> Result<Vec<ReceptionName>, ApiError> {
    let contact = ExactContact::phone(phone.trim()).map_err(ApiError::bad_request)?;
    Ok(exact_contact_candidates(state, credentials, contact)
        .await?
        .into_iter()
        .map(|profile| ReceptionName {
            customer_id: profile.customer.id,
            name: profile.customer.name,
        })
        .collect())
}

pub async fn lookup_reception_names(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<PhoneLookup>,
) -> Result<Json<Vec<ReceptionName>>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    reception_names(&state, credentials.as_field(), &input.contact)
        .await
        .map(Json)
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
    let customers = match (
        input.contact.as_deref().map(str::trim),
        input.name_kana.as_deref().map(str::trim),
        input.dog_name.as_deref().map(str::trim),
    ) {
        (None, None, Some(dog_name)) if input.membership.is_none() => {
            customers_by_dog_name(&state, &credentials, dog_name).await?
        }
        (contact, name_kana, None) => {
            let contact = match (contact, name_kana) {
                (Some(value), None) if value.contains('@') => ExactContact::email(value),
                (Some(value), None) => ExactContact::phone(value),
                (None, Some(value)) if input.membership.is_none() => ExactContact::name_kana(value),
                _ => Err(LOOKUP_ONE_FIELD),
            }
            .map_err(ApiError::bad_request)?;
            exact_contact_candidates(&state, credentials.as_field(), contact).await?
        }
        _ => return Err(ApiError::bad_request(LOOKUP_ONE_FIELD)),
    };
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

// The first staff app decodes the whole directory with a non-optional Int.
// Restrict its response only. Never turn a missing age into a false zero.
fn adapt_dogs_for_legacy_ios(headers: &HeaderMap, dogs: &mut Vec<DogRecord>) {
    if headers.get("x-field-cafe-nullable-dog-age").is_none()
        && headers
            .get(axum::http::header::USER_AGENT)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|agent| agent.contains("CFNetwork/"))
    {
        dogs.retain(|dog| dog.age_years.is_some());
    }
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

    for record in &mut records {
        adapt_dogs_for_legacy_ios(&headers, &mut record.dogs);
    }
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

    let mut customer = enrich(&state, credentials.tenant_id(), vec![customer])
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

    adapt_dogs_for_legacy_ios(&headers, &mut customer.dogs);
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

#[test]
fn old_staff_directory_can_decode_known_ages_while_new_clients_receive_all_dogs() {
    let mut headers = HeaderMap::new();
    let dogs = || {
        [None, Some(0), Some(4)]
            .into_iter()
            .map(|age_years| DogRecord {
                dog_id: 1,
                name: "モカ".into(),
                breed: String::new(),
                age_years,
                sex: String::new(),
            })
            .collect::<Vec<_>>()
    };
    let mut all = dogs();
    adapt_dogs_for_legacy_ios(&headers, &mut all);
    assert_eq!(all.len(), 3);
    headers.insert(
        axum::http::header::USER_AGENT,
        "FieldCafeStaff/1 CFNetwork/123 Darwin/23".parse().unwrap(),
    );
    let mut legacy = dogs();
    adapt_dogs_for_legacy_ios(&headers, &mut legacy);
    assert_eq!(legacy.len(), 2);
    assert_eq!(legacy[0].age_years, Some(0));
    headers.insert("x-field-cafe-nullable-dog-age", "1".parse().unwrap());
    adapt_dogs_for_legacy_ios(&headers, &mut all);
    assert_eq!(all.len(), 3);
    assert_eq!(all[0].age_years, None);
}
