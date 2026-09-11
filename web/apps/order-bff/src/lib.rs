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

async fn field(
    env: &Env,
    path: &str,
    method: Method,
    payload: Option<&Value>,
    token: Option<&str>,
    key: Option<&str>,
) -> Result<Response> {
    let base = env.var("TACHYON_FIELD_API_BASE_URL")?.to_string();
    let url = Url::parse(&base)?;
    if url.scheme() != "https" && url.host_str() != Some("127.0.0.1") {
        return error(503, "注文サービスの設定が正しくありません。");
    }
    let headers = Headers::new();
    headers.set("Accept", "application/json")?;
    if let Some(token) = token {
        headers.set("Authorization", &format!("OrderSession {token}"))?;
    }
    if let Some(key) = key {
        headers.set("Idempotency-Key", key)?;
    }
    let mut init = RequestInit::new();
    init.with_method(method)
        .with_headers(headers)
        .with_redirect(RequestRedirect::Manual);
    if let Some(payload) = payload {
        init.headers.set("Content-Type", "application/json")?;
        init.with_body(Some(serde_json::to_string(payload)?.into()));
    }
    let controller = AbortController::default();
    let signal = controller.signal();
    let fetch = async {
        let mut response = Fetch::Request(Request::new_with_init(
            &format!("{}{path}", base.trim_end_matches('/')),
            &init,
        )?)
        .send_with_signal(&signal)
        .await?;
        let status = response.status_code();
        // Field credentials and arbitrary upstream headers never reach the guest.
        let mut stream = response.stream()?;
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            if bytes.len() + chunk.len() > 2_097_152 {
                return error(502, "注文サービスの応答が大きすぎます。");
            }
            bytes.extend_from_slice(&chunk);
        }
        let mut result = Response::from_bytes(bytes)?.with_status(status);
        result
            .headers_mut()
            .set("Content-Type", "application/json")?;
        Ok(result)
    };
    let timeout = Delay::from(std::time::Duration::from_secs(15));
    futures_util::pin_mut!(fetch, timeout);
    match futures_util::future::select(fetch, timeout).await {
        futures_util::future::Either::Left((result, _)) => result,
        futures_util::future::Either::Right(_) => {
            controller.abort();
            error(
                504,
                "注文サービスの応答を確認できません。同じ注文を再確認してください。",
            )
        }
    }
}

async fn session(req: &Request, env: &Env) -> Result<Option<(String, Session)>> {
    let header = req.headers().get("Cookie")?.unwrap_or_default();
    let Some(id) = session_cookie(&header) else {
        return Ok(None);
    };
    let stored = env
        .kv("PUBLIC_ORDER_SESSIONS")?
        .get(&format!("public-order-session:{id}"))
        .json::<Session>()
        .await?;
    Ok(stored
        .filter(|s| s.active(now()))
        .map(|s| (id.to_owned(), s)))
}

async fn group_request(
    env: &Env,
    id: &str,
    session: &Session,
    path: &str,
    method: Method,
    payload: Option<Value>,
) -> Result<Response> {
    let namespace = env.durable_object("ORDER_GROUPS")?;
    let stub = namespace.get_by_name(session.group_id.as_deref().unwrap_or(id))?;
    if session.group_id.is_none() {
        let mut init = RequestInit::new();
        init.with_method(Method::Post).with_body(Some(
            json!({"session":session,"member":id}).to_string().into(),
        ));
        let response = stub
            .fetch_with_request(Request::new_with_init("https://group/initialize", &init)?)
            .await?;
        if response.status_code() >= 400 {
            return Ok(response);
        }
    }
    let headers = Headers::new();
    headers.set("X-Order-Member", id)?;
    if path == "/events" {
        headers.set("Upgrade", "websocket")?;
    }
    let mut init = RequestInit::new();
    init.with_method(method).with_headers(headers);
    if let Some(payload) = payload {
        init.with_body(Some(payload.to_string().into()));
    }
    stub.fetch_with_request(Request::new_with_init(
        &format!("https://group{path}"),
        &init,
    )?)
    .await
}

async fn dispatch(mut req: Request, env: Env) -> Result<Response> {
    let path = req.path();
    let method = req.method();
    if path == "/healthz" && method == Method::Get {
        return Response::from_json(&json!({"ok":true}));
    }
    // Unpaired PR previews must not read production session mappings or call Field.
    if env
        .var("ORDER_BFF_DISABLED")
        .ok()
        .is_some_and(|v| v.to_string() == "true")
    {
        return error(503, "この環境の注文サービスは準備中です。");
    }
    if let Some(origin) = req.headers().get("Origin")? {
        let allowed = env.var("PUBLIC_ORDER_ORIGINS")?.to_string();
        if !allowed.split(',').any(|v| v.trim() == origin) {
            return error(403, "この接続元から注文できません。");
        }
    }
    if method != Method::Get
        && req
            .headers()
            .get("Content-Type")?
            .is_none_or(|v| v.split(';').next() != Some("application/json"))
    {
        return error(415, "JSON形式で送信してください。");
    }
    if let Some(token) = path.strip_prefix("/v1/entry-points/") {
        if method != Method::Get || !valid_public_token(token) {
            return error(400, "公開注文URLが正しくありません。");
        }
        return field(
            &env,
            &format!("/v1/public/order-entry-points/{token}"),
            Method::Get,
            None,
            None,
            None,
        )
        .await;
    }
    if path == "/v1/sessions" && method == Method::Post {
        let input = match body(&mut req).await {
            Ok(v) => v,
            Err(_) => return error(400, "注文内容が正しくありません。"),
        };
        let Some(token) = input
            .get("publicToken")
            .and_then(Value::as_str)
            .filter(|v| valid_public_token(v))
        else {
            return error(400, "公開注文URLが正しくありません。");
        };
        let mut upstream = field(
            &env,
            "/v1/public/order-sessions",
            Method::Post,
            Some(&json!({"public_token":token})),
            None,
            None,
        )
        .await?;
        if upstream.status_code() != 200 && upstream.status_code() != 201 {
            return Ok(upstream);
        }
        let data: Value = upstream.json().await?;
        let stored = Session {
            token: data["session_token"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            expires_at: data["expires_at"].as_str().unwrap_or_default().to_owned(),
            public_token_hash: Some(hash(token)),
            group_id: None,
        };
        if !stored.active(now()) {
            return error(502, "注文サービスの応答を読み取れません。");
        }
        let id = uuid::Uuid::new_v4().simple().to_string();
        let ttl = ((stored.expires_ms().unwrap_or_default() - now()) / 1000).max(1) as u64;
        env.kv("PUBLIC_ORDER_SESSIONS")?
            .put(
                &format!("public-order-session:{id}"),
                serde_json::to_string(&stored)?,
            )?
            .expiration_ttl(ttl.max(60))
            .execute()
            .await?;
        let mut response = Response::from_json(
            &json!({"entry_point":data["entry_point"],"expires_at":stored.expires_at}),
        )?;
        response
            .headers_mut()
            .set("Set-Cookie", &cookie(&id, ttl))?;
        return Ok(response);
    }
    if path == "/v1/group/join" && method == Method::Post {
        let input = match body(&mut req).await {
            Ok(v) => v,
            Err(_) => return error(400, "参加情報が正しくありません。"),
        };
        let invite = input["invite"].as_str().unwrap_or_default();
        let Some((group, secret)) = invite.split_once(':') else {
            return error(400, "参加情報が正しくありません。");
        };
        if group.len() != 32
            || secret.len() != 32
            || !group
                .bytes()
                .chain(secret.bytes())
                .all(|b| b.is_ascii_hexdigit())
        {
            return error(400, "参加情報が正しくありません。");
        }
        let id = uuid::Uuid::new_v4().simple().to_string();
        let mut init = RequestInit::new();
        init.with_method(Method::Post).with_body(Some(
            json!({"member":id,"secret":secret,"publicToken":input["publicToken"]})
                .to_string()
                .into(),
        ));
        let mut result = env
            .durable_object("ORDER_GROUPS")?
            .get_by_name(group)?
            .fetch_with_request(Request::new_with_init("https://group/join", &init)?)
            .await?;
        if result.status_code() != 200 {
            return Ok(result);
        }
        let mut stored: Session = result.json().await?;
        stored.group_id = Some(group.to_owned());
        let ttl = ((stored.expires_ms().unwrap_or_default() - now()) / 1000).max(1) as u64;
        env.kv("PUBLIC_ORDER_SESSIONS")?
            .put(
                &format!("public-order-session:{id}"),
                serde_json::to_string(&stored)?,
            )?
            .expiration_ttl(ttl.max(60))
            .execute()
            .await?;
        let mut response = Response::from_json(&json!({"ok":true}))?;
        response
            .headers_mut()
            .set("Set-Cookie", &cookie(&id, ttl))?;
        return Ok(response);
    }
    let stored = session(&req, &env).await?;
    if path == "/v1/session" && method == Method::Get {
        let token = req
            .url()?
            .query_pairs()
            .find(|(k, _)| k == "publicToken")
            .map(|(_, v)| v.into_owned())
            .unwrap_or_default();
        let active = if let Some((id, s)) = stored {
            valid_public_token(&token)
                && s.public_token_hash == Some(hash(&token))
                && group_request(&env, &id, &s, "/snapshot", Method::Get, None)
                    .await?
                    .status_code()
                    == 200
        } else {
            false
        };
        return Response::from_json(&json!({"active":active}));
    }
    if path == "/v1/session/reset" && method == Method::Post {
        if let Some((id, stored)) = stored {
            let response =
                group_request(&env, &id, &stored, "/leave", Method::Post, Some(json!({}))).await?;
            if response.status_code() >= 500 {
                return Ok(response);
            }
            env.kv("PUBLIC_ORDER_SESSIONS")?
                .delete(&format!("public-order-session:{id}"))
                .await?;
        }
        let mut response = Response::from_json(&json!({"ok":true}))?;
        response.headers_mut().set("Set-Cookie", &cookie("", 0))?;
        return Ok(response);
    }
    let Some((id, stored)) = stored else {
        return error(
            401,
            "注文セッションの期限が切れました。QRコードから注文を開始してください。",
        );
    };
    if path == "/v1/group" && method == Method::Get {
        return group_request(&env, &id, &stored, "/snapshot", Method::Get, None).await;
    }
    if let Some(action) = path.strip_prefix("/v1/group/") {
        if !matches!(
            (method.clone(), action),
            (Method::Post, "cart" | "checkout" | "invite") | (Method::Get, "events")
        ) {
            return error(404, "見つかりません。");
        }
        if action == "events" && req.headers().get("Origin")?.is_none() {
            return error(403, "接続元を確認できません。");
        }
        let payload = if method == Method::Post {
            match body(&mut req).await {
                Ok(v) => Some(v),
                Err(_) => return error(400, "操作を読み取れません。"),
            }
        } else {
            None
        };
        let mut response =
            group_request(&env, &id, &stored, &format!("/{action}"), method, payload).await?;
        if action == "invite" && response.status_code() == 200 {
            let data: Value = response.json().await?;
            return Response::from_json(
                &json!({"invite":format!("{}:{}",stored.group_id.as_deref().unwrap_or(&id),data["secret"].as_str().unwrap_or_default())}),
            );
        }
        return Ok(response);
    }
    let access = group_request(&env, &id, &stored, "/snapshot", Method::Get, None).await?;
    if access.status_code() != 200 {
        return Ok(access);
    }
    let upstream_path = match (method.clone(), path.as_str()) {
        (Method::Get, "/v1/menu") => "/v1/public/order-sessions/current/menu".to_owned(),
        (Method::Get, "/v1/order") => "/v1/public/order-sessions/current/order".to_owned(),
        (Method::Post, "/v1/orders") => {
            let input = match body(&mut req)
                .await
                .and_then(|v| serde_json::from_value::<OrderInput>(v).map_err(Into::into))
            {
                Ok(v) if v.valid() => v,
                _ => return error(400, "注文内容が正しくありません。"),
            };
            let key = req.headers().get("Idempotency-Key")?.unwrap_or_default();
            if key.len() < 8 || !valid_id(&key) {
                return error(400, "注文の再送キーが正しくありません。");
            }
            return group_request(
                &env,
                &id,
                &stored,
                "/checkout-local",
                Method::Post,
                Some(serde_json::to_value(input)?),
            )
            .await;
        }
        (Method::Get, _) if path.starts_with("/v1/selections/") => {
            let id = &path["/v1/selections/".len()..];
            if !valid_id(id) {
                return error(400, "商品IDが正しくありません。");
            }
            format!("/v1/public/order-sessions/current/menu/products/{id}/selections")
        }
        _ => return error(404, "見つかりません。"),
    };
    field(
        &env,
        &upstream_path,
        Method::Get,
        None,
        Some(&stored.token),
        None,
    )
    .await
}

#[event(fetch)]
pub async fn main(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    let response = dispatch(req, env)
        .await
        .unwrap_or_else(|_| error(502, "注文サービスに接続できません。").unwrap());
    let headers = Headers::new();
    for (name, value) in response.headers().entries() {
        headers.set(&name, &value)?;
    }
    headers.set("Cache-Control", "no-store")?;
    headers.set("X-Content-Type-Options", "nosniff")?;
    Ok(response.with_headers(headers))
}
