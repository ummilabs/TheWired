//! The relay's Postgres schema migrations: `relay.schema_migrations` records
//! which files ran, so each runs once.
//!
//! Two phases, so that a large `relay.events` does not keep the relay down
//! while an index builds:
//!   1. [`apply_schema`]: every pending [`Step::Transaction`] file, each in one
//!      transaction together with its ledger row. Runs before the relay serves.
//!   2. [`build_indexes`]: every pending [`Step::Concurrent`] file, statement
//!      by statement, outside a transaction. Runs beside a serving relay
//!      ([`spawn_index_builds`]); nothing in phase 1 or in the queries may
//!      depend on it for correctness.
//!
//! A database from before the ledger re-ran 001-010 at every start. It is
//! adopted: a file whose effect is already there ([`Migration::present`]) is
//! recorded without running it, so its backfills and deletes stay in the past.

use sqlx::postgres::PgConnection;
use sqlx::{Connection, Executor, PgPool};
use std::collections::HashSet;
use std::time::Duration;

enum Step {
    /// The whole file in one transaction.
    Transaction,
    /// One statement at a time, outside a transaction. Names the indexes the
    /// file builds: an interrupted build leaves an invalid one behind, which
    /// `IF NOT EXISTS` would then take for the finished index.
    Concurrent { builds: &'static [&'static str] },
}

struct Migration {
    version: i32,
    name: &'static str,
    sql: &'static str,
    step: Step,
    /// SQL condition that is true once this file has run, for the files that
    /// predate the ledger. Each file always ran as one implicit transaction,
    /// so any one of its effects stands for all of them.
    present: Option<&'static str>,
}

macro_rules! column_exists {
    ($table:literal, $column:literal) => {
        concat!(
            "EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'relay' AND table_name = '",
            $table,
            "' AND column_name = '",
            $column,
            "')"
        )
    };
}

macro_rules! migration {
    ($version:literal, $name:literal, $step:expr, $present:expr) => {
        Migration {
            version: $version,
            name: $name,
            sql: include_str!(concat!("../../migrations/", $name, ".sql")),
            step: $step,
            present: $present,
        }
    };
}

/// Every migration, in order. Append only: a file that has shipped is never
/// edited, because databases that ran it will not run it again.
const MIGRATIONS: &[Migration] = &[
    migration!(1, "001_initial", Step::Transaction, Some("to_regclass('relay.invite_codes') IS NOT NULL")),
    migration!(2, "002_visibility_column", Step::Transaction, Some(column_exists!("events", "visibility"))),
    migration!(3, "003_tag_columns", Step::Transaction, Some(column_exists!("events", "e_tags"))),
    migration!(4, "004_h_tags_column", Step::Transaction, Some(column_exists!("events", "h_tags"))),
    migration!(5, "005_expiration_selfwrap", Step::Transaction, Some(column_exists!("events", "self_published"))),
    migration!(6, "006_moderation", Step::Transaction, Some("to_regclass('relay.tombstones') IS NOT NULL")),
    migration!(7, "007_deletions", Step::Transaction, Some("to_regclass('relay.deleted_addresses') IS NOT NULL")),
    migration!(8, "008_shadow_mode", Step::Transaction, Some(column_exists!("suspended_pubkeys", "mode"))),
    migration!(9, "009_community_authors", Step::Transaction, Some("to_regclass('relay.community_authors') IS NOT NULL")),
    migration!(
        10,
        "010_deleted_events_author_key",
        Step::Transaction,
        Some(
            "EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('relay.deleted_events') \
             AND contype = 'p' AND array_length(conkey, 1) = 2)"
        )
    ),
    migration!(11, "011_h_tags_not_null", Step::Transaction, None),
    migration!(12, "012_vanished", Step::Transaction, None),
    migration!(
        13,
        "013_event_indexes",
        Step::Concurrent { builds: &["idx_events_pubkey_created", "idx_events_d_tag"] },
        None
    ),
    migration!(14, "014_group_history", Step::Transaction, None),
    migration!(17, "017_slow_mode", Step::Transaction, None),
];

/// Advisory-lock keys, one per phase: a build left running by a relay that
/// has since exited must not keep the next one from starting.
const SCHEMA_LOCK: i64 = 0x7769_7265_6400_0001;
const INDEX_LOCK: i64 = 0x7769_7265_6400_0002;

/// SQLSTATE of a lock wait cut short by `lock_timeout`.
const LOCK_NOT_AVAILABLE: &str = "55P03";

const LEDGER_SQL: &str = "CREATE SCHEMA IF NOT EXISTS relay; \
    CREATE TABLE IF NOT EXISTS relay.schema_migrations ( \
        version    INTEGER PRIMARY KEY, \
        name       TEXT NOT NULL, \
        adopted    BOOLEAN NOT NULL DEFAULT FALSE, \
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW() \
    );";

/// Both phases, one after the other.
pub async fn run_migrations(pool: &PgPool) -> anyhow::Result<()> {
    apply_schema(pool).await?;
    build_indexes(pool).await
}

/// Phase 1: everything the relay needs before it can serve.
pub async fn apply_schema(pool: &PgPool) -> anyhow::Result<()> {
    let mut conn = migration_connection(pool, SCHEMA_LOCK).await?;
    // Under the lock: two concurrent CREATE … IF NOT EXISTS can still collide.
    conn.execute(LEDGER_SQL).await?;
    let done = applied_versions(&mut conn).await?;
    for m in MIGRATIONS.iter().filter(|m| matches!(m.step, Step::Transaction) && !done.contains(&m.version)) {
        let adopted = loop {
            match apply_file(&mut conn, m).await {
                Err(e) if e.as_database_error().and_then(|d| d.code()).as_deref() == Some(LOCK_NOT_AVAILABLE) => {
                    tracing::warn!(migration = m.name, "The table is in use; trying again");
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                applied => break applied.map_err(|e| anyhow::anyhow!("migration {}: {e}", m.name))?,
            }
        };
        tracing::info!(migration = m.name, adopted, "Database migration recorded");
    }
    conn.close().await?;
    Ok(())
}

/// One file and its ledger row, or neither. True when it was adopted.
///
/// Waiting for a table lock is bounded: whoever asks for the table next queues
/// behind the one waiting, so a single long read would stop everyone.
async fn apply_file(conn: &mut PgConnection, m: &Migration) -> sqlx::Result<bool> {
    let mut tx = conn.begin().await?;
    tx.execute("SET LOCAL lock_timeout = '3s'").await?;
    let adopted = match m.present {
        Some(condition) => sqlx::query_scalar(&format!("SELECT {condition}")).fetch_one(&mut *tx).await?,
        None => false,
    };
    if !adopted {
        tx.execute(m.sql).await?;
    }
    record(&mut tx, m, adopted).await?;
    tx.commit().await?;
    Ok(adopted)
}

/// Phase 2: the index builds. Safe beside a serving relay.
pub async fn build_indexes(pool: &PgPool) -> anyhow::Result<()> {
    let mut conn = migration_connection(pool, INDEX_LOCK).await?;
    // A parallel build takes its memory from /dev/shm, which is 64 MB in a
    // container by default and fails the build when it runs out.
    sqlx::query("SET max_parallel_maintenance_workers = 0").execute(&mut conn).await?;
    let done = applied_versions(&mut conn).await?;
    for m in MIGRATIONS.iter().filter(|m| !done.contains(&m.version)) {
        let Step::Concurrent { builds } = m.step else { continue };
        let started = std::time::Instant::now();
        for name in builds {
            drop_invalid_index(&mut conn, name).await?;
        }
        for statement in statements(m.sql) {
            conn.execute(statement.as_str())
                .await
                .map_err(|e| anyhow::anyhow!("migration {}: {e}", m.name))?;
        }
        record(&mut conn, m, false).await?;
        tracing::info!(migration = m.name, elapsed_ms = started.elapsed().as_millis() as u64, "Database indexes built");
    }
    conn.close().await?;
    Ok(())
}

/// Run phase 2 in the background. A failure leaves the relay serving without
/// the new indexes; the next start tries again.
pub fn spawn_index_builds(pool: PgPool) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        if let Err(e) = build_indexes(&pool).await {
            tracing::error!(error = %e, "Index build failed; queries are slower until it succeeds at a later start");
        }
    })
}

/// A connection of its own, holding `lock`, with no statement timeout: a
/// backfill or an index build legitimately outlives the per-REQ cap. Taken out
/// of the pool so that dropping it, however that happens, ends the session and
/// releases the lock.
///
/// The lock is polled. Waiting inside `pg_advisory_lock` would hold a snapshot,
/// which CREATE INDEX CONCURRENTLY in the lock's holder waits for in turn.
async fn migration_connection(pool: &PgPool, lock: i64) -> anyhow::Result<PgConnection> {
    let mut conn = pool.acquire().await?.detach();
    sqlx::query("SET statement_timeout = 0").execute(&mut conn).await?;
    let mut waited = false;
    while !sqlx::query_scalar::<_, bool>("SELECT pg_try_advisory_lock($1)").bind(lock).fetch_one(&mut conn).await? {
        if !waited {
            tracing::info!("Another relay is migrating this database; waiting for it");
            waited = true;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    Ok(conn)
}

async fn applied_versions(conn: &mut PgConnection) -> sqlx::Result<HashSet<i32>> {
    let versions: Vec<i32> =
        sqlx::query_scalar("SELECT version FROM relay.schema_migrations").fetch_all(conn).await?;
    Ok(versions.into_iter().collect())
}

async fn record(conn: &mut PgConnection, m: &Migration, adopted: bool) -> sqlx::Result<()> {
    sqlx::query("INSERT INTO relay.schema_migrations (version, name, adopted) VALUES ($1, $2, $3)")
        .bind(m.version)
        .bind(m.name)
        .bind(adopted)
        .execute(conn)
        .await?;
    Ok(())
}

async fn drop_invalid_index(conn: &mut PgConnection, name: &str) -> sqlx::Result<()> {
    let invalid: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('relay.' || $1) AND NOT indisvalid)",
    )
    .bind(name)
    .fetch_one(&mut *conn)
    .await?;
    if invalid {
        tracing::warn!(index = name, "Dropping an index an interrupted build left behind");
        conn.execute(format!("DROP INDEX CONCURRENTLY IF EXISTS relay.{name}").as_str()).await?;
    }
    Ok(())
}

/// The statements of a [`Step::Concurrent`] file: comment lines dropped, split
/// at each `;`. Enough for index statements; no function bodies in these files.
fn statements(sql: &str) -> Vec<String> {
    let code: Vec<&str> = sql.lines().filter(|l| !l.trim_start().starts_with("--")).collect();
    code.join("\n").split(';').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Numbers may be skipped: branches that are open side by side each take
    /// their own, and the ledger only asks which ones ran.
    #[test]
    fn versions_count_up_and_match_their_file_names() {
        assert_eq!(MIGRATIONS[0].version, 1);
        assert!(MIGRATIONS.windows(2).all(|m| m[0].version < m[1].version));
        for m in MIGRATIONS {
            assert!(m.name.starts_with(&format!("{:03}_", m.version)), "{}", m.name);
        }
    }

    /// An index missing from `builds` would keep an interrupted build's
    /// invalid leftover for good.
    #[test]
    fn concurrent_files_name_every_index_they_build() {
        for m in MIGRATIONS {
            let Step::Concurrent { builds } = m.step else { continue };
            let built: Vec<String> = statements(m.sql)
                .iter()
                .filter_map(|s| s.strip_prefix("CREATE INDEX CONCURRENTLY IF NOT EXISTS "))
                .map(|rest| rest.split_whitespace().next().unwrap_or_default().to_string())
                .collect();
            assert_eq!(built, builds, "{}", m.name);
        }
    }
}
