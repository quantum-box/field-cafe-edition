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
    pub phone_digits: Range,
}

pub const LIMITS: Limits = Limits {
    dog_age_years: Range { min: 0, max: 30 },
    phone_digits: Range { min: 10, max: 11 },
};
