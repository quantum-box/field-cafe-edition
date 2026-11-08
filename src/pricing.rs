//! 料金表。画面と API の唯一の定義元であり、UI は `GET /v1/reception-form` を
//! 通してこの値を読み込む。ここ以外に金額を書かないこと。
//!
//! 15時（JST）からは夕方利用コースに切り替わる。どちらのコースになるかは
//! 店頭で受付した時刻で決まる（スマートフォンの事前受付を作った時刻ではない）。

use chrono::{DateTime, FixedOffset, Timelike};
use serde::Serialize;

/// 夕方利用コースが始まる時刻（JST の時）。
pub const EVENING_STARTS_AT_HOUR: u32 = 15;

/// どのコースにも付く飲食割引券の額（税込）。
pub const MEAL_VOUCHER_AMOUNT: u32 = 650;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Period {
    Day,
    Evening,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Course {
    pub period: Period,
    pub dog_count: u8,
    pub amount: u32,
    pub title: &'static str,
    pub note: &'static str,
    /// コースに含まれる飲食割引券の額。
    pub meal_voucher_amount: u32,
}

pub const DAY_COURSES: [Course; 2] = [
    Course {
        period: Period::Day,
        dog_count: 1,
        amount: 1_600,
        title: "愛犬 1頭",
        note: "ドッグラン1日利用 + 飲食割引券650円",
        meal_voucher_amount: MEAL_VOUCHER_AMOUNT,
    },
    Course {
        period: Period::Day,
        dog_count: 2,
        amount: 2_600,
        title: "愛犬 2頭",
        note: "ドッグラン1日利用 + 飲食割引券650円",
        meal_voucher_amount: MEAL_VOUCHER_AMOUNT,
    },
];

pub const EVENING_COURSES: [Course; 2] = [
    Course {
        period: Period::Evening,
        dog_count: 1,
        amount: 1_400,
        title: "愛犬 1頭（夕方）",
        note: "ドッグラン夕方利用（15時以降） + 飲食割引券650円",
        meal_voucher_amount: MEAL_VOUCHER_AMOUNT,
    },
    Course {
        period: Period::Evening,
        dog_count: 2,
        amount: 2_200,
        title: "愛犬 2頭（夕方）",
        note: "ドッグラン夕方利用（15時以降） + 飲食割引券650円",
        meal_voucher_amount: MEAL_VOUCHER_AMOUNT,
    },
];

/// その時刻に受け付けるコース帯。`at` は JST で渡す。
pub fn period_at(at: DateTime<FixedOffset>) -> Period {
    if at.hour() >= EVENING_STARTS_AT_HOUR {
        Period::Evening
    } else {
        Period::Day
    }
}

/// その時刻に選べるコース。
pub fn courses_at(at: DateTime<FixedOffset>) -> &'static [Course] {
    match period_at(at) {
        Period::Day => &DAY_COURSES,
        Period::Evening => &EVENING_COURSES,
    }
}

/// 頭数と時刻に対応する税込合計。料金表にない頭数は `None`。
pub fn amount_for(dog_count: usize, at: DateTime<FixedOffset>) -> Option<u32> {
    courses_at(at)
        .iter()
        .find(|course| usize::from(course.dog_count) == dog_count)
        .map(|course| course.amount)
}

/// 時間帯を問わず、その頭数の料金として載っている額か。受付時刻が残っていない
/// 復旧経路で、保存済みの金額がどちらかのコースと一致するかを確かめる。
pub fn is_listed_amount(dog_count: usize, amount: u32) -> bool {
    DAY_COURSES
        .iter()
        .chain(EVENING_COURSES.iter())
        .any(|course| usize::from(course.dog_count) == dog_count && course.amount == amount)
}

/// 案内文に使う受付可能頭数のラベル（例: `1〜2`）。
pub fn accepted_dog_counts_label() -> String {
    let mut counts: Vec<u8> = DAY_COURSES.iter().map(|course| course.dog_count).collect();
    counts.sort_unstable();
    counts
        .iter()
        .map(|count| count.to_string())
        .collect::<Vec<_>>()
        .join("〜")
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn jst(hour: u32, minute: u32) -> DateTime<FixedOffset> {
        crate::clock::jst()
            .with_ymd_and_hms(2026, 11, 8, hour, minute, 0)
            .unwrap()
    }

    #[test]
    fn maps_each_day_course_to_its_amount() {
        assert_eq!(amount_for(1, jst(10, 0)), Some(1_600));
        assert_eq!(amount_for(2, jst(14, 59)), Some(2_600));
    }

    #[test]
    fn switches_to_the_evening_course_at_three_pm() {
        assert_eq!(period_at(jst(14, 59)), Period::Day);
        assert_eq!(period_at(jst(15, 0)), Period::Evening);
        assert_eq!(amount_for(1, jst(15, 0)), Some(1_400));
        assert_eq!(amount_for(2, jst(20, 30)), Some(2_200));
    }

    #[test]
    fn every_course_carries_the_meal_voucher() {
        assert!(DAY_COURSES
            .iter()
            .chain(EVENING_COURSES.iter())
            .all(|course| course.meal_voucher_amount == 650));
    }

    #[test]
    fn rejects_dog_counts_outside_the_price_list() {
        assert_eq!(amount_for(0, jst(10, 0)), None);
        assert_eq!(amount_for(3, jst(16, 0)), None);
    }

    #[test]
    fn recognizes_amounts_from_either_period() {
        assert!(is_listed_amount(1, 1_600));
        assert!(is_listed_amount(1, 1_400));
        assert!(!is_listed_amount(1, 2_200));
    }

    #[test]
    fn builds_the_guidance_label_from_the_price_list() {
        assert_eq!(accepted_dog_counts_label(), "1〜2");
    }
}
