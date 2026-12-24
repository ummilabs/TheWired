//! What one client can cost the relay: how many sockets it may hold, how long
//! it may leave a socket unread, and how much it may publish.
//!
//! Needs the test Postgres (`pnpm dev:infra`); skips with a warning otherwise.

mod common;

use common::ws::{event_ids, note, now, store_backlog, Client, End, TestRelay, BACKLOG};
use common::{sign_event, TestIdentity};
use std::time::{Duration, Instant};
use thewired_relay::protocol::rate_limit::PUBKEY_RATE_LIMITED;
use tokio_tungstenite::tungstenite::Error;

/// Every test truncates the shared test DB; run them one at a time.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Wait until `metric` reads `want`.
async fn wait_for_metric(relay: &TestRelay, metric: &str, want: u64, limit: Duration) {
    let deadline = Instant::now() + limit;
    loop {
        let got = relay.metric(metric).await;
        if got == want {
            return;
        }
        assert!(Instant::now() < deadline, "{metric} is {got}, expected {want}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

// ── A client that stops reading ─────────────────────────────────────────

#[tokio::test]
async fn a_client_that_stops_reading_is_dropped_after_the_send_timeout() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    store_backlog(&pool).await;
    let relay = TestRelay::start(pool, |c| c.ws_send_timeout_secs = 1).await;

    let mut slow = Client::connect(&relay.url()).await;
    slow.req("feed", r#"{"kinds":[1]}"#).await;
    // `slow` stays open and unread for the rest of the test.
    wait_for_metric(&relay, "relay_send_timeouts_total", 1, Duration::from_secs(10)).await;
    wait_for_metric(&relay, "relay_connections_active", 0, Duration::from_secs(5)).await;

    // Others are not affected.
    let mut other = Client::connect(&relay.url()).await;
    other.req("one", r#"{"kinds":[1],"limit":1}"#).await;
    assert_eq!(event_ids(&other.answer("one").await).len(), 1);
}

/// The timeout is per frame, not per answer: a client that reads slowly, but
/// reads, gets all of it.
#[tokio::test]
async fn a_client_that_reads_slowly_gets_the_whole_answer() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    store_backlog(&pool).await;
    let relay = TestRelay::start(pool, |c| c.ws_send_timeout_secs = 1).await;

    let mut slow = Client::connect(&relay.url()).await;
    slow.req("feed", r#"{"kinds":[1]}"#).await;
    let start = Instant::now();
    let mut events = 0;
    loop {
        let frame = slow.next().await.expect("dropped although it was reading");
        match frame[0].as_str() {
            Some("EVENT") => {
                events += 1;
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
            Some("EOSE") => break,
            _ => {}
        }
    }
    assert_eq!(events, BACKLOG);
    assert!(start.elapsed() > Duration::from_secs(2), "the answer took no longer than one send timeout");
}

// ── How many sockets ────────────────────────────────────────────────────

#[tokio::test]
async fn over_the_relay_wide_cap_the_upgrade_is_refused_until_a_place_is_free() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let relay = TestRelay::start(pool, |c| {
        c.trust_proxy = true;
        c.max_connections = 2;
    })
    .await;
    let (first, _) = greeting(&relay, "203.0.113.1").await;
    let (_second, _) = greeting(&relay, "203.0.113.2").await;

    match Client::try_connect(&relay.url(), Some("203.0.113.3")).await {
        Err(Error::Http(response)) => {
            assert_eq!(response.status(), 503);
            assert!(response.headers().contains_key("retry-after"));
        }
        Err(other) => panic!("expected HTTP 503, got {other}"),
        Ok(_) => panic!("a third connection was accepted"),
    }
    assert_eq!(relay.metric("relay_connections_refused_total").await, 1);

    // The relay's own network still gets in: that is where the backend is.
    let (backend, hello) = greeting(&relay, "172.18.0.5").await;
    assert_eq!(hello[0], "AUTH");
    drop(backend);

    drop(first);
    wait_for_metric(&relay, "relay_connections_active", 1, Duration::from_secs(5)).await;
    let (_third, hello) = greeting(&relay, "203.0.113.3").await;
    assert_eq!(hello[0], "AUTH");
}

/// The first frame a new connection from `ip` gets.
async fn greeting(relay: &TestRelay, ip: &str) -> (Client, serde_json::Value) {
    let mut client = Client::try_connect(&relay.url(), Some(ip)).await.expect("upgrade");
    let frame = client.next().await.expect("a first frame");
    (client, frame)
}

#[tokio::test]
async fn the_per_address_cap_counts_ipv6_by_the_64() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let relay = TestRelay::start(pool, |c| {
        c.trust_proxy = true;
        c.max_conns_per_ip = 2;
    })
    .await;

    let (a, hello_a) = greeting(&relay, "2001:db8:1:1::1").await;
    let (_b, hello_b) = greeting(&relay, "2001:db8:1:1:ffff::2").await;
    assert_eq!((&hello_a[0], &hello_b[0]), (&"AUTH".into(), &"AUTH".into()));

    let (mut refused, notice) = greeting(&relay, "2001:db8:1:1:abcd::3").await;
    assert_eq!(notice, serde_json::json!(["NOTICE", "rate-limited: too many connections from your address"]));
    assert!(matches!(refused.end().await, End::Close(_)));

    let (_other, hello) = greeting(&relay, "2001:db8:1:2::1").await;
    assert_eq!(hello[0], "AUTH", "another /64 has its own count");

    // A refused socket gives back its relay-wide place and takes none here.
    wait_for_metric(&relay, "relay_connections_active", 3, Duration::from_secs(5)).await;
    assert_eq!(relay.metric("relay_ip_connections_refused_total").await, 1);
    drop(a);
    wait_for_metric(&relay, "relay_connections_active", 2, Duration::from_secs(5)).await;
    let (_again, hello) = greeting(&relay, "2001:db8:1:1:abcd::3").await;
    assert_eq!(hello[0], "AUTH", "the place of a closed connection is free again");
}

// ── How much one key may publish ────────────────────────────────────────

fn rate_limited() -> (bool, String) {
    (false, PUBKEY_RATE_LIMITED.to_string())
}

fn accepted() -> (bool, String) {
    (true, String::new())
}

#[tokio::test]
async fn a_key_has_one_event_budget_over_all_its_connections() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let relay = TestRelay::start(pool, |c| c.pubkey_rate_max_events = 3).await;
    let (alice, bob) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2));
    let mut one = Client::connect(&relay.url()).await;
    let mut two = Client::connect(&relay.url()).await;

    assert_eq!(one.publish(&note(&alice, "1", now())).await, accepted());
    assert_eq!(two.publish(&note(&alice, "2", now())).await, accepted());
    assert_eq!(one.publish(&note(&alice, "3", now())).await, accepted());
    let fourth = note(&alice, "4", now());
    assert_eq!(two.publish(&fourth).await, rate_limited());
    assert_eq!(relay.metric("relay_pubkey_rate_limited_total").await, 1);

    // It was not stored, and another key on the same socket is not affected.
    two.req("check", &format!(r#"{{"ids":["{}"]}}"#, fourth.id)).await;
    assert_eq!(event_ids(&two.answer("check").await), Vec::<String>::new());
    assert_eq!(two.publish(&note(&bob, "hi", now())).await, accepted());
}

/// Anyone may send an event again, so events the relay already has must not
/// use up their author's budget; nor may a copy of the author's old notes.
#[tokio::test]
async fn other_people_cannot_use_up_a_keys_budget() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let relay = TestRelay::start(pool, |c| c.pubkey_rate_max_events = 2).await;
    let alice = TestIdentity::from_seed(1);
    let mut stranger = Client::connect(&relay.url()).await;

    let first = note(&alice, "first", now());
    assert_eq!(stranger.publish(&first).await, accepted());
    for _ in 0..5 {
        assert_ne!(stranger.publish(&first).await.1, PUBKEY_RATE_LIMITED, "a re-sent event was charged");
    }
    let old = now() - 86_400;
    assert_eq!(stranger.publish(&note(&alice, "old 1", old)).await, accepted());
    assert_eq!(stranger.publish(&note(&alice, "old 2", old)).await, accepted());
    assert_eq!(stranger.publish(&note(&alice, "old 3", old)).await, rate_limited());

    let mut own = Client::connect(&relay.url()).await;
    assert_eq!(own.publish(&note(&alice, "second", now())).await, accepted());
}

/// The backend publishes for many people with one key, a gift wrap's key is
/// used once, and an ephemeral event may be a stranger's repeat: none is
/// counted.
#[tokio::test]
async fn the_ingest_role_gift_wraps_and_ephemeral_events_have_no_event_budget() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let (backend, bob) = (TestIdentity::from_seed(3), TestIdentity::from_seed(2));
    let ingest = backend.pubkey.clone();
    let relay = TestRelay::start(pool, |c| {
        c.pubkey_rate_max_events = 1;
        c.ingest_pubkeys = [ingest].into_iter().collect();
    })
    .await;
    let mut client = Client::connect(&relay.url()).await;
    let one_key = TestIdentity::from_seed(9);
    for i in 0..3 {
        assert_eq!(client.publish(&note(&backend, &i.to_string(), now())).await, accepted());
        let wrap = sign_event(&one_key, 1059, vec![vec!["p".into(), bob.pubkey.clone()]], &i.to_string(), now());
        assert_ne!(client.publish(&wrap).await.1, PUBKEY_RATE_LIMITED);
    }
    let hint = sign_event(&bob, 24133, vec![], "", now());
    for _ in 0..3 {
        assert_eq!(client.publish(&hint).await, accepted());
    }
    assert_eq!(client.publish(&note(&bob, "still has a budget", now())).await, accepted());
}

// ── What an event may carry ─────────────────────────────────────────────

fn p_tags(n: usize) -> Vec<Vec<String>> {
    (0..n).map(|i| vec!["p".to_string(), format!("{i:064x}")]).collect()
}

#[tokio::test]
async fn mass_mentions_are_refused_and_lists_are_not() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let relay = TestRelay::start(pool, |c| c.max_p_tags = 10).await;
    let alice = TestIdentity::from_seed(1);
    let mut client = Client::connect(&relay.url()).await;

    let at_cap = sign_event(&alice, 1, p_tags(10), "hi all", now());
    assert_eq!(client.publish(&at_cap).await, accepted());
    let over = sign_event(&alice, 1, p_tags(11), "hi all", now());
    assert_eq!(client.publish(&over).await, (false, "invalid: too many p tags (max 10)".to_string()));

    let follows = sign_event(&alice, 3, p_tags(500), "", now());
    assert_eq!(client.publish(&follows).await, accepted());
    let mut set = p_tags(500);
    set.push(vec!["d".into(), "friends".into()]);
    assert_eq!(client.publish(&sign_event(&alice, 30000, set, "", now())).await, accepted());
}

#[tokio::test]
async fn ids_and_keys_the_relay_acts_on_must_be_lowercase_hex() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let relay = TestRelay::start(pool, |_| {}).await;
    let alice = TestIdentity::from_seed(1);
    let mut client = Client::connect(&relay.url()).await;
    let mine = note(&alice, "mine", now());
    assert_eq!(client.publish(&mine).await, accepted());

    for bad in [mine.id.to_uppercase(), mine.id[..63].to_string(), String::new(), "not hex".to_string()] {
        let deletion = sign_event(&alice, 5, vec![vec!["e".into(), bad.clone()]], "", now());
        let (ok, why) = client.publish(&deletion).await;
        assert!(!ok && why.starts_with("invalid: e tag"), "{bad:?}: {ok} {why}");
    }
    client.req("still", &format!(r#"{{"ids":["{}"]}}"#, mine.id)).await;
    assert_eq!(event_ids(&client.answer("still").await), vec![mine.id.clone()]);

    let deletion = sign_event(&alice, 5, vec![vec!["e".into(), mine.id.clone()]], "", now());
    assert!(client.publish(&deletion).await.0);
}
