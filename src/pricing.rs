//! 料金表。画面と API の唯一の定義元であり、UI は `GET /v1/reception-form` を
//! 通してこの値を読み込む。ここ以外に金額を書かないこと。

use serde::Serialize;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Course {
    pub dog_count: u8,
    pub amount: u32,
    pub title: &'static str,
    pub note: &'static str,
}

pub const COURSES: [Course; 2] = [
    Course {
        dog_count: 1,
        amount: 1_600,
        title: "愛犬 1頭",
        note: "ドッグラン1日利用 + ご飲食利用券",
    },
    Course {
        dog_count: 2,
        amount: 2_600,
        title: "愛犬 2頭",
        note: "ドッグラン1日利用 + ご飲食利用券",
    },
];

/// 頭数に対応する税込合計。料金表にない頭数は `None`。
pub fn amount_for(dog_count: usize) -> Option<u32> {
    COURSES
        .iter()
        .find(|course| usize::from(course.dog_count) == dog_count)
        .map(|course| course.amount)
}

/// 案内文に使う受付可能頭数のラベル（例: `1〜2`）。
pub fn accepted_dog_counts_label() -> String {
    let mut counts: Vec<u8> = COURSES.iter().map(|course| course.dog_count).collect();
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

    #[test]
    fn maps_each_course_to_its_amount() {
        assert_eq!(amount_for(1), Some(1_600));
        assert_eq!(amount_for(2), Some(2_600));
    }

    #[test]
    fn rejects_dog_counts_outside_the_price_list() {
        assert_eq!(amount_for(0), None);
        assert_eq!(amount_for(3), None);
    }

    #[test]
    fn builds_the_guidance_label_from_the_price_list() {
        assert_eq!(accepted_dog_counts_label(), "1〜2");
    }
}
