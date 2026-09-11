use crate::{body, contract::*, error, field, group_state::*, now};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cell::Cell;
use worker::*;

#[durable_object]
pub struct OrderGroup {
    state: State,
    env: Env,
    sending: Cell<bool>,
}

#[derive(Deserialize)]
struct Row {
    data: String,
}
#[derive(Serialize, Deserialize)]
struct Connection {
    member: String,
}

impl OrderGroup {
    fn load(&self) -> Result<Option<Group>> {
        let sql = self.state.storage().sql();
        sql.exec("CREATE TABLE IF NOT EXISTS group_state (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)", None)?;
        let rows = sql
            .exec("SELECT data FROM group_state WHERE id=1", None)?
            .to_array::<Row>()?;
        rows.first()
            .map(|r| serde_json::from_str(&r.data).map_err(Into::into))
            .transpose()
    }
    fn save(&self, group: &Group) -> Result<()> {
        self.state.storage().sql().exec("INSERT INTO group_state(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data", vec![serde_json::to_string(group)?.into()])?;
        Ok(())
    }
    fn broadcast(&self, group: &Group) {
        for ws in self.state.get_websockets() {
            let member = ws.deserialize_attachment::<Connection>().ok().flatten();
            if member.is_some_and(|m| group.allows(&m.member, now())) {
                let _ = ws.send(&group.snapshot());
            } else {
                let _ = ws.send(&json!({"type":"session-ended"}));
                let _ = ws.close(Some(1008), Some("session ended"));
            }
        }
    }
    async fn handle(&self, mut req: Request) -> Result<Response> {
        let path = req.path();
        // Only the outer Worker can invoke this namespace. Never forward arbitrary public paths here.
        if path == "/initialize" {
            let input = body(&mut req).await?;
            if self.load()?.is_none() {
                let session: Session = serde_json::from_value(input["session"].clone())?;
                let member = input["member"].as_str().ok_or("missing member")?;
                if !session.active(now()) {
                    return error(401, "注文セッションの期限が切れました。");
                }
                let group = Group::new(session, member);
                self.save(&group)?;
                self.state
                    .storage()
                    .set_alarm(std::time::Duration::from_millis(
                        (group.session.expires_ms().unwrap_or(0) - now()).max(1) as u64,
                    ))
                    .await?;
            }
            return Response::from_json(&json!({"ok":true}));
        }
        // Read request bodies before loading state: there must be no await between load and save.
        let input = if req.method() == Method::Post {
            body(&mut req).await?
        } else {
            json!({})
        };
        let Some(mut group) = self.load()? else {
            return error(401, "注文セッションがありません。");
        };
        if path == "/join" {
            let invite = input["secret"].as_str().unwrap_or_default();
            let member = input["member"].as_str().unwrap_or_default();
            let qr = input["publicToken"].as_str().unwrap_or_default();
            if group.closed
                || !group.session.active(now())
                || group.members.len() >= 20
                || group.session.public_token_hash != Some(hash(qr))
                || !group
                    .invite
                    .as_ref()
                    .is_some_and(|(secret, expires)| *expires > now() && *secret == hash(invite))
            {
                return error(403, "参加リンクが無効または期限切れです。");
            }
            group.members.insert(hash(member), false);
            group.revision += 1;
            self.save(&group)?;
            self.broadcast(&group);
            // This response is private to the outer Worker. It never forwards it to the browser.
            return Response::from_json(&group.session);
        }
        let member = req.headers().get("X-Order-Member")?.unwrap_or_default();
        if !group.allows(&member, now()) {
            return error(401, "注文グループの期限が切れました。");
        }
        match (req.method(), path.as_str()) {
            (Method::Get, "/snapshot") => Response::from_json(&group.snapshot()),
            (Method::Post, "/cart") => {
                let op: CartOperation = match serde_json::from_value(input) {
                    Ok(v) => v,
                    Err(_) => return error(400, "操作の指定が正しくありません。"),
                };
                if let Err(message) = group.apply(op) {
                    return error(409, message);
                }
                self.save(&group)?;
                self.broadcast(&group);
                Response::from_json(&group.snapshot())
            }
            (Method::Post, "/invite") => {
                if group.session.public_token_hash.is_none() {
                    return error(409, "QRコードから注文を開始してください。");
                }
                let secret = uuid::Uuid::new_v4().simple().to_string();
                group.invite = Some((hash(&secret), now() + 10 * 60 * 1000));
                self.save(&group)?;
                Response::from_json(&json!({"secret":secret}))
            }
            (Method::Post, "/leave") => {
                group.members.remove(&hash(&member));
                if group.members.is_empty() {
                    group.closed = true;
                }
                group.revision += 1;
                self.save(&group)?;
                self.broadcast(&group);
                Response::from_json(&json!({"ok":true}))
            }
            (Method::Post, "/checkout" | "/checkout-local") => {
                if let Some(order) = &group.order {
                    return Response::from_json(order);
                }
                if path == "/checkout-local" && group.pending.is_none() {
                    if group.members.len() != 1 || !group.cart.is_empty() {
                        return error(409, "共有カートから注文を確定してください。");
                    }
                    let order: OrderInput = serde_json::from_value(input.clone())?;
                    if !order.valid() {
                        return error(400, "注文内容が正しくありません。");
                    }
                    for item in order.items {
                        let line = CartLine {
                            product_id: item.product_id,
                            quantity: item.quantity,
                            variant_id: item.variant_id,
                            option_ids: item.option_ids,
                            note: item.note.unwrap_or_default(),
                        };
                        if group.cart.insert(line.key(), line).is_some() {
                            return error(400, "同じ商品が重複しています。");
                        }
                    }
                }
                if let Some(order) = group.order {
                    return Response::from_json(&order);
                }
                let revision = if path == "/checkout-local" {
                    group.revision
                } else {
                    input["revision"].as_u64().unwrap_or(u64::MAX)
                };
                let name = input[if path == "/checkout-local" {
                    "customer_name"
                } else {
                    "customerName"
                }]
                .as_str()
                .map(str::to_owned);
                let pending = match group.checkout(revision, name, uuid::Uuid::new_v4().to_string())
                {
                    Ok(v) => v,
                    Err(message) => return error(409, message),
                };
                if self.sending.get() {
                    return error(409, "注文を送信中です。しばらくお待ちください。");
                }
                self.save(&group)?;
                self.broadcast(&group);
                self.sending.set(true);
                if let Err(cause) = self
                    .state
                    .storage()
                    .set_alarm(std::time::Duration::from_secs(5))
                    .await
                {
                    self.sending.set(false);
                    return Err(cause);
                }
                let result = field(
                    &self.env,
                    "/v1/public/order-sessions/current/orders",
                    Method::Post,
                    Some(&pending.body),
                    Some(&group.session.token),
                    Some(&pending.key),
                )
                .await;
                self.sending.set(false);
                let mut upstream = result?;
                if upstream.status_code() >= 200 && upstream.status_code() < 300 {
                    let order: Value = upstream.json().await?;
                    // Another participant may have left while Field was processing the request.
                    let mut current = self.load()?.ok_or("missing group")?;
                    current.order = Some(order.clone());
                    current.revision += 1;
                    self.save(&current)?;
                    self.broadcast(&current);
                    self.state
                        .storage()
                        .set_alarm(std::time::Duration::from_secs(5))
                        .await?;
                    return Response::from_json(&order);
                }
                // Never unlock an uncertain checkout or invent a replacement idempotency key.
                Ok(upstream)
            }
            (Method::Get, "/events") => {
                if req
                    .headers()
                    .get("Upgrade")?
                    .is_none_or(|v| !v.eq_ignore_ascii_case("websocket"))
                {
                    return error(426, "WebSocket接続が必要です。");
                }
                if self.state.get_websockets().len() >= 60 {
                    return error(429, "接続数の上限です。");
                }
                let pair = WebSocketPair::new()?;
                pair.server.serialize_attachment(&Connection { member })?;
                self.state.accept_web_socket(&pair.server);
                pair.server.send(&group.snapshot())?;
                if group.order.is_some() || group.pending.is_some() {
                    self.state
                        .storage()
                        .set_alarm(std::time::Duration::from_secs(5))
                        .await?;
                }
                Response::from_websocket(pair.client)
            }
            _ => error(404, "見つかりません。"),
        }
    }
}

impl DurableObject for OrderGroup {
    fn new(state: State, env: Env) -> Self {
        Self {
            state,
            env,
            sending: Cell::new(false),
        }
    }
    async fn fetch(&self, req: Request) -> Result<Response> {
        self.handle(req).await
    }
    async fn websocket_message(
        &self,
        ws: WebSocket,
        _message: WebSocketIncomingMessage,
    ) -> Result<()> {
        // Socket messages only request a snapshot. Mutations use validated HTTP POST requests.
        let connection = ws.deserialize_attachment::<Connection>()?;
        if let (Some(group), Some(connection)) = (self.load()?, connection) {
            if group.allows(&connection.member, now()) {
                return ws.send(&group.snapshot());
            }
        }
        let _ = ws.send(&json!({"type":"session-ended"}));
        ws.close(Some(1008), Some("session ended"))
    }
    async fn websocket_close(
        &self,
        ws: WebSocket,
        _code: usize,
        _reason: String,
        _clean: bool,
    ) -> Result<()> {
        ws.close(Some(1000), Some("closed"))
    }
    async fn websocket_error(&self, ws: WebSocket, _error: Error) -> Result<()> {
        ws.close(Some(1011), Some("connection failed"))
    }
    async fn alarm(&self) -> Result<Response> {
        if let Some(mut group) = self.load()? {
            if !group.session.active(now()) {
                group.closed = true;
                self.broadcast(&group);
                // Keep only a tombstone so an eventually-consistent legacy mapping cannot resurrect the room.
                group.session.token.clear();
                group.cart.clear();
                group.operations.clear();
                group.pending = None;
                group.order = None;
                group.members.clear();
                group.invite = None;
                self.save(&group)?;
            } else {
                if !self.state.get_websockets().is_empty()
                    && (group.order.is_some() || group.pending.is_some())
                {
                    if let Ok(mut response) = field(
                        &self.env,
                        "/v1/public/order-sessions/current/order",
                        Method::Get,
                        None,
                        Some(&group.session.token),
                        None,
                    )
                    .await
                    {
                        if response.status_code() == 200 {
                            if let Ok(order) = response.json::<Value>().await {
                                if let Some(mut current) = self.load()? {
                                    if current.order.as_ref() != Some(&order) {
                                        current.order = Some(order);
                                        current.revision += 1;
                                        self.save(&current)?;
                                        self.broadcast(&current);
                                    }
                                }
                            }
                        }
                    }
                    self.state
                        .storage()
                        .set_alarm(std::time::Duration::from_secs(5))
                        .await?;
                } else {
                    self.state
                        .storage()
                        .set_alarm(std::time::Duration::from_millis(
                            (group.session.expires_ms().unwrap_or(0) - now()).max(1) as u64,
                        ))
                        .await?;
                }
            }
        }
        Response::ok("ok")
    }
}
