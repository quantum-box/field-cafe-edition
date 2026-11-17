use crate::contract::{hash, valid_id, OrderInput, OrderLine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CartLine {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub option_ids: Vec<String>,
    pub quantity: u32,
    pub note: String,
}

impl CartLine {
    pub fn key(&self) -> String {
        let mut options = self.option_ids.clone();
        options.sort();
        format!(
            "{}|{}|{}",
            self.product_id,
            self.variant_id.as_deref().unwrap_or_default(),
            options.join(",")
        )
    }
    fn order_line(&self) -> OrderLine {
        OrderLine {
            product_id: self.product_id.clone(),
            quantity: self.quantity,
            variant_id: self.variant_id.clone(),
            option_ids: self.option_ids.clone(),
            note: (!self.note.is_empty()).then(|| self.note.clone()),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CartOperation {
    pub operation_id: String,
    pub revision: u64,
    pub line: CartLine,
    pub delta: i32,
    pub note: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct PendingOrder {
    pub key: String,
    pub session_ref: String,
    pub body: Value,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Group {
    pub visit_id: String,
    pub expires_at: i64,
    pub members: BTreeMap<String, i64>,
    pub revision: u64,
    pub cart_revision_floor: u64,
    pub cart: BTreeMap<String, CartLine>,
    pub operations: BTreeMap<String, String>,
    pub pending: Option<PendingOrder>,
    pub order: Option<Value>,
    pub closed: bool,
}

impl Group {
    pub fn new(visit_id: String, expires_at: i64, member: &str) -> Self {
        Self {
            visit_id,
            expires_at,
            members: BTreeMap::from([(hash(member), expires_at)]),
            revision: 0,
            cart_revision_floor: 0,
            cart: BTreeMap::new(),
            operations: BTreeMap::new(),
            pending: None,
            order: None,
            closed: false,
        }
    }
    pub fn active(&self, now: i64) -> bool {
        !self.closed && self.expires_at > now
    }
    pub fn allows(&self, member: &str, visit: &str, now: i64) -> bool {
        self.active(now)
            && self.visit_id == visit
            && self
                .members
                .get(&hash(member))
                .is_some_and(|expiry| *expiry > now)
    }
    pub fn snapshot(&self) -> Value {
        json!({"revision":self.revision,"cart":self.cart,"pending":self.pending.is_some() && self.order.is_none(),
            "order":self.order,"members":self.members.len(),"closed":self.closed})
    }
    pub fn record_order(&mut self, key: &str, order: Value) -> Result<(), &'static str> {
        if self.closed
            || self
                .pending
                .as_ref()
                .is_none_or(|pending| pending.key != key)
        {
            return Err("注文確定の記録が一致しません。");
        }
        let id = order["id"]
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or("注文結果を読み取れません。")?;
        if self
            .order
            .as_ref()
            .is_some_and(|old| old["id"].as_str() != Some(id))
        {
            return Err("別の注文結果へ変更できません。");
        }
        if self.order.as_ref() != Some(&order) {
            self.order = Some(order);
            self.revision += 1;
        }
        Ok(())
    }
    /// The trusted server may clear only the exact attempt it verified at Field.
    pub fn reject_order(
        &mut self,
        key: &str,
        session_ref: &str,
        revision: u64,
    ) -> Result<(), &'static str> {
        if self.closed
            || self.order.is_some()
            || revision != self.revision
            || self
                .pending
                .as_ref()
                .is_none_or(|pending| pending.key != key || pending.session_ref != session_ref)
        {
            return Err("注文状態が更新されました。再取得してください。");
        }
        self.pending = None;
        self.revision += 1;
        self.cart_revision_floor = self.revision;
        Ok(())
    }

    pub fn next_order(&mut self, revision: u64) -> Result<(), &'static str> {
        if self.closed || revision != self.revision || self.order.is_none() {
            return Err("最新の注文内容を確認してください。");
        }
        self.pending = None;
        self.order = None;
        self.cart.clear();
        // Keep operation deduplication for this visit: an old delayed operation
        // must never be replayed into the next cart.
        self.revision += 1;
        self.cart_revision_floor = self.revision;
        Ok(())
    }
    pub fn apply(&mut self, op: CartOperation) -> Result<(), &'static str> {
        if !valid_id(&op.operation_id) || op.operation_id.len() < 8 {
            return Err("操作IDが正しくありません。");
        }
        let fingerprint = hash(&serde_json::to_string(&op).map_err(|_| "操作を読み取れません。")?);
        if let Some(previous) = self.operations.get(&op.operation_id) {
            return if previous == &fingerprint {
                Ok(())
            } else {
                Err("同じ操作IDで内容が変わっています。")
            };
        }
        if self.pending.is_some() || self.order.is_some() || self.closed {
            return Err("注文確定中または確定済みです。");
        }
        if op.revision < self.cart_revision_floor {
            return Err("追加注文のカートへ切り替わっています。最新の内容を確認してください。");
        }
        if self.operations.len() >= 4000 {
            return Err("操作回数の上限です。スタッフにお声がけください。");
        }
        let validation = OrderInput {
            customer_name: None,
            items: vec![OrderLine {
                quantity: 1,
                ..op.line.order_line()
            }],
        };
        if !validation.valid() || !(-99..=99).contains(&op.delta) {
            return Err("商品の指定が正しくありません。");
        }
        let key = op.line.key();
        if let Some(note) = &op.note {
            if op.revision != self.revision
                || note.chars().count() > 200
                || note.chars().any(char::is_control)
                || !self.cart.contains_key(&key)
            {
                return Err("他の方が内容を変更しました。最新の内容を確認してください。");
            }
        }
        let old = self.cart.get(&key);
        let quantity = (old.map_or(0, |v| v.quantity) as i32 + op.delta).clamp(0, 99) as u32;
        if quantity > 0 && old.is_none() && self.cart.len() >= 50 {
            return Err("商品は50種類までです。");
        }
        let total: u32 = self.cart.values().map(|line| line.quantity).sum();
        if total - old.map_or(0, |line| line.quantity) + quantity > 200 {
            return Err("商品の合計数量は200以下で指定してください。");
        }
        let mut line = old.cloned().unwrap_or(CartLine {
            note: String::new(),
            ..op.line
        });
        if let Some(note) = op.note {
            line.note = note;
        }
        line.quantity = quantity;
        if quantity == 0 {
            self.cart.remove(&key);
        } else {
            self.cart.insert(key, line);
        }
        self.operations.insert(op.operation_id, fingerprint);
        self.revision += 1;
        Ok(())
    }
    pub fn checkout_with_payment(
        &mut self,
        revision: u64,
        customer_name: Option<String>,
        key: String,
        session_ref: String,
        payment: Option<Value>,
    ) -> Result<PendingOrder, &'static str> {
        if let Some(pending) = &self.pending {
            return Ok(pending.clone());
        }
        if let Some(payment) = &payment {
            if !payment["success_url"]
                .as_str()
                .is_some_and(|url| url.starts_with("https://"))
                || !payment["cancel_url"]
                    .as_str()
                    .is_some_and(|url| url.starts_with("https://"))
            {
                return Err("決済の戻り先が正しくありません。");
            }
        }
        let mut pending = self.checkout(revision, customer_name, key, session_ref)?;
        if let Some(payment) = payment {
            pending.body["online_payment"] = payment;
        }
        self.pending = Some(pending.clone());
        Ok(pending)
    }

    pub fn checkout(
        &mut self,
        revision: u64,
        customer_name: Option<String>,
        key: String,
        session_ref: String,
    ) -> Result<PendingOrder, &'static str> {
        // A retry always reuses the persisted payload, even if another participant submits it.
        if let Some(pending) = &self.pending {
            return Ok(pending.clone());
        }
        if self.closed || self.order.is_some() || revision != self.revision {
            return Err("他の方が内容を変更しました。最新の内容を確認してください。");
        }
        let input = OrderInput {
            customer_name,
            items: self.cart.values().map(CartLine::order_line).collect(),
        };
        if !input.valid() {
            return Err("商品を1つ以上選んでください。");
        }
        let pending = PendingOrder {
            key,
            session_ref,
            body: serde_json::to_value(input).map_err(|_| "注文を読み取れません。")?,
        };
        self.pending = Some(pending.clone());
        self.revision += 1;
        Ok(pending)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn group() -> Group {
        Group::new("visit-one".into(), 9999999999999, "member-secret")
    }
    fn op(id: &str) -> CartOperation {
        CartOperation {
            operation_id: id.into(),
            revision: 0,
            line: CartLine {
                product_id: "coffee".into(),
                ..Default::default()
            },
            delta: 1,
            note: None,
        }
    }
    #[test]
    fn parallel_deltas_are_not_lost_and_replay_is_a_noop() {
        let mut g = group();
        g.apply(op("operation-a")).unwrap();
        g.apply(op("operation-b")).unwrap();
        g.apply(op("operation-a")).unwrap();
        assert_eq!(g.cart["coffee||"].quantity, 2);
        assert_eq!(g.revision, 2);
        let mut changed = op("operation-a");
        changed.delta = 2;
        assert!(g.apply(changed).is_err());
    }
    #[test]
    fn stale_notes_and_checkout_conflict_without_overwriting() {
        let mut g = group();
        g.apply(op("operation-a")).unwrap();
        let mut note = op("operation-b");
        note.delta = 0;
        note.note = Some("note".into());
        assert!(g.apply(note).is_err());
        assert!(g
            .checkout(0, None, "key-a".into(), "session-a".into())
            .is_err());
        let first = g
            .checkout(1, None, "key-a".into(), "session-a".into())
            .unwrap();
        let reloaded: Group = serde_json::from_str(&serde_json::to_string(&g).unwrap()).unwrap();
        let mut reloaded = reloaded;
        assert_eq!(
            reloaded
                .checkout(
                    2,
                    Some("different".into()),
                    "key-b".into(),
                    "session-b".into()
                )
                .unwrap()
                .key,
            first.key
        );
        assert!(g.apply(op("operation-c")).is_err());
    }
    #[test]
    fn rejected_attempt_requires_matching_key_session_and_revision() {
        let mut g = group();
        g.apply(op("operation-a")).unwrap();
        g.checkout(1, None, "key-a".into(), "session-a".into())
            .unwrap();
        assert!(g.reject_order("key-a", "session-a", 1).is_err());
        assert!(g.reject_order("key-b", "session-a", 2).is_err());
        assert!(g.reject_order("key-a", "session-b", 2).is_err());
        assert!(g.pending.is_some());
        g.reject_order("key-a", "session-a", 2).unwrap();
        assert!(g.pending.is_none());
        assert_eq!(g.cart["coffee||"].quantity, 1);
        assert!(g.apply(op("operation-c")).is_err()); // delayed pre-rejection operation
        assert!(g
            .checkout(3, None, "new-key".into(), "new-session".into())
            .is_ok());
        assert!(g.reject_order("key-a", "session-a", 3).is_err());
    }

    #[test]
    fn public_snapshot_never_contains_credentials() {
        let snapshot = group().snapshot().to_string();
        assert!(!snapshot.contains("private"));
        assert!(!snapshot.contains("member-secret"));
        assert!(!group().allows("another-member", "visit-one", 0));
    }
    #[test]
    fn visit_boundary_rejects_old_members_even_with_the_same_table() {
        let old = group();
        let mut next = Group::new("visit-two".into(), 9000, "member-secret");
        assert!(old.allows("member-secret", "visit-one", 0));
        assert!(!next.allows("member-secret", "visit-one", 0));
        assert!(next.allows("member-secret", "visit-two", 0));
        next.members.remove(&hash("member-secret"));
        assert!(next.active(0)); // Leaving the last browser is not checkout at the counter.
        assert!(!next.allows("member-secret", "visit-two", 0));
    }
    #[test]
    fn retry_keeps_the_first_session_and_next_cart_rejects_delayed_work() {
        let mut g = group();
        g.apply(op("operation-a")).unwrap();
        let first = g
            .checkout(1, None, "first-key".into(), "first-session".into())
            .unwrap();
        let retry = g
            .checkout(1, None, "second-key".into(), "second-session".into())
            .unwrap();
        assert_eq!(retry.session_ref, first.session_ref);
        assert!(g
            .record_order("wrong-key", json!({"id":"order-1"}))
            .is_err());
        g.record_order("first-key", json!({"id":"order-1"}))
            .unwrap();
        assert!(g
            .record_order("first-key", json!({"id":"order-2"}))
            .is_err());
        assert!(g.next_order(0).is_err());
        g.next_order(g.revision).unwrap();
        assert!(g
            .record_order("first-key", json!({"id":"order-1"}))
            .is_err());
        g.apply(op("operation-a")).unwrap(); // Already acknowledged operation stays a no-op.
        assert!(g.cart.is_empty());
        assert!(g.apply(op("operation-delayed")).is_err());
        let mut next_op = op("operation-next");
        next_op.revision = g.revision;
        g.apply(next_op).unwrap();
        assert_eq!(g.cart["coffee||"].quantity, 1);
    }

    #[test]
    fn online_payment_payload_is_fixed_across_competing_retries() {
        let mut group = group();
        group.cart.insert(
            "line".into(),
            CartLine {
                product_id: "coffee".into(),
                quantity: 1,
                ..Default::default()
            },
        );
        let payment = json!({"success_url":"https://fieldcafe.txcloud.app/success","cancel_url":"https://fieldcafe.txcloud.app/cancel"});
        let first = group
            .checkout_with_payment(
                group.revision,
                None,
                "key-one".into(),
                "session-one".into(),
                Some(payment.clone()),
            )
            .unwrap();
        let retry = group
            .checkout_with_payment(
                group.revision,
                None,
                "key-two".into(),
                "session-two".into(),
                None,
            )
            .unwrap();
        assert_eq!(first.key, retry.key);
        assert_eq!(first.body, retry.body);
        assert_eq!(retry.body["online_payment"], payment);
    }
    #[test]
    fn invalid_online_payment_does_not_freeze_the_cart() {
        let mut group = group();
        let result = group.checkout_with_payment(
            group.revision,
            None,
            "key".into(),
            "session".into(),
            Some(json!({"success_url":"javascript:alert(1)","cancel_url":"https://safe.example"})),
        );
        assert!(result.is_err());
        assert!(group.pending.is_none());
    }
}
