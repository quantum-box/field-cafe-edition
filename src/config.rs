//! Runtime configuration, read once at startup.
//!
//! Modules do not call `env::var` themselves; every knob an operator has is
//! visible in one place.
//!
//! There is no tenant here. This app serves many店舗 from one deployment, and
//! which one a request acts as is decided per request by [`crate::auth`], not
//! by configuration. See ADR-0003.

use std::{env, net::SocketAddr};

use axum::http::HeaderValue;
use thiserror::Error;

const DEFAULT_BIND_ADDR: &str = "127.0.0.1:8080";
const DEFAULT_FIELD_API_BASE_URL: &str = "https://tachyon-field-api.txcloud.app";
const DEFAULT_AUTH_API_BASE_URL: &str = "https://api.n1.tachy.one";

/// Origins the desktop UI is served from: the Vite dev server, and the two
/// schemes a packaged Tauri window uses.
const DEFAULT_ALLOWED_ORIGINS: [&str; 4] = [
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    "http://tauri.localhost",
    "tauri://localhost",
];

#[derive(Clone)]
pub struct RuntimeConfig {
    pub bind_addr: SocketAddr,
    pub field_api_base_url: String,
    /// TACHYON platform auth. A staff request names a店舗 and this is where
    /// the claim is checked.
    pub auth_api_base_url: String,
    pub platform_id: Option<String>,
    /// 愛犬と来場受付の保存先。Tachyon が払い出す TiDB を想定する。
    /// お客さま本体は Field 側にあるため、ここには保存しない。
    pub database_url: Option<String>,
    /// Set only after the configured Field deployment is verified to enforce
    /// requestKey idempotency for membership registration.
    pub field_membership_replay_verified: bool,
    /// True only when the configured Field deployment enforces planIfAbsent.
    pub field_plan_guard_verified: bool,
    pub field_existing_plan_verified: bool,
    /// True only for a Field deployment verified to reject duplicate subjects.
    pub field_subject_guard_verified: bool,
    /// True only after Field validates selected existing subjects transactionally.
    pub field_existing_subject_verified: bool,
    pub field_existing_credential_verified: bool,
    pub field_credential_guard_verified: bool,
    pub field_credential_update_verified: bool,
    /// Field の定額クーポン（飲食割引券）のコード。未設定なら自動値引きしない。
    pub meal_voucher_coupon_code: Option<String>,
    pub(crate) allowed_origins: Vec<String>,
    /// Pins the clock used for course pricing. Tests only; `None` reads the wall clock.
    pub fixed_now: Option<chrono::DateTime<chrono::FixedOffset>>,
}

impl std::fmt::Debug for RuntimeConfig {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RuntimeConfig")
            .field("bind_addr", &self.bind_addr)
            .field("field_api_base_url", &self.field_api_base_url)
            .field("auth_api_base_url", &self.auth_api_base_url)
            .field("platform_id", &self.platform_id)
            .field(
                "database_url",
                &self.database_url.as_ref().map(|_| "[REDACTED]"),
            )
            .field("allowed_origins", &self.allowed_origins)
            .finish()
    }
}

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("invalid FIELD_CAFE_API_ADDR: {value}")]
    BindAddr { value: String },
    #[error("invalid origin in FIELD_CAFE_ALLOWED_ORIGINS: {value}")]
    AllowedOrigin { value: String },
}

impl RuntimeConfig {
    pub fn from_env() -> Result<Self, ConfigError> {
        let bind_addr_raw =
            non_empty_var("FIELD_CAFE_API_ADDR").unwrap_or_else(|| DEFAULT_BIND_ADDR.to_owned());
        let bind_addr = bind_addr_raw.parse().map_err(|_| ConfigError::BindAddr {
            value: bind_addr_raw,
        })?;

        Ok(Self {
            bind_addr,
            field_api_base_url: non_empty_var("TACHYON_FIELD_API_URL")
                .unwrap_or_else(|| DEFAULT_FIELD_API_BASE_URL.to_owned()),
            auth_api_base_url: non_empty_var("TACHYON_AUTH_API_URL")
                .unwrap_or_else(|| DEFAULT_AUTH_API_BASE_URL.to_owned()),
            platform_id: non_empty_var("FIELD_CAFE_PLATFORM_ID"),
            // Tachyon が払い出す接続情報は DATABASE_URL で渡されることがある。
            database_url: non_empty_var("FIELD_CAFE_DATABASE_URL")
                .or_else(|| non_empty_var("DATABASE_URL")),
            field_membership_replay_verified: non_empty_var(
                "FIELD_CAFE_MEMBERSHIP_REPLAY_VERIFIED",
            )
            .as_deref()
                == Some("true"),
            field_plan_guard_verified: non_empty_var("FIELD_CAFE_PLAN_GUARD_VERIFIED").as_deref()
                == Some("true"),
            field_existing_plan_verified: non_empty_var("FIELD_CAFE_EXISTING_PLAN_VERIFIED")
                .as_deref()
                == Some("true"),
            field_subject_guard_verified: non_empty_var("FIELD_CAFE_SUBJECT_GUARD_VERIFIED")
                .as_deref()
                == Some("true"),
            field_existing_subject_verified: non_empty_var("FIELD_CAFE_EXISTING_SUBJECT_VERIFIED")
                .as_deref()
                == Some("true"),
            field_existing_credential_verified: non_empty_var(
                "FIELD_CAFE_EXISTING_CREDENTIAL_VERIFIED",
            )
            .as_deref()
                == Some("true"),
            field_credential_guard_verified: non_empty_var("FIELD_CAFE_CREDENTIAL_GUARD_VERIFIED")
                .as_deref()
                == Some("true"),
            field_credential_update_verified: non_empty_var(
                "FIELD_CAFE_CREDENTIAL_UPDATE_VERIFIED",
            )
            .as_deref()
                == Some("true"),
            meal_voucher_coupon_code: non_empty_var("FIELD_CAFE_MEAL_VOUCHER_COUPON_CODE"),
            allowed_origins: parse_csv_list(non_empty_var("FIELD_CAFE_ALLOWED_ORIGINS")),
            fixed_now: None,
        })
    }

    /// Browser origins the API answers cross-origin requests for.
    ///
    /// A wrong entry here surfaces in the UI as a bare connection failure, with
    /// the reason visible only in the browser console, so an unparseable origin
    /// stops startup rather than being dropped.
    pub fn allowed_origins(&self) -> Result<Vec<HeaderValue>, ConfigError> {
        if self.allowed_origins.is_empty() {
            return Ok(DEFAULT_ALLOWED_ORIGINS
                .iter()
                .map(|origin| HeaderValue::from_static(origin))
                .collect());
        }

        self.allowed_origins
            .iter()
            .map(|origin| {
                HeaderValue::from_str(origin).map_err(|_| ConfigError::AllowedOrigin {
                    value: origin.clone(),
                })
            })
            .collect()
    }

    /// Config pointing at a particular Field and platform. The bind address and
    /// origin list keep their built-in defaults.
    /// The JST time that decides the dog-run course (day or evening).
    pub fn now(&self) -> chrono::DateTime<chrono::FixedOffset> {
        self.fixed_now.unwrap_or_else(crate::clock::now)
    }

    pub fn for_upstreams(field_api_base_url: String, auth_api_base_url: String) -> Self {
        Self {
            field_api_base_url,
            auth_api_base_url,
            ..Self::default()
        }
    }
}

impl Default for RuntimeConfig {
    fn default() -> Self {
        Self {
            bind_addr: DEFAULT_BIND_ADDR
                .parse()
                .expect("the built-in bind address should parse"),
            field_api_base_url: DEFAULT_FIELD_API_BASE_URL.to_owned(),
            auth_api_base_url: DEFAULT_AUTH_API_BASE_URL.to_owned(),
            platform_id: None,
            database_url: None,
            field_membership_replay_verified: false,
            field_plan_guard_verified: false,
            field_existing_plan_verified: false,
            field_subject_guard_verified: false,
            field_existing_subject_verified: false,
            field_existing_credential_verified: false,
            field_credential_guard_verified: false,
            field_credential_update_verified: false,
            meal_voucher_coupon_code: None,
            allowed_origins: Vec::new(),
            fixed_now: None,
        }
    }
}

fn non_empty_var(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn parse_csv_list(value: Option<String>) -> Vec<String> {
    value
        .into_iter()
        .flat_map(|value| {
            value
                .split(',')
                .map(|entry| entry.trim().to_owned())
                .filter(|entry| !entry.is_empty())
                .collect::<Vec<_>>()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn falls_back_to_the_desktop_origins_when_none_are_configured() {
        let origins = RuntimeConfig::default()
            .allowed_origins()
            .expect("the built-in list parses");

        assert_eq!(origins.len(), DEFAULT_ALLOWED_ORIGINS.len());
        assert!(origins.iter().any(|origin| origin == "tauri://localhost"));
    }

    #[test]
    fn a_configured_list_replaces_the_defaults_rather_than_adding_to_them() {
        let config = RuntimeConfig {
            allowed_origins: vec!["https://order.example".to_owned()],
            ..RuntimeConfig::default()
        };

        let origins = config.allowed_origins().expect("the entry parses");
        assert_eq!(origins, vec!["https://order.example"]);
    }

    /// A bad origin is a deployment mistake that shows up in a browser as a
    /// bare connection failure, so it stops startup instead.
    #[test]
    fn an_unparseable_origin_stops_startup() {
        let config = RuntimeConfig {
            allowed_origins: vec!["https://order.example\u{7f}".to_owned()],
            ..RuntimeConfig::default()
        };

        assert!(config.allowed_origins().is_err());
    }

    /// The tenant is not a setting any more. Nothing in this struct names a
    /// store, because one deployment serves many (ADR-0003).
    #[test]
    fn configuration_names_no_tenant() {
        let rendered = format!("{:?}", RuntimeConfig::default());

        assert!(!rendered.contains("operator_id"));
        assert!(!rendered.contains("store_token"));
    }

    #[test]
    fn a_database_url_is_never_rendered() {
        let config = RuntimeConfig {
            database_url: Some("mysql://root:hunter2@127.0.0.1/field_cafe".to_owned()),
            ..RuntimeConfig::default()
        };

        let rendered = format!("{config:?}");
        assert!(rendered.contains("[REDACTED]"));
        assert!(!rendered.contains("hunter2"));
    }
}
