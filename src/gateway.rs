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
    config::RuntimeConfig,
    db::Db,
    field::{FieldClient, FieldCredentials, FieldError},
};

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<RuntimeConfig>,
    pub field: FieldClient,
    /// 愛犬と来場受付だけを持つ。お客さま本体は Field 側にある。
    pub pool: Db,
}

impl AppState {
    pub fn new(config: RuntimeConfig, field: FieldClient, pool: Db) -> Self {
        Self {
            config: Arc::new(config),
            field,
            pool,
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
    pub fn as_field(&self) -> FieldCredentials<'_> {
        FieldCredentials {
            authorization: &self.authorization,
            operator_id: &self.operator_id,
            platform_id: self.platform_id.as_deref(),
        }
    }
}

/// Works out who this request acts as upstream.
///
/// A staff member's bearer is forwarded verbatim so Field applies that person's
/// permissions. A guest ordering from their own phone has no bearer at all —
/// no `/v1/storekit/*` route is anonymous — so the store's configured token
/// stands in for them.
pub fn resolve_credentials(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<CallerCredentials, ApiError> {
    let operator_id = state.config.operator_id.clone().ok_or_else(|| {
        ApiError::not_configured(
            "FIELD_CAFE_OPERATOR_ID が未設定のため TACHYON Field に接続できません",
        )
    })?;

    let forwarded = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);

    let authorization = match forwarded {
        Some(authorization) => authorization,
        None => {
            let token = state.config.store_token.clone().ok_or_else(|| {
                ApiError::not_configured(
                    "FIELD_CAFE_STORE_TOKEN が未設定のため、お客さまからの注文を受け付けられません",
                )
            })?;
            format!("Bearer {token}")
        }
    };

    Ok(CallerCredentials {
        authorization,
        operator_id,
        platform_id: state.config.platform_id.clone(),
    })
}

/// Credentials for a public order are resolved from server configuration and
/// the already validated entry point.  In particular, this function never
/// reads `Authorization` from the request, so a browser cannot switch public
/// traffic onto a staff bearer or make a staff bearer appear to be a guest.
pub fn resolve_public_credentials(
    state: &AppState,
    tenant_id: &str,
) -> Result<CallerCredentials, ApiError> {
    let token = state.config.store_token.clone().ok_or_else(|| {
        ApiError::not_configured(
            "FIELD_CAFE_STORE_TOKEN が未設定のため、お客さまからの注文を受け付けられません",
        )
    })?;
    let operator_id = if tenant_id.trim().is_empty() {
        return Err(ApiError::not_configured(
            "公開注文エントリーポイントのテナントが未設定です",
        ));
    } else {
        tenant_id.to_owned()
    };

    Ok(CallerCredentials {
        authorization: format!("Bearer {token}"),
        operator_id,
        platform_id: state.config.platform_id.clone(),
    })
}

#[derive(Debug, Serialize)]
struct ErrorBody {
    error: &'static str,
    message: String,
}

/// 来場者が読むのは店頭端末の画面なので、`message` は必ず日本語にする。
/// serde や sqlx の英語メッセージは `source` に入れてログにだけ残す。
#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
    source: Option<anyhow::Error>,
}

impl ApiError {
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "invalid_request",
            message: message.into(),
            source: None,
        }
    }

    /// 受付内容そのものが要件を満たしていない場合。
    pub fn invalid_reception(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "invalid_reception",
            message: message.into(),
            source: None,
        }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "not_found",
            message: message.into(),
            source: None,
        }
    }

    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: "unauthorized",
            message: message.into(),
            source: None,
        }
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: "forbidden",
            message: message.into(),
            source: None,
        }
    }

    pub fn gone(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::GONE,
            code: "expired",
            message: message.into(),
            source: None,
        }
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "conflict",
            message: message.into(),
            source: None,
        }
    }

    pub fn too_many_requests(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "rate_limited",
            message: message.into(),
            source: None,
        }
    }

    pub fn internal(source: impl Into<anyhow::Error>) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal_error",
            message: "サーバ側で問題が発生しました。しばらくしてからもう一度お試しください。"
                .to_owned(),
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
        let (status, code) = match &error {
            FieldError::Unauthorized(_) => (StatusCode::UNAUTHORIZED, "field_unauthorized"),
            FieldError::Forbidden(_) => (StatusCode::FORBIDDEN, "field_forbidden"),
            FieldError::NotFound(_) => (StatusCode::NOT_FOUND, "field_not_found"),
            FieldError::BadRequest(_) => (StatusCode::BAD_REQUEST, "field_rejected_request"),
            FieldError::Transport(_) => (StatusCode::BAD_GATEWAY, "field_unavailable"),
        };

        Self {
            status,
            code,
            message: error.to_string(),
            source: None,
        }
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
            }),
        )
            .into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{header, HeaderValue};

    fn state_with(operator_id: Option<&str>, store_token: Option<&str>) -> AppState {
        AppState::new(
            RuntimeConfig {
                operator_id: operator_id.map(str::to_owned),
                store_token: store_token.map(str::to_owned),
                ..RuntimeConfig::default()
            },
            FieldClient::new("http://127.0.0.1:1".to_owned()).expect("client should build"),
            // これらのテストはデータベースへ触れないので接続は張らない。
            crate::db::lazy("mysql://root@127.0.0.1:1/field_cafe").expect("pool should build"),
        )
    }

    #[tokio::test]
    async fn forwards_a_signed_in_staff_bearer() {
        let state = state_with(Some("tn_test"), Some("store-token"));
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer staff-token"),
        );

        let credentials = resolve_credentials(&state, &headers).expect("staff bearer is enough");
        assert_eq!(credentials.as_field().authorization, "Bearer staff-token");
        assert_eq!(credentials.as_field().operator_id, "tn_test");
    }

    #[tokio::test]
    async fn falls_back_to_the_store_token_for_a_guest() {
        let state = state_with(Some("tn_test"), Some("store-token"));

        let credentials =
            resolve_credentials(&state, &HeaderMap::new()).expect("the store token stands in");
        assert_eq!(credentials.as_field().authorization, "Bearer store-token");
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

    #[tokio::test]
    async fn refuses_to_guess_the_tenant() {
        let error = expect_error(resolve_credentials(
            &state_with(None, Some("store-token")),
            &HeaderMap::new(),
        ));

        assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn a_guest_order_without_a_store_token_is_a_deployment_problem() {
        let error = expect_error(resolve_credentials(
            &state_with(Some("tn_test"), None),
            &HeaderMap::new(),
        ));

        assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(error.code, "field_not_configured");
    }
}
