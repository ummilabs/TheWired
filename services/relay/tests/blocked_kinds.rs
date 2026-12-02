//! `RELAY_BLOCKED_KINDS`: a published event whose kind the operator lists is
//! answered `OK false blocked:` and is neither stored nor broadcast. The
//! refusal is decided from the kind alone, before the signature check and
//! before any database work, and it is counted. Every other kind, every REQ
//! and a relay with an empty list behave as before.
//!
//! The first two tests run anywhere (their store can never be reached, which
//! is the point). The rest need the test Postgres (`pnpm dev:infra`) and skip
//! with a warning otherwise.

mod common;

use common::{make_app_state_with, setup_test_pool, sign_event, test_db_url, TestIdentity};
use futures::{SinkExt, StreamExt};
use std::collections::HashSet;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use thewired_relay::config::Config;
use thewired_relay::db::Db;
use thewired_relay::nostr::event::Event;
use thewired_relay::protocol::handler::{handle_message_tallied, GateTally, GATE_LOG_LINES_PER_CONNECTION};
use thewired_relay::protocol::subscription::SubscriptionManager;
use thewired_relay::server::{self, AppState};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::broadcast::{self, error::TryRecvError};
use tokio::sync::Mutex;
use tokio::time::{sleep, timeout, Instant};
use tokio_tungstenite::{connect_async, tungstenite::Message};

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

/// A config tweak that lists `kinds` as blocked.
fn block(kinds: &[i32]) -> impl FnOnce(&mut Config) + '_ {
    move |c| c.blocked_kinds = kinds.iter().copied().collect()
}

/// A store nothing can reach: every acquire fails at once, so an answer that
/// is not an `error:` was produced without touching the database.
async fn unreachable_pool() -> sqlx::PgPool {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy(&test_db_url())
        .expect("lazy pool");
    pool.close().await;
    pool
}

/// One client connection as the relay tracks it.
struct Conn {
    subs: Arc<Mutex<SubscriptionManager>>,
    authed: Option<String>,
    memberships: HashSet<String>,
    gates: GateTally,
}

impl Conn {
    fn new() -> Self {
        Conn {
            subs: Arc::new(Mutex::new(SubscriptionManager::new())),
            authed: None,
            memberships: HashSet::new(),
            gates: GateTally::default(),
        }
    }

    async fn send(&mut self, state: &Arc<AppState>, tx: &broadcast::Sender<Event>, msg: &str) -> Vec<serde_json::Value> {
        handle_message_tallied(msg, state, &self.subs, &mut self.authed, &mut self.memberships, "c", tx, &mut self.gates)
            .await
            .into_iter()
            .map(|r| serde_json::from_str(&r).expect("json frame"))
            .collect()
    }

    /// Publish `ev` and return its single answer.
    async fn publish(&mut self, state: &Arc<AppState>, tx: &broadcast::Sender<Event>, ev: &Event) -> serde_json::Value {
        let mut frames = self.send(state, tx, &event_frame(ev)).await;
        assert_eq!(frames.len(), 1, "one answer per EVENT: {frames:?}");
        frames.remove(0)
    }
}

fn event_frame(ev: &Event) -> String {
    format!(r#"["EVENT",{}]"#, serde_json::to_string(ev).unwrap())
}

fn assert_refused(ok: &serde_json::Value, ev: &Event) {
    assert_eq!(ok[0], "OK", "{ok}");
    assert_eq!(ok[1], ev.id, "{ok}");
    assert_eq!(ok[2], false, "{ok}");
    let reason = ok[3].as_str().unwrap();
    assert!(reason.starts_with("blocked:"), "{ok}");
    assert_eq!(reason, format!("blocked: kind {} is not accepted by this relay", ev.kind), "{ok}");
}

fn assert_accepted(ok: &serde_json::Value, ev: &Event) {
    assert_eq!(ok[0], "OK", "{ok}");
    assert_eq!(ok[1], ev.id, "{ok}");
    assert_eq!(ok[2], true, "kind {} rejected: {ok}", ev.kind);
}

fn refused_total(state: &AppState) -> u64 {
    state.metrics.blocked_kind_refused.load(Ordering::Relaxed)
}

async fn stored_count(pool: &sqlx::PgPool, id: &str) -> i64 {
    sqlx::query_scalar::<_, i64>("SELECT count(*) FROM relay.events WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .expect("count")
}

macro_rules! pool_or_skip {
    () => {
        match setup_test_pool().await {
            Ok(p) => p,
            Err(e) => {
                eprintln!("skip: {e}");
                return;
            }
        }
    };
}

// ── where the check sits ────────────────────────────────────────────────

#[tokio::test]
async fn refusal_needs_neither_a_valid_signature_nor_the_database() {
    let (state, tx) = make_app_state_with(unreachable_pool().await, block(&[20000]));
    let mut live = tx.subscribe();
    let alice = TestIdentity::from_seed(1);
    let mut conn = Conn::new();

    // Refused whether or not the signature would have verified.
    let mut forged = sign_event(&alice, 20000, vec![], "x", now());
    forged.sig = "0".repeat(128);
    assert_refused(&conn.publish(&state, &tx, &forged).await, &forged);
    let signed = sign_event(&alice, 20000, vec![], "y", now());
    assert_refused(&conn.publish(&state, &tx, &signed).await, &signed);
    assert_eq!(live.try_recv().unwrap_err(), TryRecvError::Empty, "a refused event is not broadcast");

    // Controls. The same forgery of a kind that is not listed gets as far as
    // the signature check…
    let mut forged_other = sign_event(&alice, 20900, vec![], "x", now());
    forged_other.sig = "0".repeat(128);
    let ok = conn.publish(&state, &tx, &forged_other).await;
    assert_eq!(ok[2], false, "{ok}");
    assert_eq!(ok[3], "invalid: signature verification failed", "{ok}");
    // …and a signed one gets as far as the store, which is not there.
    let ok = conn.publish(&state, &tx, &sign_event(&alice, 20900, vec![], "x", now())).await;
    assert_eq!(ok[2], false, "{ok}");
    assert!(ok[3].as_str().unwrap().starts_with("error:"), "{ok}");
    assert_eq!(refused_total(&state), 2, "only the listed kind is counted");
}

#[tokio::test]
async fn refusals_are_counted_relay_wide_and_on_the_connection() {
    let (state, tx) = make_app_state_with(unreachable_pool().await, block(&[4, 20000]));
    let alice = TestIdentity::from_seed(1);
    let mut flooder = Conn::new();
    let mut other = Conn::new();

    // More than a connection's log-line budget: counting does not stop there.
    let from_flooder = GATE_LOG_LINES_PER_CONNECTION + 4;
    for i in 0..from_flooder {
        let kind = if i % 2 == 0 { 20000 } else { 4 };
        let ev = sign_event(&alice, kind, vec![], &format!("n{i}"), now());
        assert_refused(&flooder.publish(&state, &tx, &ev).await, &ev);
    }
    let ev = sign_event(&alice, 20000, vec![], "once", now());
    assert_refused(&other.publish(&state, &tx, &ev).await, &ev);

    assert_eq!(flooder.gates.blocked_kind_refused.get(), from_flooder);
    assert_eq!(other.gates.blocked_kind_refused.get(), 1);
    assert_eq!(refused_total(&state), from_flooder + 1);
}

// ── what is refused, what is not ────────────────────────────────────────

#[tokio::test]
async fn blocked_ephemeral_kind_is_refused_and_never_broadcast() {
    let pool = pool_or_skip!();
    let (state, tx) = make_app_state_with(pool.clone(), block(&[20000]));
    let alice = TestIdentity::from_seed(1);
    let mut conn = Conn::new();
    // A live subscriber on the broadcast bus (what connection.rs fans out to).
    let mut live = tx.subscribe();

    // Asking for the kind is still an ordinary subscription.
    let frames = conn.send(&state, &tx, r#"["REQ","live",{"kinds":[20000]}]"#).await;
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0][0], "EOSE", "{frames:?}");

    let ev = sign_event(&alice, 20000, vec![], "not for this relay", now());
    assert_refused(&conn.publish(&state, &tx, &ev).await, &ev);
    assert_eq!(live.try_recv().unwrap_err(), TryRecvError::Empty, "a refused event is not broadcast");
    assert_eq!(stored_count(&pool, &ev.id).await, 0);
    assert_eq!(refused_total(&state), 1);
}

#[tokio::test]
async fn other_ephemeral_kinds_are_still_broadcast() {
    let pool = pool_or_skip!();
    let (state, tx) = make_app_state_with(pool.clone(), block(&[20000]));
    let alice = TestIdentity::from_seed(1);
    let mut conn = Conn::new();
    let mut live = tx.subscribe();

    for kind in [20001, 20900, 29999] {
        let ev = sign_event(&alice, kind, vec![], "signal", now());
        assert_accepted(&conn.publish(&state, &tx, &ev).await, &ev);
        let delivered = live.try_recv().expect("an unlisted ephemeral kind reaches live subscribers");
        assert_eq!(delivered.id, ev.id);
        assert_eq!(stored_count(&pool, &ev.id).await, 0, "ephemeral kinds are not persisted");
    }
    assert_eq!(refused_total(&state), 0);
    assert_eq!(conn.gates.blocked_kind_refused.get(), 0);
}

#[tokio::test]
async fn blocked_regular_kind_is_refused_and_not_stored() {
    let pool = pool_or_skip!();
    let (state, tx) = make_app_state_with(pool.clone(), block(&[4]));
    let alice = TestIdentity::from_seed(1);
    let mut conn = Conn::new();
    let mut live = tx.subscribe();

    let refused = sign_event(&alice, 4, vec![], "ciphertext", now());
    assert_refused(&conn.publish(&state, &tx, &refused).await, &refused);
    assert_eq!(stored_count(&pool, &refused.id).await, 0);
    assert_eq!(live.try_recv().unwrap_err(), TryRecvError::Empty, "a refused event is not broadcast");

    // A kind that is not listed is stored and broadcast as ever.
    let note = sign_event(&alice, 1, vec![], "hello", now());
    assert_accepted(&conn.publish(&state, &tx, &note).await, &note);
    assert_eq!(stored_count(&pool, &note.id).await, 1);
    assert_eq!(live.try_recv().expect("the note is broadcast").id, note.id);

    // A REQ naming the blocked kind is answered, with nothing to return.
    let frames = conn.send(&state, &tx, r#"["REQ","s",{"kinds":[4]}]"#).await;
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0][0], "EOSE", "{frames:?}");
    assert_eq!(refused_total(&state), 1);
}

#[tokio::test]
async fn empty_list_broadcasts_kind_20000_as_before() {
    let pool = pool_or_skip!();
    let (state, tx) = make_app_state_with(pool.clone(), |_| {});
    assert!(state.config.blocked_kinds.is_empty(), "nothing is blocked by default");
    let alice = TestIdentity::from_seed(1);
    let mut conn = Conn::new();
    let mut live = tx.subscribe();

    let ev = sign_event(&alice, 20000, vec![], "signal", now());
    let ok = conn.publish(&state, &tx, &ev).await;
    assert_accepted(&ok, &ev);
    assert_eq!(ok[3], "", "{ok}");
    assert_eq!(live.try_recv().expect("kind 20000 reaches live subscribers").id, ev.id);
    assert_eq!(stored_count(&pool, &ev.id).await, 0, "ephemeral kinds are not persisted");
    assert_eq!(refused_total(&state), 0);
}

// ── over a real socket ──────────────────────────────────────────────────

/// Boot the production server (`server::run`) on a free loopback port with a
/// tweaked config; returns the port once it accepts connections.
async fn boot(pool: sqlx::PgPool, tweak: impl FnOnce(&mut Config)) -> u16 {
    let port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let mut config = Config {
        port,
        database_url: test_db_url(),
        rust_env: "test".to_string(),
        ..Config::default()
    };
    tweak(&mut config);
    tokio::spawn(async move {
        if let Err(e) = server::run(config, Db::Pg(pool)).await {
            eprintln!("relay server exited: {e}");
        }
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
            Ok(_) => return port,
            Err(_) if Instant::now() < deadline => sleep(Duration::from_millis(50)).await,
            Err(e) => panic!("could not connect to the relay on port {port}: {e}"),
        }
    }
}

/// The next text frame whose type is `typ`; panics after five seconds.
async fn next_frame<S>(rx: &mut S, typ: &str) -> serde_json::Value
where
    S: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match timeout(remaining, rx.next()).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                let v: serde_json::Value = serde_json::from_str(&t).expect("json frame");
                if v[0] == typ {
                    return v;
                }
            }
            Ok(Some(Ok(_))) => {}
            other => panic!("no {typ} frame: {other:?}"),
        }
    }
}

/// `GET /metrics` as the relay prints it (body only).
async fn metrics_body(port: u16) -> String {
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
    stream
        .write_all(b"GET /metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .expect("request");
    let mut response = String::new();
    timeout(Duration::from_secs(5), stream.read_to_string(&mut response))
        .await
        .expect("metrics response")
        .expect("read");
    let (head, body) = response.split_once("\r\n\r\n").expect("http response");
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    body.to_string()
}

#[tokio::test]
async fn live_subscriber_gets_no_blocked_kind_and_metrics_count_the_refusal() {
    let pool = pool_or_skip!();
    let port = boot(pool, block(&[20000])).await;
    let url = format!("ws://127.0.0.1:{port}");
    let alice = TestIdentity::from_seed(1);

    let (subscriber, _) = connect_async(&url).await.expect("connect");
    let (mut sub_tx, mut sub_rx) = subscriber.split();
    sub_tx
        .send(Message::Text(r#"["REQ","live",{"kinds":[20000,20900]}]"#.into()))
        .await
        .expect("send");
    next_frame(&mut sub_rx, "EOSE").await;

    let (publisher, _) = connect_async(&url).await.expect("connect");
    let (mut pub_tx, mut pub_rx) = publisher.split();
    let refused = sign_event(&alice, 20000, vec![], "not for this relay", now());
    pub_tx.send(Message::Text(event_frame(&refused).into())).await.expect("send");
    assert_refused(&next_frame(&mut pub_rx, "OK").await, &refused);
    let carried = sign_event(&alice, 20900, vec![], "signal", now());
    pub_tx.send(Message::Text(event_frame(&carried).into())).await.expect("send");
    assert_accepted(&next_frame(&mut pub_rx, "OK").await, &carried);

    // Live events arrive in publish order, so the first one the subscriber
    // sees being the second one published means the first was never sent.
    let first = next_frame(&mut sub_rx, "EVENT").await;
    assert_eq!(first[1], "live", "{first}");
    assert_eq!(first[2]["id"], carried.id, "the blocked kind reached a live subscriber: {first}");

    let body = metrics_body(port).await;
    assert!(
        body.lines().any(|l| l == "relay_blocked_kind_refused_total 1"),
        "refusal not counted in /metrics:\n{body}"
    );
    for line in body.lines() {
        let mut parts = line.split(' ');
        let (name, value) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        assert!(name.starts_with("relay_") && value.parse::<u64>().is_ok() && parts.next().is_none(), "not `name value`: {line:?}");
    }
}
