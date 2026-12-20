//! MySQL（TiDB 互換）への接続とスキーマ作成。
//!
//! 来場履歴の正本は Field にあり、ここでは Cafe の受付票と愛犬の控えを持つ。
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
//!
//! 1つの配備が複数の店舗を持つ（ADR-0003）。`dogs` と `receptions` は
//! `tenant_id` で分かれ、受付番号の採番も店舗ごとに閉じる。`reception_dogs` は
//! 親の `receptions` を経由してしか辿れないので、列を持たない。
//!
//! `pre_receptions` はスマートフォンからの事前受付（ADR-0004）。お客さまが店頭に
//! 着く前に書いた内容を、店頭端末で受付コードを入力するまで預かる。Field の
//! 顧客台帳へはこの時点では触れず、受付が成立したときに `receptions` へ写す。

use std::time::Duration;

use anyhow::{Context, Result};
use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions};

pub type Db = sqlx::MySqlPool;

const SCHEMA_STATEMENTS: [&str; 6] = [
    // スタッフが注文のときに入れた来店区分（new / repeat）。注文の本体は Field にあり、
    // ここは `order_id` で参照するだけ。Field の注文に置き場が無い、この店だけの記録。
    r"CREATE TABLE IF NOT EXISTS order_visits (
        tenant_id VARCHAR(64) NOT NULL,
        order_id VARCHAR(64) NOT NULL,
        visit_type VARCHAR(16) NOT NULL,
        business_date DATE NOT NULL,
        created_at DATETIME NOT NULL,
        PRIMARY KEY (tenant_id, order_id),
        KEY idx_order_visits_day (tenant_id, business_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    r"CREATE TABLE IF NOT EXISTS dogs (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        tenant_id VARCHAR(64) NOT NULL,
        field_customer_id VARCHAR(64) NOT NULL,
        name VARCHAR(60) NOT NULL,
        breed VARCHAR(60) NOT NULL,
        age_years TINYINT UNSIGNED NULL,
        sex VARCHAR(6) NOT NULL,
        created_at DATETIME(3) NOT NULL,
        updated_at DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_dogs_customer_name (tenant_id, field_customer_id, name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    r"CREATE TABLE IF NOT EXISTS receptions (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        tenant_id VARCHAR(64) NOT NULL,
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
        UNIQUE KEY uk_receptions_daily_number (tenant_id, business_date, daily_number),
        KEY idx_receptions_customer (tenant_id, field_customer_id, received_at),
        KEY idx_receptions_received_at (tenant_id, received_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    r"CREATE TABLE IF NOT EXISTS reception_dogs (
        reception_id BIGINT UNSIGNED NOT NULL,
        dog_id BIGINT UNSIGNED NOT NULL,
        position TINYINT UNSIGNED NOT NULL,
        PRIMARY KEY (reception_id, position),
        KEY idx_reception_dogs_dog (dog_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    // 事前受付。`dogs` は入力されたままの JSON で、受付が成立するまで `dogs`
    // テーブルには写さない（お客さまが Field に登録されるのもそのとき）。
    r"CREATE TABLE IF NOT EXISTS pre_receptions (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        tenant_id VARCHAR(64) NOT NULL,
        code CHAR(6) NOT NULL,
        status VARCHAR(10) NOT NULL,
        owner_name VARCHAR(100) NOT NULL,
        owner_birth_date CHAR(10) NULL,
        owner_name_kana VARCHAR(100) NOT NULL,
        owner_phone VARCHAR(20) NOT NULL,
        owner_email VARCHAR(254) NULL,
        dogs TEXT NOT NULL,
        confirmed_rules VARCHAR(255) NOT NULL,
        dog_count TINYINT UNSIGNED NOT NULL,
        total_amount INT UNSIGNED NOT NULL,
        created_at DATETIME(3) NOT NULL,
        expires_at DATETIME(3) NOT NULL,
        confirmed_at DATETIME(3) NULL,
        reception_id BIGINT UNSIGNED NULL,
        draft_request JSON NULL,
        returning_visit BOOLEAN NOT NULL DEFAULT FALSE,
        PRIMARY KEY (id),
        UNIQUE KEY uk_pre_receptions_code (tenant_id, code),
        KEY idx_pre_receptions_status (tenant_id, status, expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    r"CREATE TABLE IF NOT EXISTS pre_reception_recovery_locks (
        tenant_id VARCHAR(64) NOT NULL,
        pre_reception_id BIGINT UNSIGNED NOT NULL,
        PRIMARY KEY (tenant_id, pre_reception_id)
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

/// Create and upgrade the schema at startup; repeated calls are safe.
pub async fn migrate(pool: &Db) -> Result<()> {
    for statement in SCHEMA_STATEMENTS {
        sqlx::query(statement)
            .execute(pool)
            .await
            .with_context(|| format!("スキーマ作成に失敗しました: {statement}"))?;
    }

    // Missing age must not be recorded as a puppy aged zero.
    let age_nullable: String = sqlx::query_scalar(
        "SELECT IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'dogs' AND COLUMN_NAME = 'age_years'",
    ).fetch_one(pool).await?;
    if age_nullable == "NO" {
        sqlx::query("ALTER TABLE dogs MODIFY COLUMN age_years TINYINT UNSIGNED NULL")
            .execute(pool)
            .await?;
    }

    // Existing installations need the column too; concurrent startups may race.
    if let Err(error) = sqlx::query("ALTER TABLE pre_receptions ADD COLUMN owner_address JSON NULL")
        .execute(pool)
        .await
    {
        if !matches!(&error, sqlx::Error::Database(db) if db.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>().is_some_and(|error| error.number() == 1060))
        {
            return Err(error.into());
        }
    }
    for statement in [
        "ALTER TABLE pre_receptions ADD COLUMN owner_birth_date CHAR(10) NULL",
        "ALTER TABLE pre_receptions ADD COLUMN draft_request JSON NULL",
        "ALTER TABLE pre_receptions ADD COLUMN returning_visit BOOLEAN NOT NULL DEFAULT FALSE",
        // お客さまがスマートフォンで同意した、店の確認事項。
        "ALTER TABLE pre_receptions ADD COLUMN field_consents JSON NULL",
        "ALTER TABLE receptions ADD COLUMN meal_voucher_order_id VARCHAR(80) NULL",
        "ALTER TABLE receptions ADD COLUMN meal_voucher_used_at DATETIME NULL",
        "ALTER TABLE receptions ADD COLUMN field_usage_request JSON NULL",
        "ALTER TABLE receptions ADD COLUMN field_usage_id VARCHAR(64) NULL",
        // 会員ナンバーだけの受付（`member_number_reception`）の再送を見分ける鍵。
        "ALTER TABLE receptions ADD COLUMN request_key VARCHAR(80) NULL",
    ] {
        if let Err(error) = sqlx::query(statement).execute(pool).await {
            if !matches!(&error, sqlx::Error::Database(db) if db.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>().is_some_and(|error| error.number() == 1060))
            {
                return Err(error.into());
            }
        }
    }
    // 1061: 同じ名前の索引がもうある。起動が重なっても安全にする。
    if let Err(error) = sqlx::query(
        "ALTER TABLE receptions ADD UNIQUE KEY uk_receptions_request_key (tenant_id, request_key)",
    )
    .execute(pool)
    .await
    {
        if !matches!(&error, sqlx::Error::Database(db) if db.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>().is_some_and(|error| error.number() == 1061))
        {
            return Err(error.into());
        }
    }
    if let Err(error) =
        sqlx::query("ALTER TABLE pre_receptions ADD COLUMN confirmation_snapshot JSON NULL")
            .execute(pool)
            .await
    {
        if !matches!(&error, sqlx::Error::Database(db) if db.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>().is_some_and(|error| error.number() == 1060))
        {
            return Err(error.into());
        }
    }
    Ok(())
}

/// 電話番号の比較キー。数字以外を落として比較する。
///
/// Field の `GET /v1/storekit/customers?phone=` も区切り文字を無視して部分一致
/// させるが、候補を返すだけで名寄せはしない。同じお客さまかどうかの判断は
/// 呼び出し側の仕事なので、その判断にこのキーを使う。
pub fn phone_key(phone: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    phone.nfkc().filter(char::is_ascii_digit).collect()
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
