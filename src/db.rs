//! MySQL（TiDB 互換）への接続とスキーマ作成。
//!
//! TiDB では `AUTO_INCREMENT` が採番キャッシュのために飛ぶことがあるため、
//! 来場者へ見せる受付番号には主キーを使わず、営業日ごとの連番を別に採番する
//! （`receptions.business_date` + `receptions.daily_number`）。
//! 外部キー制約も TiDB では前提にしないため、参照整合性はアプリ側で担保する。

use std::time::Duration;

use anyhow::{Context, Result};
use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions};

pub type Db = sqlx::MySqlPool;

const SCHEMA_STATEMENTS: [&str; 4] = [
    r"CREATE TABLE IF NOT EXISTS customers (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        name VARCHAR(100) NOT NULL,
        name_kana VARCHAR(100) NOT NULL,
        phone VARCHAR(20) NOT NULL,
        phone_key VARCHAR(20) NOT NULL,
        email VARCHAR(254) NULL,
        address VARCHAR(200) NULL,
        created_at DATETIME(3) NOT NULL,
        updated_at DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_customers_phone_key (phone_key),
        KEY idx_customers_name_kana (name_kana)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    r"CREATE TABLE IF NOT EXISTS dogs (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        customer_id BIGINT UNSIGNED NOT NULL,
        name VARCHAR(60) NOT NULL,
        breed VARCHAR(60) NOT NULL,
        age_years TINYINT UNSIGNED NOT NULL,
        sex VARCHAR(6) NOT NULL,
        created_at DATETIME(3) NOT NULL,
        updated_at DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_dogs_customer_name (customer_id, name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    r"CREATE TABLE IF NOT EXISTS receptions (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        customer_id BIGINT UNSIGNED NOT NULL,
        business_date DATE NOT NULL,
        daily_number INT UNSIGNED NOT NULL,
        reception_number VARCHAR(20) NOT NULL,
        dog_count TINYINT UNSIGNED NOT NULL,
        total_amount INT UNSIGNED NOT NULL,
        confirmed_rules VARCHAR(255) NOT NULL,
        received_at DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_receptions_daily_number (business_date, daily_number),
        KEY idx_receptions_customer (customer_id, received_at),
        KEY idx_receptions_received_at (received_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    r"CREATE TABLE IF NOT EXISTS reception_dogs (
        reception_id BIGINT UNSIGNED NOT NULL,
        dog_id BIGINT UNSIGNED NOT NULL,
        position TINYINT UNSIGNED NOT NULL,
        PRIMARY KEY (reception_id, position),
        KEY idx_reception_dogs_dog (dog_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
];

pub async fn connect(database_url: &str) -> Result<Db> {
    let options: MySqlConnectOptions = database_url
        .parse()
        .context("FIELD_CAFE_DATABASE_URL の書式が正しくありません")?;

    let pool = MySqlPoolOptions::new()
        .max_connections(8)
        .acquire_timeout(Duration::from_secs(10))
        .connect_with(options)
        .await
        .context("データベースへ接続できませんでした")?;

    Ok(pool)
}

/// 起動時にスキーマを作成する。すべて `IF NOT EXISTS` なので繰り返し実行できる。
pub async fn migrate(pool: &Db) -> Result<()> {
    for statement in SCHEMA_STATEMENTS {
        sqlx::query(statement)
            .execute(pool)
            .await
            .with_context(|| format!("スキーマ作成に失敗しました: {statement}"))?;
    }

    Ok(())
}

/// 電話番号の名寄せキー。数字以外を落として比較する。
pub fn phone_key(phone: &str) -> String {
    phone.chars().filter(char::is_ascii_digit).collect()
}

/// 一意制約違反かどうか。受付番号の採番競合を検出して再試行するために使う。
pub fn is_duplicate_entry(error: &sqlx::Error) -> bool {
    matches!(error, sqlx::Error::Database(db) if db.is_unique_violation())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalises_phone_numbers_for_matching() {
        assert_eq!(phone_key("090-1234-5678"), "09012345678");
        assert_eq!(phone_key("090 1234 5678"), "09012345678");
        assert_eq!(phone_key("+81-90-1234-5678"), "819012345678");
    }
}
