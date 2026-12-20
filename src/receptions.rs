//! ドッグラン受付の登録と参照。
//!
//! 画面側のチェックとは独立に、ここだけで受付が成立するかを判断する。
//! 画面を経由しないリクエストでも、保存される値は同じ条件を満たす。
//!
//! Customers, subjects and consent answers are registered through Field membership.
//! Cafe keeps its dog snapshots and visit records locally.
//! お客さま本体は TACHYON Field の顧客台帳に置き、こちらは愛犬と来場受付だけを
//! 持つ。Field は候補を返すだけで名寄せしないため、同じお客さまかどうかの判断は
//! [`find_customer`] が行う。

use axum::{
    extract::{rejection::JsonRejection, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{DateTime, FixedOffset, NaiveDate, SecondsFormat, SubsecRound};
use serde::{Deserialize, Serialize};

use crate::{
    clock,
    customers::{exact_contact_candidates, ExactContact},
    db::{self, Db},
    field::{Customer, CustomerInput, FieldCredentials},
    gateway::{resolve_credentials, ApiError},
    limits::LIMITS,
    pricing,
    records::{self, ReceptionRecord, ReceptionRow, RECEPTION_SELECT},
    rules, AppState,
};

const MAX_NAME_LEN: usize = 100;
pub(crate) const MAX_EMAIL_LEN: usize = 254;
pub(crate) const MAX_DOG_TEXT_LEN: usize = 60;
const SEXES: [&str; 2] = ["male", "female"];

/// 受付番号の採番が他端末と競合したときの再試行回数。
pub(crate) const MAX_PERSIST_ATTEMPTS: usize = 3;

const DEFAULT_LIST_LIMIT: u32 = 50;
const MAX_LIST_LIMIT: u32 = 200;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceptionRequest {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub acknowledged_missing_fields: Vec<String>,
    pub owner: OwnerInput,
    pub dogs: Vec<DogInput>,
    pub confirmed_rules: Vec<String>,
    #[serde(default)]
    pub field_consents: Vec<FieldConsentAnswer>,
    #[serde(default)]
    pub plan_id: Option<String>,
    #[serde(default)]
    pub confirmed_customer_id: Option<String>,
    #[serde(default)]
    pub confirmed_subject_ids: Option<Vec<Option<String>>>,
    #[serde(default)]
    pub confirmed_credential_ids: Option<Vec<String>>,
    #[serde(default)]
    pub new_credentials: Vec<NewCredentialInput>,
    #[serde(default)]
    pub credential_updates: Vec<CredentialUpdateInput>,
}

/// Staff-entered document information. Dog index refers to the reception, not Field.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewCredentialInput {
    pub dog_index: usize,
    pub kind: String,
    pub label: String,
    pub issued_on: Option<String>,
    pub expires_on: Option<String>,
    #[serde(default)]
    pub verified: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialUpdateInput {
    pub id: String,
    pub expected_updated_at: String,
    pub label: String,
    pub issued_on: Option<String>,
    pub expires_on: Option<String>,
    pub verified: Option<bool>,
}

/// The exact Field wording the guest reviewed, plus their answer.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldConsentAnswer {
    pub consent_key: String,
    pub terms_version: String,
    pub label: String,
    pub body: Option<String>,
    pub accepted: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerInput {
    #[serde(default)]
    pub birth_date: Option<String>,
    #[serde(default)]
    pub sex: Option<String>,
    #[serde(default)]
    pub custom_fields: crate::reception_definition::Values,
    pub name: String,
    #[serde(default)]
    pub name_kana: String,
    #[serde(default)]
    pub phone: String,
    pub email: Option<String>,
    pub address: Option<OwnerAddress>,
}

/// Structured address accepted by the existing Field customer API.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerAddress {
    /// ISO 3166-1 alpha-2. Addresses saved before the country was asked have
    /// none and are Japanese.
    #[serde(default = "home_country", deserialize_with = "country_or_home")]
    pub country: String,
    #[serde(alias = "postal_code")]
    pub postal_code: String,
    pub state: String,
    pub city: String,
    pub address1: String,
    pub address2: Option<String>,
}

pub const HOME_COUNTRY: &str = "JP";

fn home_country() -> String {
    HOME_COUNTRY.to_owned()
}

/// Field answers `"country": null` for an address recorded before it kept one.
fn country_or_home<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    Ok(Option::<String>::deserialize(deserializer)?
        .filter(|country| !country.trim().is_empty())
        .unwrap_or_else(home_country))
}

impl OwnerAddress {
    /// A Japanese address keeps the postal code and prefecture it always
    /// needed. Elsewhere only the city and the street are sure to exist: the
    /// postal code and the state are taken as written when given, since what
    /// each country requires is checked on the reception screen.
    fn validate(self) -> Result<Self, String> {
        let country = self.country.trim().to_ascii_uppercase();
        if country.len() != 2 || !country.bytes().all(|b| b.is_ascii_uppercase()) {
            return Err("国を選んでください。".to_owned());
        }
        let (postal_code, state) = if country == HOME_COUNTRY {
            let postal_code = required(&self.postal_code, "郵便番号", 8)?;
            if !postal_code.chars().all(|c| c.is_ascii_digit() || c == '-')
                || !(postal_code.len() == 7 && postal_code.chars().all(|c| c.is_ascii_digit())
                    || postal_code.len() == 8
                        && postal_code.as_bytes()[3] == b'-'
                        && postal_code.chars().filter(char::is_ascii_digit).count() == 7)
            {
                return Err("郵便番号は7桁の数字で入力してください。".to_owned());
            }
            (
                postal_code.replace('-', ""),
                required(&self.state, "都道府県", 100)?,
            )
        } else {
            let postal_code = optional(Some(&self.postal_code), "郵便番号", 12)?
                .unwrap_or_default()
                .to_ascii_uppercase();
            if !postal_code
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == ' ' || c == '-')
            {
                return Err("郵便番号は英数字で入力してください。".to_owned());
            }
            (
                postal_code,
                optional(Some(&self.state), "州・地域", 100)?.unwrap_or_default(),
            )
        };
        Ok(Self {
            country,
            postal_code,
            state,
            city: required(&self.city, "市区町村", 100)?,
            address1: required(&self.address1, "番地", 255)?,
            address2: optional(self.address2.as_deref(), "建物名・部屋番号", 255)?,
        })
    }
}

/// 年齢は `i64` で受ける。`u8` で受けると範囲外の値が serde の英語エラーになり、
/// そのまま来場者の画面へ出てしまうため、型ではなく検証で弾く。
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DogInput {
    #[serde(default)]
    pub birth_date: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub custom_fields: crate::reception_definition::Values,
    pub name: String,
    pub breed: String,
    pub age_years: Option<i64>,
    #[serde(default)]
    pub sex: String,
}

#[derive(Debug, Default)]
pub struct ValidOwner {
    pub birth_date: Option<String>,
    pub sex: Option<String>,
    pub custom_fields: crate::reception_definition::Values,
    pub name: String,
    pub name_kana: String,
    pub phone: String,
    pub email: Option<String>,
    pub address: Option<OwnerAddress>,
}

#[derive(Debug)]
pub struct ValidDog {
    pub birth_date: Option<String>,
    pub note: Option<String>,
    pub custom_fields: crate::reception_definition::Values,
    pub name: String,
    pub breed: String,
    pub age_years: Option<u8>,
    pub sex: String,
}

#[derive(Debug)]
pub struct ValidReception {
    pub acknowledged_missing_fields: Vec<String>,
    pub owner: ValidOwner,
    pub dogs: Vec<ValidDog>,
    pub confirmed_rules: Vec<&'static str>,
    pub field_consents: Vec<FieldConsentAnswer>,
    pub total_amount: u32,
    pub plan_id: Option<String>,
    pub confirmed_customer_id: Option<String>,
    pub confirmed_subject_ids: Option<Vec<Option<String>>>,
    pub confirmed_credential_ids: Option<Vec<String>>,
    pub new_credentials: Vec<NewCredentialInput>,
    pub credential_updates: Vec<CredentialUpdateInput>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateReceptionResponse {
    pub status: &'static str,
    #[serde(flatten)]
    pub reception: ReceptionRecord,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceptionListResponse {
    pub receptions: Vec<ReceptionRecord>,
    pub has_more: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    pub limit: Option<u32>,
    pub customer_id: Option<String>,
    pub date: Option<NaiveDate>,
    pub query: Option<String>,
    pub before_received_at: Option<chrono::NaiveDateTime>,
    pub before_id: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FieldDirectQuery {
    pub date: NaiveDate,
}

/// Field の画面で直接登録され、このアプリの受付票がない利用受付。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldDirectReception {
    pub usage_reception_id: String,
    pub received_at: String,
    pub customer_id: Option<String>,
    pub customer_name: String,
    pub dog_names: Vec<String>,
    pub note: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldDirectListResponse {
    pub receptions: Vec<FieldDirectReception>,
}

/// 指定した営業日に Field へ直接登録された利用受付を返す。
///
/// このアプリが送った受付は `field_usage_id` で見分けて除く。残るのは Field の
/// 画面などで登録された分で、店頭で Field と件数を突き合わせるために見せる。
pub async fn list_field_direct_receptions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<FieldDirectQuery>,
) -> Result<Json<FieldDirectListResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let day_start = |date: NaiveDate| {
        date.and_hms_opt(0, 0, 0)
            .and_then(|start| start.and_local_timezone(clock::jst()).single())
            .map(|start| start.with_timezone(&chrono::Utc))
    };
    let (Some(from), Some(until)) = (
        day_start(query.date),
        query.date.succ_opt().and_then(day_start),
    ) else {
        return Err(ApiError::bad_request("受付日を確認できません。"));
    };
    let recorded = state
        .field
        .list_usage_receptions(credentials.as_field(), from, until)
        .await?;
    if recorded.is_empty() {
        return Ok(Json(FieldDirectListResponse { receptions: vec![] }));
    }

    let mut builder =
        sqlx::QueryBuilder::new("SELECT field_usage_id FROM receptions WHERE tenant_id = ");
    builder
        .push_bind(credentials.tenant_id().to_owned())
        .push(" AND field_usage_id IN (");
    let mut ids = builder.separated(", ");
    for reception in &recorded {
        ids.push_bind(reception.id.clone());
    }
    builder.push(")");
    let issued: std::collections::HashSet<String> = builder
        .build_query_scalar()
        .fetch_all(&state.pool)
        .await?
        .into_iter()
        .collect();

    let mut receptions: Vec<FieldDirectReception> = recorded
        .into_iter()
        .filter(|reception| !issued.contains(&reception.id))
        .map(|reception| FieldDirectReception {
            usage_reception_id: reception.id,
            received_at: reception
                .received_at
                .with_timezone(&clock::jst())
                .to_rfc3339_opts(SecondsFormat::Millis, false),
            customer_id: reception.customer_id,
            customer_name: reception.customer_name.unwrap_or_default(),
            dog_names: reception
                .subjects
                .into_iter()
                .map(|subject| subject.name)
                .collect(),
            note: reception.note,
        })
        .collect();
    receptions.sort_by(|a, b| b.received_at.cmp(&a.received_at));
    Ok(Json(FieldDirectListResponse { receptions }))
}

pub async fn create_reception(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<ReceptionRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<CreateReceptionResponse>), ApiError> {
    let Json(request) = payload.map_err(|rejection| {
        ApiError::invalid_reception("受付内容を読み取れませんでした。入力内容をご確認ください。")
            .with_source(anyhow::Error::new(rejection))
    })?;

    let credentials = resolve_credentials(&state, &headers).await?;
    let record =
        crate::pre_receptions::confirm_staff_reception(&state, credentials.as_field(), request)
            .await?;

    Ok((
        StatusCode::CREATED,
        Json(CreateReceptionResponse {
            status: "accepted",
            reception: record,
        }),
    ))
}

pub async fn list_receptions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ListQuery>,
) -> Result<Json<ReceptionListResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let limit = list_limit(query.limit)?;

    let mut builder = sqlx::QueryBuilder::new(RECEPTION_SELECT);
    // 店舗の外は見えない。以降の条件はこの中の絞り込みでしかない。
    builder
        .push(" WHERE r.tenant_id = ")
        .push_bind(credentials.tenant_id().to_owned())
        .push(" AND r.field_usage_request IS NULL");
    if let Some(customer_id) = &query.customer_id {
        builder
            .push(" AND r.field_customer_id = ")
            .push_bind(customer_id);
    }
    if let Some(date) = query.date {
        builder.push(" AND r.business_date = ").push_bind(date);
    }
    if let Some(term) = query
        .query
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if term.chars().count() > 100 {
            return Err(ApiError::bad_request(
                "検索語は100文字以内で入力してください。",
            ));
        }
        let escaped = term
            .replace('!', "!!")
            .replace('%', "!%")
            .replace('_', "!_");
        let pattern = format!("%{escaped}%");
        builder
            .push(" AND (r.customer_name LIKE ")
            .push_bind(pattern.clone())
            .push(" ESCAPE '!' OR r.customer_phone LIKE ")
            .push_bind(pattern.clone())
            .push(" ESCAPE '!' OR r.reception_number LIKE ")
            .push_bind(pattern.clone())
            // 愛犬の名前でも探せる。受付に紐づく犬だけを見るので、店舗の外へは広がらない。
            .push(
                " ESCAPE '!' OR EXISTS (SELECT 1 FROM reception_dogs rd \
                 JOIN dogs d ON d.id = rd.dog_id \
                 WHERE rd.reception_id = r.id AND d.name LIKE ",
            )
            .push_bind(pattern)
            .push(" ESCAPE '!')");
        if term.chars().all(|value| {
            value.is_ascii_digit() || value.is_whitespace() || matches!(value, '-' | '(' | ')')
        }) {
            let digits = db::phone_key(term);
            if !digits.is_empty() {
                builder.push(" OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(r.customer_phone, '-', ''), ' ', ''), '　', ''), '(', ''), ')', '') LIKE ").push_bind(format!("%{digits}%"));
            }
        }
        builder.push(")");
    }
    match (query.before_received_at, query.before_id) {
        (Some(at), Some(id)) => {
            builder
                .push(" AND (r.received_at < ")
                .push_bind(at)
                .push(" OR (r.received_at = ")
                .push_bind(at)
                .push(" AND r.id < ")
                .push_bind(id)
                .push("))");
        }
        (None, None) => {}
        _ => return Err(ApiError::bad_request("受付一覧の続きを確認できません。")),
    }
    builder.push(" ORDER BY r.received_at DESC, r.id DESC LIMIT ");
    builder.push_bind(limit + 1);

    let mut rows: Vec<ReceptionRow> = builder.build_query_as().fetch_all(&state.pool).await?;
    let has_more = rows.len() > limit as usize;
    if has_more {
        rows.pop();
    }
    let receptions = records::attach_dogs(&state.pool, rows).await?;

    Ok(Json(ReceptionListResponse {
        receptions,
        has_more,
    }))
}

pub fn list_limit(requested: Option<u32>) -> Result<u32, ApiError> {
    match requested {
        None => Ok(DEFAULT_LIST_LIMIT),
        Some(0) => Err(ApiError::bad_request("limit は1以上で指定してください。")),
        Some(limit) if limit > MAX_LIST_LIMIT => Err(ApiError::bad_request(format!(
            "limit は{MAX_LIST_LIMIT}以下で指定してください。"
        ))),
        Some(limit) => Ok(limit),
    }
}

/// 受付内容の検証。エラーはそのまま来場者へ表示できる日本語にする。
pub fn validate(
    request: ReceptionRequest,
    at: DateTime<FixedOffset>,
) -> Result<ValidReception, String> {
    validate_inner(
        request,
        true,
        false,
        |owner| validate_owner(owner, true, true),
        at,
    )
}

/// The public form can collect kana, but staff can fill it in at confirmation
/// when the tenant requires it. The public form keeps its phone and dog checks.
///
/// 店舗が Field に確認事項を登録していると、スマートフォンはそちらに同意し、
/// 固定の確認事項は空で届く。どちらで揃えるべきかは店舗の設定を読む
/// `pre_receptions::create_pre_reception` が確かめる。
pub fn validate_public(
    request: ReceptionRequest,
    at: DateTime<FixedOffset>,
) -> Result<ValidReception, String> {
    validate_inner(
        request,
        true,
        true,
        |owner| validate_owner(owner, true, false),
        at,
    )
}

pub(crate) fn validate_public_returning_lookup(
    request: ReceptionRequest,
    at: DateTime<FixedOffset>,
) -> Result<ValidReception, String> {
    validate_inner(
        request,
        true,
        true,
        |owner| {
            let mut validated = ValidOwner::default();
            match ExactContact::from_returning_owner(&owner)? {
                ExactContact::Phone(phone) => validated.phone = phone,
                ExactContact::Email(email) => validated.email = Some(email),
                ExactContact::NameKana(_) => {
                    validated.name_kana = owner.name_kana.trim().to_owned()
                }
            }
            Ok(validated)
        },
        at,
    )
}

pub fn validate_dynamic(
    request: ReceptionRequest,
    at: DateTime<FixedOffset>,
) -> Result<ValidReception, String> {
    validate_inner(
        request,
        false,
        true,
        |owner| validate_owner(owner, false, false),
        at,
    )
}

fn validate_inner(
    request: ReceptionRequest,
    legacy: bool,
    rules_replaceable: bool,
    validate_owner_input: impl FnOnce(OwnerInput) -> Result<ValidOwner, String>,
    at: DateTime<FixedOffset>,
) -> Result<ValidReception, String> {
    let Some(total_amount) = pricing::amount_for(request.dogs.len(), at) else {
        return Err(format!(
            "ご利用いただけるのは愛犬{}頭です。頭数を選び直してください。",
            pricing::accepted_dog_counts_label()
        ));
    };

    let missing = request.acknowledged_missing_fields;
    if missing.iter().any(|key| {
        matches!(
            key.as_str(),
            "customer_phone" | "customer_name" | "subject_name"
        )
    }) || (legacy
        && missing.iter().any(|key| {
            !rules_replaceable
                || !matches!(
                    key.as_str(),
                    "customer_name_kana"
                        | "customer_email"
                        | "customer_address"
                        | "customer_birth_date"
                        | "subject_birth_date"
                        | "customer_subject.breed"
                        | "customer_subject.age"
                        | "subject_sex"
                )
        }))
        || missing.len() > 256
        || missing.iter().any(|key| key.is_empty() || key.len() > 160)
    {
        return Err("未入力の項目を確認してください。".into());
    }
    let owner = validate_owner_input(request.owner)?;
    let dogs = request
        .dogs
        .into_iter()
        .enumerate()
        .map(|(index, dog)| validate_dog(index, dog, legacy, &missing))
        .collect::<Result<Vec<_>, _>>()?;
    let confirmed_rules = if !rules_replaceable {
        rules::validate(&request.confirmed_rules)?
    } else {
        rules::validate_unless_replaced(&request.confirmed_rules)?
    };

    Ok(ValidReception {
        acknowledged_missing_fields: missing,
        owner,
        dogs,
        confirmed_rules,
        field_consents: request.field_consents,
        plan_id: request.plan_id,
        confirmed_customer_id: request.confirmed_customer_id,
        confirmed_subject_ids: request.confirmed_subject_ids,
        confirmed_credential_ids: request.confirmed_credential_ids,
        new_credentials: request.new_credentials,
        credential_updates: request.credential_updates,
        total_amount,
    })
}

fn validate_owner(
    owner: OwnerInput,
    legacy: bool,
    require_kana: bool,
) -> Result<ValidOwner, String> {
    let name = required(&owner.name, "お名前", MAX_NAME_LEN)?;
    let name_kana = if require_kana {
        required(&owner.name_kana, "ふりがな", MAX_NAME_LEN)?
    } else {
        optional(Some(&owner.name_kana), "ふりがな", MAX_NAME_LEN)?.unwrap_or_default()
    };
    let phone = if legacy {
        required(&owner.phone, "電話番号", 20)?
    } else {
        optional(Some(&owner.phone), "電話番号", 20)?.unwrap_or_default()
    };

    let phone = if phone.is_empty() {
        phone
    } else {
        crate::limits::normalize_phone(&phone).ok_or_else(|| {
            format!(
                "電話番号は市外局番からの{}桁または{}桁の数字で入力してください（ハイフン可）。海外の番号は「+」と国番号から入力してください。",
                LIMITS.phone_digits.min, LIMITS.phone_digits.max
            )
        })?
    };

    let email = optional(owner.email.as_deref(), "メールアドレス", MAX_EMAIL_LEN)?;
    if let Some(email) = &email {
        if !is_email_like(email) {
            return Err("メールアドレスの形式をご確認ください。".to_owned());
        }
    }

    crate::reception_definition::validate_date(owner.birth_date.as_deref())?;
    Ok(ValidOwner {
        birth_date: optional(owner.birth_date.as_deref(), "生年月日", 10)?,
        sex: optional(owner.sex.as_deref(), "性別", 16)?,
        custom_fields: normalize_custom(owner.custom_fields),
        name,
        name_kana,
        phone,
        email,
        address: owner.address.map(OwnerAddress::validate).transpose()?,
    })
}

fn validate_dog(
    index: usize,
    dog: DogInput,
    legacy: bool,
    missing: &[String],
) -> Result<ValidDog, String> {
    let position = index + 1;
    let name = required(
        &dog.name,
        &format!("{position}頭目の愛犬のお名前"),
        MAX_DOG_TEXT_LEN,
    )?;
    let breed =
        if dog.breed.trim().is_empty() && missing.iter().any(|k| k == "customer_subject.breed") {
            String::new()
        } else {
            required(
                &dog.breed,
                &format!("{position}頭目の犬種"),
                MAX_DOG_TEXT_LEN,
            )?
        };
    let age_years = match dog.age_years {
        None if missing.iter().any(|k| k == "customer_subject.age") => None,
        Some(age) if LIMITS.dog_age_years.contains(age) => {
            Some(u8::try_from(age).map_err(|_| format!("{position}頭目の年齢をご確認ください。"))?)
        }
        _ => {
            return Err(format!(
                "{position}頭目の年齢は{}〜{}歳の範囲で入力してください。",
                LIMITS.dog_age_years.min, LIMITS.dog_age_years.max
            ))
        }
    };

    let sex = dog.sex.trim().to_owned();
    if ((legacy && !missing.iter().any(|k| k == "subject_sex")) || !sex.is_empty())
        && !SEXES.contains(&sex.as_str())
    {
        return Err(format!("{position}頭目の性別を選択してください。"));
    }

    crate::reception_definition::validate_date(dog.birth_date.as_deref())?;
    Ok(ValidDog {
        birth_date: optional(dog.birth_date.as_deref(), "誕生日", 10)?,
        note: optional(dog.note.as_deref(), "備考", 2000)?,
        custom_fields: normalize_custom(dog.custom_fields),
        name,
        breed,
        age_years,
        sex,
    })
}

fn normalize_custom(
    values: crate::reception_definition::Values,
) -> crate::reception_definition::Values {
    values
        .into_iter()
        .filter(|(_, value)| {
            !value.is_null() && !value.as_str().is_some_and(|v| v.trim().is_empty())
        })
        .collect()
}

fn required(value: &str, label: &str, max_len: usize) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() {
        return Err(format!("{label}を入力してください。"));
    }
    if value.chars().count() > max_len {
        return Err(format!("{label}は{max_len}文字以内で入力してください。"));
    }
    Ok(value.to_owned())
}

fn optional(value: Option<&str>, label: &str, max_len: usize) -> Result<Option<String>, String> {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if value.chars().count() > max_len {
        return Err(format!("{label}は{max_len}文字以内で入力してください。"));
    }
    Ok(Some(value.to_owned()))
}

pub(crate) fn is_email_like(value: &str) -> bool {
    let mut parts = value.split('@');
    let (Some(local), Some(domain), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    !local.is_empty()
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && !value.contains(char::is_whitespace)
}

/// 氏名の比較キー。空白の入れ方だけが違う入力を同じ名前として扱う。
pub(crate) fn name_key(name: &str) -> String {
    name.chars().filter(|c| !c.is_whitespace()).collect()
}

pub(crate) fn reception_number(daily_number: u32) -> String {
    format!("RCP-{daily_number:04}")
}

pub fn validate_field_consents(
    items: &[crate::field::MembershipConsentItem],
    answers: &[FieldConsentAnswer],
) -> Result<(), String> {
    let mut seen = std::collections::HashSet::new();
    for answer in answers {
        let item = items
            .iter()
            .find(|item| item.consent_key == answer.consent_key)
            .ok_or_else(|| {
                "同意項目が変更されました。受付フォームを読み直してください。".to_owned()
            })?;
        if !seen.insert(&answer.consent_key)
            || item.terms_version != answer.terms_version
            || item.label != answer.label
            || item.body != answer.body
        {
            return Err("同意項目が変更されました。受付フォームを読み直してください。".to_owned());
        }
    }
    for item in items.iter().filter(|item| item.required) {
        if !answers
            .iter()
            .any(|answer| answer.consent_key == item.consent_key && answer.accepted)
        {
            return Err(format!("「{}」をご確認ください。", item.label));
        }
    }
    Ok(())
}

/// Staff reception and pre-reception confirmation share the Field write path.
#[cfg(test)]
async fn register_field_reception(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    reception: &ValidReception,
) -> Result<Customer, ApiError> {
    Ok(
        register_field_reception_for_pre_reception(state, credentials, reception, None, None)
            .await?
            .customer,
    )
}

pub(crate) struct RegisteredReception {
    customer: Customer,
    subject_ids: Vec<String>,
}

struct PreparedRegistration {
    input: serde_json::Value,
    existing_customer: Option<Customer>,
    existing_subjects: Vec<crate::field::MembershipSubject>,
    definitions: Vec<crate::reception_definition::CustomField>,
}

/// 最終確認へ進む前に、確定時と同じ照合を行う。受付票・下書き・会員を作らない。
pub async fn validate_before_review(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<ReceptionRequest>, JsonRejection>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let Json(request) =
        payload.map_err(|_| ApiError::invalid_reception("受付内容を読み取れませんでした。"))?;
    let reception =
        validate_dynamic(request, state.config.now()).map_err(ApiError::invalid_reception)?;
    prepare_registration(&state, credentials.as_field(), &reception, true, None).await?;
    Ok(Json(serde_json::json!({"valid": true})))
}

async fn prepare_registration(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    reception: &ValidReception,
    staged: bool,
    matched_customer: Option<Customer>,
) -> Result<PreparedRegistration, ApiError> {
    let items = state.field.membership_consent_items(credentials).await?;
    if items.is_empty() && reception.confirmed_rules.is_empty() {
        return Err(ApiError::invalid_reception(
            "ご利用前の確認事項をすべてご確認ください。",
        ));
    }
    validate_field_consents(&items, &reception.field_consents)
        .map_err(ApiError::invalid_reception)?;
    let mut definition = crate::reception_definition::load(&state.field, credentials).await?;
    // Apply the acknowledged omissions only to this copy of the live sheet.
    for field in &mut definition.reception_fields {
        if reception
            .acknowledged_missing_fields
            .contains(&field.field_key)
        {
            field.required = false;
        }
    }
    for field in &mut definition.custom_field_definitions {
        if reception
            .acknowledged_missing_fields
            .contains(&format!("{}.{}", field.entity_type, field.field_key))
        {
            field.required = false;
        }
    }
    definition
        .validate(reception)
        .map_err(ApiError::invalid_reception)?;
    let existing_customer = match matched_customer {
        Some(customer) => Some(customer),
        None => {
            find_customer(
                state,
                credentials,
                &reception.owner,
                reception.confirmed_customer_id.as_deref(),
            )
            .await?
        }
    };
    let membership = match &existing_customer {
        Some(customer) => Some(
            state
                .field
                .customer_membership(credentials, &customer.id)
                .await?,
        ),
        None => None,
    };
    let active_plan = membership
        .as_ref()
        .and_then(|value| value.active_plan.as_ref());
    let plan_field = definition
        .reception_fields
        .iter()
        .find(|field| field.field_key == "plan" && field.enabled);
    let credential_field = definition
        .reception_fields
        .iter()
        .find(|field| field.field_key == "credential" && field.enabled);
    let membership_confirmation = plan_field.is_some() || credential_field.is_some();
    if let Some(customer) = &existing_customer {
        if membership_confirmation
            && reception.confirmed_customer_id.as_deref() != Some(customer.id.as_str())
        {
            return Err(ApiError::invalid_reception(
                "既存会員の本人をスタッフが確認して選択してください。",
            ));
        }
    } else if reception.confirmed_customer_id.is_some() {
        return Err(ApiError::invalid_reception(
            "選択した顧客を確認できません。もう一度選択してください。",
        ));
    }
    let requested_plan = reception
        .plan_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    if requested_plan.is_some() && plan_field.is_none() {
        return Err(ApiError::invalid_reception(
            "この店舗では会員プランの入力が有効ではありません。",
        ));
    }
    if let (Some(existing), Some(requested)) = (active_plan, requested_plan) {
        if existing.id != requested {
            return Err(ApiError::invalid_reception(
                "登録済みの会員プランと異なります。Field で契約内容を確認してください。",
            ));
        }
    }
    if plan_field.is_some_and(|field| field.required)
        && active_plan.is_none()
        && requested_plan.is_none()
    {
        return Err(ApiError::invalid_reception(
            "会員プランを選択してください。",
        ));
    }
    let new_plan = if active_plan.is_none() {
        match requested_plan {
            Some(id) => {
                let plan = definition
                    .membership_plans
                    .iter()
                    .find(|plan| plan.id == id)
                    .ok_or_else(|| {
                        ApiError::invalid_reception("選択した会員プランを確認できません。")
                    })?;
                if plan.fee_jpy != Some(0) {
                    return Err(ApiError::invalid_reception("料金がある、または料金未確認のプランは Field で会計と登録を確認してください。"));
                }
                Some(plan.id.as_str())
            }
            None => None,
        }
    } else {
        None
    };
    if new_plan.is_some() && !staged {
        return Err(ApiError::invalid_reception("この受付では会員プランを安全に登録できません。Field でプランを登録してから受付してください。"));
    }
    if new_plan.is_some() && !state.config.field_plan_guard_verified {
        return Err(ApiError::invalid_reception("Field のプラン重複防止を確認できないため、Field でプランを登録してから受付してください。"));
    }
    if active_plan.is_some() && plan_field.is_some() && !state.config.field_existing_plan_verified {
        return Err(ApiError::invalid_reception(
            "Field の登録済みプラン確認を利用できません。Field で確認してください。",
        ));
    }
    let reuse_plan_id = active_plan
        .filter(|_| plan_field.is_some())
        .map(|plan| plan.id.clone());
    let membership_credentials = membership.as_ref().map(|value| &value.credentials);
    let chosen_credentials = reception
        .confirmed_credential_ids
        .as_deref()
        .unwrap_or_default();
    if (!chosen_credentials.is_empty() || !reception.new_credentials.is_empty())
        && credential_field.is_none()
    {
        return Err(ApiError::invalid_reception(
            "この店舗では証明書の確認が有効ではありません。",
        ));
    }
    if credential_field.is_some_and(|field| field.required)
        && chosen_credentials.is_empty()
        && reception.new_credentials.is_empty()
    {
        return Err(ApiError::invalid_reception(
            "証明書を確認してください。登録がない場合は Field で登録してください。",
        ));
    }
    if !chosen_credentials.is_empty() && !state.config.field_existing_credential_verified {
        return Err(ApiError::invalid_reception(
            "Field の登録済み証明書確認を利用できません。Field で確認してください。",
        ));
    }
    let mut seen_credentials = std::collections::HashSet::new();
    for id in chosen_credentials {
        let credential = membership_credentials.and_then(|values| {
            values
                .iter()
                .find(|value| value.id == *id && !value.archived)
        });
        if !seen_credentials.insert(id)
            || credential.is_none_or(|value| {
                value.subject_id.as_ref().is_some_and(|subject_id| {
                    !reception
                        .confirmed_subject_ids
                        .as_ref()
                        .is_some_and(|choices| {
                            choices
                                .iter()
                                .any(|choice| choice.as_ref() == Some(subject_id))
                        })
                })
            })
        {
            return Err(ApiError::invalid_reception(
                "選択した証明書と愛犬を確認してください。",
            ));
        }
    }
    if !reception.credential_updates.is_empty() {
        if !staged || !state.config.field_credential_update_verified {
            return Err(ApiError::invalid_reception(
                "Field の証明書更新を確認できません。Field で更新してください。",
            ));
        }
        let mut seen = std::collections::HashSet::new();
        for update in &reception.credential_updates {
            let credential = membership_credentials.and_then(|values| {
                values
                    .iter()
                    .find(|value| value.id == update.id && !value.archived)
            });
            if !seen.insert(&update.id)
                || !chosen_credentials.contains(&update.id)
                || credential.is_none_or(|value| {
                    value.updated_at.as_deref() != Some(update.expected_updated_at.as_str())
                })
            {
                return Err(ApiError::invalid_reception(
                    "証明書の内容が変わりました。確認し直してください。",
                ));
            }
            required(&update.label, "証明書名", MAX_NAME_LEN)
                .map_err(ApiError::invalid_reception)?;
            crate::reception_definition::validate_date(update.issued_on.as_deref())
                .map_err(ApiError::invalid_reception)?;
            crate::reception_definition::validate_date(update.expires_on.as_deref())
                .map_err(ApiError::invalid_reception)?;
        }
    }
    let existing_subjects = membership.map(|value| value.subjects).unwrap_or_default();
    if membership_confirmation && existing_customer.is_some() {
        let choices = reception.confirmed_subject_ids.as_ref().ok_or_else(|| {
            ApiError::invalid_reception("愛犬ごとに登録済みの愛犬か新規登録かを確認してください。")
        })?;
        if choices.len() != reception.dogs.len() {
            return Err(ApiError::invalid_reception(
                "愛犬の選択を確認してください。",
            ));
        }
        let mut selected = std::collections::HashSet::new();
        for (dog, choice) in reception.dogs.iter().zip(choices) {
            if let Some(id) = choice {
                if !selected.insert(id)
                    || !existing_subjects
                        .iter()
                        .any(|s| s.id == *id && s.subject_type == "dog" && !s.archived)
                {
                    return Err(ApiError::invalid_reception(
                        "選択した愛犬を確認できません。もう一度選択してください。",
                    ));
                }
            } else if existing_subjects.iter().any(|s| {
                !s.archived && s.subject_type == "dog" && name_key(&s.name) == name_key(&dog.name)
            }) {
                return Err(ApiError::invalid_reception(
                    "同じ名前の愛犬が登録されています。登録済みの愛犬を確認してください。",
                ));
            }
        }
    } else if reception.confirmed_subject_ids.is_some() {
        return Err(ApiError::invalid_reception("愛犬の選択を確認できません。"));
    }
    let creating_subject = reception
        .confirmed_subject_ids
        .as_ref()
        .is_some_and(|choices| choices.iter().any(Option::is_none));
    if creating_subject && !state.config.field_subject_guard_verified {
        return Err(ApiError::invalid_reception(
            "Field の愛犬重複防止を確認できません。Field で確認してください。",
        ));
    }
    if !reception.new_credentials.is_empty() {
        if !staged {
            return Err(ApiError::invalid_reception(
                "証明書の新規登録は事前受付の確定時に行うか、Field で登録してください。",
            ));
        }
        if !state.config.field_credential_guard_verified
            || !state.config.field_subject_guard_verified
        {
            return Err(ApiError::invalid_reception(
                "Field の証明書と愛犬の重複防止を確認できません。Field で確認してください。",
            ));
        }
        let mut names = std::collections::HashSet::new();
        if reception
            .dogs
            .iter()
            .any(|dog| !names.insert(name_key(&dog.name)))
        {
            return Err(ApiError::invalid_reception(
                "愛犬の名前が重複しています。Field で確認してください。",
            ));
        }
    }
    let selected_subjects: Vec<&str> = reception
        .confirmed_subject_ids
        .as_deref()
        .unwrap_or_default()
        .iter()
        .filter_map(Option::as_deref)
        .collect();
    if !selected_subjects.is_empty() && !state.config.field_existing_subject_verified {
        return Err(ApiError::invalid_reception(
            "Field の登録済み愛犬確認を利用できません。Field で確認してください。",
        ));
    }
    let mut input = serde_json::json!({
        "channel": "kiosk",
        "subjects": membership_subjects(&reception.dogs, &existing_subjects, reception.confirmed_subject_ids.as_deref()),
        "consents": reception.field_consents.iter().map(|answer| serde_json::json!({
            "consentKey": answer.consent_key, "accepted": answer.accepted,
        })).collect::<Vec<_>>(),
    });
    if !reception.acknowledged_missing_fields.is_empty() {
        input["acknowledgedMissingFields"] =
            serde_json::json!(reception.acknowledged_missing_fields);
    }
    if !reception.new_credentials.is_empty() {
        let mut drafts = Vec::new();
        for credential in &reception.new_credentials {
            if credential.dog_index >= reception.dogs.len() {
                return Err(ApiError::invalid_reception(
                    "証明書の愛犬を確認してください。",
                ));
            }
            let kind = credential.kind.trim();
            if kind.is_empty()
                || kind.len() > 64
                || !kind.as_bytes()[0].is_ascii_lowercase()
                || !kind
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
            {
                return Err(ApiError::invalid_reception("証明書の種類コードは小文字の英字で始め、英小文字・数字・アンダースコアで入力してください。"));
            }
            let label = required(&credential.label, "証明書名", MAX_NAME_LEN)
                .map_err(ApiError::invalid_reception)?;
            crate::reception_definition::validate_date(credential.issued_on.as_deref())
                .map_err(ApiError::invalid_reception)?;
            crate::reception_definition::validate_date(credential.expires_on.as_deref())
                .map_err(ApiError::invalid_reception)?;
            let mut draft = serde_json::json!({"kind":kind, "label":label, "issuedOn":credential.issued_on.as_deref().filter(|value| !value.trim().is_empty()), "expiresOn":credential.expires_on.as_deref().filter(|value| !value.trim().is_empty()), "verified":credential.verified});
            let choice = reception
                .confirmed_subject_ids
                .as_ref()
                .and_then(|choices| choices.get(credential.dog_index))
                .and_then(Option::as_deref);
            if let Some(id) = choice {
                draft["subjectId"] = serde_json::json!(id);
            } else {
                let index = reception.confirmed_subject_ids.as_ref().map_or(
                    credential.dog_index,
                    |choices| {
                        choices[..credential.dog_index]
                            .iter()
                            .filter(|choice| choice.is_none())
                            .count()
                    },
                );
                draft["subjectIndex"] = serde_json::json!(index);
            }
            drafts.push(draft);
        }
        input["credentials"] = serde_json::json!(drafts);
        input["rejectDuplicateCredentials"] = serde_json::json!(true);
        input["rejectDuplicateSubjects"] = serde_json::json!(true);
    }
    if !reception.credential_updates.is_empty() {
        input["updateExistingCredentials"] = serde_json::json!(reception.credential_updates.iter().map(|update| serde_json::json!({
            "id":update.id, "expectedUpdatedAt":update.expected_updated_at, "label":update.label.trim(),
            "issuedOn":update.issued_on.as_deref().filter(|value| !value.trim().is_empty()),
            "expiresOn":update.expires_on.as_deref().filter(|value| !value.trim().is_empty()), "verified":update.verified,
        })).collect::<Vec<_>>());
    }
    if !chosen_credentials.is_empty() {
        input["reuseExistingCredentialIds"] = serde_json::json!(chosen_credentials);
    }
    if !selected_subjects.is_empty() {
        input["reuseExistingSubjectIds"] = serde_json::json!(selected_subjects);
    }
    if creating_subject {
        input["rejectDuplicateSubjects"] = serde_json::json!(true);
    }
    if let Some(plan_id) = new_plan {
        input["planId"] = serde_json::json!(plan_id);
        input["planIfAbsent"] = serde_json::json!(true);
    }
    if let Some(plan_id) = reuse_plan_id {
        input["reuseExistingPlanId"] = serde_json::json!(plan_id);
    }
    if let Some(customer) = &existing_customer {
        input["customerId"] = serde_json::json!(customer.id);
    } else {
        // Field validates and commits the customer, subjects and consents together.
        input["customer"] = serde_json::json!({
            "name": reception.owner.name, "nameKana": reception.owner.name_kana,
            "phone": reception.owner.phone, "email": reception.owner.email,
            "address": reception.owner.address,
            "birthDate": reception.owner.birth_date, "sex": reception.owner.sex,
        });
    }
    if existing_customer.is_none() {
        input["customerCustomFields"] = serde_json::json!(reception.owner.custom_fields);
    }
    Ok(PreparedRegistration {
        input,
        existing_customer,
        existing_subjects,
        definitions: definition.custom_field_definitions,
    })
}

pub(crate) async fn register_field_reception_for_pre_reception(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    reception: &ValidReception,
    pre_reception: Option<(u64, &str, serde_json::Value)>,
    matched_customer: Option<Customer>,
) -> Result<RegisteredReception, ApiError> {
    let PreparedRegistration {
        mut input,
        existing_customer,
        existing_subjects,
        definitions,
    } = prepare_registration(
        state,
        credentials,
        reception,
        pre_reception.is_some(),
        matched_customer,
    )
    .await?;
    // After this durable transition a network failure cannot safely make the
    // code reusable: Field may have committed despite a missing response.
    if let Some((id, tenant_id, request)) = pre_reception {
        if state.config.field_subject_guard_verified {
            input["rejectDuplicateSubjects"] = serde_json::json!(true);
        }
        if state.config.field_membership_replay_verified {
            input["requestKey"] = serde_json::json!(format!("cafe-pre-{}", uuid::Uuid::new_v4()));
        }
        let snapshot = serde_json::json!({
            "request": request,
            "totalAmount": reception.total_amount,
            "fieldInput": input,
            "replaySafe": state.config.field_membership_replay_verified,
            "existingCustomer": existing_customer,
            "existingSubjects": existing_subjects,
            "customFieldDefinitions": definitions,
        });
        let updated = sqlx::query("UPDATE pre_receptions SET status = 'uncertain', confirmation_snapshot = ? WHERE id = ? AND tenant_id = ? AND status = 'confirming'")
            .bind(sqlx::types::Json(&snapshot)).bind(id).bind(tenant_id).execute(&state.pool).await?;
        if updated.rows_affected() != 1 {
            return Err(ApiError::conflict(
                "事前受付の状態が変わりました。再読み込みしてください。",
            ));
        }
    }
    finish_prepared_registration(
        state,
        credentials,
        reception,
        input,
        existing_customer,
        existing_subjects,
        definitions,
    )
    .await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConfirmationSnapshot {
    pub(crate) request: ReceptionRequest,
    pub(crate) total_amount: u32,
    pub(crate) field_input: serde_json::Value,
    #[serde(default)]
    pub(crate) replay_safe: bool,
    pub(crate) existing_customer: Option<Customer>,
    pub(crate) existing_subjects: Vec<crate::field::MembershipSubject>,
    pub(crate) custom_field_definitions: Vec<crate::reception_definition::CustomField>,
}

pub(crate) async fn finish_prepared_registration(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    reception: &ValidReception,
    input: serde_json::Value,
    existing_customer: Option<Customer>,
    existing_subjects: Vec<crate::field::MembershipSubject>,
    definitions: Vec<crate::reception_definition::CustomField>,
) -> Result<RegisteredReception, ApiError> {
    let expected_key = input
        .get("requestKey")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    let registered = state.field.register_membership(credentials, input).await?;
    if expected_key.is_some() && registered.registration_request_key != expected_key {
        return Err(ApiError::conflict(
            "Field の登録結果で再送キーを確認できません。受付履歴を確認してください。",
        ));
    }
    let subject_ids = visit_subject_ids(reception, &registered.subjects)?;
    crate::reception_definition::save_existing_answers(
        state,
        credentials,
        reception,
        existing_customer.as_ref(),
        &existing_subjects,
        &definitions,
    )
    .await?;
    if let Some(existing) = existing_customer {
        if registered.customer.id != existing.id {
            return Err(ApiError::bad_request(
                "Fieldの受付結果と顧客が一致しません。スタッフへお知らせください。",
            ));
        }
        // Only provided values are updated; omitted address/email preserve the ledger.
        let customer = state
            .field
            .update_customer(
                credentials,
                &existing.id,
                CustomerInput {
                    name: &reception.owner.name,
                    name_kana: Some(reception.owner.name_kana.as_str()).filter(|v| !v.is_empty()),
                    phone: Some(reception.owner.phone.as_str()).filter(|v| !v.is_empty()),
                    email: reception.owner.email.as_deref(),
                    address: reception.owner.address.as_ref(),
                },
            )
            .await?;
        return Ok(RegisteredReception {
            customer,
            subject_ids,
        });
    }
    let mut customer = registered.customer;
    customer.name_kana = Some(reception.owner.name_kana.clone());
    Ok(RegisteredReception {
        customer,
        subject_ids,
    })
}

fn visit_subject_ids(
    reception: &ValidReception,
    subjects: &[crate::field::MembershipSubject],
) -> Result<Vec<String>, ApiError> {
    let mut ids = Vec::with_capacity(reception.dogs.len());
    for (index, dog) in reception.dogs.iter().enumerate() {
        let chosen = reception
            .confirmed_subject_ids
            .as_ref()
            .and_then(|choices| choices.get(index).and_then(Option::as_deref));
        let name = name_key(&dog.name);
        let mut matches = subjects.iter().filter(|subject| {
            subject.subject_type == "dog"
                && !subject.archived
                && chosen.map_or_else(|| name_key(&subject.name) == name, |id| subject.id == id)
        });
        let resolved = matches
            .next()
            .filter(|subject| matches.next().is_none() && !ids.contains(&subject.id))
            .ok_or_else(|| {
                ApiError::conflict("受付する愛犬を Field の登録情報から特定できませんでした。")
            })?;
        ids.push(resolved.id.clone());
    }
    ids.sort_unstable();
    Ok(ids)
}

fn membership_subjects(
    dogs: &[ValidDog],
    existing: &[crate::field::MembershipSubject],
    choices: Option<&[Option<String>]>,
) -> Vec<serde_json::Value> {
    let mut names: std::collections::HashSet<String> = existing
        .iter()
        .filter(|subject| subject.subject_type == "dog" && !subject.archived)
        .map(|subject| name_key(&subject.name))
        .collect();
    dogs.iter().enumerate().filter_map(|(index, dog)| {
        if let Some(choices) = choices {
            if choices[index].is_some() { return None; }
        } else if !names.insert(name_key(&dog.name)) { return None; }
        Some(serde_json::json!({
            "subjectType": "dog", "name": dog.name, "sex": if dog.sex.is_empty() { None } else { Some(&dog.sex) },
            "birthDate": dog.birth_date, "customFields": dog.custom_fields,
            "note": format!("{}\n犬種: {} / 受付時年齢: {}（{}）", dog.note.as_deref().unwrap_or_default(), dog.breed, dog.age_years.map(|age|format!("{age}歳")).unwrap_or_else(||"未入力".to_owned()), clock::business_date()),
        }))
    }).collect()
}

/// Field の顧客台帳から、この受付のお客さまを決める。
///
/// Field の検索は候補を返すだけで、決して名寄せしない（世帯で電話番号を共有する
/// 二人が別々の記録として残る前提）。従来の受付では電話番号と氏名で照合する。
/// スタッフが既存顧客を選んだ場合は、本人のメールアドレスでも照合できる。
async fn find_customer(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    owner: &ValidOwner,
    confirmed_id: Option<&str>,
) -> Result<Option<Customer>, ApiError> {
    let phone_key = db::phone_key(&owner.phone);
    let owner_name_key = name_key(&owner.name);
    if phone_key.is_empty() && !owner.phone.trim().is_empty() {
        return Err(ApiError::invalid_reception("電話番号を確認してください。"));
    }
    let by_phone = if phone_key.is_empty() {
        Vec::new()
    } else {
        exact_contact_candidates(state, credentials, ExactContact::Phone(phone_key)).await?
    };
    let mut matches = by_phone
        .into_iter()
        .map(|profile| profile.customer)
        .filter(|candidate| {
            name_key(&candidate.name) == owner_name_key
                && confirmed_id.is_none_or(|id| id == candidate.id)
        });
    let matched = matches.next();
    if matches.next().is_some() {
        return Err(ApiError::conflict(
            "同じ氏名と電話番号の顧客が複数います。顧客情報を確認してください。",
        ));
    }
    if let (None, Some(id), Some(email)) = (&matched, confirmed_id, owner.email.as_deref()) {
        let email = email.to_lowercase();
        return Ok(
            exact_contact_candidates(state, credentials, ExactContact::Email(email))
                .await?
                .into_iter()
                .map(|profile| profile.customer)
                .find(|candidate| {
                    candidate.id == id && name_key(&candidate.name) == owner_name_key
                }),
        );
    }
    Ok(matched)
}

/// 受付番号は営業日ごとの連番で採番する。他端末と競合したら採番からやり直す。
pub(crate) async fn persist_with_retry_for_pre_reception(
    pool: &Db,
    tenant_id: &str,
    registered: &RegisteredReception,
    reception: &ValidReception,
    pre_reception_id: u64,
) -> Result<u64, ApiError> {
    let mut last_error = None;

    for attempt in 1..=MAX_PERSIST_ATTEMPTS {
        match persist(pool, tenant_id, registered, reception, pre_reception_id).await {
            Ok(record) => return Ok(record),
            Err(error) if db::is_duplicate_entry(&error) && attempt < MAX_PERSIST_ATTEMPTS => {
                tracing::warn!(attempt, "reception numbering collided, retrying");
                last_error = Some(error);
            }
            Err(error) => return Err(error.into()),
        }
    }

    Err(ApiError::internal(last_error.expect(
        "retry loop records the last error before giving up",
    )))
}

async fn persist(
    pool: &Db,
    tenant_id: &str,
    registered: &RegisteredReception,
    reception: &ValidReception,
    pre_reception_id: u64,
) -> Result<u64, sqlx::Error> {
    let now = clock::now().trunc_subsecs(3);
    let business_date = now.date_naive();
    let customer = &registered.customer;

    let mut tx = pool.begin().await?;

    let mut dog_ids = Vec::with_capacity(reception.dogs.len());
    for dog in &reception.dogs {
        let existing: Option<(u64,)> = sqlx::query_as(
            "SELECT id FROM dogs WHERE tenant_id = ? AND field_customer_id = ? AND name = ?",
        )
        .bind(tenant_id)
        .bind(&customer.id)
        .bind(&dog.name)
        .fetch_optional(&mut *tx)
        .await?;

        let dog_id = match existing {
            Some((id,)) => {
                sqlx::query(
                    r"UPDATE dogs SET breed = COALESCE(NULLIF(?, ''), breed), age_years = COALESCE(?, age_years), sex = COALESCE(NULLIF(?, ''), sex), updated_at = ?
                      WHERE id = ?",
                )
                .bind(&dog.breed)
                .bind(dog.age_years)
                .bind(&dog.sex)
                .bind(now.naive_local())
                .bind(id)
                .execute(&mut *tx)
                .await?;
                id
            }
            None => sqlx::query(
                r"INSERT INTO dogs
                        (tenant_id, field_customer_id, name, breed, age_years, sex,
                         created_at, updated_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(tenant_id)
            .bind(&customer.id)
            .bind(&dog.name)
            .bind(&dog.breed)
            .bind(dog.age_years)
            .bind(&dog.sex)
            .bind(now.naive_local())
            .bind(now.naive_local())
            .execute(&mut *tx)
            .await?
            .last_insert_id(),
        };

        dog_ids.push(dog_id);
    }

    let (highest,): (u64,) = sqlx::query_as(
        "SELECT CAST(COALESCE(MAX(daily_number), 0) AS UNSIGNED) FROM receptions
         WHERE tenant_id = ? AND business_date = ?",
    )
    .bind(tenant_id)
    .bind(business_date)
    .fetch_one(&mut *tx)
    .await?;
    let daily_number = u32::try_from(highest + 1).unwrap_or(u32::MAX);
    let reception_number = reception_number(daily_number);
    let dog_count = u8::try_from(dog_ids.len()).unwrap_or(u8::MAX);
    let confirmed_rules = serde_json::to_string(&reception.confirmed_rules)
        .expect("rule ids are plain strings and always serialise");

    let reception_id = sqlx::query(
        r"INSERT INTO receptions
            (tenant_id, field_customer_id, business_date, daily_number, reception_number,
             dog_count, total_amount, confirmed_rules, received_at,
             customer_name, customer_name_kana, customer_phone)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(tenant_id)
    .bind(&customer.id)
    .bind(business_date)
    .bind(daily_number)
    .bind(&reception_number)
    .bind(dog_count)
    .bind(reception.total_amount)
    .bind(&confirmed_rules)
    .bind(now.naive_local())
    .bind(&reception.owner.name)
    .bind(&reception.owner.name_kana)
    .bind(&reception.owner.phone)
    .execute(&mut *tx)
    .await?
    .last_insert_id();

    for (position, dog_id) in dog_ids.iter().enumerate() {
        sqlx::query("INSERT INTO reception_dogs (reception_id, dog_id, position) VALUES (?, ?, ?)")
            .bind(reception_id)
            .bind(dog_id)
            .bind(u8::try_from(position).unwrap_or(u8::MAX))
            .execute(&mut *tx)
            .await?;
    }

    let request = serde_json::json!({
        "requestKey": format!("cafe-reception-{reception_id}"),
        "customerId": customer.id,
        "subjectIds": registered.subject_ids,
        "receivedAt": now.to_rfc3339_opts(SecondsFormat::Millis, false),
        "note": format!("Field Cafe 受付番号 {reception_number} / {dog_count}頭 / {}円", reception.total_amount),
    });
    sqlx::query("UPDATE receptions SET field_usage_request = ? WHERE id = ? AND tenant_id = ?")
        .bind(sqlx::types::Json(request))
        .bind(reception_id)
        .bind(tenant_id)
        .execute(&mut *tx)
        .await?;
    let updated = sqlx::query("UPDATE pre_receptions SET reception_id = ? WHERE id = ? AND tenant_id = ? AND status = 'uncertain' AND reception_id IS NULL")
        .bind(reception_id).bind(pre_reception_id).bind(tenant_id).execute(&mut *tx).await?;
    if updated.rows_affected() != 1 {
        return Err(sqlx::Error::Protocol(
            "pre-reception state changed before commit".into(),
        ));
    }

    tx.commit().await?;

    Ok(reception_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn treats_names_that_differ_only_in_spacing_as_the_same_person() {
        assert_eq!(name_key("山田 花子"), name_key("山田花子"));
        assert_eq!(name_key("山田　花子"), name_key("山田花子"));
        assert_ne!(name_key("山田花子"), name_key("山田太郎"));
    }

    #[test]
    fn formats_the_daily_number_as_a_reception_number() {
        assert_eq!(reception_number(1), "RCP-0001");
        assert_eq!(reception_number(42), "RCP-0042");
    }
}

#[cfg(test)]
mod address_tests {
    use super::*;

    fn address() -> OwnerAddress {
        OwnerAddress {
            country: "JP".into(),
            postal_code: "100-0001".into(),
            state: " 東京都 ".into(),
            city: "千代田区".into(),
            address1: "千代田1-1".into(),
            address2: Some(" ".into()),
        }
    }

    #[test]
    fn validates_and_normalizes_address() {
        let valid = address().validate().unwrap();
        assert_eq!(valid.postal_code, "1000001");
        assert_eq!(valid.state, "東京都");
        assert!(valid.address2.is_none());
        for postal_code in ["123", "12345678", "123--4567", "abc1234567"] {
            assert!(OwnerAddress {
                postal_code: postal_code.into(),
                ..address()
            }
            .validate()
            .is_err());
        }
        assert!(OwnerAddress {
            city: " ".into(),
            ..address()
        }
        .validate()
        .is_err());
        assert!(OwnerAddress {
            address1: " ".into(),
            ..address()
        }
        .validate()
        .is_err());
    }

    #[test]
    fn an_address_saved_before_the_country_was_asked_is_japanese() {
        for body in [
            serde_json::json!({"postalCode": "1000001", "state": "東京都", "city": "千代田区", "address1": "千代田1-1"}),
            serde_json::json!({"country": null, "postalCode": "1000001", "state": "東京都", "city": "千代田区", "address1": "千代田1-1"}),
        ] {
            let address: OwnerAddress = serde_json::from_value(body).unwrap();
            assert_eq!(address.country, "JP");
        }
    }

    #[test]
    fn takes_an_address_abroad_without_a_japanese_postal_code_or_prefecture() {
        let us = OwnerAddress {
            country: "us".into(),
            postal_code: "94105-1804".into(),
            state: "CA".into(),
            city: "San Francisco".into(),
            address1: "1 Market St".into(),
            address2: Some("Suite 300".into()),
        }
        .validate()
        .unwrap();
        assert_eq!(
            (us.country.as_str(), us.postal_code.as_str()),
            ("US", "94105-1804")
        );

        let hong_kong = OwnerAddress {
            country: "HK".into(),
            postal_code: String::new(),
            state: String::new(),
            city: "Central".into(),
            address1: "1 Queen's Road Central".into(),
            address2: None,
        }
        .validate()
        .unwrap();
        assert!(hong_kong.postal_code.is_empty() && hong_kong.state.is_empty());

        let uk = OwnerAddress {
            country: "GB".into(),
            postal_code: "sw1a 1aa".into(),
            state: String::new(),
            city: "London".into(),
            address1: "10 Downing Street".into(),
            address2: None,
        }
        .validate()
        .unwrap();
        assert_eq!(uk.postal_code, "SW1A 1AA");

        assert!(OwnerAddress {
            country: "Japan".into(),
            ..address()
        }
        .validate()
        .is_err());
        assert!(OwnerAddress {
            country: "US".into(),
            postal_code: "〒100".into(),
            ..address()
        }
        .validate()
        .is_err());
        assert!(OwnerAddress {
            country: "US".into(),
            city: " ".into(),
            ..address()
        }
        .validate()
        .is_err());
    }
}

#[cfg(test)]
mod field_reception_tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        extract::State,
        http::Request,
        response::IntoResponse,
        Json, Router,
    };
    use serde_json::{json, Value};
    use std::sync::{Arc, Mutex};

    fn item() -> crate::field::MembershipConsentItem {
        crate::field::MembershipConsentItem {
            consent_key: "terms".into(),
            label: "施設利用規約".into(),
            body: Some("テスト規約".into()),
            required: true,
            terms_version: "v2".into(),
            active: true,
        }
    }

    fn answer() -> FieldConsentAnswer {
        FieldConsentAnswer {
            consent_key: "terms".into(),
            label: "施設利用規約".into(),
            body: Some("テスト規約".into()),
            terms_version: "v2".into(),
            accepted: true,
        }
    }

    fn reception() -> ValidReception {
        let request: ReceptionRequest = serde_json::from_value(json!({
            "owner": {"name": "テスト 花子", "nameKana": "てすと はなこ", "phone": "090-1234-5678",
                "address": {"postalCode": "100-0001", "state": "東京都", "city": "千代田区", "address1": "千代田1-1"}},
            "dogs": [{"name": "モカ", "breed": "柴犬", "ageYears": 3, "sex": "female"}],
            "confirmedRules": ["vaccination", "health", "supervision", "manners"],
            "fieldConsents": [answer()],
        })).unwrap();
        validate(request, crate::clock::now()).unwrap()
    }

    #[test]
    fn missing_changed_duplicate_and_unknown_field_consents_are_rejected() {
        assert!(validate_field_consents(&[item()], &[answer()]).is_ok());
        assert!(validate_field_consents(&[item()], &[]).is_err());
        for changed in [
            FieldConsentAnswer {
                accepted: false,
                ..answer()
            },
            FieldConsentAnswer {
                terms_version: "v1".into(),
                ..answer()
            },
            FieldConsentAnswer {
                label: "別の規約".into(),
                ..answer()
            },
            FieldConsentAnswer {
                body: None,
                ..answer()
            },
            FieldConsentAnswer {
                consent_key: "unknown".into(),
                ..answer()
            },
        ] {
            assert!(validate_field_consents(&[item()], &[changed]).is_err());
        }
        assert!(validate_field_consents(&[item()], &[answer(), answer()]).is_err());
        assert!(validate_field_consents(
            &[crate::field::MembershipConsentItem {
                required: false,
                ..item()
            }],
            &[]
        )
        .is_ok());
    }

    #[derive(Default)]
    struct StubData {
        seen: Vec<(String, Value)>,
        customer: Option<Value>,
        customer_pages: Vec<Vec<Value>>,
        omit_customer_pagination: bool,
        subjects: Vec<Value>,
        fail_registration: bool,
        definitions: Vec<Value>,
        values: std::collections::BTreeMap<String, Value>,
    }
    type Stub = Arc<Mutex<StubData>>;

    async fn upstream(
        State(stub): State<Stub>,
        request: Request<Body>,
    ) -> axum::response::Response {
        assert_eq!(request.headers()["authorization"], "Bearer reception-test");
        assert_eq!(request.headers()["x-operator-id"], "tn_test");
        let path = request.uri().path().to_owned();
        let offset = request
            .uri()
            .query()
            .unwrap_or_default()
            .split('&')
            .find_map(|part| {
                part.strip_prefix("offset=")
                    .and_then(|v| v.parse::<usize>().ok())
            })
            .unwrap_or(0);
        let entity_type = request
            .uri()
            .query()
            .unwrap_or_default()
            .strip_prefix("entityType=")
            .unwrap_or_default()
            .to_owned();
        let method = request.method().clone();
        let bytes = to_bytes(request.into_body(), 64 * 1024).await.unwrap();
        let body = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        };
        let mut data = stub.lock().unwrap();
        data.seen.push((path.clone(), body.clone()));
        let result = match (method.as_str(), path.as_str()) {
            ("GET", "/v1/erp/membership/reception-fields") => {
                json!({"items": [{"fieldKey":"subject_name","label":"愛犬名","enabled":true,"required":true}]})
            }
            ("GET", "/v1/erp/custom-fields/definitions") => {
                json!({"items": data.definitions.iter().filter(|f| f["entityType"] == entity_type).collect::<Vec<_>>()})
            }
            ("GET", "/v1/erp/membership/consent-items") => json!({"items": [item()]}),
            ("GET", "/v1/storekit/customers") => {
                if data.omit_customer_pagination {
                    json!({"items": data.customer.iter().collect::<Vec<_>>()})
                } else if !data.customer_pages.is_empty() {
                    let page = offset / 100;
                    json!({"items": data.customer_pages.get(page).cloned().unwrap_or_default(), "has_more": page + 1 < data.customer_pages.len()})
                } else {
                    json!({"items": data.customer.iter().collect::<Vec<_>>(), "has_more": false})
                }
            }
            ("GET", "/v1/erp/membership/customers/cus_test") => {
                json!({"customer": data.customer, "subjects": data.subjects})
            }
            ("POST", "/v1/erp/membership/registrations") => {
                if data.fail_registration {
                    return (
                        StatusCode::SERVICE_UNAVAILABLE,
                        Json(json!({"message": "registration unavailable"})),
                    )
                        .into_response();
                }
                if body["customer"].is_object() {
                    data.customer = Some(
                        json!({"id": "cus_test", "name": body["customer"]["name"], "phone": body["customer"]["phone"], "email": ""}),
                    );
                }
                for subject in body["subjects"].as_array().unwrap() {
                    let mut subject = subject.clone();
                    subject["id"] = json!(format!("csj_test{}", data.subjects.len()));
                    subject["archived"] = json!(false);
                    data.subjects.push(subject);
                }
                json!({"customer": data.customer, "subjects": data.subjects})
            }
            ("GET", path) if path.starts_with("/v1/erp/custom-fields/values/") => {
                json!({"values": data.values.get(path).cloned().unwrap_or(json!({}))})
            }
            ("PUT", path) if path.starts_with("/v1/erp/custom-fields/values/") => {
                data.values.insert(path.to_owned(), body["values"].clone());
                json!({"values": body["values"]})
            }
            ("PUT", "/v1/erp/membership/subjects/csj_test0") => json!({}),
            ("POST", "/v1/storekit/customers/cus_test") => data.customer.clone().unwrap(),
            _ => return StatusCode::NOT_FOUND.into_response(),
        };
        Json(result).into_response()
    }

    async fn state() -> (AppState, Stub, tokio::task::JoinHandle<()>) {
        let stub = Stub::default();
        let router = Router::new().fallback(upstream).with_state(stub.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let state = AppState::new(
            crate::config::RuntimeConfig::for_upstreams(url.clone(), url.clone()),
            crate::field::FieldClient::new(url.clone()).unwrap(),
            crate::auth::TachyonAuth::new(url).unwrap(),
            crate::db::lazy("mysql://unused@127.0.0.1/unused").unwrap(),
        );
        (state, stub, server)
    }

    fn credentials() -> FieldCredentials<'static> {
        FieldCredentials {
            authorization: "Bearer reception-test",
            operator_id: "tn_test",
            platform_id: None,
        }
    }

    #[tokio::test]
    async fn ambiguous_customer_on_a_later_page_never_registers_or_updates() {
        let (state, stub, server) = state().await;
        let candidate =
            json!({"id":"cus_one", "name":"テスト 花子", "phone":"090-1234-5678", "email":""});
        let mut first = vec![candidate.clone()];
        first.extend((0..99).map(|i| json!({"id": format!("cus_other_{i}"), "name": "別の方", "phone":"090-1234-5678", "email":""})));
        stub.lock().unwrap().customer_pages = vec![
            first,
            vec![json!({"id":"cus_two", "name":"テスト花子", "phone":"09012345678", "email":""})],
        ];
        let error = register_field_reception(&state, credentials(), &reception())
            .await
            .unwrap_err();
        let response = error.into_response();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let body = to_bytes(response.into_body(), 8192).await.unwrap();
        assert!(String::from_utf8_lossy(&body).contains("複数"));
        assert!(!stub
            .lock()
            .unwrap()
            .seen
            .iter()
            .any(|(path, body)| path == "/v1/erp/membership/registrations" && !body.is_null()));
        server.abort();
    }

    #[tokio::test]
    async fn phone_suggestions_return_only_names_and_keys_for_exact_matches() {
        use crate::customers::reception_names;
        let (state, stub, server) = state().await;
        stub.lock().unwrap().customer_pages = vec![vec![
            json!({"id":"cus_one","name":"見本 花子","phone":"090-1234-5678","email":"private@example.com","nameKana":"ミホン ハナコ"}),
            json!({"id":"cus_two","name":"見本 太郎","phone":"09012345678","email":""}),
            json!({"id":"cus_wide","name":"見本 次郎","phone":"０９０－１２３４－５６７８","email":""}),
            json!({"id":"cus_other","name":"部分一致","phone":"090123456789","email":""}),
        ]];
        for input in [
            "09012345678",
            "090-1234-5678",
            "０９０－１２３４－５６７８",
            "090 1234 5678",
            "+81 90-1234-5678",
        ] {
            let names = reception_names(&state, credentials(), input).await.unwrap();
            assert_eq!(
                serde_json::to_value(names).unwrap(),
                json!([
                    {"customerId":"cus_one", "name":"見本 花子"},
                    {"customerId":"cus_two", "name":"見本 太郎"},
                    {"customerId":"cus_wide", "name":"見本 次郎"},
                ]),
                "{input}"
            );
        }
        assert!(reception_names(&state, credentials(), "090").await.is_err());
        server.abort();
    }

    #[tokio::test]
    async fn confirmed_customer_selects_exact_match_on_later_page() {
        let (state, stub, server) = state().await;
        let mut first = vec![
            json!({"id":"cus_one", "name":"テスト 花子", "phone":"090-1234-5678", "email":""}),
        ];
        first.extend((0..99).map(|i| json!({"id": format!("cus_other_{i}"), "name":"別の方", "phone":"09012345678", "email":""})));
        stub.lock().unwrap().customer_pages = vec![
            first,
            vec![json!({"id":"cus_two", "name":"テスト花子", "phone":"09012345678", "email":""})],
        ];
        let matched = find_customer(&state, credentials(), &reception().owner, Some("cus_two"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(matched.id, "cus_two");
        server.abort();
    }

    #[tokio::test]
    async fn customer_match_on_later_page_is_found() {
        let (state, stub, server) = state().await;
        let first = (0..100).map(|i| json!({"id": format!("cus_other_{i}"), "name":"別の方", "phone":"09012345678", "email":""})).collect();
        stub.lock().unwrap().customer_pages = vec![
            first,
            vec![json!({"id":"cus_test", "name":"テスト花子", "phone":"09012345678", "email":""})],
        ];
        let matched = find_customer(&state, credentials(), &reception().owner, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(matched.id, "cus_test");
        server.abort();
    }

    #[tokio::test]
    async fn missing_pagination_metadata_never_registers_a_customer() {
        let (state, stub, server) = state().await;
        stub.lock().unwrap().omit_customer_pagination = true;
        assert!(
            register_field_reception(&state, credentials(), &reception())
                .await
                .is_err()
        );
        assert!(!stub
            .lock()
            .unwrap()
            .seen
            .iter()
            .any(|(path, body)| path == "/v1/erp/membership/registrations" && !body.is_null()));
        server.abort();
    }

    #[tokio::test]
    async fn new_and_returning_guests_use_membership_with_address_subjects_and_consents() {
        let (state, stub, server) = state().await;
        let customer = register_field_reception(&state, credentials(), &reception())
            .await
            .unwrap();
        assert_eq!(customer.id, "cus_test");
        register_field_reception(&state, credentials(), &reception())
            .await
            .unwrap();
        let data = stub.lock().unwrap();
        let registrations: Vec<_> = data
            .seen
            .iter()
            .filter(|(path, _)| path == "/v1/erp/membership/registrations")
            .map(|(_, body)| body)
            .collect();
        assert_eq!(registrations.len(), 2);
        assert_eq!(
            registrations[0]["customer"]["address"]["postalCode"],
            "1000001"
        );
        assert_eq!(registrations[0]["customer"]["nameKana"], "てすと はなこ");
        assert_eq!(registrations[0]["subjects"][0]["name"], "モカ");
        assert!(registrations[0]["subjects"][0]["note"]
            .as_str()
            .unwrap()
            .contains("柴犬"));
        assert_eq!(
            registrations[0]["consents"],
            json!([{"consentKey": "terms", "accepted": true}])
        );
        assert!(registrations[0].get("customerId").is_none());
        assert!(registrations[0].get("productId").is_none());
        assert_eq!(registrations[1]["customerId"], "cus_test");
        assert_eq!(registrations[1]["subjects"], json!([]));
        assert!(registrations[1].get("customer").is_none());
        assert_eq!(data.subjects.len(), 1);
        assert!(!data
            .seen
            .iter()
            .any(|(path, body)| path == "/v1/storekit/customers" && !body.is_null()));
        server.abort();
    }

    #[tokio::test]
    async fn invalid_consent_stops_before_any_customer_write() {
        let (state, stub, server) = state().await;
        let mut reception = reception();
        reception.field_consents[0].terms_version = "v1".into();
        assert!(register_field_reception(&state, credentials(), &reception)
            .await
            .is_err());
        assert_eq!(stub.lock().unwrap().seen.len(), 1);
        assert!(stub.lock().unwrap().customer.is_none());
        server.abort();
    }

    #[tokio::test]
    async fn failed_membership_registration_does_not_fall_back_to_customer_creation() {
        let (state, stub, server) = state().await;
        stub.lock().unwrap().fail_registration = true;
        assert!(
            register_field_reception(&state, credentials(), &reception())
                .await
                .is_err()
        );
        assert!(stub.lock().unwrap().customer.is_none());
        server.abort();
    }
    #[tokio::test]
    async fn custom_answers_are_registered_and_updated_without_erasing_optional_answers() {
        let (state, stub, server) = state().await;
        {
            let mut data = stub.lock().unwrap();
            for (entity, key, required) in [
                ("consumer", "contact_ok", true),
                ("consumer", "previous", false),
                ("customer_subject", "weight", true),
            ] {
                data.definitions.push(json!({"entityType":entity, "fieldKey":key, "fieldType":if key == "contact_ok" {"boolean"} else {"number"}, "label":key, "required":required, "active":true, "options":null, "placeholder":null, "sortOrder":0}));
            }
        }
        let mut reception = reception();
        reception
            .owner
            .custom_fields
            .insert("contact_ok".into(), json!(false));
        reception.dogs[0]
            .custom_fields
            .insert("weight".into(), json!(0));
        register_field_reception(&state, credentials(), &reception)
            .await
            .unwrap();
        {
            let mut data = stub.lock().unwrap();
            let input = &data
                .seen
                .iter()
                .find(|(path, body)| path.ends_with("/registrations") && body.is_object())
                .unwrap()
                .1;
            assert_eq!(input["customerCustomFields"], json!({"contact_ok":false}));
            assert_eq!(input["subjects"][0]["customFields"], json!({"weight":0}));
            data.values.insert(
                "/v1/erp/custom-fields/values/consumer/cus_test".into(),
                json!({"contact_ok":false,"previous":42,"retired":100}),
            );
            data.values.insert(
                "/v1/erp/custom-fields/values/customer_subject/csj_test0".into(),
                json!({"weight":0}),
            );
        }
        reception
            .owner
            .custom_fields
            .insert("contact_ok".into(), json!(true));
        reception.dogs[0]
            .custom_fields
            .insert("weight".into(), json!(4.5));
        register_field_reception(&state, credentials(), &reception)
            .await
            .unwrap();
        let data = stub.lock().unwrap();
        assert_eq!(
            data.values["/v1/erp/custom-fields/values/consumer/cus_test"],
            json!({"contact_ok":true,"previous":42})
        );
        assert_eq!(
            data.values["/v1/erp/custom-fields/values/customer_subject/csj_test0"],
            json!({"weight":4.5})
        );
        assert_eq!(data.subjects.len(), 1);
        let input = &data
            .seen
            .iter()
            .rev()
            .find(|(path, body)| path.ends_with("/registrations") && body.is_object())
            .unwrap()
            .1;
        assert!(input.get("customerCustomFields").is_none());
        server.abort();
    }

    #[tokio::test]
    async fn a_required_custom_field_added_since_render_blocks_all_writes() {
        let (state, stub, server) = state().await;
        stub.lock().unwrap().definitions.push(json!({"entityType":"consumer", "fieldKey":"required_now", "fieldType":"text", "label":"追加必須項目", "required":true, "active":true, "options":null,"placeholder":null,"sortOrder":0}));
        assert!(
            register_field_reception(&state, credentials(), &reception())
                .await
                .is_err()
        );
        assert!(stub
            .lock()
            .unwrap()
            .seen
            .iter()
            .all(|(_, body)| body.is_null()));
        assert!(stub.lock().unwrap().customer.is_none());
        server.abort();
    }
}
