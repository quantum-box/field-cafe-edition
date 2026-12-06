//! 会員ナンバーだけで受付する（スタッフ専用）。
//!
//! 顧客名簿をまだ Field に取り込んでいない店では、紙の「サブスク会員受付表」と
//! 同じく会員ナンバー・カードナンバー・頭数・メモだけで受付を残したい。
//! お客さま向けの受付と違い、電話番号や愛犬の名前・犬種などは聞かない。
//!
//! 番号ごとに Field の顧客台帳へ「会員No.<番号>」の顧客を1人だけ作り、同じ番号の
//! 2回目からはその顧客に受付をまとめる。Field の画面からの番号受付も同じ名前を
//! 使うので、どちらで受付しても同じ顧客にたまる。名簿を取り込んだあと、この
//! 顧客を本人の情報に直せば受付の履歴がつながる。
//!
//! 愛犬は受付に結び付けず、頭数だけを `dog_count` に残す。サブスク会員の来場
//! なので料金は 0 円。
//!
//! 再送は `request_key` で見分ける。Field への来場受付の送信が失敗しても、
//! 送る内容は `field_usage_request` に残るので、同じ鍵で送り直せば続きから
//! 終わる（Field 側も同じ `requestKey` を同じ受付として扱う）。

use axum::{
    extract::{rejection::JsonRejection, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{SecondsFormat, SubsecRound};
use serde::Deserialize;

use crate::{
    clock,
    db::{self, Db},
    field::{Customer, CustomerInput, CustomerQuery, FieldCredentials},
    gateway::{resolve_credentials, ApiError},
    receptions::{reception_number, CreateReceptionResponse, MAX_PERSIST_ATTEMPTS},
    AppState,
};

const MAX_NUMBER_LEN: usize = 32;
const MAX_NOTE_LEN: usize = 500;
const MAX_REQUEST_KEY_LEN: usize = 80;
const MAX_DOG_COUNT: u8 = 20;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemberNumberReceptionRequest {
    request_key: String,
    member_number: String,
    #[serde(default)]
    card_number: Option<String>,
    dog_count: u8,
    #[serde(default)]
    note: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct ValidRequest {
    request_key: String,
    member_number: String,
    card_number: Option<String>,
    dog_count: u8,
    note: Option<String>,
}

fn trimmed(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn validate(request: MemberNumberReceptionRequest) -> Result<ValidRequest, ApiError> {
    let request_key = request.request_key.trim().to_owned();
    if request_key.is_empty() || request_key.chars().count() > MAX_REQUEST_KEY_LEN {
        return Err(ApiError::bad_request("受付の識別子が正しくありません。"));
    }
    let member_number = request.member_number.trim().to_owned();
    if member_number.is_empty() {
        return Err(ApiError::invalid_reception(
            "会員ナンバーを入力してください。",
        ));
    }
    if member_number.chars().count() > MAX_NUMBER_LEN {
        return Err(ApiError::invalid_reception(format!(
            "会員ナンバーは{MAX_NUMBER_LEN}文字以内で入力してください。"
        )));
    }
    let card_number = trimmed(request.card_number);
    if card_number
        .as_ref()
        .is_some_and(|value| value.chars().count() > MAX_NUMBER_LEN)
    {
        return Err(ApiError::invalid_reception(format!(
            "カードナンバーは{MAX_NUMBER_LEN}文字以内で入力してください。"
        )));
    }
    if !(1..=MAX_DOG_COUNT).contains(&request.dog_count) {
        return Err(ApiError::invalid_reception(format!(
            "頭数は1〜{MAX_DOG_COUNT}頭で入力してください。"
        )));
    }
    let note = trimmed(request.note);
    if note
        .as_ref()
        .is_some_and(|value| value.chars().count() > MAX_NOTE_LEN)
    {
        return Err(ApiError::invalid_reception(format!(
            "メモは{MAX_NOTE_LEN}文字以内で入力してください。"
        )));
    }
    Ok(ValidRequest {
        request_key,
        member_number,
        card_number,
        dog_count: request.dog_count,
        note,
    })
}

/// Field の画面からの番号受付と同じ名前。ここを変えると同じ会員が2人に分かれる。
fn customer_name(member_number: &str) -> String {
    format!("会員No.{member_number}")
}

fn usage_note(request: &ValidRequest, reception_number: &str) -> String {
    let mut parts = vec![format!("Field Cafe 受付番号 {reception_number}")];
    if let Some(card) = &request.card_number {
        parts.push(format!("カードNo.{card}"));
    }
    parts.push(format!("{}頭", request.dog_count));
    if let Some(note) = &request.note {
        parts.push(note.clone());
    }
    parts.join(" / ")
}

/// 「会員No.<番号>」の顧客を探し、いなければ作る。
///
/// Field の氏名検索は部分一致なので、1180 で 11800 を拾わないよう名前が完全に
/// 同じ人だけを使う。同じ名前が複数いたら、どれに付けるか決められないので止める。
async fn find_or_create_customer(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    name: &str,
) -> Result<Customer, ApiError> {
    let candidates = state
        .field
        .list_customers(
            credentials,
            CustomerQuery {
                name: Some(name),
                limit: Some(50),
                ..CustomerQuery::default()
            },
        )
        .await?;
    let mut exact = candidates
        .into_iter()
        .filter(|candidate| candidate.name.trim() == name);
    let found = exact.next();
    if exact.next().is_some() {
        return Err(ApiError::conflict(format!(
            "「{name}」の顧客が複数います。顧客台帳で1人にまとめてから受付してください。"
        )));
    }
    if let Some(customer) = found {
        return Ok(customer);
    }
    Ok(state
        .field
        .create_customer(
            credentials,
            CustomerInput {
                name,
                ..CustomerInput::default()
            },
        )
        .await?)
}

async fn existing_reception(
    pool: &Db,
    tenant_id: &str,
    request_key: &str,
) -> Result<Option<u64>, sqlx::Error> {
    let row: Option<(u64,)> =
        sqlx::query_as("SELECT id FROM receptions WHERE tenant_id = ? AND request_key = ?")
            .bind(tenant_id)
            .bind(request_key)
            .fetch_optional(pool)
            .await?;
    Ok(row.map(|(id,)| id))
}

async fn persist(
    pool: &Db,
    tenant_id: &str,
    customer: &Customer,
    request: &ValidRequest,
) -> Result<u64, sqlx::Error> {
    let now = clock::now().trunc_subsecs(3);
    let business_date = now.date_naive();
    let mut tx = pool.begin().await?;
    let (highest,): (u64,) = sqlx::query_as(
        "SELECT CAST(COALESCE(MAX(daily_number), 0) AS UNSIGNED) FROM receptions
         WHERE tenant_id = ? AND business_date = ?",
    )
    .bind(tenant_id)
    .bind(business_date)
    .fetch_one(&mut *tx)
    .await?;
    let daily_number = u32::try_from(highest + 1).unwrap_or(u32::MAX);
    let number = reception_number(daily_number);
    let reception_id = sqlx::query(
        r"INSERT INTO receptions
            (tenant_id, field_customer_id, business_date, daily_number, reception_number,
             dog_count, total_amount, confirmed_rules, received_at,
             customer_name, customer_name_kana, customer_phone, request_key)
          VALUES (?, ?, ?, ?, ?, ?, 0, '[]', ?, ?, '', '', ?)",
    )
    .bind(tenant_id)
    .bind(&customer.id)
    .bind(business_date)
    .bind(daily_number)
    .bind(&number)
    .bind(request.dog_count)
    .bind(now.naive_local())
    .bind(&customer.name)
    .bind(&request.request_key)
    .execute(&mut *tx)
    .await?
    .last_insert_id();
    let usage = serde_json::json!({
        "requestKey": format!("cafe-reception-{reception_id}"),
        "customerId": customer.id,
        "subjectIds": [],
        "receivedAt": now.to_rfc3339_opts(SecondsFormat::Millis, false),
        "note": usage_note(request, &number),
    });
    sqlx::query("UPDATE receptions SET field_usage_request = ? WHERE id = ? AND tenant_id = ?")
        .bind(sqlx::types::Json(usage))
        .bind(reception_id)
        .bind(tenant_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(reception_id)
}

/// 受付を保存する。同じ鍵の受付がもうあればそれを使う。
async fn persist_once(
    pool: &Db,
    tenant_id: &str,
    customer: &Customer,
    request: &ValidRequest,
) -> Result<u64, ApiError> {
    let mut last_error = None;
    for _ in 0..MAX_PERSIST_ATTEMPTS {
        if let Some(id) = existing_reception(pool, tenant_id, &request.request_key).await? {
            return Ok(id);
        }
        match persist(pool, tenant_id, customer, request).await {
            Ok(id) => return Ok(id),
            // 受付番号の採番が他端末と重なったか、同じ鍵の再送が先に保存した。
            Err(error) if db::is_duplicate_entry(&error) => last_error = Some(error),
            Err(error) => return Err(error.into()),
        }
    }
    if let Some(id) = existing_reception(pool, tenant_id, &request.request_key).await? {
        return Ok(id);
    }
    Err(ApiError::internal(
        last_error.expect("the loop records the last error before giving up"),
    ))
}

/// 保存済みの来場受付を Field へ送る。送り終えていれば何もしない。
async fn send_usage(
    state: &AppState,
    credentials: FieldCredentials<'_>,
    tenant_id: &str,
    reception_id: u64,
) -> Result<(), ApiError> {
    let (request,): (Option<sqlx::types::Json<serde_json::Value>>,) =
        sqlx::query_as("SELECT field_usage_request FROM receptions WHERE tenant_id = ? AND id = ?")
            .bind(tenant_id)
            .bind(reception_id)
            .fetch_one(&state.pool)
            .await?;
    let Some(sqlx::types::Json(request)) = request else {
        return Ok(());
    };
    let field_id = state
        .field
        .record_usage_reception(credentials, request)
        .await?;
    sqlx::query(
        "UPDATE receptions SET field_usage_id = ?, field_usage_request = NULL
         WHERE tenant_id = ? AND id = ? AND field_usage_request IS NOT NULL",
    )
    .bind(&field_id)
    .bind(tenant_id)
    .bind(reception_id)
    .execute(&state.pool)
    .await?;
    Ok(())
}

/// `POST /v1/receptions/member-number` — 会員ナンバーだけで受付する。
pub async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<MemberNumberReceptionRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<CreateReceptionResponse>), ApiError> {
    let Json(request) = payload.map_err(|rejection| {
        ApiError::invalid_reception("受付内容を読み取れませんでした。入力内容をご確認ください。")
            .with_source(anyhow::Error::new(rejection))
    })?;
    let request = validate(request)?;
    let credentials = resolve_credentials(&state, &headers).await?;
    let tenant_id = credentials.tenant_id().to_owned();
    let reception_id = match existing_reception(&state.pool, &tenant_id, &request.request_key)
        .await?
    {
        Some(id) => id,
        None => {
            let name = customer_name(&request.member_number);
            let customer = find_or_create_customer(&state, credentials.as_field(), &name).await?;
            persist_once(&state.pool, &tenant_id, &customer, &request).await?
        }
    };
    send_usage(&state, credentials.as_field(), &tenant_id, reception_id).await?;
    let record = crate::pre_receptions::read_receipt(&state, &tenant_id, reception_id).await?;
    Ok((
        StatusCode::CREATED,
        Json(CreateReceptionResponse {
            status: "accepted",
            reception: record,
        }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> MemberNumberReceptionRequest {
        MemberNumberReceptionRequest {
            request_key: " key-1 ".into(),
            member_number: " 1180 ".into(),
            card_number: Some(" 14 ".into()),
            dog_count: 2,
            note: Some(" ミルク ".into()),
        }
    }

    #[test]
    fn trims_the_paper_form_fields() {
        let valid = validate(request()).unwrap();
        assert_eq!(
            valid,
            ValidRequest {
                request_key: "key-1".into(),
                member_number: "1180".into(),
                card_number: Some("14".into()),
                dog_count: 2,
                note: Some("ミルク".into()),
            }
        );
        assert_eq!(customer_name(&valid.member_number), "会員No.1180");
        assert_eq!(
            usage_note(&valid, "RCP-0003"),
            "Field Cafe 受付番号 RCP-0003 / カードNo.14 / 2頭 / ミルク"
        );
    }

    #[test]
    fn leaves_out_empty_optional_fields() {
        let valid = validate(MemberNumberReceptionRequest {
            card_number: Some("  ".into()),
            note: None,
            dog_count: 1,
            ..request()
        })
        .unwrap();
        assert_eq!(valid.card_number, None);
        assert_eq!(
            usage_note(&valid, "RCP-0001"),
            "Field Cafe 受付番号 RCP-0001 / 1頭"
        );
    }

    #[test]
    fn requires_only_the_member_number_and_a_head_count() {
        assert!(validate(MemberNumberReceptionRequest {
            member_number: "  ".into(),
            ..request()
        })
        .is_err());
        assert!(validate(MemberNumberReceptionRequest {
            dog_count: 0,
            ..request()
        })
        .is_err());
        assert!(validate(MemberNumberReceptionRequest {
            dog_count: MAX_DOG_COUNT + 1,
            ..request()
        })
        .is_err());
    }
}
