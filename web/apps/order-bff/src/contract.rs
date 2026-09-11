use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const COOKIE_NAME: &str = "__Host-field_order_session";
// Covers 50 lines × 22 identifiers × 128 ASCII bytes, including JSON escapes,
// plus 200 Unicode note characters per line and the optional customer name.
pub const MAX_BODY: usize = 1_048_576;

pub fn hash(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

pub fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-.:".contains(&b))
}

pub fn valid_public_token(value: &str) -> bool {
    (22..=512).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

pub fn session_cookie(header: &str) -> Option<&str> {
    let mut matches = header.split(';').filter_map(|part| {
        let (name, value) = part.trim().split_once('=')?;
        (name == COOKIE_NAME).then_some(value)
    });
    let value = matches.next()?;
    (matches.next().is_none()
        && value.len() == 32
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
    .then_some(value)
}

pub fn cookie(value: &str, ttl: u64) -> String {
    format!("{COOKIE_NAME}={value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age={ttl}")
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub token: String,
    pub expires_at: String,
    pub public_token_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
}

impl Session {
    pub fn expires_ms(&self) -> Option<i64> {
        chrono::DateTime::parse_from_rfc3339(&self.expires_at)
            .ok()
            .map(|v| v.timestamp_millis())
    }

    pub fn active(&self, now: i64) -> bool {
        !self.token.is_empty() && self.expires_ms().is_some_and(|expires| expires > now)
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OrderLine {
    pub product_id: String,
    pub quantity: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub option_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OrderInput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub customer_name: Option<String>,
    pub items: Vec<OrderLine>,
}

impl OrderInput {
    pub fn valid(&self) -> bool {
        (1..=50).contains(&self.items.len())
            && self
                .items
                .iter()
                .map(|line| line.quantity as u64)
                .sum::<u64>()
                <= 200
            && self
                .customer_name
                .as_ref()
                .is_none_or(|v| v.chars().count() <= 100 && !v.chars().any(char::is_control))
            && self.items.iter().all(|line| {
                valid_id(&line.product_id)
                    && (1..=99).contains(&line.quantity)
                    && line.variant_id.as_ref().is_none_or(|v| valid_id(v))
                    && line.option_ids.len() <= 20
                    && line.option_ids.iter().all(|v| valid_id(v))
                    && line.note.as_ref().is_none_or(|v| {
                        v.chars().count() <= 200 && !v.chars().any(char::is_control)
                    })
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn body_cap_accepts_maximum_serialized_order() {
        let input = OrderInput {
            customer_name: Some("😀".repeat(100)),
            items: (0..50)
                .map(|_| OrderLine {
                    product_id: "a".repeat(128),
                    quantity: 1,
                    variant_id: Some("b".repeat(128)),
                    option_ids: (0..20).map(|_| "c".repeat(128)).collect(),
                    note: Some("😀".repeat(200)),
                })
                .collect(),
        };
        assert!(input.valid());
        let serialized = serde_json::to_string(&input).unwrap();
        let escaped = serialized
            .replace('a', "\\u0061")
            .replace('b', "\\u0062")
            .replace('c', "\\u0063")
            .replace('😀', "\\ud83d\\ude00");
        assert!(escaped.len() < MAX_BODY);
        assert!(serde_json::from_str::<OrderInput>(&escaped)
            .unwrap()
            .valid());
    }

    #[test]
    fn rejects_ambiguous_or_malformed_cookie() {
        let id = "0123456789abcdef0123456789abcdef";
        assert_eq!(
            session_cookie(&format!("other=x; {COOKIE_NAME}={id}")),
            Some(id)
        );
        for value in ["x", "../session", "0123456789ABCDEF0123456789ABCDEF"] {
            assert_eq!(session_cookie(&format!("{COOKIE_NAME}={value}")), None);
        }
        assert_eq!(
            session_cookie(&format!("{COOKIE_NAME}={id}; {COOKIE_NAME}={id}")),
            None
        );
    }

    #[test]
    fn expired_or_unparseable_sessions_are_rejected() {
        let mut session = Session {
            token: "test".into(),
            expires_at: "1970-01-01T00:00:01Z".into(),
            public_token_hash: None,
            group_id: None,
        };
        assert!(session.active(999));
        assert!(!session.active(1000));
        session.expires_at = "invalid".into();
        assert!(!session.active(0));
    }

    #[test]
    fn rejects_field_total_and_control_character_limits() {
        let mut input: OrderInput = serde_json::from_str(r#"{"items":[{"product_id":"a","quantity":99},{"product_id":"b","quantity":99},{"product_id":"c","quantity":3}]}"#).unwrap();
        assert!(!input.valid());
        input.items.pop();
        assert!(input.valid());
        input.items[0].note = Some("line\nbreak".into());
        assert!(!input.valid());
    }

    #[test]
    fn browser_cannot_supply_prices_or_invalid_quantities() {
        assert!(serde_json::from_str::<OrderInput>(
            r#"{"items":[{"product_id":"test","quantity":1,"price":1}]}"#
        )
        .is_err());
        let input: OrderInput =
            serde_json::from_str(r#"{"items":[{"product_id":"test","quantity":0}]}"#).unwrap();
        assert!(!input.valid());
    }
}
