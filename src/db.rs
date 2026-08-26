//! MySQL（TiDB 互換）への接続とスキーマ作成。
//!
//! ここが持つのは、このドッグランにしかない記録だけ——愛犬と来場受付である。
//! お客さま本体は TACHYON Field の顧客台帳にあり、こちらでは
//! `field_customer_id` で参照するだけで複製しない。
//!
//! `receptions` には受付時点の氏名・ふりがな・電話番号も持つ。これは台帳の
//! 複製ではなく「その日その人が書いた内容」の控えであり、あとから台帳が
//! 変わっても当時の受付票は変わらない。受付履歴を出すたびに Field へ
//! 件数分問い合わせずに済む、という実利もある。
//!
//! TiDB では `AUTO_INCREMENT` が採番キャッシュのために飛ぶことがあるため、
//! 来場者へ見せる受付番号には主キーを使わず、営業日ごとの連番を別に採番する
//! （`receptions.business_date` + `receptions.daily_number`）。
//! 外部キー制約も TiDB では前提にしないため、参照整合性はアプリ側で担保する。

use std::time::Duration;

use anyhow::{Context, Result};
use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions};

pub type Db = sqlx::MySqlPool;

const SCHEMA_STATEMENTS: [&str; 5] = [
    r"CREATE TABLE IF NOT EXISTS dogs (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        field_customer_id VARCHAR(64) NOT NULL,
        name VARCHAR(60) NOT NULL,
        breed VARCHAR(60) NOT NULL,
        age_years TINYINT UNSIGNED NOT NULL,
        sex VARCHAR(6) NOT NULL,
        created_at DATETIME(3) NOT NULL,
        updated_at DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_dogs_customer_name (field_customer_id, name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    r"CREATE TABLE IF NOT EXISTS receptions (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        field_customer_id VARCHAR(64) NOT NULL,
        business_date DATE NOT NULL,
        daily_number INT UNSIGNED NOT NULL,
        reception_number VARCHAR(20) NOT NULL,
        dog_count TINYINT UNSIGNED NOT NULL,
        total_amount INT UNSIGNED NOT NULL,
        confirmed_rules VARCHAR(255) NOT NULL,
        received_at DATETIME(3) NOT NULL,
        customer_name VARCHAR(100) NOT NULL,
        customer_name_kana VARCHAR(100) NOT NULL,
        customer_phone VARCHAR(20) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_receptions_daily_number (business_date, daily_number),
        KEY idx_receptions_customer (field_customer_id, received_at),
        KEY idx_receptions_received_at (received_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    r"CREATE TABLE IF NOT EXISTS reception_dogs (
        reception_id BIGINT UNSIGNED NOT NULL,
        dog_id BIGINT UNSIGNED NOT NULL,
        position TINYINT UNSIGNED NOT NULL,
        PRIMARY KEY (reception_id, position),
        KEY idx_reception_dogs_dog (dog_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    r"CREATE TABLE IF NOT EXISTS public_order_sessions (
        id VARCHAR(64) NOT NULL,
        entry_point_id VARCHAR(128) NOT NULL,
        field_cart_id VARCHAR(128) NULL,
        state VARCHAR(16) NOT NULL,
        order_id VARCHAR(128) NULL,
        expires_at DATETIME(3) NOT NULL,
        last_seen_at DATETIME(3) NOT NULL,
        created_at DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        KEY idx_public_order_sessions_entry (entry_point_id),
        KEY idx_public_order_sessions_expiry (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    r"CREATE TABLE IF NOT EXISTS public_order_idempotency (
        session_id VARCHAR(64) NOT NULL,
        idempotency_key VARCHAR(128) NOT NULL,
        request_hash CHAR(64) NOT NULL,
        state VARCHAR(16) NOT NULL,
        status_code SMALLINT UNSIGNED NULL,
        response_json LONGTEXT NULL,
        order_id VARCHAR(128) NULL,
        expires_at DATETIME(3) NOT NULL,
        created_at DATETIME(3) NOT NULL,
        updated_at DATETIME(3) NOT NULL,
        PRIMARY KEY (session_id, idempotency_key),
        KEY idx_public_order_idempotency_expiry (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
];

fn options(database_url: &str) -> Result<MySqlConnectOptions> {
    database_url
        .parse()
        .context("FIELD_CAFE_DATABASE_URL の書式が正しくありません")
}

fn pool_options() -> MySqlPoolOptions {
    MySqlPoolOptions::new()
        .max_connections(8)
        .acquire_timeout(Duration::from_secs(10))
}

pub async fn connect(database_url: &str) -> Result<Db> {
    pool_options()
        .connect_with(options(database_url)?)
        .await
        .context("データベースへ接続できませんでした")
}

/// 接続を張らずにプールだけを作る。データベースへ触れないテストで使う。
pub fn lazy(database_url: &str) -> Result<Db> {
    Ok(pool_options().connect_lazy_with(options(database_url)?))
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

/// 電話番号の比較キー。数字以外を落として比較する。
///
/// Field の `GET /v1/storekit/customers?phone=` も区切り文字を無視して部分一致
/// させるが、候補を返すだけで名寄せはしない。同じお客さまかどうかの判断は
/// 呼び出し側の仕事なので、その判断にこのキーを使う。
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
