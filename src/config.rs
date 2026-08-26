//! Runtime configuration, read once at startup.
//!
//! Modules do not call `env::var` themselves; every knob an operator has is
//! visible in one place.

use std::{env, net::SocketAddr, str::FromStr};

use axum::http::HeaderValue;
use serde::{Deserialize, Serialize};
use thiserror::Error;

const DEFAULT_BIND_ADDR: &str = "127.0.0.1:8080";
const DEFAULT_FIELD_API_BASE_URL: &str = "https://tachyon-field-api.txcloud.app";
const DEFAULT_KIOSK_IDLE_TIMEOUT_SECS: u64 = 90;
const DEFAULT_KIOSK_IDLE_WARNING_SECS: u64 = 30;
const DEFAULT_SESSION_TTL_SECS: u64 = 12 * 60 * 60;
const MAX_SESSION_TTL_SECS: u64 = 7 * 24 * 60 * 60;
const MAX_ENTRY_POINT_ID_LENGTH: usize = 128;
const MIN_TOKEN_LENGTH: usize = 22;
const MAX_TOKEN_LENGTH: usize = 512;

/// Origins the desktop UI is served from: the Vite dev server, and the two
/// schemes a packaged Tauri window uses.
const DEFAULT_ALLOWED_ORIGINS: [&str; 4] = [
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    "http://tauri.localhost",
    "tauri://localhost",
];

/// The only values which identify an order entry point.  The public token is
/// supplied by an operator as bootstrap configuration and is never written to
/// the database.  Lookups hash it before comparing it with the configured
/// value, and the custom `Debug` implementation deliberately redacts it.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicOrderEntryPointConfig {
    pub id: String,
    pub public_token: String,
    /// Field tenant acting as the store for this entry point.  This is not
    /// returned by the public bootstrap endpoint.
    pub tenant_id: String,
    pub store_id: String,
    pub table_id: Option<String>,
    #[serde(default)]
    pub store_name: Option<String>,
    #[serde(default)]
    pub table_name: Option<String>,
    pub mode: PublicOrderEntryMode,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default = "default_kiosk_idle_timeout_secs")]
    pub idle_timeout_secs: u64,
    #[serde(default = "default_kiosk_idle_warning_secs")]
    pub idle_warning_secs: u64,
    #[serde(default = "default_session_ttl_secs")]
    pub session_ttl_secs: u64,
}

impl std::fmt::Debug for PublicOrderEntryPointConfig {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("PublicOrderEntryPointConfig")
            .field("id", &self.id)
            .field("public_token", &"[REDACTED]")
            .field("tenant_id", &self.tenant_id)
            .field("store_id", &self.store_id)
            .field("table_id", &self.table_id)
            .field("store_name", &self.store_name)
            .field("table_name", &self.table_name)
            .field("mode", &self.mode)
            .field("enabled", &self.enabled)
            .field("idle_timeout_secs", &self.idle_timeout_secs)
            .field("idle_warning_secs", &self.idle_warning_secs)
            .field("session_ttl_secs", &self.session_ttl_secs)
            .finish()
    }
}

/// Entry modes are intentionally server-controlled.  A public client cannot
/// turn a QR entry point into a kiosk or staff request by changing JSON.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PublicOrderEntryMode {
    Qr,
    Kiosk,
    /// Kept for configuration compatibility, but never exposed through the
    /// public guest routes.
    Staff,
}

impl PublicOrderEntryMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Qr => "qr",
            Self::Kiosk => "kiosk",
            Self::Staff => "staff",
        }
    }

    pub fn is_public(self) -> bool {
        matches!(self, Self::Qr | Self::Kiosk)
    }
}

impl FromStr for PublicOrderEntryMode {
    type Err = ();

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "qr" => Ok(Self::Qr),
            "kiosk" => Ok(Self::Kiosk),
            "staff" => Ok(Self::Staff),
            _ => Err(()),
        }
    }
}

#[derive(Clone)]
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
    /// QR and kiosk entry points.  The initial implementation provisions these
    /// from `FIELD_CAFE_ORDER_ENTRY_POINTS`; a future management API can write
    /// the same shape without changing the public-order contract.
    pub public_order_entry_points: Vec<PublicOrderEntryPointConfig>,
    /// 愛犬と来場受付の保存先。Tachyon が払い出す TiDB を想定する。
    /// お客さま本体は Field 側にあるため、ここには保存しない。
    pub database_url: Option<String>,
    pub(crate) allowed_origins: Vec<String>,
}

impl std::fmt::Debug for RuntimeConfig {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RuntimeConfig")
            .field("bind_addr", &self.bind_addr)
            .field("field_api_base_url", &self.field_api_base_url)
            .field("operator_id", &self.operator_id)
            .field("platform_id", &self.platform_id)
            .field(
                "store_token",
                &self.store_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("public_order_entry_points", &self.public_order_entry_points)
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
    #[error("invalid FIELD_CAFE_ORDER_ENTRY_POINTS JSON: {message}")]
    OrderEntryPointsJson { message: String },
    #[error("invalid public order entry point: {message}")]
    OrderEntryPoint { message: String },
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
            public_order_entry_points: parse_order_entry_points(non_empty_var(
                "FIELD_CAFE_ORDER_ENTRY_POINTS",
            ))?,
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
            public_order_entry_points: Vec::new(),
            ..Self::default()
        }
    }

    /// Finds an enabled QR or kiosk entry point by its public token.  The
    /// comparison is performed against a SHA-256 digest, so callers never
    /// need to expose or persist the clear token outside bootstrap config.
    pub fn public_order_entry_point(
        &self,
        public_token: &str,
    ) -> Option<&PublicOrderEntryPointConfig> {
        let token_hash = crate::public_order::hash_public_token(public_token);
        self.public_order_entry_points.iter().find(|entry| {
            entry.enabled
                && entry.mode.is_public()
                && crate::public_order::hash_public_token(&entry.public_token) == token_hash
        })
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
            public_order_entry_points: Vec::new(),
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

fn default_enabled() -> bool {
    true
}

fn default_kiosk_idle_timeout_secs() -> u64 {
    DEFAULT_KIOSK_IDLE_TIMEOUT_SECS
}

fn default_kiosk_idle_warning_secs() -> u64 {
    DEFAULT_KIOSK_IDLE_WARNING_SECS
}

fn default_session_ttl_secs() -> u64 {
    DEFAULT_SESSION_TTL_SECS
}

fn parse_order_entry_points(
    value: Option<String>,
) -> Result<Vec<PublicOrderEntryPointConfig>, ConfigError> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };

    let entries = serde_json::from_str::<Vec<PublicOrderEntryPointConfig>>(&value)
        .or_else(|array_error| {
            #[derive(Deserialize)]
            struct Wrapper {
                entries: Vec<PublicOrderEntryPointConfig>,
            }

            serde_json::from_str::<Wrapper>(&value)
                .map(|wrapper| wrapper.entries)
                .map_err(|_| array_error)
        })
        .map_err(|error| ConfigError::OrderEntryPointsJson {
            message: error.to_string(),
        })?;

    validate_order_entry_points(entries)
}

fn validate_order_entry_points(
    entries: Vec<PublicOrderEntryPointConfig>,
) -> Result<Vec<PublicOrderEntryPointConfig>, ConfigError> {
    let mut seen_ids = std::collections::HashSet::new();
    let mut seen_tokens = std::collections::HashSet::new();

    for entry in &entries {
        validate_identifier("id", &entry.id, MAX_ENTRY_POINT_ID_LENGTH)?;
        validate_identifier("tenantId", &entry.tenant_id, MAX_ENTRY_POINT_ID_LENGTH)?;
        validate_identifier("storeId", &entry.store_id, MAX_ENTRY_POINT_ID_LENGTH)?;
        if entry
            .table_id
            .as_deref()
            .is_some_and(|value| value.trim().is_empty())
        {
            return Err(ConfigError::OrderEntryPoint {
                message: format!("{} の tableId が空です", entry.id),
            });
        }
        if entry.public_token.len() < MIN_TOKEN_LENGTH
            || entry.public_token.len() > MAX_TOKEN_LENGTH
        {
            return Err(ConfigError::OrderEntryPoint {
                message: format!(
                    "{} の publicToken は{}〜{}文字で指定してください",
                    entry.id, MIN_TOKEN_LENGTH, MAX_TOKEN_LENGTH
                ),
            });
        }
        if entry.public_token.chars().any(char::is_whitespace) {
            return Err(ConfigError::OrderEntryPoint {
                message: format!("{} の publicToken に空白を含められません", entry.id),
            });
        }
        if entry.id != entry.id.trim()
            || entry.tenant_id != entry.tenant_id.trim()
            || entry.store_id != entry.store_id.trim()
        {
            return Err(ConfigError::OrderEntryPoint {
                message: format!("{} の識別子の前後に空白を含められません", entry.id),
            });
        }
        if entry.session_ttl_secs == 0 || entry.session_ttl_secs > MAX_SESSION_TTL_SECS {
            return Err(ConfigError::OrderEntryPoint {
                message: format!(
                    "{} の sessionTtlSecs は1〜{}秒で指定してください",
                    entry.id, MAX_SESSION_TTL_SECS
                ),
            });
        }
        if entry.mode == PublicOrderEntryMode::Kiosk && entry.idle_timeout_secs == 0 {
            return Err(ConfigError::OrderEntryPoint {
                message: format!(
                    "{} の kiosk idleTimeoutSecs は1秒以上で指定してください",
                    entry.id
                ),
            });
        }
        if entry.mode == PublicOrderEntryMode::Kiosk && entry.idle_warning_secs == 0 {
            return Err(ConfigError::OrderEntryPoint {
                message: format!(
                    "{} の kiosk idleWarningSecs は1秒以上で指定してください",
                    entry.id
                ),
            });
        }
        if entry.mode == PublicOrderEntryMode::Kiosk
            && entry
                .idle_timeout_secs
                .saturating_add(entry.idle_warning_secs)
                >= entry.session_ttl_secs
        {
            return Err(ConfigError::OrderEntryPoint {
                message: format!(
                    "{} の idle timeout と warning の合計は sessionTtlSecs 未満にしてください",
                    entry.id
                ),
            });
        }
        if !seen_ids.insert(entry.id.clone()) {
            return Err(ConfigError::OrderEntryPoint {
                message: format!("entry point id が重複しています: {}", entry.id),
            });
        }
        let token_hash = crate::public_order::hash_public_token(&entry.public_token);
        if !seen_tokens.insert(token_hash) {
            return Err(ConfigError::OrderEntryPoint {
                message: format!("entry point の publicToken が重複しています: {}", entry.id),
            });
        }
    }

    Ok(entries)
}

fn validate_identifier(name: &str, value: &str, max_length: usize) -> Result<(), ConfigError> {
    if value.is_empty() || value.len() > max_length || value.chars().any(char::is_control) {
        return Err(ConfigError::OrderEntryPoint {
            message: format!("{name} は1〜{max_length}文字で指定してください"),
        });
    }
    Ok(())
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
