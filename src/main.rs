use anyhow::{anyhow, Context, Result};
use field_cafe_edition::{
    auth, config::RuntimeConfig, db, field::FieldClient, router_with_origins, AppState,
};
use tokio::net::TcpListener;
use tracing::info;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("field_cafe_edition=info,tower_http=info")),
        )
        .init();

    let config = RuntimeConfig::from_env().map_err(|error| anyhow!(error))?;
    // An unusable origin list shows up in the UI as a bare connection failure,
    // with the reason only in the browser console, so it stops startup here.
    let allowed_origins = config.allowed_origins().map_err(|error| anyhow!(error))?;
    let field = FieldClient::new(config.field_api_base_url.clone())
        .context("failed to build the TACHYON Field HTTP client")?;

    // 愛犬と来場受付だけをこのアプリが持つ。お客さま本体は Field 側にある。
    let pool = db::connect(
        config
            .database_url
            .as_deref()
            .context("FIELD_CAFE_DATABASE_URL（または DATABASE_URL）を設定してください")?,
    )
    .await?;
    db::migrate(&pool).await?;
    info!("reception schema is ready");

    let address = config.bind_addr;
    let field_api_base_url = config.field_api_base_url.clone();
    let auth = auth::TachyonAuth::new(config.auth_api_base_url.clone())
        .context("認証クライアントを初期化できませんでした")?;
    let state = AppState::new(config, field, auth, pool);

    let listener = TcpListener::bind(address)
        .await
        .with_context(|| format!("failed to bind API server to {address}"))?;

    info!(%address, field_api = %field_api_base_url, "Field Cafe API listening");
    axum::serve(listener, router_with_origins(state, allowed_origins))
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
