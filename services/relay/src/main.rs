use thewired_relay::{config, db, server};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();

    let log_format = std::env::var("LOG_FORMAT").unwrap_or_default();
    if log_format == "json" {
        tracing_subscriber::fmt()
            .json()
            .with_env_filter(EnvFilter::from_default_env())
            .init();
    } else {
        tracing_subscriber::fmt()
            .with_env_filter(EnvFilter::from_default_env())
            .init();
    }

    let config = config::Config::from_env();
    tracing::info!("Starting {} on port {}", config.relay_name, config.port);

    // Listen for the stop signal from here on: as a container's first process
    // the relay gets no default handling of SIGTERM.
    let mut stop = Box::pin(server::shutdown_signal());
    let startup = async {
        let pool = db::pool::create_pool_with(&config.database_url, &config.pool_settings()).await?;
        db::migrations::apply_schema(&pool).await?;
        anyhow::Ok(pool)
    };
    let pool = tokio::select! {
        pool = startup => pool?,
        _ = &mut stop => return Ok(()),
    };
    // Not part of the startup above: an index build on a large table takes
    // minutes, and the relay serves without it.
    db::migrations::spawn_index_builds(pool.clone());

    server::run_until(config, db::Db::Pg(pool), stop).await
}
