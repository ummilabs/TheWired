//! Stopping the relay: open sockets get a close frame, the port is free, and
//! it is all over by the deadline whatever the clients do.
//!
//! Needs the test Postgres (`pnpm dev:infra`); skips with a warning otherwise.

mod common;

use common::test_db_url;
use common::ws::{store_backlog, wait_for_port, Client, End, TestRelay};
use std::time::{Duration, Instant};
use tokio::time::timeout;

/// Every test truncates the shared test DB; run them one at a time.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn assert_restarting(end: End) {
    match end {
        End::Close(Some(frame)) => assert_eq!(u16::from(frame.code), 1012, "{frame:?}"),
        other => panic!("expected a close frame, got {other:?}"),
    }
}

#[tokio::test]
async fn a_stop_closes_every_socket_and_frees_the_port() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let mut relay = TestRelay::start(pool, |_| {}).await;
    let mut idle = Client::connect(&relay.url()).await;
    idle.until("AUTH").await;
    let mut subscribed = Client::connect(&relay.url()).await;
    subscribed.req("feed", r#"{"kinds":[1]}"#).await;
    subscribed.answer("feed").await;

    let start = Instant::now();
    relay.stop();
    assert_restarting(idle.end().await);
    assert_restarting(subscribed.end().await);
    timeout(Duration::from_secs(10), &mut relay.task).await.expect("still running").unwrap().unwrap();
    // Under the 8 s deadline: nothing was waited for in vain.
    assert!(start.elapsed() < Duration::from_secs(7), "took {:?}", start.elapsed());
    std::net::TcpListener::bind(("127.0.0.1", relay.port)).expect("the port is still taken");
}

/// A client that reads nothing cannot hold the relay up.
#[tokio::test]
async fn a_stop_ends_at_the_deadline_with_a_blocked_client() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    store_backlog(&pool).await;
    let mut relay = TestRelay::start(pool, |c| {
        c.ws_send_timeout_secs = 0;
        c.shutdown_timeout_secs = 1;
    })
    .await;
    let mut blocked = Client::connect(&relay.url()).await;
    blocked.req("feed", r#"{"kinds":[1]}"#).await;
    // One EVENT means the answer is on its way; from here nobody reads it.
    blocked.until("EVENT").await;
    tokio::time::sleep(Duration::from_millis(500)).await;

    let start = Instant::now();
    relay.stop();
    timeout(Duration::from_secs(5), &mut relay.task).await.expect("still running").unwrap().unwrap();
    let took = start.elapsed();
    assert!(took >= Duration::from_secs(1), "the client was not blocking: {took:?}");
    assert!(took < Duration::from_secs(5), "took {took:?}");
}

/// The binary itself, stopped the way an orchestrator stops it.
#[cfg(unix)]
#[tokio::test]
async fn sigterm_stops_the_relay_process_cleanly() {
    let _serial = SERIAL.lock().await;
    let _pool = pg_or_skip!();
    let port = common::ws::free_port();
    let mut relay = tokio::process::Command::new(env!("CARGO_BIN_EXE_thewired-relay"))
        .env_clear()
        // No `.env` file from the working directory or above it.
        .current_dir(std::env::temp_dir())
        .env("DATABASE_URL", test_db_url())
        .env("RELAY_PORT", port.to_string())
        .kill_on_drop(true)
        .spawn()
        .expect("start the relay binary");
    wait_for_port(port).await;
    let mut client = Client::connect(&format!("ws://127.0.0.1:{port}")).await;
    client.until("AUTH").await;

    let pid = relay.id().unwrap().to_string();
    assert!(std::process::Command::new("kill").args(["-TERM", &pid]).status().unwrap().success());
    assert_restarting(client.end().await);
    let status = timeout(Duration::from_secs(10), relay.wait()).await.expect("still running").unwrap();
    assert!(status.success(), "{status}");
}

#[cfg(feature = "embedded")]
#[tokio::test]
async fn stopping_the_embedded_relay_closes_its_sockets() {
    use thewired_relay::db::{sqlite, Db};
    let db = Db::Sqlite(sqlite::connect_memory().await.unwrap());
    let relay = thewired_relay::server::run_embedded(db, 0, "test".into(), None, None, false).await.unwrap();
    let mut client = Client::connect(&relay.ws_url()).await;
    client.until("AUTH").await;
    let start = Instant::now();
    let (end, ()) = tokio::join!(client.end(), relay.stop());
    assert_restarting(end);
    assert!(start.elapsed() < Duration::from_secs(3), "took {:?}", start.elapsed());
}
