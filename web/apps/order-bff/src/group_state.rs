use crate::contract::{hash, valid_id, OrderInput, OrderLine, Session};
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
    pub body: Value,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Group {
    pub session: Session,
    pub members: BTreeMap<String, bool>,
    pub revision: u64,
    pub cart: BTreeMap<String, CartLine>,
    pub operations: BTreeMap<String, String>,
    pub pending: Option<PendingOrder>,
    pub order: Option<Value>,
    pub invite: Option<(String, i64)>,
    pub closed: bool,
}

impl Group {
    pub fn new(session: Session, member: &str) -> Self {
        Self {
            session,
            members: BTreeMap::from([(hash(member), true)]),
            revision: 0,
            cart: BTreeMap::new(),
            operations: BTreeMap::new(),
            pending: None,
            order: None,
            invite: None,
            closed: false,
        }
    }
    pub fn allows(&self, member: &str, now: i64) -> bool {
        !self.closed && self.session.active(now) && self.members.contains_key(&hash(member))
    }
    pub fn snapshot(&self) -> Value {
        json!({"revision":self.revision,"cart":self.cart,"pending":self.pending.is_some() && self.order.is_none(),
            "order":self.order,"members":self.members.len(),"closed":self.closed})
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
    pub fn checkout(
        &mut self,
        revision: u64,
        customer_name: Option<String>,
        key: String,
    ) -> Result<PendingOrder, &'static str> {
        // A retry always reuses the persisted payload, even if another participant submits it.
        if let Some(pending) = &self.pending {
            return Ok(pending.clone());
        }
        if self.closed || revision != self.revision {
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
        Group::new(
            Session {
                token: "private".into(),
                expires_at: "2999-01-01T00:00:00Z".into(),
                public_token_hash: Some("private-hash".into()),
                group_id: None,
            },
            "member-secret",
        )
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
        assert!(g.checkout(0, None, "key-a".into()).is_err());
        let first = g.checkout(1, None, "key-a".into()).unwrap();
        let reloaded: Group = serde_json::from_str(&serde_json::to_string(&g).unwrap()).unwrap();
        let mut reloaded = reloaded;
        assert_eq!(
            reloaded
                .checkout(2, Some("different".into()), "key-b".into())
                .unwrap()
                .key,
            first.key
        );
        assert!(g.apply(op("operation-c")).is_err());
    }
    #[test]
    fn public_snapshot_never_contains_credentials() {
        let snapshot = group().snapshot().to_string();
        assert!(!snapshot.contains("private"));
        assert!(!snapshot.contains("member-secret"));
        assert!(!group().allows("another-member", 0));
    }
}
