//! 営業時間の基準となる時刻。
//!
//! 店舗は日本国内の1拠点だけなので、保存する `DATETIME` と営業日は JST に固定する。
//! タイムゾーンを持たない MySQL の `DATETIME` へ保存するため、変換箇所をここに集める。

use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, Utc};

const JST_OFFSET_SECONDS: i32 = 9 * 3600;

pub fn jst() -> FixedOffset {
    FixedOffset::east_opt(JST_OFFSET_SECONDS).expect("JST offset is within range")
}

pub fn now() -> DateTime<FixedOffset> {
    Utc::now().with_timezone(&jst())
}

/// MySQL の `DATETIME` へ保存するための、JST のタイムゾーンなし日時。
pub fn naive_now() -> NaiveDateTime {
    now().naive_local()
}

/// 受付番号の採番単位となる営業日。
pub fn business_date() -> NaiveDate {
    now().date_naive()
}
