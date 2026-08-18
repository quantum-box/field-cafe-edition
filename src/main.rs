use std::{env, net::SocketAddr};

use anyhow::{Context, Result};
use field_cafe_edition::app;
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
    let listener = TcpListener::bind(address)
        .await
        .with_context(|| format!("failed to bind API server to {address}"))?;

    info!(%address, "Field Cafe API listening");
    axum::serve(listener, app())
        .with_graceful_shutdown(shutdown_signal())
        .await
        .context("API server stopped unexpectedly")?;

    Ok(())
}

async fn shutdown_signal() {
    if tokio::signal::ctrl_c().await.is_err() {
        tracing::warn!("failed to install Ctrl+C handler");
    }
}
