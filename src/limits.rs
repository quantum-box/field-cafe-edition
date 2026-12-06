//! 入力値の上下限。画面と API で二重に持たないよう、`GET /v1/reception-form` で
//! 配信して UI 側のチェックにも同じ値を使う。

use serde::Serialize;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Range {
    pub min: u32,
    pub max: u32,
}

impl Range {
    pub fn contains(&self, value: i64) -> bool {
        (i64::from(self.min)..=i64::from(self.max)).contains(&value)
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub dog_age_years: Range,
    /// A Japanese number dialed from Japan, area code included.
    pub phone_digits: Range,
    /// A number written with `+` and the country code, as E.164 allows.
    pub international_phone_digits: Range,
}

pub const LIMITS: Limits = Limits {
    dog_age_years: Range { min: 0, max: 30 },
    phone_digits: Range { min: 10, max: 11 },
    international_phone_digits: Range { min: 8, max: 15 },
};

/// The phone number as it is kept, or `None` when it is not one.
///
/// A number starting with `+` is international; anything else is a Japanese
/// number dialed in Japan, which starts with 0. A Japanese number written
/// with +81 is kept the way it is dialed in Japan, so the same guest matches
/// whichever way they wrote it.
pub fn normalize_phone(input: &str) -> Option<String> {
    use unicode_normalization::UnicodeNormalization;
    let value: String = input.nfkc().collect::<String>().trim().to_owned();
    let digits: String = value.chars().filter(char::is_ascii_digit).collect();
    let count = i64::try_from(digits.len()).unwrap_or(i64::MAX);
    if let Some(rest) = value.strip_prefix('+') {
        if !rest
            .chars()
            .all(|c| c.is_ascii_digit() || c.is_whitespace() || matches!(c, '-' | '(' | ')' | '.'))
            || digits.starts_with('0')
            || !LIMITS.international_phone_digits.contains(count)
        {
            return None;
        }
        if let Some(national) = digits.strip_prefix("81") {
            return normalize_phone(&format!("0{}", national.trim_start_matches('0')));
        }
        let spaced = rest
            .replace(['-', '(', ')', '.'], " ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        return Some(format!("+{spaced}"));
    }
    (value
        .chars()
        .all(|c| c.is_ascii_digit() || c.is_whitespace() || matches!(c, '-' | '(' | ')'))
        && digits.starts_with('0')
        && LIMITS.phone_digits.contains(count))
    .then_some(value)
}

#[cfg(test)]
mod tests {
    use super::normalize_phone;

    #[test]
    fn keeps_japanese_numbers_as_dialed_in_japan() {
        assert_eq!(
            normalize_phone(" 090-1234-5678 ").as_deref(),
            Some("090-1234-5678")
        );
        assert_eq!(
            normalize_phone("０９０１２３４５６７８").as_deref(),
            Some("09012345678")
        );
        assert_eq!(
            normalize_phone("+81 90-1234-5678").as_deref(),
            Some("09012345678")
        );
        assert_eq!(
            normalize_phone("+81 (0)3 1234 5678").as_deref(),
            Some("0312345678")
        );
    }

    #[test]
    fn keeps_international_numbers_with_their_country_code() {
        assert_eq!(
            normalize_phone("+1 (415) 555-0100").as_deref(),
            Some("+1 415 555 0100")
        );
        assert_eq!(
            normalize_phone("+44 20 7946 0958").as_deref(),
            Some("+44 20 7946 0958")
        );
        assert_eq!(
            normalize_phone("+65 6123 4567").as_deref(),
            Some("+65 6123 4567")
        );
    }

    #[test]
    fn rejects_what_is_not_a_phone_number() {
        for input in [
            "12345",
            "415-555-0100",
            "090-1234-56789",
            "+1 23",
            "+0 415 555 0100",
            "+1 415 555 0100 99999",
            "+1 415-CALL-NOW",
            "abc",
        ] {
            assert_eq!(normalize_phone(input), None, "{input}");
        }
    }
}
