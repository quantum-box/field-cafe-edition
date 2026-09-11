use crate::{body, contract::*, error, group_state::*, now, opaque_id};
use serde::{Deserialize, Serialize};
use serde_json::json;
use worker::*;

#[durable_object]
pub struct OrderGroup {
    state: State,
}

#[derive(Deserialize)]
struct Row {
    data: String,
}
#[derive(Serialize, Deserialize)]
struct Connection {
    member: String,
    visit: String,
}

impl OrderGroup {
    fn load(&self) -> Result<Option<Group>> {
        let sql = self.state.storage().sql();
        sql.exec("CREATE TABLE IF NOT EXISTS table_visits (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)", None)?;
        let rows = sql
            .exec("SELECT data FROM table_visits WHERE id=1", None)?
            .to_array::<Row>()?;
        rows.first()
            .map(|r| serde_json::from_str(&r.data).map_err(Into::into))
            .transpose()
    }
    fn save(&self, group: &Group) -> Result<()> {
        self.state.storage().sql().exec("INSERT INTO table_visits(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data", vec![serde_json::to_string(group)?.into()])?;
        Ok(())
    }
    fn broadcast(&self, group: &Group) {
        for ws in self.state.get_websockets() {
            let connection = ws.deserialize_attachment::<Connection>().ok().flatten();
            if connection.is_some_and(|c| group.allows(&c.member, &c.visit, now())) {
                let _ = ws.send(&group.snapshot());
            } else {
                let _ = ws.send(&json!({"type":"session-ended"}));
                let _ = ws.close(Some(1008), Some("session ended"));
            }
        }
    }
    async fn handle(&self, mut req: Request) -> Result<Response> {
        let path = req.path();
        // Read before loading: no await is allowed between a state read and its write.
        let input = if req.method() == Method::Post {
            body(&mut req).await?
        } else {
            json!({})
        };
        let member = req.headers().get("X-Order-Member")?.unwrap_or_default();
        let visit = req.headers().get("X-Order-Visit")?.unwrap_or_default();
        let existing = self.load()?;
        if path == "/join" && req.method() == Method::Post {
            let expires_at = input["expiresAt"].as_i64().unwrap_or_default();
            if !opaque_id(&member, 64) || expires_at <= now() || expires_at > now() + 86_400_000 {
                return error(400, "参加情報が正しくありません。");
            }
            let mut group = match existing {
                Some(group) if group.active(now()) => group,
                _ => Group::new(
                    uuid::Uuid::new_v4().simple().to_string(),
                    expires_at,
                    &member,
                ),
            };
            group.members.retain(|_, expiry| *expiry > now());
            if !group.members.contains_key(&hash(&member)) && group.members.len() >= 20 {
                return error(429, "この卓の参加人数の上限です。");
            }
            if group
                .members
                .insert(hash(&member), expires_at.min(group.expires_at))
                .is_none()
            {
                group.revision += 1;
            }
            self.save(&group)?;
            self.broadcast(&group);
            self.state
                .storage()
                .set_alarm(std::time::Duration::from_millis(
                    (group.expires_at - now()).max(1) as u64,
                ))
                .await?;
            return Response::from_json(
                &json!({"visitId":group.visit_id,"expiresAt":group.expires_at}),
            );
        }
        if path == "/inspect" && req.method() == Method::Get {
            return Response::from_json(&match existing {
                Some(group) if group.active(now()) => {
                    json!({"active":true,"visitId":group.visit_id,"expiresAt":group.expires_at,"snapshot":group.snapshot()})
                }
                _ => json!({"active":false}),
            });
        }
        let Some(mut group) = existing else {
            return error(401, "この卓の利用は終了しています。");
        };
        if path == "/end" && req.method() == Method::Post {
            // This path is invoked only after the UI verified staff authority for this QR.
            if visit != group.visit_id {
                return error(
                    409,
                    "卓の利用が切り替わっています。最新の状態を確認してください。",
                );
            }
            if group.pending.is_some() && group.order.is_none() {
                return error(
                    409,
                    "送信結果が未確認の注文があります。注文結果を確認してから終了してください。",
                );
            }
            group.closed = true;
            group.revision += 1;
            self.save(&group)?;
            self.broadcast(&group);
            return Response::from_json(&json!({"ok":true}));
        }
        if !group.allows(&member, &visit, now()) {
            return error(
                401,
                "この卓の利用は終了しています。QRコードから開き直してください。",
            );
        }
        match (req.method(), path.as_str()) {
            (Method::Get, "/snapshot") => Response::from_json(&group.snapshot()),
            (Method::Get, "/checkout-record") => Response::from_json(
                &json!({"pending":group.pending,"order":group.order,"revision":group.revision}),
            ),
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
            (Method::Post, "/leave") => {
                group.members.remove(&hash(&member));
                group.revision += 1;
                self.save(&group)?;
                self.broadcast(&group);
                Response::from_json(&json!({"ok":true}))
            }
            (Method::Post, "/next") => {
                if let Err(message) =
                    group.next_order(input["revision"].as_u64().unwrap_or(u64::MAX))
                {
                    return error(409, message);
                }
                self.save(&group)?;
                self.broadcast(&group);
                Response::from_json(&group.snapshot())
            }
            (Method::Post, "/checkout") => {
                if let Some(order) = &group.order {
                    return Response::from_json(&json!({"order":order}));
                }
                let session_ref = input["sessionRef"].as_str().unwrap_or_default();
                if !opaque_id(session_ref, 32) {
                    return error(400, "注文セッションの参照が正しくありません。");
                }
                let pending = match group.checkout(
                    input["revision"].as_u64().unwrap_or(u64::MAX),
                    input["customerName"].as_str().map(str::to_owned),
                    uuid::Uuid::new_v4().to_string(),
                    session_ref.to_owned(),
                ) {
                    Ok(v) => v,
                    Err(message) => return error(409, message),
                };
                self.save(&group)?;
                self.broadcast(&group);
                Response::from_json(&json!({"pending":pending,"revision":group.revision}))
            }
            (Method::Post, "/checkout-result") => {
                // An older Field read must not replace an already recorded newer observation.
                if input["revision"].as_u64() != Some(group.revision) {
                    return error(409, "注文状態が更新されました。再取得してください。");
                }
                if let Err(message) = group.record_order(
                    input["key"].as_str().unwrap_or_default(),
                    input["order"].clone(),
                ) {
                    return error(409, message);
                }
                self.save(&group)?;
                self.broadcast(&group);
                Response::from_json(&group.snapshot())
            }
            (Method::Get, "/events") => {
                if self.state.get_websockets().len() >= 60 {
                    return error(429, "接続数の上限です。");
                }
                let pair = WebSocketPair::new()?;
                pair.server
                    .serialize_attachment(&Connection { member, visit })?;
                self.state.accept_web_socket(&pair.server);
                pair.server.send(&group.snapshot())?;
                Response::from_websocket(pair.client)
            }
            _ => error(404, "見つかりません。"),
        }
    }
}

impl DurableObject for OrderGroup {
    fn new(state: State, _env: Env) -> Self {
        Self { state }
    }
    async fn fetch(&self, req: Request) -> Result<Response> {
        self.handle(req).await
    }
    async fn websocket_message(
        &self,
        ws: WebSocket,
        _message: WebSocketIncomingMessage,
    ) -> Result<()> {
        if let (Some(group), Some(c)) = (self.load()?, ws.deserialize_attachment::<Connection>()?) {
            if group.allows(&c.member, &c.visit, now()) {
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
            if !group.active(now()) {
                group.closed = true;
                self.broadcast(&group);
                group.cart.clear();
                group.operations.clear();
                group.members.clear();
                group.pending = None;
                group.order = None;
                self.save(&group)?;
            } else {
                self.state
                    .storage()
                    .set_alarm(std::time::Duration::from_millis(
                        (group.expires_at - now()).max(1) as u64,
                    ))
                    .await?;
            }
        }
        Response::ok("ok")
    }
}
