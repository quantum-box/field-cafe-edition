//! デスクトップアプリのネイティブシェル。
//!
//! 配布したアプリを単体で起動できるよう、業務 API を別プロセスではなく
//! このアプリの中で動かす。開発中などすでに API が起動している場合は、
//! 二重に起動せずそちらを使う。

use std::{env, io::ErrorKind, net::SocketAddr};

use anyhow::{Context, Result};
use field_cafe_edition::{app, db, AppState};
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

const DEFAULT_ADDRESS: &str = "127.0.0.1:8080";

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("field_cafe_edition=info,tower_http=warn")),
        )
        .try_init();

    tauri::Builder::default()
        .setup(|_app| {
            tauri::async_runtime::spawn(async {
                if let Err(error) = serve_api().await {
                    // 画面側は /healthz が応答しないことで「ただいま受付できません」を表示する。
                    tracing::error!("{error:#}");
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Field Cafe Edition");
}

async fn serve_api() -> Result<()> {
    let address = env::var("FIELD_CAFE_API_ADDR").unwrap_or_else(|_| DEFAULT_ADDRESS.to_owned());
    let address: SocketAddr = address
        .parse()
        .with_context(|| format!("FIELD_CAFE_API_ADDR の書式が正しくありません: {address}"))?;

    let listener = match TcpListener::bind(address).await {
        Ok(listener) => listener,
        Err(error) if error.kind() == ErrorKind::AddrInUse => {
            tracing::info!(%address, "API is already running, reusing it");
            return Ok(());
        }
        Err(error) => {
            return Err(error).with_context(|| format!("{address} で待ち受けできませんでした"))
        }
    };

    let pool = db::connect(&database_url()?).await?;
    db::migrate(&pool).await?;

    tracing::info!(%address, "bundled Field Cafe API listening");
    axum::serve(listener, app(AppState::new(pool)))
        .await
        .context("同梱 API が停止しました")
}

/// Tachyon が払い出す TiDB の接続情報は `DATABASE_URL` で渡されることがある。
fn database_url() -> Result<String> {
    env::var("FIELD_CAFE_DATABASE_URL")
        .or_else(|_| env::var("DATABASE_URL"))
        .context("FIELD_CAFE_DATABASE_URL（または DATABASE_URL）を設定してください")
}
