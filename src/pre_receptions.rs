//! スマートフォンからの事前受付（ADR-0004）。
//!
//! 店頭の共有端末で完結していたセルフ受付を、お客さま自身のスマートフォンから
//! 始められるようにする。ただし、匿名の要求は Field の顧客台帳に触れない。
//! 公開経路が預かるのは入力内容と6桁の受付コードだけで、お客さまが店頭端末で
//! そのコードを入力した瞬間に——端末のサインイン済み資格情報で——名寄せ・
//! 台帳登録・受付番号の採番が起きる。Field 自身の公開会員登録が「店頭でスタッフ
//! が確認するまでの事前登録」であるのと同じ形にしてある。
//!
//! 公開経路が名乗る店舗は URL のテナント ID で、それが実在するかは Field の
//! 公開プロフィールに聞く。Field の `/v1/public/membership/{tenant_id}/…` と
//! 同じ決め方であり、テナント ID は秘密ではない。
//!
//! ```text
//! phone ──POST /v1/public/reception/{tenant}/pre-receptions──▶ pre_receptions (pending)
//!                                                                   │ code
//! terminal ──POST /v1/pre-receptions/{code}/confirm (Bearer)──▶ Field 台帳 + receptions
//! ```

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    extract::{rejection::JsonRejection, Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::{
    auth::is_tenant_id,
    clock,
    field::{FieldClient, FieldError, PublicConsentItem, PublicReceptionField},
    gateway::{resolve_credentials, ApiError},
    limits::{Limits, LIMITS},
    pricing::{self, Course},
    receptions::{self, CreateReceptionResponse, DogInput, OwnerInput, ReceptionRequest},
    records::{self, ReceptionRecord, ReceptionRow, RECEPTION_SELECT},
    rules::{self, Rule},
    AppState,
};

/// 事前受付をいつまで預かるか。前夜に書いて翌日来ることはあるが、それより先の
/// 予約ではないので、営業日を2つ跨いだら捨てる。
const PRE_RECEPTION_TTL: chrono::Duration = chrono::Duration::hours(48);

/// 期限切れのまま残った行を消すまでの猶予。受付済みの行は履歴として残す。
const EXPIRED_RETENTION: chrono::Duration = chrono::Duration::days(7);

/// 受付コードの桁数。店頭端末で手入力するので、数字だけの6桁にしてある。
const CODE_LEN: usize = 6;
const CODE_SPACE: u32 = 1_000_000;

/// 同じ店舗で受付コードが偶然重なったときの採番のやり直し回数。
const MAX_CODE_ATTEMPTS: usize = 5;

/// 匿名で書き込める経路の、店舗あたりの1分間の上限。Field の公開予約と同じく
/// 「テナント単位の被害の上限」であって、IP 単位の防御ではない（Lambda の
/// 転送ヘッダは偽装できる）。
const CREATE_LIMIT_PER_TENANT_PER_MINUTE: u32 = 30;
const BUDGET_WINDOW: Duration = Duration::from_secs(60);

/// 店舗の屋号を Field に聞き直す間隔。事前受付の画面を開くたびに Field の公開
/// 読み取り予算を使わないための、短いキャッシュ。
const STORE_NAME_TTL: Duration = Duration::from_secs(300);
const MAX_CACHED_STORES: usize = 256;

const DEFAULT_LIST_LIMIT: u32 = 100;

const STATUS_PENDING: &str = "pending";
const STATUS_CONFIRMING: &str = "confirming";
const STATUS_UNCERTAIN: &str = "uncertain";

// ── 応答 ────────────────────────────────────────────────────────────────

/// `GET /v1/public/reception/{tenant_id}`。店頭端末の `GET /v1/reception-form`
/// と同じ定義に、屋号を添えたもの。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicReceptionResponse {
    pub store_name: String,
    pub courses: &'static [Course],
    pub rules: &'static [Rule],
    pub limits: Limits,
    /// 事前受付の画面が尋ねる欄の、その店での設定。空のときは Field が
    /// まだ設定を返さないので、画面は従来どおりの欄を出す。
    pub reception_fields: Vec<GuestReceptionField>,
    /// 店が Field に登録した確認事項。あれば画面は固定の確認事項の代わりに
    /// これを出し、回答を `fieldConsents` で返す。
    pub field_consent_items: Vec<PublicConsentItem>,
}

/// 事前受付の画面が尋ねる欄の1つ。`required` はお客さま自身が入力する
/// ときの必須（Field の「お客様入力で必須」）で、店頭スタッフの必須ではない。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestReceptionField {
    pub field_key: String,
    pub enabled: bool,
    pub label: String,
    pub required: bool,
}

/// 事前受付の画面に欄のある項目。ほかの欄（愛犬の備考など）は
/// 事前受付では預からず、店頭で補う。
const GUEST_FIELD_KEYS: [&str; 6] = [
    "customer_name_kana",
    "customer_phone",
    "customer_email",
    "customer_address",
    "customer_birth_date",
    "subject_birth_date",
];

fn guest_fields(fields: &[PublicReceptionField]) -> Vec<GuestReceptionField> {
    fields
        .iter()
        .filter(|field| GUEST_FIELD_KEYS.contains(&field.field_key.as_str()))
        .map(|field| GuestReceptionField {
            field_key: field.field_key.clone(),
            enabled: field.enabled,
            label: field.label.clone(),
            required: field.enabled && field.required_for_self_entry,
        })
        .collect()
}

/// お客さま自身の入力で空欄を認めない欄が、埋まっているか。
///
/// 画面も同じ判断をするが、画面だけの必須はお願いにすぎないので、預かる
/// 前にここでも確かめる。電話番号は設定に関係なく `validate_public` が
/// 必須にしている。
fn validate_guest_requirements<'a>(
    fields: impl IntoIterator<Item = &'a GuestReceptionField>,
    reception: &receptions::ValidReception,
) -> Result<(), String> {
    let owner = &reception.owner;
    for field in fields.into_iter().filter(|field| field.required) {
        let answered = match field.field_key.as_str() {
            "customer_name_kana" => !owner.name_kana.is_empty(),
            "customer_phone" => !owner.phone.is_empty(),
            "customer_email" => owner.email.is_some(),
            "customer_address" => owner.address.is_some(),
            "customer_birth_date" => owner.birth_date.is_some(),
            "subject_birth_date" => reception.dogs.iter().all(|dog| dog.birth_date.is_some()),
            _ => true,
        };
        if !answered
            && !reception
                .acknowledged_missing_fields
                .contains(&field.field_key)
        {
            return Err(format!("{}を入力してください。", field.label));
        }
    }
    Ok(())
}

/// お客さまの同意が、その店の確認事項で揃っているか。
///
/// 店が Field に確認事項を登録していれば、そのすべての必須項目への同意が要り、
/// 固定の確認事項は預からない。登録がなければ従来どおり固定の確認事項を
/// すべて求め、Field の確認事項への回答は預からない。
fn validate_guest_consents(
    items: &[PublicConsentItem],
    reception: &mut receptions::ValidReception,
) -> Result<(), String> {
    if items.is_empty() {
        reception.field_consents.clear();
        reception.confirmed_rules = rules::validate(
            &reception
                .confirmed_rules
                .iter()
                .map(|id| (*id).to_owned())
                .collect::<Vec<_>>(),
        )?;
        return Ok(());
    }
    let items: Vec<crate::field::MembershipConsentItem> = items
        .iter()
        .map(|item| crate::field::MembershipConsentItem {
            consent_key: item.consent_key.clone(),
            label: item.label.clone(),
            body: item.body.clone(),
            required: item.required,
            terms_version: item.terms_version.clone(),
            active: true,
        })
        .collect();
    receptions::validate_field_consents(&items, &reception.field_consents)?;
    reception.confirmed_rules.clear();
    Ok(())
}

/// `POST /v1/public/reception/{tenant_id}/pre-receptions`。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreReceptionCreatedResponse {
    pub status: &'static str,
    pub code: String,
    pub store_name: String,
    pub owner_name: String,
    pub dog_count: u8,
    pub total_amount: u32,
    pub expires_at: NaiveDateTime,
    pub returning_visit: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreReceptionOwner {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub birth_date: Option<String>,
    pub name_kana: String,
    pub phone: String,
    pub email: Option<String>,
    pub address: Option<receptions::OwnerAddress>,
}

/// 事前受付に書かれた愛犬。まだ `dogs` テーブルには居ないので ID を持たない。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreReceptionDog {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub birth_date: Option<String>,
    pub breed: String,
    pub age_years: Option<u8>,
    pub sex: String,
}

/// 店頭端末が受付コードで引く1件。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreReceptionSummary {
    pub code: String,
    pub status: String,
    pub created_at: NaiveDateTime,
    pub expires_at: NaiveDateTime,
    pub owner: PreReceptionOwner,
    pub dogs: Vec<PreReceptionDog>,
    pub dog_count: u8,
    pub total_amount: u32,
    pub confirmed_rules: Vec<String>,
    /// お客さまがスマートフォンで同意した、店の確認事項。店頭では同意済みとして
    /// 見せ、同じ確認を繰り返させない。
    pub field_consents: Vec<receptions::FieldConsentAnswer>,
    pub returning_visit: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reception: Option<ReceptionRequest>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreReceptionListResponse {
    pub pre_receptions: Vec<PreReceptionSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreReceptionResult {
    pub status: String,
    pub reception: Option<ReceptionRecord>,
}

#[derive(Debug, FromRow)]
struct PreReceptionRow {
    id: u64,
    code: String,
    status: String,
    owner_name: String,
    owner_birth_date: Option<String>,
    owner_name_kana: String,
    owner_phone: String,
    owner_email: Option<String>,
    owner_address: Option<sqlx::types::Json<receptions::OwnerAddress>>,
    dogs: String,
    confirmed_rules: String,
    dog_count: u8,
    total_amount: u32,
    created_at: NaiveDateTime,
    expires_at: NaiveDateTime,
    draft_request: Option<sqlx::types::Json<ReceptionRequest>>,
    returning_visit: bool,
    field_consents: Option<sqlx::types::Json<Vec<receptions::FieldConsentAnswer>>>,
}

impl PreReceptionRow {
    fn dogs(&self) -> Vec<PreReceptionDog> {
        // 保存済みの値が壊れていても一覧全体を落とさない。
        serde_json::from_str(&self.dogs).unwrap_or_default()
    }

    /// 待っている事前受付の金額は、店頭で受付する時刻（`at`）の時間帯で出し直す。
    /// 作成時の金額は、スマートフォンで入力した時刻の目安でしかない。
    fn into_summary(self, at: chrono::DateTime<chrono::FixedOffset>) -> PreReceptionSummary {
        let dogs = self.dogs();
        let total_amount = if self.status == STATUS_PENDING {
            pricing::amount_for(usize::from(self.dog_count), at).unwrap_or(self.total_amount)
        } else {
            self.total_amount
        };
        PreReceptionSummary {
            code: self.code,
            status: self.status,
            created_at: self.created_at,
            expires_at: self.expires_at,
            owner: PreReceptionOwner {
                name: self.owner_name,
                birth_date: self.owner_birth_date,
                name_kana: self.owner_name_kana,
                phone: self.owner_phone,
                email: self.owner_email,
                address: self.owner_address.map(|address| address.0),
            },
            dogs,
            dog_count: self.dog_count,
            total_amount,
            confirmed_rules: serde_json::from_str(&self.confirmed_rules).unwrap_or_default(),
            field_consents: self
                .field_consents
                .map(|consents| consents.0)
                .unwrap_or_default(),
            returning_visit: self.returning_visit,
            reception: self.draft_request.map(|draft| draft.0),
        }
    }

    /// 受付コードで引いた内容を、店頭端末からの受付と同じ入口に通す。
    fn into_request(mut self) -> ReceptionRequest {
        if let Some(draft) = self.draft_request.take() {
            return draft.0;
        }
        let dogs = self
            .dogs()
            .into_iter()
            .map(|dog| DogInput {
                birth_date: dog.birth_date,
                note: None,
                custom_fields: Default::default(),
                name: dog.name,
                breed: dog.breed,
                age_years: dog.age_years.map(i64::from),
                sex: dog.sex,
            })
            .collect();
        ReceptionRequest {
            acknowledged_missing_fields: Vec::new(),
            owner: OwnerInput {
                birth_date: self.owner_birth_date,
                sex: None,
                custom_fields: Default::default(),
                name: self.owner_name,
                name_kana: self.owner_name_kana,
                phone: self.owner_phone,
                email: self.owner_email,
                address: self.owner_address.map(|address| address.0),
            },
            dogs,
            confirmed_rules: serde_json::from_str(&self.confirmed_rules).unwrap_or_default(),
            field_consents: self
                .field_consents
                .take()
                .map(|consents| consents.0)
                .unwrap_or_default(),
            plan_id: None,
            confirmed_customer_id: None,
            confirmed_subject_ids: None,
            confirmed_credential_ids: None,
            new_credentials: Vec::new(),
            credential_updates: Vec::new(),
        }
    }
}

const PRE_RECEPTION_SELECT: &str = r"SELECT
        id, code, status, owner_name, owner_birth_date, owner_name_kana, owner_phone, owner_email, owner_address,
        dogs, confirmed_rules, dog_count, total_amount, created_at, expires_at, draft_request, returning_visit,
        field_consents
    FROM pre_receptions";

// ── 公開経路の門番 ──────────────────────────────────────────────────────

/// 事前受付の画面が使う、その店での設定。
#[derive(Debug, Clone, Default)]
pub struct GuestSettings {
    pub fields: Vec<GuestReceptionField>,
    /// 店が Field に登録した確認事項。あればスマートフォンでもこちらに同意して
    /// もらい、店頭では同じ確認を繰り返さない。空なら固定の確認事項を使う。
    pub consent_items: Vec<PublicConsentItem>,
}

/// 受付項目を Field から読んだ時刻と、その内容。
type CachedGuestSettings = (Instant, GuestSettings);

/// 公開経路だけが使う、店舗ごとの状態。屋号と受付項目のキャッシュと、書き込みの予算。
#[derive(Clone, Default)]
pub struct PublicReceptionGuard {
    store_names: Arc<Mutex<HashMap<String, (Instant, String)>>>,
    guest_settings: Arc<Mutex<HashMap<String, CachedGuestSettings>>>,
    budget: Arc<Mutex<HashMap<String, (Instant, u32)>>>,
}

impl std::fmt::Debug for PublicReceptionGuard {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("PublicReceptionGuard")
            .finish_non_exhaustive()
    }
}

impl PublicReceptionGuard {
    /// URL が名乗る店舗が実在するかを Field に確かめ、屋号を返す。
    ///
    /// 形の合わない値は Field に聞かずに 404 にする。実在しない店舗も 404 で、
    /// どちらも来場者には「この受付 URL は使えない」としか見えない。
    pub async fn store_name(
        &self,
        field: &FieldClient,
        tenant_id: &str,
    ) -> Result<String, ApiError> {
        if !is_tenant_id(tenant_id) {
            return Err(unknown_store());
        }
        if let Some(name) = self.cached_store_name(tenant_id) {
            return Ok(name);
        }

        let profile = field
            .public_store_profile(tenant_id)
            .await
            .map_err(|error| match error {
                FieldError::NotFound(_) => unknown_store(),
                other => ApiError::bad_gateway(
                    "店舗の情報を取得できませんでした。しばらくしてからもう一度お試しください。",
                )
                .with_source(anyhow::anyhow!(other)),
            })?;

        // 公開名（屋号）を店が決めていなければ、Field の店舗名を使う。どちらも
        // なければ空にし、別の名前（アプリ名など）を店名のように見せない。
        let name = [
            profile.display_name.as_str(),
            profile.store_name.as_deref().unwrap_or_default(),
        ]
        .into_iter()
        .map(str::trim)
        .find(|name| !name.is_empty())
        .unwrap_or_default()
        .to_owned();
        self.remember_store_name(tenant_id, name.clone());
        Ok(name)
    }

    /// 事前受付の画面が尋ねる欄と確認事項の、その店での設定。
    ///
    /// 屋号と同じ間隔でキャッシュする。店が設定を変えてから画面に届くまで
    /// 数分かかることがあるが、店頭での確定時には最新の設定で検証し直す。
    /// Field がこの設定を知らない（404）ときは空にし、従来どおりの画面にする。
    pub async fn guest_settings(
        &self,
        field: &FieldClient,
        tenant_id: &str,
    ) -> Result<GuestSettings, ApiError> {
        if let Some(settings) = self.cached_guest_settings(tenant_id) {
            return Ok(settings);
        }
        let settings = match field.public_registration_form(tenant_id).await {
            Ok(form) => GuestSettings {
                fields: guest_fields(&form.reception_fields),
                consent_items: form.consent_items,
            },
            Err(FieldError::NotFound(_)) => GuestSettings::default(),
            Err(other) => {
                return Err(ApiError::bad_gateway(
                    "受付項目を取得できませんでした。しばらくしてからもう一度お試しください。",
                )
                .with_source(anyhow::anyhow!(other)))
            }
        };
        let Ok(mut cache) = self.guest_settings.lock() else {
            return Ok(settings);
        };
        if cache.len() >= MAX_CACHED_STORES {
            cache.retain(|_, (recorded_at, _)| recorded_at.elapsed() < STORE_NAME_TTL);
            if cache.len() >= MAX_CACHED_STORES {
                cache.clear();
            }
        }
        cache.insert(tenant_id.to_owned(), (Instant::now(), settings.clone()));
        Ok(settings)
    }

    fn cached_guest_settings(&self, tenant_id: &str) -> Option<GuestSettings> {
        let cache = self.guest_settings.lock().ok()?;
        let (recorded_at, settings) = cache.get(tenant_id)?;
        (recorded_at.elapsed() < STORE_NAME_TTL).then(|| settings.clone())
    }

    fn cached_store_name(&self, tenant_id: &str) -> Option<String> {
        let cache = self.store_names.lock().ok()?;
        let (recorded_at, name) = cache.get(tenant_id)?;
        (recorded_at.elapsed() < STORE_NAME_TTL).then(|| name.clone())
    }

    fn remember_store_name(&self, tenant_id: &str, name: String) {
        let Ok(mut cache) = self.store_names.lock() else {
            return;
        };
        if cache.len() >= MAX_CACHED_STORES {
            cache.retain(|_, (recorded_at, _)| recorded_at.elapsed() < STORE_NAME_TTL);
            if cache.len() >= MAX_CACHED_STORES {
                cache.clear();
            }
        }
        cache.insert(tenant_id.to_owned(), (Instant::now(), name));
    }

    /// 1件書き込む権利を店舗の予算から引く。足りなければ 429。
    fn spend(&self, tenant_id: &str) -> Result<(), ApiError> {
        let Ok(mut budget) = self.budget.lock() else {
            return Ok(());
        };
        let now = Instant::now();
        budget.retain(|_, (started_at, _)| now.duration_since(*started_at) < BUDGET_WINDOW);

        let (_, used) = budget
            .entry(tenant_id.to_owned())
            .or_insert_with(|| (now, 0));
        if *used >= CREATE_LIMIT_PER_TENANT_PER_MINUTE {
            return Err(ApiError::too_many_requests(
                "ただいま事前受付が混み合っています。しばらくしてからもう一度お試しください。",
            ));
        }
        *used += 1;
        Ok(())
    }
}

fn unknown_store() -> ApiError {
    ApiError::not_found("この受付URLは利用できません。店舗のQRコードをもう一度読み取ってください。")
}

// ── 公開経路（匿名） ────────────────────────────────────────────────────

/// `GET /v1/public/reception/{tenant_id}` — 事前受付の画面が描く定義。
pub async fn public_reception(
    State(state): State<AppState>,
    Path(tenant_id): Path<String>,
) -> Result<Json<PublicReceptionResponse>, ApiError> {
    let store_name = state
        .public_reception
        .store_name(&state.field, &tenant_id)
        .await?;
    let settings = state
        .public_reception
        .guest_settings(&state.field, &tenant_id)
        .await?;

    Ok(Json(PublicReceptionResponse {
        store_name,
        courses: pricing::courses_at(state.config.now()),
        rules: &rules::RULES,
        limits: LIMITS,
        reception_fields: settings.fields,
        field_consent_items: settings.consent_items,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicReceptionSubmission {
    #[serde(flatten)]
    reception: ReceptionRequest,
    #[serde(default)]
    returning_visit: bool,
}

/// `POST /v1/public/reception/{tenant_id}/pre-receptions` — 事前受付を預かる。
///
/// 事前受付では店舗が「お客様入力で必須」にした欄を検証する。
/// 店頭確定時には Field の最新の受付設定で再検証する。
pub async fn create_pre_reception(
    State(state): State<AppState>,
    Path(tenant_id): Path<String>,
    payload: Result<Json<PublicReceptionSubmission>, JsonRejection>,
) -> Result<(StatusCode, Json<PreReceptionCreatedResponse>), ApiError> {
    let Json(PublicReceptionSubmission {
        reception: request,
        returning_visit,
    }) = payload.map_err(|rejection| {
        ApiError::invalid_reception("受付内容を読み取れませんでした。入力内容をご確認ください。")
            .with_source(anyhow::Error::new(rejection))
    })?;
    if request.plan_id.is_some()
        || request.confirmed_customer_id.is_some()
        || request.confirmed_subject_ids.is_some()
        || request.confirmed_credential_ids.is_some()
        || !request.new_credentials.is_empty()
        || !request.credential_updates.is_empty()
    {
        return Err(ApiError::invalid_reception(
            "会員プランは店頭でスタッフが確認します。",
        ));
    }
    let now = state.config.now();
    let lookup_only = returning_visit && request.owner.name.trim().is_empty();
    let mut reception = if lookup_only {
        receptions::validate_public_returning_lookup(request, now)
    } else {
        receptions::validate_public(request, now)
    }
    .map_err(ApiError::invalid_reception)?;

    // 店舗の実在確認を先にする。存在しない店舗の予算を消費させない。
    let store_name = state
        .public_reception
        .store_name(&state.field, &tenant_id)
        .await?;
    let GuestSettings {
        fields: guest_fields,
        consent_items,
    } = state
        .public_reception
        .guest_settings(&state.field, &tenant_id)
        .await?;
    validate_guest_consents(&consent_items, &mut reception).map_err(ApiError::invalid_reception)?;
    let enabled = |key| {
        guest_fields
            .iter()
            .any(|field| field.field_key == key && field.enabled)
    };
    if !enabled("customer_birth_date") {
        reception.owner.birth_date = None;
    }
    if !enabled("subject_birth_date") {
        for dog in &mut reception.dogs {
            dog.birth_date = None;
        }
    }
    let today = now.format("%Y-%m-%d").to_string();
    if std::iter::once(reception.owner.birth_date.as_deref())
        .chain(reception.dogs.iter().map(|dog| dog.birth_date.as_deref()))
        .flatten()
        .any(|date| date.starts_with("0000") || date > today.as_str())
    {
        return Err(ApiError::invalid_reception("生年月日をご確認ください。"));
    }
    validate_guest_requirements(
        guest_fields
            .iter()
            .filter(|field| !lookup_only || !field.field_key.starts_with("customer_")),
        &reception,
    )
    .map_err(ApiError::invalid_reception)?;
    state.public_reception.spend(&tenant_id)?;

    let (code, expires_at, dog_count) =
        insert_pending(&state, &tenant_id, &reception, None, returning_visit).await?;
    Ok((
        StatusCode::CREATED,
        Json(PreReceptionCreatedResponse {
            status: STATUS_PENDING,
            code,
            store_name,
            owner_name: reception.owner.name,
            dog_count,
            total_amount: reception.total_amount,
            expires_at,
            returning_visit,
        }),
    ))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StaffStagedReception {
    pub code: String,
}

/// Stage a staff-entered reception before any Field mutation so an uncertain
/// result can be found and recovered using the same durable confirmation path.
pub async fn stage_staff_reception(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<ReceptionRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<StaffStagedReception>), ApiError> {
    let Json(request) =
        payload.map_err(|_| ApiError::invalid_reception("受付内容を読み取れませんでした。"))?;
    let credentials = resolve_credentials(&state, &headers).await?;
    let code = stage_staff_request(&state, credentials.tenant_id(), request).await?;
    Ok((StatusCode::CREATED, Json(StaffStagedReception { code })))
}

async fn stage_staff_request(
    state: &AppState,
    tenant_id: &str,
    request: ReceptionRequest,
) -> Result<String, ApiError> {
    let draft = serde_json::to_value(&request).map_err(ApiError::internal)?;
    let reception = receptions::validate_dynamic(request, state.config.now())
        .map_err(ApiError::invalid_reception)?;
    let (code, _, _) = insert_pending(state, tenant_id, &reception, Some(&draft), false).await?;
    Ok(code)
}

pub(crate) async fn confirm_staff_reception(
    state: &AppState,
    credentials: crate::field::FieldCredentials<'_>,
    request: ReceptionRequest,
) -> Result<ReceptionRecord, ApiError> {
    let code = stage_staff_request(state, credentials.operator_id, request).await?;
    confirm_pending(state, credentials, &code, None).await
}

async fn insert_pending(
    state: &AppState,
    tenant_id: &str,
    reception: &receptions::ValidReception,
    draft: Option<&serde_json::Value>,
    returning_visit: bool,
) -> Result<(String, NaiveDateTime, u8), ApiError> {
    let now = clock::naive_now();
    let expires_at = now + PRE_RECEPTION_TTL;
    let dogs: Vec<PreReceptionDog> = reception
        .dogs
        .iter()
        .map(|dog| PreReceptionDog {
            name: dog.name.clone(),
            birth_date: dog.birth_date.clone(),
            breed: dog.breed.clone(),
            age_years: dog.age_years,
            sex: dog.sex.clone(),
        })
        .collect();
    let dogs_json = serde_json::to_string(&dogs).expect("dog inputs are plain strings and numbers");
    let confirmed_rules = serde_json::to_string(&reception.confirmed_rules)
        .expect("rule ids are plain strings and always serialise");
    let dog_count = u8::try_from(dogs.len()).unwrap_or(u8::MAX);

    // 期限切れのまま放置された行は、この店舗の分だけ折を見て片付ける。
    sqlx::query("DELETE FROM pre_receptions WHERE tenant_id = ? AND status = ? AND expires_at < ?")
        .bind(tenant_id)
        .bind(STATUS_PENDING)
        .bind(now - EXPIRED_RETENTION)
        .execute(&state.pool)
        .await?;

    let mut code = new_code();
    for attempt in 1..=MAX_CODE_ATTEMPTS {
        let inserted = sqlx::query(
            r"INSERT INTO pre_receptions
                (tenant_id, code, status, owner_name, owner_birth_date, owner_name_kana, owner_phone, owner_email, owner_address,
                 dogs, confirmed_rules, dog_count, total_amount, created_at, expires_at, draft_request, returning_visit,
                 field_consents)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(tenant_id)
        .bind(&code)
        .bind(STATUS_PENDING)
        .bind(&reception.owner.name)
        .bind(reception.owner.birth_date.as_deref())
        .bind(&reception.owner.name_kana)
        .bind(&reception.owner.phone)
        .bind(reception.owner.email.as_deref())
        .bind(reception.owner.address.as_ref().map(sqlx::types::Json))
        .bind(&dogs_json)
        .bind(&confirmed_rules)
        .bind(dog_count)
        .bind(reception.total_amount)
        .bind(now)
        .bind(expires_at)
        .bind(draft.map(sqlx::types::Json))
        .bind(returning_visit)
        .bind(
            (!reception.field_consents.is_empty())
                .then_some(sqlx::types::Json(&reception.field_consents)),
        )
        .execute(&state.pool)
        .await;

        match inserted {
            Ok(_) => break,
            Err(error) if crate::db::is_duplicate_entry(&error) && attempt < MAX_CODE_ATTEMPTS => {
                tracing::warn!(attempt, "pre-reception code collided, drawing another");
                code = new_code();
            }
            Err(error) => return Err(error.into()),
        }
    }

    Ok((code, expires_at, dog_count))
}

/// 6桁の受付コード。`uuid` の乱数をそのまま使い、新しい依存を増やさない。
fn new_code() -> String {
    let bytes = uuid::Uuid::new_v4().into_bytes();
    let value = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) % CODE_SPACE;
    format!("{value:0width$}", width = CODE_LEN)
}

fn is_code(value: &str) -> bool {
    value.len() == CODE_LEN && value.bytes().all(|byte| byte.is_ascii_digit())
}

// ── 店頭経路（サインイン済み） ───────────────────────────────────────────

/// `GET /v1/pre-receptions` — この店舗で受付を待っている事前受付。
pub async fn list_pre_receptions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<PreReceptionListResponse>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;

    let rows: Vec<PreReceptionRow> = sqlx::query_as(&format!(
        "{PRE_RECEPTION_SELECT} WHERE tenant_id = ? AND ((status = ? AND expires_at > ?) OR status IN ('confirming', 'uncertain', 'recovering'))
         ORDER BY created_at DESC, id DESC LIMIT ?"
    ))
    .bind(credentials.tenant_id())
    .bind(STATUS_PENDING)
    .bind(clock::naive_now())
    .bind(DEFAULT_LIST_LIMIT)
    .fetch_all(&state.pool)
    .await?;

    let now = state.config.now();
    Ok(Json(PreReceptionListResponse {
        pre_receptions: rows.into_iter().map(|row| row.into_summary(now)).collect(),
    }))
}

/// `GET /v1/pre-receptions/{code}` — 受付コードの中身を、受付する前に見せる。
pub async fn get_pre_reception(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<Json<PreReceptionSummary>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let row = load_pending(&state, credentials.tenant_id(), &code).await?;
    Ok(Json(row.into_summary(state.config.now())))
}

/// Resolve a previously staged operation without sending another Field write.
pub async fn get_pre_reception_result(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<Json<PreReceptionResult>, ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let code = code.trim();
    if !is_code(code) {
        return Err(ApiError::bad_request("受付コードを確認してください。"));
    }
    let row: Option<(String, Option<u64>)> = sqlx::query_as(
        "SELECT status, reception_id FROM pre_receptions WHERE tenant_id = ? AND code = ?",
    )
    .bind(credentials.tenant_id())
    .bind(code)
    .fetch_optional(&state.pool)
    .await?;
    let (status, reception_id) =
        row.ok_or_else(|| ApiError::not_found("この受付コードは見つかりません。"))?;
    let reception = if status == "confirmed" {
        let id = reception_id.ok_or_else(|| {
            ApiError::conflict("受付記録を確認できません。管理者にお問い合わせください。")
        })?;
        Some(read_receipt(&state, credentials.tenant_id(), id).await?)
    } else {
        None
    };
    Ok(Json(PreReceptionResult { status, reception }))
}

pub(crate) async fn read_receipt(
    state: &AppState,
    tenant_id: &str,
    id: u64,
) -> Result<ReceptionRecord, ApiError> {
    let row: ReceptionRow = sqlx::query_as(&format!(
        "{RECEPTION_SELECT} WHERE r.tenant_id = ? AND r.id = ? AND r.field_usage_request IS NULL"
    ))
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| {
        ApiError::conflict("受付記録を確認できません。管理者にお問い合わせください。")
    })?;
    records::attach_dogs(&state.pool, vec![row])
        .await?
        .pop()
        .ok_or_else(|| {
            ApiError::conflict("受付記録を確認できません。管理者にお問い合わせください。")
        })
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmPreReceptionRequest {
    pub reception: Option<ReceptionRequest>,
    #[serde(default)]
    pub field_consents: Option<Vec<receptions::FieldConsentAnswer>>,
}

/// `POST /v1/pre-receptions/{code}/confirm` — 事前受付を受付にする。
///
/// ここで初めて Field の顧客台帳に触れる。名乗っている店舗の資格情報で名寄せと
/// 登録をし、店頭端末からの受付と同じ経路で愛犬と来場受付を保存し、受付番号を
/// 採番する。応答も `POST /v1/receptions` と同じ形なので、端末は受付票を同じ
/// ように描ける。
pub async fn confirm_pre_reception(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
    payload: Option<Json<ConfirmPreReceptionRequest>>,
) -> Result<(StatusCode, Json<CreateReceptionResponse>), ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let reception = confirm_pending(
        &state,
        credentials.as_field(),
        &code,
        payload.map(|Json(value)| value),
    )
    .await?;
    Ok((
        StatusCode::CREATED,
        Json(CreateReceptionResponse {
            status: "accepted",
            reception,
        }),
    ))
}

async fn confirm_pending(
    state: &AppState,
    credentials: crate::field::FieldCredentials<'_>,
    code: &str,
    payload: Option<ConfirmPreReceptionRequest>,
) -> Result<ReceptionRecord, ApiError> {
    let tenant_id = credentials.operator_id;
    let row = load_pending(state, tenant_id, code).await?;
    let pre_reception_id = row.id;

    // 先に自分のものにする。2台の端末が同じコードを同時に入力しても、受付は1件。
    let claimed = sqlx::query(
        "UPDATE pre_receptions SET status = ?, confirmed_at = ? WHERE id = ? AND tenant_id = ? AND status = ?",
    )
    .bind(STATUS_CONFIRMING)
    .bind(clock::naive_now())
    .bind(pre_reception_id)
    .bind(tenant_id)
    .bind(STATUS_PENDING)
    .execute(&state.pool)
    .await?;
    if claimed.rows_affected() == 0 {
        return Err(already_used());
    }

    let outcome = async {
        // 預かったときと同じ検証を通す。確認事項の定義が変わっていれば、ここで
        // 弾かれて端末に日本語で理由が出る。
        let lookup_only = row.returning_visit && row.owner_name.is_empty();
        let mut request = row.into_request();
        let lookup = lookup_only
            .then(|| crate::customers::ExactContact::from_returning_owner(&request.owner))
            .transpose()
            .map_err(ApiError::invalid_reception)?;
        if let Some(input) = payload {
            if let Some(updated) = input.reception {
                if updated.dogs.len() > request.dogs.len() {
                    return Err(ApiError::invalid_reception(
                        "事前受付の頭数を増やす場合は、新しく受付してください。",
                    ));
                }
                request = updated;
            } else if let Some(consents) = input.field_consents {
                request.field_consents = consents;
            }
        }
        let matched_customer = if let Some(lookup) = lookup {
            let id = request
                .confirmed_customer_id
                .as_deref()
                .filter(|id| {
                    id.starts_with("cus_")
                        && id.len() <= 64
                        && id
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
                })
                .ok_or_else(|| {
                    ApiError::invalid_reception("登録済みのお客さまを検索して選択してください。")
                })?;
            let customer = state.field.get_customer(credentials, id).await?;
            if !lookup.matches(&customer)
                || receptions::name_key(&request.owner.name) != receptions::name_key(&customer.name)
            {
                return Err(ApiError::invalid_reception(
                    "受付コードの情報と一致するお客さまを選択してください。",
                ));
            }
            Some(customer)
        } else {
            None
        };
        let request_snapshot = serde_json::to_value(&request).map_err(ApiError::internal)?;
        let reception = receptions::validate_dynamic(request, state.config.now())
            .map_err(ApiError::invalid_reception)?;
        let registered = receptions::register_field_reception_for_pre_reception(
            state,
            credentials,
            &reception,
            Some((pre_reception_id, tenant_id, request_snapshot)),
            matched_customer,
        )
        .await?;
        let id = receptions::persist_with_retry_for_pre_reception(
            &state.pool,
            tenant_id,
            &registered,
            &reception,
            pre_reception_id,
        )
        .await?;
        finish_usage_reception(state, credentials, pre_reception_id, id).await
    }
    .await;

    match outcome {
        Ok(record) => Ok(record),
        Err(error) => {
            // Only a failure before the Field write began can be retried. Once
            // sent, a missing response or local DB failure is ambiguous.
            sqlx::query("UPDATE pre_receptions SET status = ?, confirmed_at = NULL WHERE id = ? AND tenant_id = ? AND status = ?")
                .bind(STATUS_PENDING)
                .bind(pre_reception_id)
                .bind(tenant_id)
                .bind(STATUS_CONFIRMING)
                .execute(&state.pool)
                .await?;
            Err(error)
        }
    }
}

async fn finish_usage_reception(
    state: &AppState,
    credentials: crate::field::FieldCredentials<'_>,
    pre_reception_id: u64,
    reception_id: u64,
) -> Result<ReceptionRecord, ApiError> {
    let tenant_id = credentials.operator_id;
    let (request, field_id): (Option<sqlx::types::Json<serde_json::Value>>, Option<String>) =
        sqlx::query_as("SELECT field_usage_request, field_usage_id FROM receptions WHERE tenant_id = ? AND id = ?")
            .bind(tenant_id).bind(reception_id).fetch_one(&state.pool).await?;
    if let Some(sqlx::types::Json(request)) = request {
        let field_id = state
            .field
            .record_usage_reception(credentials, request)
            .await?;
        let mut tx = state.pool.begin().await?;
        let saved = sqlx::query(
            "UPDATE receptions SET field_usage_id = ?, field_usage_request = NULL
            WHERE tenant_id = ? AND id = ? AND field_usage_request IS NOT NULL",
        )
        .bind(&field_id)
        .bind(tenant_id)
        .bind(reception_id)
        .execute(&mut *tx)
        .await?;
        if saved.rows_affected() == 1 {
            let confirmed = sqlx::query(
                "UPDATE pre_receptions SET status = 'confirmed', confirmation_snapshot = NULL
                WHERE tenant_id = ? AND id = ? AND reception_id = ? AND status = 'uncertain'",
            )
            .bind(tenant_id)
            .bind(pre_reception_id)
            .bind(reception_id)
            .execute(&mut *tx)
            .await?;
            if confirmed.rows_affected() != 1 {
                return Err(ApiError::conflict("事前受付の状態が変わりました。"));
            }
        }
        tx.commit().await?;
    } else if field_id.is_none() {
        return Err(ApiError::conflict("Field に送る受付内容が見つかりません。"));
    }
    read_receipt(state, tenant_id, reception_id).await
}

/// 店舗とコードで1件引く。無い・使用済み・期限切れは、端末にそのまま出せる
/// 日本語で区別して返す。
async fn load_pending(
    state: &AppState,
    tenant_id: &str,
    code: &str,
) -> Result<PreReceptionRow, ApiError> {
    let code = code.trim();
    if !is_code(code) {
        return Err(ApiError::bad_request(format!(
            "受付コードは{CODE_LEN}桁の数字です。もう一度ご確認ください。"
        )));
    }

    // 店舗の外は見えない。他店舗のコードは「見つからない」でしかない。
    let row: Option<PreReceptionRow> = sqlx::query_as(&format!(
        "{PRE_RECEPTION_SELECT} WHERE tenant_id = ? AND code = ?"
    ))
    .bind(tenant_id)
    .bind(code)
    .fetch_optional(&state.pool)
    .await?;

    let row = row.ok_or_else(|| {
        ApiError::not_found("この受付コードは見つかりません。番号をもう一度ご確認ください。")
    })?;
    if row.status == STATUS_UNCERTAIN
        || row.status == STATUS_CONFIRMING
        || row.status == "recovering"
    {
        return Err(ApiError::conflict(
            "事前受付の登録結果を確認中です。再登録せず、スタッフにお知らせください。",
        ));
    }
    if row.status != STATUS_PENDING {
        return Err(already_used());
    }
    if row.expires_at <= clock::naive_now() {
        return Err(ApiError::gone(
            "この受付コードは有効期限が切れています。お手数ですが、もう一度はじめから入力してください。",
        ));
    }
    Ok(row)
}

/// Staff-only recovery replays the exact Field payload saved before dispatch.
/// A separate database lock serializes recoveries and is released on a crash.
pub async fn recover_pre_reception(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<(StatusCode, Json<CreateReceptionResponse>), ApiError> {
    let credentials = resolve_credentials(&state, &headers).await?;
    let code = code.trim();
    if !is_code(code) {
        return Err(ApiError::bad_request("受付コードを確認してください。"));
    }
    let id: Option<u64> = sqlx::query_scalar(
        "SELECT id FROM pre_receptions WHERE tenant_id = ? AND code = ? AND status = 'uncertain'",
    )
    .bind(credentials.tenant_id())
    .bind(code)
    .fetch_optional(&state.pool)
    .await?;
    let id = id.ok_or_else(|| {
        ApiError::conflict("復旧できる事前受付がありません。受付状況を確認してください。")
    })?;
    let _permit = state
        .pre_reception_recovery_limit
        .acquire()
        .await
        .map_err(|_| ApiError::not_configured("事前受付の復旧を一時的に利用できません。"))?;
    let mut recovery_lock = state.pool.begin().await?;
    sqlx::query("INSERT INTO pre_reception_recovery_locks (tenant_id, pre_reception_id) VALUES (?, ?) ON DUPLICATE KEY UPDATE pre_reception_id = VALUES(pre_reception_id)")
        .bind(credentials.tenant_id()).bind(id).execute(&mut *recovery_lock).await?;
    let reception = recover_pending(&state, credentials.as_field(), id).await?;
    recovery_lock.commit().await?;
    Ok((
        StatusCode::CREATED,
        Json(CreateReceptionResponse {
            status: "accepted",
            reception,
        }),
    ))
}

async fn recover_pending(
    state: &AppState,
    credentials: crate::field::FieldCredentials<'_>,
    id: u64,
) -> Result<ReceptionRecord, ApiError> {
    let row: Option<(Option<u64>, Option<sqlx::types::Json<receptions::ConfirmationSnapshot>>)> =
        sqlx::query_as("SELECT reception_id, confirmation_snapshot FROM pre_receptions WHERE id = ? AND tenant_id = ? AND status = 'uncertain'")
            .bind(id).bind(credentials.operator_id).fetch_optional(&state.pool).await?;
    let (reception_id, snapshot) = row.ok_or_else(|| {
        ApiError::conflict("事前受付の状態が変わりました。受付状況を確認してください。")
    })?;
    if let Some(reception_id) = reception_id {
        return finish_usage_reception(state, credentials, id, reception_id).await;
    }
    let snapshot = snapshot
        .ok_or_else(|| {
            ApiError::conflict(
                "復旧に必要な登録内容がありません。Field と受付履歴を確認してください。",
            )
        })?
        .0;
    if !snapshot.replay_safe || !state.config.field_membership_replay_verified {
        return Err(ApiError::conflict("Field の安全な再送が確認できないため、自動復旧できません。Field と受付履歴を確認してください。"));
    }
    if snapshot
        .field_input
        .get("planIfAbsent")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
        && !state.config.field_plan_guard_verified
    {
        return Err(ApiError::conflict(
            "Field のプラン重複防止を確認できないため、自動復旧できません。",
        ));
    }
    if snapshot
        .field_input
        .get("updateExistingCredentials")
        .is_some()
        && !state.config.field_credential_update_verified
    {
        return Err(ApiError::conflict(
            "Field の証明書更新を確認できないため、自動復旧できません。",
        ));
    }
    if snapshot
        .field_input
        .get("rejectDuplicateCredentials")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
        && !state.config.field_credential_guard_verified
    {
        return Err(ApiError::conflict(
            "Field の証明書の重複防止を確認できないため、自動復旧できません。",
        ));
    }
    if snapshot
        .field_input
        .get("reuseExistingCredentialIds")
        .is_some()
        && !state.config.field_existing_credential_verified
    {
        return Err(ApiError::conflict(
            "Field の登録済み証明書確認を利用できないため、自動復旧できません。",
        ));
    }
    if snapshot
        .field_input
        .get("reuseExistingSubjectIds")
        .is_some()
        && !state.config.field_existing_subject_verified
    {
        return Err(ApiError::conflict(
            "Field の登録済み愛犬確認を利用できないため、自動復旧できません。",
        ));
    }
    if snapshot.field_input.get("reuseExistingPlanId").is_some()
        && !state.config.field_existing_plan_verified
    {
        return Err(ApiError::conflict(
            "Field の登録済みプラン確認を利用できないため、自動復旧できません。",
        ));
    }
    if snapshot
        .field_input
        .get("rejectDuplicateSubjects")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
        && !state.config.field_subject_guard_verified
    {
        return Err(ApiError::conflict(
            "Field の愛犬の重複防止を確認できないため、自動復旧できません。",
        ));
    }
    let dog_count = snapshot.request.dogs.len();
    let mut reception = receptions::validate_dynamic(snapshot.request, state.config.now())
        .map_err(ApiError::invalid_reception)?;
    // 料金は受付した時刻の時間帯で決まり、復旧する時刻とは帯が違うことがある。
    // 保存済みの金額がどちらかのコースに載っていれば、その金額のまま復旧する。
    if !pricing::is_listed_amount(dog_count, snapshot.total_amount) {
        return Err(ApiError::conflict(
            "受付時から料金設定が変わったため自動復旧できません。スタッフに確認してください。",
        ));
    }
    reception.total_amount = snapshot.total_amount;
    if !snapshot
        .field_input
        .get("requestKey")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|key| key.starts_with("cafe-pre-") && key.len() <= 128)
    {
        return Err(ApiError::conflict(
            "復旧用の登録キーがないため自動復旧できません。",
        ));
    }
    let registered = receptions::finish_prepared_registration(
        state,
        credentials,
        &reception,
        snapshot.field_input,
        snapshot.existing_customer,
        snapshot.existing_subjects,
        snapshot.custom_field_definitions,
    )
    .await?;
    let reception_id = receptions::persist_with_retry_for_pre_reception(
        &state.pool,
        credentials.operator_id,
        &registered,
        &reception,
        id,
    )
    .await?;
    finish_usage_reception(state, credentials, id, reception_id).await
}

fn already_used() -> ApiError {
    ApiError::conflict("この受付コードはすでに受付済みです。")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_is_six_digits() {
        for _ in 0..100 {
            let code = new_code();
            assert!(is_code(&code), "{code}");
        }
    }

    #[test]
    fn a_code_is_read_strictly() {
        assert!(is_code("012345"));
        assert!(!is_code("12345"));
        assert!(!is_code("1234567"));
        assert!(!is_code("12345a"));
        assert!(!is_code("１２３４５６"));
    }

    #[test]
    fn a_store_that_is_not_a_tenant_id_is_refused_before_field_is_asked() {
        // 127.0.0.1:1 refuses instantly; the shape check must return first.
        let field = FieldClient::new("http://127.0.0.1:1".to_owned()).expect("client");
        let guard = PublicReceptionGuard::default();
        let error = tokio::runtime::Runtime::new()
            .expect("runtime")
            .block_on(guard.store_name(&field, "not-a-tenant"))
            .expect_err("refused");
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
    }

    fn public_field(
        key: &str,
        enabled: bool,
        required_for_self_entry: bool,
    ) -> PublicReceptionField {
        PublicReceptionField {
            field_key: key.to_owned(),
            enabled,
            label: format!("{key}の欄"),
            required_for_self_entry,
        }
    }

    #[test]
    fn only_the_boxes_the_phone_asks_are_passed_on() {
        let fields = guest_fields(&[
            public_field("customer_address", true, true),
            public_field("customer_email", false, true),
            public_field("subject_note", true, true),
            public_field("plan", true, false),
        ]);
        assert_eq!(
            fields,
            vec![
                GuestReceptionField {
                    field_key: "customer_address".into(),
                    enabled: true,
                    label: "customer_addressの欄".into(),
                    required: true,
                },
                // 用紙に無い欄は、お客さまにも求めない。
                GuestReceptionField {
                    field_key: "customer_email".into(),
                    enabled: false,
                    label: "customer_emailの欄".into(),
                    required: false,
                },
            ]
        );
    }

    #[test]
    fn a_box_the_guest_must_answer_is_checked_before_the_reception_is_kept() {
        let request = serde_json::from_value(serde_json::json!({
            "owner": {"name": "サンプル 太郎", "phone": "090-1234-5678"},
            "dogs": [{"name":"モカ","breed":"柴犬","ageYears":3,"sex":"male"}],
            "confirmedRules":["vaccination","health","supervision","manners"]
        }))
        .unwrap();
        let reception = receptions::validate_public(request, clock::now()).unwrap();

        let fields = guest_fields(&[public_field("customer_address", true, true)]);
        let error = validate_guest_requirements(&fields, &reception).unwrap_err();
        assert!(error.contains("customer_addressの欄"), "{error}");

        // スタッフ入力だけの必須は、お客さまには求めない。
        let staff_only = guest_fields(&[public_field("customer_address", true, false)]);
        assert!(validate_guest_requirements(&staff_only, &reception).is_ok());
    }

    fn store_consent(key: &str) -> PublicConsentItem {
        PublicConsentItem {
            consent_key: key.to_owned(),
            label: format!("{key}の確認"),
            body: None,
            required: true,
            terms_version: "1".to_owned(),
        }
    }

    fn guest_reception(rules: &[&str], consents: serde_json::Value) -> receptions::ValidReception {
        let request = serde_json::from_value(serde_json::json!({
            "owner": {"name": "架空 花子", "phone": "090-0000-0000"},
            "dogs": [{"name":"モカ","breed":"柴犬","ageYears":3,"sex":"female"}],
            "confirmedRules": rules,
            "fieldConsents": consents,
        }))
        .unwrap();
        receptions::validate_public(request, clock::now()).unwrap()
    }

    #[test]
    fn a_store_with_its_own_checklist_takes_the_guests_answers_to_it() {
        let items = [store_consent("vaccination"), store_consent("toys")];
        let answer = |key: &str| {
            serde_json::json!({
                "consentKey": key, "termsVersion": "1", "label": format!("{key}の確認"), "body": null, "accepted": true,
            })
        };

        let mut agreed = guest_reception(
            &[],
            serde_json::json!([answer("vaccination"), answer("toys")]),
        );
        validate_guest_consents(&items, &mut agreed).expect("every item agreed");
        assert_eq!(agreed.field_consents.len(), 2);
        assert!(agreed.confirmed_rules.is_empty());

        let mut partial = guest_reception(&[], serde_json::json!([answer("vaccination")]));
        let error = validate_guest_consents(&items, &mut partial).unwrap_err();
        assert!(error.contains("toysの確認"), "{error}");
    }

    #[test]
    fn a_store_without_its_own_checklist_still_needs_the_four_fixed_items() {
        let mut none = guest_reception(&[], serde_json::json!([]));
        assert!(validate_guest_consents(&[], &mut none).is_err());

        let mut all = guest_reception(
            &["vaccination", "health", "supervision", "manners"],
            serde_json::json!([]),
        );
        validate_guest_consents(&[], &mut all).expect("fixed items agreed");
        assert_eq!(all.confirmed_rules.len(), 4);
    }

    #[test]
    fn the_write_budget_is_per_store() {
        let guard = PublicReceptionGuard::default();
        for _ in 0..CREATE_LIMIT_PER_TENANT_PER_MINUTE {
            guard.spend("tn_a").expect("within budget");
        }
        assert_eq!(
            guard.spend("tn_a").expect_err("over budget").status(),
            StatusCode::TOO_MANY_REQUESTS
        );
        guard
            .spend("tn_b")
            .expect("another store has its own budget");
    }
}
