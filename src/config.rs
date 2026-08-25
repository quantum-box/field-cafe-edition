//! Runtime configuration, read once at startup.
//!
//! Modules do not call `env::var` themselves; every knob an operator has is
//! visible in one place.

use std::{env, net::SocketAddr};

use axum::http::HeaderValue;
use thiserror::Error;

const DEFAULT_BIND_ADDR: &str = "127.0.0.1:8080";
const DEFAULT_FIELD_API_BASE_URL: &str = "https://tachyon-field-api.txcloud.app";

/// Origins the desktop UI is served from: the Vite dev server, and the two
/// schemes a packaged Tauri window uses.
const DEFAULT_ALLOWED_ORIGINS: [&str; 4] = [
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    "http://tauri.localhost",
    "tauri://localhost",
];

#[derive(Debug, Clone)]
pub struct RuntimeConfig {
    pub bind_addr: SocketAddr,
    pub field_api_base_url: String,
    /// The TACHYON Field tenant this店舗 acts as. Field resolves the acting
    /// tenant from `x-operator-id`, so every upstream call needs it.
    pub operator_id: Option<String>,
    pub platform_id: Option<String>,
    /// Bearer used for guests. A customer ordering from their own phone has no
    /// Field identity, and no `/v1/storekit/*` route is anonymous, so the
    /// store's own token stands in. Staff requests forward the staff bearer
    /// instead and never reach for this.
    pub store_token: Option<String>,
    /// 愛犬と来場受付の保存先。Tachyon が払い出す TiDB を想定する。
    /// お客さま本体は Field 側にあるため、ここには保存しない。
    pub database_url: Option<String>,
    pub(crate) allowed_origins: Vec<String>,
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
            operator_id: non_empty_var("FIELD_CAFE_OPERATOR_ID"),
            platform_id: non_empty_var("FIELD_CAFE_PLATFORM_ID"),
            store_token: non_empty_var("FIELD_CAFE_STORE_TOKEN"),
            // Tachyon が払い出す接続情報は DATABASE_URL で渡されることがある。
            database_url: non_empty_var("FIELD_CAFE_DATABASE_URL")
                .or_else(|| non_empty_var("DATABASE_URL")),
            allowed_origins: parse_csv_list(non_empty_var("FIELD_CAFE_ALLOWED_ORIGINS")),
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

    /// Config for a store that reaches Field at `field_api_base_url` as
    /// `operator_id`, using `store_token` for guests. The bind address and
    /// origin list keep their built-in defaults.
    pub fn for_store(field_api_base_url: String, operator_id: String, store_token: String) -> Self {
        Self {
            field_api_base_url,
            operator_id: Some(operator_id),
            store_token: Some(store_token),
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
            operator_id: None,
            platform_id: None,
            database_url: None,
            store_token: None,
            allowed_origins: Vec::new(),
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

    fn config_with_origins(origins: &[&str]) -> RuntimeConfig {
        RuntimeConfig {
            allowed_origins: origins.iter().map(|origin| (*origin).to_owned()).collect(),
            ..RuntimeConfig::default()
        }
    }

    #[test]
    fn falls_back_to_the_dev_server_and_tauri_origins() {
        let origins = config_with_origins(&[])
            .allowed_origins()
            .expect("built-in origins should parse");

        assert_eq!(origins.len(), DEFAULT_ALLOWED_ORIGINS.len());
        assert!(origins
            .iter()
            .any(|origin| origin == "http://127.0.0.1:5173"));
        assert!(origins.iter().any(|origin| origin == "tauri://localhost"));
    }

    #[test]
    fn replaces_the_defaults_with_the_configured_origins() {
        let origins = config_with_origins(&["http://127.0.0.1:4000"])
            .allowed_origins()
            .expect("configured origins should parse");

        assert_eq!(origins.len(), 1);
        // The defaults are replaced, not extended: an operator narrowing the
        // list must not silently keep the dev server allowed.
        assert!(!origins
            .iter()
            .any(|origin| origin == "http://127.0.0.1:5173"));
    }

    #[test]
    fn refuses_to_start_with_an_unparseable_origin() {
        let error = config_with_origins(&["http://ok.example", "not a header value\n"])
            .allowed_origins()
            .expect_err("an invalid origin should stop startup");

        assert!(matches!(error, ConfigError::AllowedOrigin { .. }));
    }
}
