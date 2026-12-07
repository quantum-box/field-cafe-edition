//! Shared plumbing between the HTTP surface and TACHYON Field.
//!
//! The desktop and phone UIs never talk to Field directly: the browser has no
//! way to hold a Field token safely, and CORS on `tachyon-field-api` does not
//! know about this app. Every call arrives here first, gains tenant context,
//! and goes out under a single client.

use std::sync::Arc;

use axum::{
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Serialize;

use crate::{
    auth::{read_claim, TachyonAuth},
    config::RuntimeConfig,
    db::Db,
    field::{FieldClient, FieldCredentials, FieldError},
    pre_receptions::PublicReceptionGuard,
};

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<RuntimeConfig>,
    pub field: FieldClient,
    /// Confirms a caller may act as the店舗 they named (ADR-0003).
    pub auth: TachyonAuth,
    /// 愛犬と来場受付だけを持つ。お客さま本体は Field 側にある。
    pub pool: Db,
    /// 匿名の事前受付経路が使う、店舗ごとの屋号キャッシュと書き込み予算（ADR-0004）。
    pub public_reception: PublicReceptionGuard,
    /// A recovery holds a lock connection while making Field calls and needs a
    /// second DB connection to persist. Bound concurrent recoveries per pool.
    pub(crate) pre_reception_recovery_limit: Arc<tokio::sync::Semaphore>,
}

impl AppState {
    pub fn new(config: RuntimeConfig, field: FieldClient, auth: TachyonAuth, pool: Db) -> Self {
        Self {
            config: Arc::new(config),
            field,
            auth,
            pool,
            public_reception: PublicReceptionGuard::default(),
            pre_reception_recovery_limit: Arc::new(tokio::sync::Semaphore::new(2)),
        }
    }
}

/// Owned form of [`FieldCredentials`], resolved once per request.
pub struct CallerCredentials {
    authorization: String,
    operator_id: String,
    platform_id: Option<String>,
}

impl CallerCredentials {
    /// The店舗 this request acts as, confirmed by [`crate::auth`].
    ///
    /// Every query against this app's own tables is scoped by it. It is the
    /// only tenant value in the process that a caller did not simply assert.
    pub fn tenant_id(&self) -> &str {
        &self.operator_id
    }

    pub fn as_field(&self) -> FieldCredentials<'_> {
        FieldCredentials {
            authorization: &self.authorization,
            operator_id: &self.operator_id,
            platform_id: self.platform_id.as_deref(),
        }
    }
}

/// Works out who this request acts as upstream, and refuses to guess.
///
/// The caller says who they are (`Authorization`) and which店舗 they are acting
/// as (`x-operator-id`); TACHYON is asked whether those belong together. Only
/// the confirmed tenant is returned, so a claimed one cannot reach Field or a
/// database query. There is no anonymous fallback: the store token that used to
/// stand in for a missing bearer is gone, and with it the ability to reach a
/// store's orders without being anyone.
pub async fn resolve_credentials(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<CallerCredentials, ApiError> {
    let claim = read_claim(headers)?;
    let tenant = state
        .auth
        .verify(&claim.authorization, &claim.operator_id)
        .await?;

    Ok(CallerCredentials {
        authorization: claim.authorization,
        operator_id: tenant.as_str().to_owned(),
        platform_id: tenant
            .platform_id()
            .map(str::to_owned)
            .or_else(|| state.config.platform_id.clone()),
    })
}

#[derive(Debug, Serialize)]
struct ErrorBody {
    error: &'static str,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    stock: Option<StockShortage>,
}

/// 来場者が読むのは店頭端末の画面なので、`message` は必ず日本語にする。
/// serde や sqlx の英語メッセージは `source` に入れてログにだけ残す。
#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
    source: Option<anyhow::Error>,
    /// 在庫切れのとき、どの商品が足りないか（画面が商品名を出し、売切れ表示にする）。
    stock: Option<StockShortage>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StockShortage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub product_id: Option<String>,
    pub available: i64,
    pub requested: i64,
}

impl ApiError {
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "invalid_request",
            message: message.into(),
            source: None,
            stock: None,
        }
    }

    /// 受付内容そのものが要件を満たしていない場合。
    pub fn invalid_reception(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "invalid_reception",
            message: message.into(),
            source: None,
            stock: None,
        }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "not_found",
            message: message.into(),
            source: None,
            stock: None,
        }
    }

    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: "unauthorized",
            message: message.into(),
            source: None,
            stock: None,
        }
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: "forbidden",
            message: message.into(),
            source: None,
            stock: None,
        }
    }

    pub fn gone(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::GONE,
            code: "expired",
            message: message.into(),
            source: None,
            stock: None,
        }
    }

    /// Field が「在庫が足りない」と断ったとき。英語の生のメッセージは出さない。
    pub fn out_of_stock(shortage: StockShortage) -> Self {
        let message = if shortage.available <= 0 {
            "在庫切れの商品があります。カートから外してから注文してください。".to_owned()
        } else {
            format!(
                "在庫が足りない商品があります（残り{}点）。数量を減らしてから注文してください。",
                shortage.available
            )
        };
        Self {
            status: StatusCode::CONFLICT,
            code: "out_of_stock",
            message,
            source: None,
            stock: Some(shortage),
        }
    }

    /// 在庫切れの商品がどれかを添える。
    pub fn for_product(mut self, product_id: &str) -> Self {
        if let Some(stock) = self.stock.as_mut() {
            stock.product_id = Some(product_id.to_owned());
        }
        self
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "conflict",
            message: message.into(),
            source: None,
            stock: None,
        }
    }

    /// An upstream this app depends on could not answer. It is not the
    /// caller's mistake, so it does not read as a 4xx.
    pub fn bad_gateway(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_GATEWAY,
            code: "upstream_unavailable",
            message: message.into(),
            source: None,
            stock: None,
        }
    }

    /// Readable by other modules' tests; the body and code stay private.
    pub fn status(&self) -> StatusCode {
        self.status
    }

    pub fn too_many_requests(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "rate_limited",
            message: message.into(),
            source: None,
            stock: None,
        }
    }

    pub fn internal(source: impl Into<anyhow::Error>) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal_error",
            message: "サーバ側で問題が発生しました。しばらくしてからもう一度お試しください。"
                .to_owned(),
            stock: None,
            source: Some(source.into()),
        }
    }

    /// 内部の詳細をログにだけ残し、利用者向けの文言は変えない。
    pub fn with_source(mut self, source: impl Into<anyhow::Error>) -> Self {
        self.source = Some(source.into());
        self
    }

    /// The operator has not finished wiring this app to Field. It is a
    /// deployment state, not a caller mistake, so it does not read as a 4xx.
    pub fn not_configured(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "field_not_configured",
            message: message.into(),
            source: None,
            stock: None,
        }
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(error: sqlx::Error) -> Self {
        Self::internal(error)
    }
}

impl From<FieldError> for ApiError {
    fn from(error: FieldError) -> Self {
        if let Some(shortage) = stock_shortage(&error) {
            return Self::out_of_stock(shortage);
        }
        let (status, code) = match &error {
            FieldError::Unauthorized(_) => (StatusCode::UNAUTHORIZED, "field_unauthorized"),
            FieldError::Forbidden(_) => (StatusCode::FORBIDDEN, "field_forbidden"),
            FieldError::NotFound(_) => (StatusCode::NOT_FOUND, "field_not_found"),
            FieldError::BadRequest(_) => (StatusCode::BAD_REQUEST, "field_rejected_request"),
            FieldError::Conflict(_) => (StatusCode::CONFLICT, "field_conflict"),
            FieldError::PaymentRequired(_) => {
                (StatusCode::PAYMENT_REQUIRED, "field_payment_required")
            }
            FieldError::Transport(_) => (StatusCode::BAD_GATEWAY, "field_unavailable"),
        };

        let message = match &error {
            FieldError::PaymentRequired(detail) => payment_required_message(detail).to_owned(),
            _ => error.to_string(),
        };
        Self {
            status,
            code,
            message,
            source: None,
            stock: None,
        }
    }
}

/// Field's 402 text is English and names its own internals ("upstream
/// billing account"). Staff only need to know the feature is off for this
/// account and who can turn it on, so the reason is mapped to that.
fn payment_required_message(detail: &str) -> &'static str {
    if detail.contains("credit balance is exhausted") {
        "写真の読み取りに使える残高がなくなりました。管理者に支払い設定を確認してください。"
    } else if detail.contains("no payment method") {
        "支払い方法が登録されていないため、写真の読み取りが使えません。管理者に支払い設定を確認してください。"
    } else {
        "このアカウントでは写真の読み取りが使えません。管理者に支払い設定を確認してください。"
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        match &self.source {
            Some(source) if self.status.is_server_error() => {
                tracing::error!(error = %source, code = self.code, "request failed");
            }
            Some(source) => {
                tracing::warn!(error = %source, code = self.code, "request rejected");
            }
            None => {}
        }

        (
            self.status,
            Json(ErrorBody {
                error: self.code,
                message: self.message,
                stock: self.stock,
            }),
        )
            .into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::TachyonAuth;
    use axum::http::{header, HeaderValue};

    fn state() -> AppState {
        AppState::new(
            RuntimeConfig::default(),
            FieldClient::new("http://127.0.0.1:1".to_owned()).expect("client should build"),
            // 127.0.0.1:1 refuses instantly, so a test that reaches the
            // platform fails fast rather than hanging.
            TachyonAuth::new("http://127.0.0.1:1".to_owned()).expect("auth client should build"),
            // これらのテストはデータベースへ触れないので接続は張らない。
            crate::db::lazy("mysql://root@127.0.0.1:1/field_cafe").expect("pool should build"),
        )
    }

    /// `CallerCredentials` deliberately has no `Debug`, so it cannot be
    /// unwrapped out of an error case: a bearer must not reach a panic message
    /// or a log line.
    fn expect_error(result: Result<CallerCredentials, ApiError>) -> ApiError {
        match result {
            Ok(_) => panic!("expected the request to be refused"),
            Err(error) => error,
        }
    }

    fn headers(pairs: &[(header::HeaderName, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.insert(name, HeaderValue::from_str(value).expect("header value"));
        }
        headers
    }

    /// There is no anonymous staff route. The store token that used to stand in
    /// for a missing bearer is gone, so a request that names nobody is refused
    /// before anything upstream is asked.
    #[tokio::test]
    async fn a_request_without_a_caller_never_reaches_the_platform() {
        let error = expect_error(resolve_credentials(&state(), &HeaderMap::new()).await);

        assert_eq!(error.status(), StatusCode::UNAUTHORIZED);
    }

    /// The tenant is not configuration any more, so a bearer alone cannot say
    /// which店舗 to act as.
    #[tokio::test]
    async fn a_caller_who_names_no_store_is_refused() {
        let error = expect_error(
            resolve_credentials(
                &state(),
                &headers(&[(header::AUTHORIZATION, "Bearer staff-token")]),
            )
            .await,
        );

        assert_eq!(error.status(), StatusCode::BAD_REQUEST);
    }

    /// A claim that cannot be checked is not admitted. The platform is
    /// unreachable here, and the answer is a 502 rather than a pass.
    #[tokio::test]
    async fn a_claim_is_not_admitted_when_it_cannot_be_checked() {
        let error = expect_error(
            resolve_credentials(
                &state(),
                &headers(&[
                    (header::AUTHORIZATION, "Bearer staff-token"),
                    (
                        header::HeaderName::from_static("x-operator-id"),
                        "tn_01ks18jhh1xvggktfzjx5jqsen",
                    ),
                ]),
            )
            .await,
        );

        assert_eq!(error.status(), StatusCode::BAD_GATEWAY);
    }
}

/// `Insufficient stock: available=0, requested=1` を読み取る。Field の commerce が
/// 在庫で断るときの文言（`packages/commerce/src/infrastructure/cart_inventory.rs`）。
pub fn stock_shortage(error: &FieldError) -> Option<StockShortage> {
    let (FieldError::BadRequest(message) | FieldError::Conflict(message)) = error else {
        return None;
    };
    let rest = &message[message.find("Insufficient stock")?..];
    let number = |key: &str| -> Option<i64> {
        let start = rest.find(key)? + key.len();
        let digits: String = rest[start..]
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == '-')
            .collect();
        digits.parse().ok()
    };
    Some(StockShortage {
        product_id: None,
        available: number("available=")?,
        requested: number("requested=")?,
    })
}

#[cfg(test)]
mod stock_tests {
    use super::*;

    #[test]
    fn reads_fields_insufficient_stock_message() {
        let error = FieldError::BadRequest(
            "BadRequest: Insufficient stock: available=0, requested=1".to_owned(),
        );
        let shortage = stock_shortage(&error).unwrap();
        assert_eq!((shortage.available, shortage.requested), (0, 1));
        let api = ApiError::from(error).for_product("pd_cola");
        assert_eq!(api.code, "out_of_stock");
        assert_eq!(api.status, StatusCode::CONFLICT);
        assert!(api.message.contains("在庫切れ"));
        assert_eq!(api.stock.unwrap().product_id.as_deref(), Some("pd_cola"));
    }

    #[test]
    fn leaves_other_rejections_alone() {
        assert!(stock_shortage(&FieldError::BadRequest("Invalid coupon".to_owned())).is_none());
    }

    #[test]
    fn payment_required_is_explained_in_japanese_without_upstream_text() {
        let error = ApiError::from(FieldError::PaymentRequired(
            "PaymentRequired: document extraction is unavailable: no upstream billing account is linked"
                .to_owned(),
        ));
        assert_eq!(error.status, StatusCode::PAYMENT_REQUIRED);
        assert_eq!(error.code, "field_payment_required");
        assert_eq!(
            error.message,
            "このアカウントでは写真の読み取りが使えません。管理者に支払い設定を確認してください。"
        );
        let exhausted = ApiError::from(FieldError::PaymentRequired(
            "document extraction is unavailable: the upstream credit balance is exhausted"
                .to_owned(),
        ));
        assert!(exhausted.message.contains("残高"));
    }
}

#[cfg(test)]
mod platform_scope_tests {
    use super::*;

    #[tokio::test]
    async fn uses_the_verified_tenants_platform_instead_of_the_deployment_default() {
        use axum::{routing::get, Json, Router};
        let tenant = "tn_01m71nq0zj85m6gjgefbfj46se";
        let platform = "tn_01hjryxysgey07h5jz5wagqj0m";
        let router = Router::new().route(
            "/v1/auth/operators/by-user",
            get(move || async move {
                Json(serde_json::json!([{"id":tenant,"name":"Demo","platformId":platform}]))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let config = crate::config::RuntimeConfig {
            platform_id: Some("tn_01hjjn348rn3t49zz6hvmfq67p".into()),
            ..Default::default()
        };
        let state = AppState::new(
            config,
            crate::field::FieldClient::new("http://127.0.0.1:1".into()).unwrap(),
            crate::auth::TachyonAuth::new(format!("http://{address}")).unwrap(),
            crate::db::lazy("mysql://root@127.0.0.1:1/field_cafe").unwrap(),
        );
        let mut headers = HeaderMap::new();
        headers.insert("authorization", "Bearer test-user".parse().unwrap());
        headers.insert("x-operator-id", tenant.parse().unwrap());
        for _ in 0..2 {
            let credentials = resolve_credentials(&state, &headers).await.unwrap();
            assert_eq!(credentials.as_field().operator_id, tenant);
            assert_eq!(credentials.as_field().platform_id, Some(platform));
            assert_eq!(credentials.as_field().authorization, "Bearer test-user");
        }
        server.abort();
    }
}
