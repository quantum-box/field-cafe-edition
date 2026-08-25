//! ドッグラン受付の登録と参照。
//!
//! 画面側のチェックとは独立に、ここだけで受付が成立するかを判断する。
//! 画面を経由しないリクエストでも、保存される値は同じ条件を満たす。

use axum::{
    extract::{rejection::JsonRejection, Query, State},
    http::StatusCode,
    Json,
};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::{
    clock,
    db::{self, Db},
    error::ApiError,
    limits::LIMITS,
    pricing,
    records::{self, CustomerRef, DogRecord, ReceptionRecord, ReceptionRow, RECEPTION_SELECT},
    rules, AppState,
};

const MAX_NAME_LEN: usize = 100;
const MAX_EMAIL_LEN: usize = 254;
const MAX_ADDRESS_LEN: usize = 200;
const MAX_DOG_TEXT_LEN: usize = 60;
const SEXES: [&str; 2] = ["male", "female"];

/// 受付番号の採番が他端末と競合したときの再試行回数。
const MAX_PERSIST_ATTEMPTS: usize = 3;

const DEFAULT_LIST_LIMIT: u32 = 50;
const MAX_LIST_LIMIT: u32 = 200;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceptionRequest {
    pub owner: OwnerInput,
    pub dogs: Vec<DogInput>,
    pub confirmed_rules: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerInput {
    pub name: String,
    pub name_kana: String,
    pub phone: String,
    pub email: Option<String>,
    pub address: Option<String>,
}

/// 年齢は `i64` で受ける。`u8` で受けると範囲外の値が serde の英語エラーになり、
/// そのまま来場者の画面へ出てしまうため、型ではなく検証で弾く。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DogInput {
    pub name: String,
    pub breed: String,
    pub age_years: i64,
    pub sex: String,
}

#[derive(Debug)]
pub struct ValidOwner {
    pub name: String,
    pub name_kana: String,
    pub phone: String,
    pub email: Option<String>,
    pub address: Option<String>,
}

#[derive(Debug)]
pub struct ValidDog {
    pub name: String,
    pub breed: String,
    pub age_years: u8,
    pub sex: String,
}

#[derive(Debug)]
pub struct ValidReception {
    pub owner: ValidOwner,
    pub dogs: Vec<ValidDog>,
    pub confirmed_rules: Vec<&'static str>,
    pub total_amount: u32,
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
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    pub limit: Option<u32>,
    pub customer_id: Option<u64>,
    pub date: Option<NaiveDate>,
}

pub async fn create_reception(
    State(state): State<AppState>,
    payload: Result<Json<ReceptionRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<CreateReceptionResponse>), ApiError> {
    let Json(request) = payload.map_err(|rejection| {
        ApiError::invalid_reception("受付内容を読み取れませんでした。入力内容をご確認ください。")
            .with_source(anyhow::Error::new(rejection))
    })?;

    let reception = validate(request).map_err(ApiError::invalid_reception)?;
    let record = persist_with_retry(&state.pool, &reception).await?;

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
    Query(query): Query<ListQuery>,
) -> Result<Json<ReceptionListResponse>, ApiError> {
    let limit = list_limit(query.limit)?;

    let mut builder = sqlx::QueryBuilder::new(RECEPTION_SELECT);
    builder.push(" WHERE 1 = 1");
    if let Some(customer_id) = query.customer_id {
        builder.push(" AND r.customer_id = ").push_bind(customer_id);
    }
    if let Some(date) = query.date {
        builder.push(" AND r.business_date = ").push_bind(date);
    }
    builder.push(" ORDER BY r.received_at DESC, r.id DESC LIMIT ");
    builder.push_bind(limit);

    let rows: Vec<ReceptionRow> = builder.build_query_as().fetch_all(&state.pool).await?;
    let receptions = records::attach_dogs(&state.pool, rows).await?;

    Ok(Json(ReceptionListResponse { receptions }))
}

pub fn list_limit(requested: Option<u32>) -> Result<u32, ApiError> {
    match requested {
        None => Ok(DEFAULT_LIST_LIMIT),
        Some(0) => Err(ApiError::invalid_request(
            "limit は1以上で指定してください。",
        )),
        Some(limit) if limit > MAX_LIST_LIMIT => Err(ApiError::invalid_request(format!(
            "limit は{MAX_LIST_LIMIT}以下で指定してください。"
        ))),
        Some(limit) => Ok(limit),
    }
}

/// 受付内容の検証。エラーはそのまま来場者へ表示できる日本語にする。
pub fn validate(request: ReceptionRequest) -> Result<ValidReception, String> {
    let Some(total_amount) = pricing::amount_for(request.dogs.len()) else {
        return Err(format!(
            "ご利用いただけるのは愛犬{}頭です。頭数を選び直してください。",
            pricing::accepted_dog_counts_label()
        ));
    };

    let owner = validate_owner(request.owner)?;
    let dogs = request
        .dogs
        .into_iter()
        .enumerate()
        .map(|(index, dog)| validate_dog(index, dog))
        .collect::<Result<Vec<_>, _>>()?;
    let confirmed_rules = rules::validate(&request.confirmed_rules)?;

    Ok(ValidReception {
        owner,
        dogs,
        confirmed_rules,
        total_amount,
    })
}

fn validate_owner(owner: OwnerInput) -> Result<ValidOwner, String> {
    let name = required(&owner.name, "お名前", MAX_NAME_LEN)?;
    let name_kana = required(&owner.name_kana, "ふりがな", MAX_NAME_LEN)?;
    let phone = required(&owner.phone, "電話番号", 20)?;

    let digits = i64::try_from(db::phone_key(&phone).len()).unwrap_or(i64::MAX);
    if !LIMITS.phone_digits.contains(digits) {
        return Err(format!(
            "電話番号は市外局番からの{}桁または{}桁を、数字とハイフンで入力してください。",
            LIMITS.phone_digits.min, LIMITS.phone_digits.max
        ));
    }

    let email = optional(owner.email.as_deref(), "メールアドレス", MAX_EMAIL_LEN)?;
    if let Some(email) = &email {
        if !is_email_like(email) {
            return Err("メールアドレスの形式をご確認ください。".to_owned());
        }
    }

    let address = optional(owner.address.as_deref(), "住所", MAX_ADDRESS_LEN)?;

    Ok(ValidOwner {
        name,
        name_kana,
        phone,
        email,
        address,
    })
}

fn validate_dog(index: usize, dog: DogInput) -> Result<ValidDog, String> {
    let position = index + 1;
    let name = required(
        &dog.name,
        &format!("{position}頭目の愛犬のお名前"),
        MAX_DOG_TEXT_LEN,
    )?;
    let breed = required(
        &dog.breed,
        &format!("{position}頭目の犬種"),
        MAX_DOG_TEXT_LEN,
    )?;

    if !LIMITS.dog_age_years.contains(dog.age_years) {
        return Err(format!(
            "{position}頭目の年齢は{}〜{}歳の範囲で入力してください。",
            LIMITS.dog_age_years.min, LIMITS.dog_age_years.max
        ));
    }
    let age_years = u8::try_from(dog.age_years)
        .map_err(|_| format!("{position}頭目の年齢をご確認ください。"))?;

    let sex = dog.sex.trim().to_owned();
    if !SEXES.contains(&sex.as_str()) {
        return Err(format!("{position}頭目の性別を選択してください。"));
    }

    Ok(ValidDog {
        name,
        breed,
        age_years,
        sex,
    })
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

fn is_email_like(value: &str) -> bool {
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

fn reception_number(daily_number: u32) -> String {
    format!("RCP-{daily_number:04}")
}

/// 受付番号は営業日ごとの連番で採番する。他端末と競合したら採番からやり直す。
async fn persist_with_retry(
    pool: &Db,
    reception: &ValidReception,
) -> Result<ReceptionRecord, ApiError> {
    let mut last_error = None;

    for attempt in 1..=MAX_PERSIST_ATTEMPTS {
        match persist(pool, reception).await {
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

async fn persist(pool: &Db, reception: &ValidReception) -> Result<ReceptionRecord, sqlx::Error> {
    let now = clock::naive_now();
    let business_date = clock::business_date();
    let phone_key = db::phone_key(&reception.owner.phone);

    let mut tx = pool.begin().await?;

    let existing: Option<(u64,)> = sqlx::query_as("SELECT id FROM customers WHERE phone_key = ?")
        .bind(&phone_key)
        .fetch_optional(&mut *tx)
        .await?;

    // 任意項目は入力があったときだけ上書きし、過去に登録済みの値を空で消さない。
    let customer_id = match existing {
        Some((id,)) => {
            sqlx::query(
                r"UPDATE customers
                  SET name = ?, name_kana = ?, phone = ?,
                      email = COALESCE(?, email), address = COALESCE(?, address),
                      updated_at = ?
                  WHERE id = ?",
            )
            .bind(&reception.owner.name)
            .bind(&reception.owner.name_kana)
            .bind(&reception.owner.phone)
            .bind(&reception.owner.email)
            .bind(&reception.owner.address)
            .bind(now)
            .bind(id)
            .execute(&mut *tx)
            .await?;
            id
        }
        None => sqlx::query(
            r"INSERT INTO customers
                    (name, name_kana, phone, phone_key, email, address, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&reception.owner.name)
        .bind(&reception.owner.name_kana)
        .bind(&reception.owner.phone)
        .bind(&phone_key)
        .bind(&reception.owner.email)
        .bind(&reception.owner.address)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await?
        .last_insert_id(),
    };

    let mut dogs = Vec::with_capacity(reception.dogs.len());
    for dog in &reception.dogs {
        let existing: Option<(u64,)> =
            sqlx::query_as("SELECT id FROM dogs WHERE customer_id = ? AND name = ?")
                .bind(customer_id)
                .bind(&dog.name)
                .fetch_optional(&mut *tx)
                .await?;

        let dog_id = match existing {
            Some((id,)) => {
                sqlx::query(
                    r"UPDATE dogs SET breed = ?, age_years = ?, sex = ?, updated_at = ?
                      WHERE id = ?",
                )
                .bind(&dog.breed)
                .bind(dog.age_years)
                .bind(&dog.sex)
                .bind(now)
                .bind(id)
                .execute(&mut *tx)
                .await?;
                id
            }
            None => sqlx::query(
                r"INSERT INTO dogs
                        (customer_id, name, breed, age_years, sex, created_at, updated_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(customer_id)
            .bind(&dog.name)
            .bind(&dog.breed)
            .bind(dog.age_years)
            .bind(&dog.sex)
            .bind(now)
            .bind(now)
            .execute(&mut *tx)
            .await?
            .last_insert_id(),
        };

        dogs.push(DogRecord {
            dog_id,
            name: dog.name.clone(),
            breed: dog.breed.clone(),
            age_years: dog.age_years,
            sex: dog.sex.clone(),
        });
    }

    let (highest,): (u64,) = sqlx::query_as(
        "SELECT CAST(COALESCE(MAX(daily_number), 0) AS UNSIGNED) FROM receptions WHERE business_date = ?",
    )
    .bind(business_date)
    .fetch_one(&mut *tx)
    .await?;
    let daily_number = u32::try_from(highest + 1).unwrap_or(u32::MAX);
    let reception_number = reception_number(daily_number);
    let dog_count = u8::try_from(dogs.len()).unwrap_or(u8::MAX);
    let confirmed_rules = serde_json::to_string(&reception.confirmed_rules)
        .expect("rule ids are plain strings and always serialise");

    let reception_id = sqlx::query(
        r"INSERT INTO receptions
            (customer_id, business_date, daily_number, reception_number,
             dog_count, total_amount, confirmed_rules, received_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(customer_id)
    .bind(business_date)
    .bind(daily_number)
    .bind(&reception_number)
    .bind(dog_count)
    .bind(reception.total_amount)
    .bind(&confirmed_rules)
    .bind(now)
    .execute(&mut *tx)
    .await?
    .last_insert_id();

    for (position, dog) in dogs.iter().enumerate() {
        sqlx::query("INSERT INTO reception_dogs (reception_id, dog_id, position) VALUES (?, ?, ?)")
            .bind(reception_id)
            .bind(dog.dog_id)
            .bind(u8::try_from(position).unwrap_or(u8::MAX))
            .execute(&mut *tx)
            .await?;
    }

    tx.commit().await?;

    Ok(ReceptionRecord {
        reception_id,
        reception_number,
        business_date,
        received_at: now,
        dog_count,
        total_amount: reception.total_amount,
        confirmed_rules: reception
            .confirmed_rules
            .iter()
            .map(|id| (*id).to_owned())
            .collect(),
        customer: CustomerRef {
            customer_id,
            name: reception.owner.name.clone(),
            name_kana: reception.owner.name_kana.clone(),
            phone: reception.owner.phone.clone(),
        },
        dogs,
    })
}
