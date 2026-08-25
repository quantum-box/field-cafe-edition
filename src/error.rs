//! API のエラー表現。
//!
//! 来場者が読むのはセルフ受付端末の画面なので、`message` は必ず日本語にする。
//! 内部の詳細（serde や sqlx の英語メッセージ）は `source` へ入れてログにだけ残す。

use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Serialize;

#[derive(Debug, Serialize)]
struct ErrorBody {
    error: &'static str,
    message: String,
}

#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
    source: Option<anyhow::Error>,
}

impl ApiError {
    /// 受付内容そのものが要件を満たしていない場合。
    pub fn invalid_reception(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "invalid_reception",
            message: message.into(),
            source: None,
        }
    }

    /// クエリパラメータなど、受付内容以外の入力が不正な場合。
    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "invalid_request",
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
}

impl From<sqlx::Error> for ApiError {
    fn from(error: sqlx::Error) -> Self {
        Self::internal(error)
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
            None => {
                tracing::debug!(code = self.code, message = %self.message, "request rejected");
            }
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
