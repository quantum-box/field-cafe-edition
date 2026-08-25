//! デスクトップアプリのネイティブシェル。
//!
//! 配布したアプリを単体で起動できるよう、業務 API を別プロセスではなく
//! このアプリの中で動かす。開発中などすでに API が起動している場合は、
//! 二重に起動せずそちらを使う。

use std::{io::ErrorKind, net::SocketAddr};

use anyhow::{anyhow, Context, Result};
use field_cafe_edition::{
    config::RuntimeConfig, db, field::FieldClient, router_with_origins, AppState,
};
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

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
    let config = RuntimeConfig::from_env().map_err(|error| anyhow!(error))?;
    let allowed_origins = config.allowed_origins().map_err(|error| anyhow!(error))?;
    let address: SocketAddr = config.bind_addr;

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

    let field = FieldClient::new(config.field_api_base_url.clone())
        .context("failed to build the TACHYON Field HTTP client")?;
    let pool = db::connect(config.database_url.as_deref().context(
        "FIELD_CAFE_DATABASE_URL（または DATABASE_URL）を設定してください",
    )?)
    .await?;
    db::migrate(&pool).await?;

    tracing::info!(%address, "bundled Field Cafe API listening");
    axum::serve(
        listener,
        router_with_origins(AppState::new(config, field, pool), allowed_origins),
    )
    .await
    .context("同梱 API が停止しました")
}
