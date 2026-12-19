//! Who is calling, and which店舗 are they allowed to be?
//!
//! This app owns no users, no passwords and no sessions. TACHYON already has
//! them, so a staff request arrives with two facts and this module checks that
//! they belong together:
//!
//! - `Authorization: Bearer …` — who the caller is
//! - `x-operator-id` — which店舗 they are acting as
//!
//! `GET /v1/auth/operators/by-user` answers both at once: it authenticates the
//! bearer and returns the operators that user belongs to. A tenant that is not
//! in that list is refused.
//!
//! The order matters. The tenant a caller *claims* never reaches a database
//! query; only the one this module has confirmed does. Field would reject a
//! mismatched claim on its own, but the dog run reception and the愛犬 records
//! are this app's own tables, and nothing upstream is guarding them.
//!
//! See `docs/src/architecture/decisions/ADR-0003-multi-tenant-staff-api.md`.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::http::{header, HeaderMap};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::gateway::ApiError;

/// How long a confirmed (bearer, tenant) pair is trusted without asking again.
///
/// Short on purpose: this is also how long a revoked token keeps working.
const VERDICT_TTL: Duration = Duration::from_secs(60);

/// A caller cannot make this app hold an unbounded number of verdicts by
/// presenting an unbounded number of tokens.
const MAX_CACHED_VERDICTS: usize = 512;

const OPERATORS_BY_USER_PATH: &str = "/v1/auth/operators/by-user";
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(10);

/// One店舗 the platform says this user may act as.
#[derive(Debug, Clone, Deserialize)]
struct Operator {
    id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default, rename = "platformId", alias = "platform_id")]
    platform_id: Option<String>,
}

/// A店舗 the signed-in person may act as, as the desktop shows it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreChoice {
    pub id: String,
    pub name: String,
    /// The platform the店舗 belongs to, when the platform says so. Clients
    /// send it as `x-platform-id` on Field calls; a store from another
    /// platform (the public demo, say) is not under the Cafe default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform_id: Option<String>,
}

/// `GET /v1/session`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionResponse {
    pub stores: Vec<StoreChoice>,
}

/// A tenant this module has confirmed the caller may act as.
///
/// There is deliberately no way to build one from a request header alone.
#[derive(Debug, Clone)]
pub struct VerifiedTenant {
    id: String,
    platform_id: Option<String>,
}

impl VerifiedTenant {
    pub fn as_str(&self) -> &str {
        &self.id
    }

    pub fn platform_id(&self) -> Option<&str> {
        self.platform_id.as_deref()
    }
}

type VerdictCache = HashMap<String, (Instant, Option<VerifiedTenant>)>;

#[derive(Clone)]
pub struct TachyonAuth {
    http: reqwest::Client,
    base_url: String,
    cache: Arc<Mutex<VerdictCache>>,
}

impl std::fmt::Debug for TachyonAuth {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("TachyonAuth")
            .field("base_url", &self.base_url)
            .finish_non_exhaustive()
    }
}

impl TachyonAuth {
    pub fn new(base_url: String) -> Result<Self, reqwest::Error> {
        Ok(Self {
            http: reqwest::Client::builder().build()?,
            base_url: base_url.trim_end_matches('/').to_owned(),
            cache: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// Confirms the caller may act as the tenant they named.
    ///
    /// The cache key is a digest, not the bearer: a verdict lives in memory for
    /// a while and a token should not sit there in the clear.
    pub async fn verify(
        &self,
        authorization: &str,
        operator_id: &str,
    ) -> Result<VerifiedTenant, ApiError> {
        let key = verdict_key(authorization, operator_id);
        match self.cached(&key) {
            Some(Some(tenant)) => return Ok(tenant),
            Some(None) => return Err(not_your_store()),
            None => {}
        }

        let tenant = self.ask_platform(authorization, operator_id).await?;
        self.remember(key, tenant.clone());
        tenant.ok_or_else(not_your_store)
    }

    async fn ask_platform(
        &self,
        authorization: &str,
        operator_id: &str,
    ) -> Result<Option<VerifiedTenant>, ApiError> {
        let response = self
            .http
            .get(format!("{}{OPERATORS_BY_USER_PATH}", self.base_url))
            .timeout(UPSTREAM_TIMEOUT)
            .header(header::AUTHORIZATION, authorization)
            .send()
            .await
            .map_err(|error| {
                ApiError::bad_gateway("サインイン状態を確認できませんでした").with_source(error)
            })?;

        let status = response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(ApiError::unauthorized(
                "サインインの有効期限が切れています。もう一度サインインしてください",
            ));
        }
        if !status.is_success() {
            return Err(ApiError::bad_gateway(
                "サインイン状態を確認できませんでした",
            ));
        }

        let operators: Vec<Operator> = response.json().await.map_err(|error| {
            ApiError::bad_gateway("サインイン状態を確認できませんでした").with_source(error)
        })?;
        Ok(operators
            .into_iter()
            .find(|operator| operator.id == operator_id)
            .map(|operator| VerifiedTenant {
                id: operator.id,
                platform_id: operator.platform_id.filter(|id| is_tenant_id(id)),
            }))
    }

    /// Every店舗 the caller may act as.
    ///
    /// This is the one staff route that does not need a店舗 already chosen: it
    /// is what the desktop asks before the person has picked one. The bearer
    /// still has to be real — the platform is what answers.
    pub async fn stores(&self, authorization: &str) -> Result<Vec<StoreChoice>, ApiError> {
        let response = self
            .http
            .get(format!("{}{OPERATORS_BY_USER_PATH}", self.base_url))
            .timeout(UPSTREAM_TIMEOUT)
            .header(header::AUTHORIZATION, authorization)
            .send()
            .await
            .map_err(|error| {
                ApiError::bad_gateway("サインイン状態を確認できませんでした").with_source(error)
            })?;

        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err(ApiError::unauthorized(
                "サインインの有効期限が切れています。もう一度サインインしてください",
            ));
        }
        if !response.status().is_success() {
            return Err(ApiError::bad_gateway(
                "サインイン状態を確認できませんでした",
            ));
        }

        let operators: Vec<Operator> = response.json().await.map_err(|error| {
            ApiError::bad_gateway("サインイン状態を確認できませんでした").with_source(error)
        })?;
        Ok(operators
            .into_iter()
            .map(|operator| StoreChoice {
                name: operator.name.unwrap_or_else(|| operator.id.clone()),
                platform_id: operator.platform_id.filter(|id| is_tenant_id(id)),
                id: operator.id,
            })
            .collect())
    }

    fn cached(&self, key: &str) -> Option<Option<VerifiedTenant>> {
        let cache = self.cache.lock().ok()?;
        let (recorded_at, allowed) = cache.get(key)?;
        (recorded_at.elapsed() < VERDICT_TTL).then(|| allowed.clone())
    }

    fn remember(&self, key: String, allowed: Option<VerifiedTenant>) {
        let Ok(mut cache) = self.cache.lock() else {
            return;
        };
        if cache.len() >= MAX_CACHED_VERDICTS {
            cache.retain(|_, (recorded_at, _)| recorded_at.elapsed() < VERDICT_TTL);
            if cache.len() >= MAX_CACHED_VERDICTS {
                cache.clear();
            }
        }
        cache.insert(key, (Instant::now(), allowed));
    }
}

/// `GET /v1/session` — 誰としてサインインしていて、どの店舗を扱えるか。
///
/// 店舗を選ぶ前に呼ぶ経路なので、`x-operator-id` は要らない。bearer だけで
/// プラットフォームに問い合わせる。
pub async fn session(
    axum::extract::State(state): axum::extract::State<crate::AppState>,
    headers: HeaderMap,
) -> Result<axum::Json<SessionResponse>, ApiError> {
    let authorization = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| value.starts_with("Bearer ") && value.len() > "Bearer ".len())
        .ok_or_else(|| ApiError::unauthorized("サインインしてください"))?;

    let stores = state.auth.stores(authorization).await?;
    Ok(axum::Json(SessionResponse { stores }))
}

/// The two facts a staff request has to carry, before they are checked.
///
/// `Debug` prints the tenant but never the bearer.
pub struct CallerClaim {
    pub authorization: String,
    pub operator_id: String,
}

impl std::fmt::Debug for CallerClaim {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CallerClaim")
            .field("authorization", &"[REDACTED]")
            .field("operator_id", &self.operator_id)
            .finish()
    }
}

/// Reads the claim without judging it.
pub fn read_claim(headers: &HeaderMap) -> Result<CallerClaim, ApiError> {
    let authorization = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| value.starts_with("Bearer ") && value.len() > "Bearer ".len())
        .ok_or_else(|| ApiError::unauthorized("サインインしてください"))?
        .to_owned();

    let operator_id = headers
        .get("x-operator-id")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| is_tenant_id(value))
        .ok_or_else(|| ApiError::bad_request("店舗が選ばれていません"))?
        .to_owned();

    Ok(CallerClaim {
        authorization,
        operator_id,
    })
}

/// TACHYON tenant ids are `tn_` and a ULID. Checking the shape here keeps a
/// hostile value from reaching a query even if a later check is ever skipped.
///
/// 公開の事前受付は URL のテナントをこの形で読む（ADR-0004）。
pub fn is_tenant_id(value: &str) -> bool {
    value.len() <= 64
        && value.starts_with("tn_")
        && value.len() > 3
        && value[3..].chars().all(|c| c.is_ascii_alphanumeric())
}

fn verdict_key(authorization: &str, operator_id: &str) -> String {
    let digest = Sha256::digest(format!("{authorization}\u{0}{operator_id}").as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn not_your_store() -> ApiError {
    ApiError::forbidden("この店舗を操作する権限がありません")
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.insert(
                axum::http::HeaderName::from_bytes(name.as_bytes()).expect("header name"),
                HeaderValue::from_str(value).expect("header value"),
            );
        }
        headers
    }

    #[test]
    fn a_staff_request_carries_who_and_which_store() {
        let claim = read_claim(&headers(&[
            ("authorization", "Bearer staff-token"),
            ("x-operator-id", "tn_01ks18jhh1xvggktfzjx5jqsen"),
        ]))
        .expect("both facts are present");

        assert_eq!(claim.authorization, "Bearer staff-token");
        assert_eq!(claim.operator_id, "tn_01ks18jhh1xvggktfzjx5jqsen");
    }

    /// There is no anonymous staff route any more. The store token used to
    /// stand in for a missing bearer; nothing does now.
    #[test]
    fn a_request_without_a_bearer_is_refused() {
        let error = read_claim(&headers(&[(
            "x-operator-id",
            "tn_01ks18jhh1xvggktfzjx5jqsen",
        )]))
        .expect_err("a staff route needs a caller");

        assert_eq!(error.status(), axum::http::StatusCode::UNAUTHORIZED);
    }

    #[test]
    fn a_bearer_without_a_store_cannot_be_acted_on() {
        let error = read_claim(&headers(&[("authorization", "Bearer staff-token")]))
            .expect_err("the tenant is not guessable");

        assert_eq!(error.status(), axum::http::StatusCode::BAD_REQUEST);
    }

    /// A claimed tenant is shaped before it is checked, so a value built to
    /// break out of a query cannot travel even one layer further.
    #[test]
    fn a_tenant_id_that_is_not_one_is_refused_on_sight() {
        for hostile in [
            "tn_01ks' OR '1'='1",
            "../tn_01ks18jhh1xvggktfzjx5jqsen",
            "operator",
            "tn_",
            "",
        ] {
            assert!(!is_tenant_id(hostile), "{hostile} must not pass");
        }
        assert!(is_tenant_id("tn_01ks18jhh1xvggktfzjx5jqsen"));
    }

    #[tokio::test]
    async fn the_store_list_carries_each_stores_platform() {
        let upstream = axum::Router::new().route(
            OPERATORS_BY_USER_PATH,
            axum::routing::get(|| async {
                axum::Json(serde_json::json!([
                    { "id": "tn_demo", "name": "Demo", "platformId": "tn_demoplatform" },
                    { "id": "tn_plain", "name": "Plain" },
                    { "id": "tn_odd", "name": "Odd", "platformId": "not a tenant" },
                ]))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });

        let stores = TachyonAuth::new(base)
            .unwrap()
            .stores("Bearer staff-token")
            .await
            .expect("the platform answered");
        server.abort();

        let body = serde_json::to_value(SessionResponse { stores }).unwrap();
        assert_eq!(
            body,
            serde_json::json!({ "stores": [
                { "id": "tn_demo", "name": "Demo", "platformId": "tn_demoplatform" },
                { "id": "tn_plain", "name": "Plain" },
                { "id": "tn_odd", "name": "Odd" },
            ] })
        );
    }

    #[test]
    fn a_verdict_is_keyed_without_keeping_the_bearer() {
        let key = verdict_key("Bearer staff-token", "tn_1");

        assert_eq!(key.len(), 64);
        assert!(!key.contains("staff-token"));
        assert_ne!(key, verdict_key("Bearer staff-token", "tn_2"));
        assert_ne!(key, verdict_key("Bearer other-token", "tn_1"));
    }
}
