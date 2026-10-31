mod contract;
mod group;
mod group_state;
pub use group::OrderGroup;

use contract::*;
use futures_util::StreamExt;
use serde_json::{json, Value};
use worker::*;

fn now() -> i64 {
    Date::now().as_millis() as i64
}

fn error(status: u16, message: &str) -> Result<Response> {
    Ok(Response::from_json(&json!({"message": message}))?.with_status(status))
}

async fn body(req: &mut Request) -> Result<Value> {
    let mut stream = req.stream()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        if bytes.len() + chunk.len() > MAX_BODY {
            return Err(Error::RustError("request too large".into()));
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(Into::into)
}

fn opaque_id(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn same_secret(actual: &str, expected: &str) -> bool {
    // Compare fixed-size digests without a prefix-dependent early return.
    let actual = hash(actual);
    let expected = hash(expected);
    actual
        .bytes()
        .zip(expected.bytes())
        .fold(0u8, |diff, (a, b)| diff | (a ^ b))
        == 0
}

async fn dispatch(mut req: Request, env: Env) -> Result<Response> {
    if req.path() == "/healthz" && req.method() == Method::Get {
        return Response::from_json(&json!({"ok":true}));
    }
    if env
        .var("ORDER_BFF_DISABLED")
        .ok()
        .is_some_and(|v| v.to_string() == "true")
    {
        return error(503, "この環境の注文サービスは準備中です。");
    }
    let secret = env.secret("ORDER_SYNC_SECRET")?.to_string();
    let authorization = req.headers().get("Authorization")?.unwrap_or_default();
    if secret.len() < 32 || !same_secret(&authorization, &format!("Bearer {secret}")) {
        return error(401, "同期サービスの認証が必要です。");
    }
    // No public API, Field fetches, Field credentials or KV session mappings live here.
    let path = req.path();
    let parts: Vec<_> = path.trim_start_matches('/').split('/').collect();
    if parts.len() != 4
        || parts[0] != "internal"
        || parts[1] != "tables"
        || !opaque_id(parts[2], 64)
    {
        return error(404, "見つかりません。");
    }
    let action = parts[3];
    if !matches!(
        (req.method(), action),
        (
            Method::Get,
            "snapshot" | "checkout-record" | "events" | "inspect"
        ) | (
            Method::Post,
            "join"
                | "cart"
                | "checkout"
                | "checkout-result"
                | "checkout-rejected"
                | "next"
                | "leave"
                | "end"
                | "maintenance-freeze"
                | "maintenance-thaw"
                | "maintenance-retire"
        )
    ) {
        return error(404, "見つかりません。");
    }
    let headers = Headers::new();
    for name in ["X-Order-Member", "X-Order-Visit"] {
        if let Some(value) = req.headers().get(name)? {
            headers.set(name, &value)?;
        }
    }
    if action == "events" {
        if req
            .headers()
            .get("Upgrade")?
            .is_none_or(|v| !v.eq_ignore_ascii_case("websocket"))
        {
            return error(426, "WebSocket接続が必要です。");
        }
        headers.set("Upgrade", "websocket")?;
    }
    let mut init = RequestInit::new();
    init.with_method(req.method()).with_headers(headers);
    if req.method() == Method::Post {
        if req
            .headers()
            .get("Content-Type")?
            .is_none_or(|v| v.split(';').next() != Some("application/json"))
        {
            return error(415, "JSON形式で送信してください。");
        }
        let input = match body(&mut req).await {
            Ok(input) => input,
            Err(_) => return error(400, "操作を読み取れません。"),
        };
        init.with_body(Some(input.to_string().into()));
    }
    env.durable_object("ORDER_GROUPS")?
        .get_by_name(parts[2])?
        .fetch_with_request(Request::new_with_init(
            &format!("https://table/{action}"),
            &init,
        )?)
        .await
}

#[event(fetch)]
pub async fn main(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    let response = dispatch(req, env)
        .await
        .unwrap_or_else(|_| error(502, "同期サービスに接続できません。").unwrap());
    let headers = Headers::new();
    for (name, value) in response.headers().entries() {
        headers.set(&name, &value)?;
    }
    headers.set("Cache-Control", "no-store")?;
    headers.set("X-Content-Type-Options", "nosniff")?;
    Ok(response.with_headers(headers))
}
