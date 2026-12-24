//! The pool's per-statement cap (`PoolSettings::statement_timeout_ms`,
//! `RELAY_DB_STATEMENT_TIMEOUT_MS`): a runaway query is cancelled by Postgres
//! instead of holding one of the pooled connections for good, and the
//! connection stays usable afterwards. Needs the relay test DB; skips otherwise.
mod common;

use std::time::Duration;
use thewired_relay::db::{pool::{create_pool_with, PoolSettings}, Db};
use thewired_relay::nostr::{filter::Filter, wrap_gate::ReadCtx};

#[tokio::test]
async fn slow_statement_is_cancelled_and_the_connection_survives() {
    let settings = PoolSettings { max_connections: 2, min_connections: 0, statement_timeout_ms: 200, ..PoolSettings::default() };
    let pool = match create_pool_with(&common::test_db_url(), &settings).await {
        Ok(p) => p,
        Err(e) => {
            let reason = common::skip_reason(format!("DB unreachable: {e}"));
            eprintln!("⚠ skipping statement-timeout test: {reason}");
            return;
        }
    };

    let err = sqlx::query("SELECT pg_sleep(2)").execute(&pool).await.unwrap_err();
    assert!(err.to_string().contains("statement timeout"), "unexpected error: {err}");

    // The cancelled statement did not poison the connection.
    let (one,): (i32,) = sqlx::query_as("SELECT 1").fetch_one(&pool).await.unwrap();
    assert_eq!(one, 1);

    // The cap is the session default, so a RESET
    // lands back on it rather than on "unlimited".
    let mut conn = pool.acquire().await.unwrap();
    sqlx::query("SET statement_timeout = 0").execute(&mut *conn).await.unwrap();
    sqlx::query("RESET statement_timeout").execute(&mut *conn).await.unwrap();
    let (timeout,): (String,) = sqlx::query_as("SHOW statement_timeout").fetch_one(&mut *conn).await.unwrap();
    assert_eq!(timeout, "200ms");
}

#[tokio::test]
async fn zero_disables_the_cap() {
    let settings = PoolSettings { max_connections: 1, min_connections: 0, statement_timeout_ms: 0, ..PoolSettings::default() };
    let pool = match create_pool_with(&common::test_db_url(), &settings).await {
        Ok(p) => p,
        Err(e) => {
            let reason = common::skip_reason(format!("DB unreachable: {e}"));
            eprintln!("⚠ skipping statement-timeout test: {reason}");
            return;
        }
    };
    let (timeout,): (String,) = sqlx::query_as("SHOW statement_timeout").fetch_one(&pool).await.unwrap();
    assert_eq!(timeout, "0");
}

/// Reads by a connection that has not authenticated get the shorter cap, and
/// only those: the timeout ends with the read. A lock stands in for a slow
/// query, since waiting for one counts against the timeout.
#[tokio::test]
async fn anonymous_reads_are_cancelled_sooner_than_authenticated_ones() {
    let locker = match common::setup_test_pool().await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("⚠ skipping statement-timeout test (DB unreachable): {e}");
            return;
        }
    };
    let settings = PoolSettings {
        max_connections: 1,
        min_connections: 0,
        statement_timeout_ms: 10_000,
        anon_statement_timeout_ms: 200,
    };
    let db = Db::Pg(create_pool_with(&common::test_db_url(), &settings).await.unwrap());
    let reader = common::TestIdentity::from_seed(9);
    let note = common::sign_event(&reader, 1, vec![], "slow to read", 100);
    db.store_event(&note).await.unwrap();
    let anonymous = ReadCtx::plain(None);
    let authed = ReadCtx::plain(Some(&reader.pubkey));
    let plain: Filter = serde_json::from_value(serde_json::json!({ "kinds": [1] })).unwrap();
    let search: Filter = serde_json::from_value(serde_json::json!({ "kinds": [1], "search": "slow" })).unwrap();

    let mut lock = locker.begin().await.unwrap();
    sqlx::query("LOCK TABLE relay.events IN ACCESS EXCLUSIVE MODE").execute(&mut *lock).await.unwrap();
    for filter in [&plain, &search] {
        let err = db.query_events_ctx(filter, &anonymous).await.unwrap_err();
        assert!(err.to_string().contains("statement timeout"), "unexpected error: {err}");
    }
    // The pool's only connection is usable again, with its own cap back.
    let release = async {
        tokio::time::sleep(Duration::from_millis(600)).await;
        lock.rollback().await.unwrap();
    };
    let (rows, ()) = tokio::join!(db.query_events_ctx(&plain, &authed), release);
    assert_eq!(rows.expect("three times the anonymous cap is fine for an authenticated reader").len(), 1);
    assert_eq!(db.query_events_ctx(&plain, &anonymous).await.unwrap().len(), 1);
    assert_eq!(db.query_events_ctx(&search, &anonymous).await.unwrap().len(), 1);
}

/// The anonymous cap never exceeds the main one, and 0 leaves the main one.
#[tokio::test]
async fn the_anonymous_cap_is_bounded_by_the_main_one() {
    for (main, anon, want) in [(300, 5_000, "300ms"), (300, 0, "300ms"), (0, 400, "400ms"), (0, 0, "0")] {
        let settings = PoolSettings {
            max_connections: 1,
            min_connections: 0,
            statement_timeout_ms: main,
            anon_statement_timeout_ms: anon,
        };
        let pool = match create_pool_with(&common::test_db_url(), &settings).await {
            Ok(p) => p,
            Err(e) => {
                eprintln!("⚠ skipping statement-timeout test (DB unreachable): {e}");
                return;
            }
        };
        let mut read = thewired_relay::db::pool::begin_anonymous_read(&pool).await.unwrap();
        let (timeout,): (String,) = sqlx::query_as("SHOW statement_timeout").fetch_one(&mut *read).await.unwrap();
        assert_eq!(timeout, want, "main {main}, anonymous {anon}");
    }
}
