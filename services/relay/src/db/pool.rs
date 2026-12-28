use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::PgPool;
use std::str::FromStr;
use std::time::Duration;

pub use super::migrations::run_migrations;

/// Connection-pool knobs (`Config::pool_settings`, `RELAY_DB_*`).
#[derive(Debug, Clone)]
pub struct PoolSettings {
    pub max_connections: u32,
    pub min_connections: u32,
    /// Per-statement cap, applied as the session default of every pooled
    /// connection. A runaway REQ, NIP-50 search or generic-tag scan is
    /// cancelled instead of holding a connection for good; the client gets
    /// `CLOSED … error: query failed` (handler) and re-REQs. 0 disables it.
    pub statement_timeout_ms: u64,
    /// The same cap for reads by connections that have not authenticated
    /// ([`begin_anonymous_read`]): anyone can open those, and every one that
    /// runs to the cap occupies a pooled connection. Never longer than
    /// `statement_timeout_ms`; 0 leaves only that one.
    pub anon_statement_timeout_ms: u64,
}

impl Default for PoolSettings {
    fn default() -> Self {
        Self { max_connections: 20, min_connections: 2, statement_timeout_ms: 10_000, anon_statement_timeout_ms: 2_000 }
    }
}

pub async fn create_pool(database_url: &str) -> anyhow::Result<PgPool> {
    create_pool_with(database_url, &PoolSettings::default()).await
}

pub async fn create_pool_with(database_url: &str, settings: &PoolSettings) -> anyhow::Result<PgPool> {
    let mut options = PgConnectOptions::from_str(database_url)?;
    if settings.statement_timeout_ms > 0 {
        // A startup parameter rather than a `SET`: it becomes the session
        // default, so `RESET statement_timeout` lands back on it instead of
        // on the server's unlimited default.
        options = options.options([("statement_timeout", settings.statement_timeout_ms.to_string())]);
    }
    let anon_timeout = match (settings.anon_statement_timeout_ms, settings.statement_timeout_ms) {
        (0, cap) => cap,
        (anon, 0) => anon,
        (anon, cap) => anon.min(cap),
    };
    options = options.options([(ANON_TIMEOUT_SETTING, anon_timeout.to_string())]);
    let max = settings.max_connections.max(1);
    let min = settings.min_connections.min(max);
    let pool = PgPoolOptions::new()
        .max_connections(max)
        .min_connections(min)
        .acquire_timeout(Duration::from_secs(5))
        .connect_with(options)
        .await?;

    tracing::info!(
        min_connections = min,
        max_connections = max,
        statement_timeout_ms = settings.statement_timeout_ms,
        anon_statement_timeout_ms = anon_timeout,
        "Connected to database"
    );
    Ok(pool)
}

/// Session setting that carries the anonymous cap (ms) with each connection of
/// the pool. Unset on a pool built another way, which then has no such cap.
const ANON_TIMEOUT_SETTING: &str = "thewired.anon_statement_timeout";

/// Begin a read for a connection that has not authenticated, under the shorter
/// statement timeout. It ends with the transaction. Setting it travels with the
/// BEGIN, so it costs no round trip of its own.
pub async fn begin_anonymous_read(pool: &PgPool) -> sqlx::Result<sqlx::Transaction<'static, sqlx::Postgres>> {
    pool.begin_with(format!(
        "BEGIN READ ONLY; SELECT set_config('statement_timeout', current_setting('{ANON_TIMEOUT_SETTING}', true), true)"
    ))
    .await
}
