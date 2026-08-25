use std::{env, net::SocketAddr};

use anyhow::{Context, Result};
use field_cafe_edition::{app, db, AppState};
use tokio::net::TcpListener;
use tracing::info;
use tracing_subscriber::EnvFilter;

const DEFAULT_ADDRESS: &str = "127.0.0.1:8080";

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("field_cafe_edition=info,tower_http=info")),
        )
        .init();

    let address = env::var("FIELD_CAFE_API_ADDR").unwrap_or_else(|_| DEFAULT_ADDRESS.to_owned());
    let address: SocketAddr = address
        .parse()
        .with_context(|| format!("invalid FIELD_CAFE_API_ADDR: {address}"))?;

    let pool = db::connect(&database_url()?).await?;
    db::migrate(&pool).await?;
    info!("database schema is ready");

    let listener = TcpListener::bind(address)
        .await
        .with_context(|| format!("failed to bind API server to {address}"))?;

    info!(%address, "Field Cafe API listening");
    axum::serve(listener, app(AppState::new(pool)))
        .with_graceful_shutdown(shutdown_signal())
        .await
        .context("API server stopped unexpectedly")?;

    Ok(())
}

/// Tachyon が払い出す TiDB の接続情報は `DATABASE_URL` で渡されることがあるため、
/// アプリ固有の変数を優先しつつ、どちらでも起動できるようにする。
fn database_url() -> Result<String> {
    env::var("FIELD_CAFE_DATABASE_URL")
        .or_else(|_| env::var("DATABASE_URL"))
        .context("FIELD_CAFE_DATABASE_URL（または DATABASE_URL）を設定してください")
}

async fn shutdown_signal() {
    if tokio::signal::ctrl_c().await.is_err() {
        tracing::warn!("failed to install Ctrl+C handler");
    }
}
