//! Filter value lists are capped (`MAX_FILTER_VALUES` per list: ids, authors,
//! kinds and each `#x`). A REQ over the cap is answered `CLOSED` with an
//! `invalid:` reason and nothing is registered; at the cap it is served and
//! its live subscription matches every value it lists.
//!
//! What a connection holds in all its subscriptions together is bounded too
//! (`protocol::subscription::Allowance`), more tightly before it has signed in.
//! A search takes no live events.
//!
//! Needs the test Postgres (`pnpm dev:infra`); skips with a warning otherwise.

mod common;

use common::ws::{now, Client, TestRelay};
use common::{make_app_state, setup_test_pool, sign_event, TestIdentity};
use std::collections::HashSet;
use std::sync::Arc;
use thewired_relay::nostr::filter::MAX_FILTER_VALUES;
use thewired_relay::protocol::handler::handle_message;
use thewired_relay::protocol::subscription::{SubscriptionManager, SIGN_IN_TO_HOLD_MORE};
use tokio::sync::Mutex;

fn hex_values(n: usize) -> Vec<String> {
    (0..n).map(|i| format!("{i:064x}")).collect()
}

#[tokio::test]
async fn a_req_over_the_value_cap_is_closed_and_one_at_the_cap_is_served() {
    let pool = match setup_test_pool().await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("SKIP: relay integration test — DB unreachable ({e}).");
            return;
        }
    };
    let (state, tx) = make_app_state(pool);
    let subs = Arc::new(Mutex::new(SubscriptionManager::new()));
    let req = |filters: Vec<serde_json::Value>| {
        let mut msg = vec![serde_json::json!("REQ"), serde_json::json!("s")];
        msg.extend(filters);
        serde_json::Value::Array(msg).to_string()
    };
    let send = |text: String| {
        let (state, tx, subs) = (state.clone(), tx.clone(), subs.clone());
        async move {
            let mut authed: Option<String> = None;
            let mut memberships: HashSet<String> = HashSet::new();
            let frames = handle_message(
                &text,
                &state,
                &subs,
                &mut authed,
                &mut memberships,
                "ch",
                &tx,
            )
            .await;
            frames
                .iter()
                .map(|f| serde_json::from_str::<serde_json::Value>(f).unwrap())
                .collect::<Vec<_>>()
        }
    };

    let over = MAX_FILTER_VALUES + 1;
    let cases = [
        ("ids", serde_json::json!({ "ids": hex_values(over) })),
        (
            "authors",
            serde_json::json!({ "authors": hex_values(over) }),
        ),
        (
            "kinds",
            serde_json::json!({ "kinds": (0..over as i32).collect::<Vec<_>>() }),
        ),
        ("#p", serde_json::json!({ "#p": hex_values(over) })),
        ("#t", serde_json::json!({ "#t": hex_values(over) })),
    ];
    for (list, filter) in cases {
        // Alone, and as the second filter of a REQ whose first one is fine.
        for filters in [
            vec![filter.clone()],
            vec![serde_json::json!({ "kinds": [1] }), filter.clone()],
        ] {
            let frames = send(req(filters)).await;
            assert_eq!(
                frames.len(),
                1,
                "{list}: one CLOSED and nothing else, got {frames:?}"
            );
            assert_eq!(frames[0][0], "CLOSED", "{list}: {frames:?}");
            assert_eq!(frames[0][1], "s");
            assert_eq!(
                frames[0][2],
                format!("invalid: too many values in {list} (max {MAX_FILTER_VALUES})"),
            );
        }
    }
    assert!(
        subs.lock().await.snapshot().is_empty(),
        "a refused REQ registers nothing"
    );

    // At the cap the REQ is served, and its live subscription matches the
    // listed author wherever it sits in the list.
    let alice = TestIdentity::from_seed(101);
    let mut authors = hex_values(MAX_FILTER_VALUES - 1);
    authors.insert(MAX_FILTER_VALUES / 2, alice.pubkey.clone());
    let frames = send(req(vec![
        serde_json::json!({ "authors": authors, "kinds": [1] }),
    ]))
    .await;
    assert_eq!(frames.last().unwrap()[0], "EOSE", "at the cap: {frames:?}");
    let note = sign_event(&alice, 1, vec![], "hi", 1_700_000_000);
    assert_eq!(subs.lock().await.matching_subs(&note), vec!["s"]);
    let stranger = sign_event(
        &TestIdentity::from_seed(102),
        1,
        vec![],
        "hi",
        1_700_000_000,
    );
    assert!(subs.lock().await.matching_subs(&stranger).is_empty());

    // NEG-OPEN takes the same bound.
    let neg = serde_json::json!([
        "NEG-OPEN",
        "n",
        { "kinds": (0..over as i32).collect::<Vec<_>>() },
        "61"
    ])
    .to_string();
    let frames = send(neg).await;
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0][0], "NEG-ERR");
    assert_eq!(
        frames[0][2],
        format!("invalid: too many values in kinds (max {MAX_FILTER_VALUES})"),
    );
}

/// Send REQs `<name>0`, `<name>1`, … with the same filter until one is refused;
/// how many were served, and the reason of the refusal.
async fn req_until_refused(client: &mut Client, name: &str, filter: &str) -> (usize, String) {
    for i in 0..200 {
        let sub = format!("{name}{i}");
        client.req(&sub, filter).await;
        let last = client.answer(&sub).await.pop().unwrap();
        if last[0] == "CLOSED" {
            return (i, last[2].as_str().unwrap().to_string());
        }
    }
    panic!("200 REQs {filter:.80} were all served");
}

#[tokio::test]
async fn what_a_connection_holds_is_bounded_and_signing_in_doubles_it() {
    let pool = match setup_test_pool().await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("SKIP: relay integration test — DB unreachable ({e}).");
            return;
        }
    };
    let relay = TestRelay::start(pool, |c| c.rate_max_msgs = 10_000).await;
    let alice = TestIdentity::from_seed(111);
    let long = serde_json::json!({ "kinds": [1], "authors": hex_values(1_900) }).to_string();
    let short = r#"{"kinds":[7]}"#;

    // Long filters: a handful of the largest a frame can carry, then a refusal
    // that a client answers by signing in.
    let mut client = Client::connect(&relay.url()).await;
    let (before, reason) = req_until_refused(&mut client, "long", &long).await;
    assert!((4..=6).contains(&before), "{before} long REQs before signing in");
    assert_eq!(reason, SIGN_IN_TO_HOLD_MORE);
    client.req("short", short).await;
    assert_eq!(client.answer("short").await.last().unwrap()[0], "EOSE", "there is room for a short one");

    // The refused REQ again, now signed in.
    client.auth(&alice).await;
    let (after, reason) = req_until_refused(&mut client, "more", &long).await;
    assert!((4..=6).contains(&after), "{after} more after signing in");
    assert_eq!(reason, "error: the filters of this connection take too much memory");

    // A refusal says the id is closed, so an earlier subscription under it is.
    let note = sign_event(&alice, 7, vec![], "+", now());
    client.req("short", &long).await;
    assert_eq!(client.answer("short").await.last().unwrap()[0], "CLOSED");
    client.req("witness", short).await;
    client.answer("witness").await;
    let mut other = Client::connect(&relay.url()).await;
    assert!(other.publish(&note).await.0);
    let live = client.until("EVENT").await.pop().unwrap();
    assert_eq!((live[1].as_str(), live[2]["id"].as_str()), (Some("witness"), Some(note.id.as_str())));
    client.req("end", short).await;
    let rest = client.answer("end").await;
    assert!(rest.iter().all(|frame| frame[1] != "short"), "{rest:?}");

    // Short filters: the count is what runs out.
    let mut client = Client::connect(&relay.url()).await;
    let (before, reason) = req_until_refused(&mut client, "s", short).await;
    assert_eq!((before, reason.as_str()), (50, SIGN_IN_TO_HOLD_MORE));
    client.auth(&alice).await;
    let (after, reason) = req_until_refused(&mut client, "t", short).await;
    assert_eq!((after, reason.as_str()), (50, "error: too many subscriptions"));

    assert_eq!(relay.metric("relay_subscription_refused_total").await, 5);
}

/// Reconciliations (NIP-77) have places of their own. A connection that needs
/// more is told to sign in like for a REQ, and one that is forgotten ends.
#[tokio::test]
async fn reconciliations_are_bounded_and_end_when_they_are_forgotten() {
    let pool = match setup_test_pool().await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("SKIP: relay integration test — DB unreachable ({e}).");
            return;
        }
    };
    let relay = TestRelay::start(pool, |c| {
        c.ws_ping_interval_secs = 1;
        c.ws_idle_timeout_secs = 2;
    })
    .await;
    let mut client = Client::connect(&relay.url()).await;
    client.until("AUTH").await;
    // The query of a client that has nothing stored.
    let query = {
        let mut storage = negentropy::NegentropyStorageVector::new();
        storage.seal().unwrap();
        hex::encode(negentropy::Negentropy::owned(storage, 0).unwrap().initiate().unwrap())
    };
    let open = |id: &str| format!(r#"["NEG-OPEN","{id}",{{"kinds":[1]}},"{query}"]"#);

    for id in ["a", "b"] {
        client.send(open(id)).await;
        assert_eq!(client.next().await.unwrap()[0], "NEG-MSG", "{id}");
    }
    client.send(open("c")).await;
    let refused = client.next().await.unwrap();
    assert_eq!(refused, serde_json::json!(["NEG-ERR", "c", format!("blocked: {SIGN_IN_TO_HOLD_MORE}")]));
    client.auth(&TestIdentity::from_seed(113)).await;
    for id in ["c", "d"] {
        client.send(open(id)).await;
        assert_eq!(client.next().await.unwrap()[0], "NEG-MSG", "{id}");
    }
    client.send(open("e")).await;
    let refused = client.next().await.unwrap();
    assert_eq!(refused, serde_json::json!(["NEG-ERR", "e", "blocked: too many negentropy sessions"]));

    // Nobody goes on with them. The connection itself stays: it answers pings.
    let mut ended = Vec::new();
    while ended.len() < 4 {
        let frame = client.next().await.unwrap();
        assert_eq!((&frame[0], &frame[2]), (&"NEG-ERR".into(), &"closed: idle for too long".into()));
        ended.push(frame[1].as_str().unwrap().to_string());
    }
    ended.sort();
    assert_eq!(ended, ["a", "b", "c", "d"]);
    client.send(open("e")).await;
    assert_eq!(client.next().await.unwrap()[0], "NEG-MSG");
}

/// The stored events a search finds, and none of the live ones that match the
/// rest of its filter.
#[tokio::test]
async fn a_search_is_answered_from_the_store_only() {
    let pool = match setup_test_pool().await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("SKIP: relay integration test — DB unreachable ({e}).");
            return;
        }
    };
    let relay = TestRelay::start(pool, |_| {}).await;
    let alice = TestIdentity::from_seed(112);
    let stored = sign_event(&alice, 1, vec![], "a quick brown fox", now() - 60);
    let mut writer = Client::connect(&relay.url()).await;
    assert!(writer.publish(&stored).await.0);

    let mut reader = Client::connect(&relay.url()).await;
    reader.req("search", r#"{"kinds":[1],"search":"fox"}"#).await;
    let found = reader.answer("search").await;
    assert_eq!(common::ws::event_ids(&found), vec![stored.id.clone()]);
    reader.req("feed", r#"{"kinds":[1],"limit":0}"#).await;
    reader.answer("feed").await;

    for text in ["nothing of the kind", "another fox"] {
        let live = sign_event(&alice, 1, vec![], text, now());
        assert!(writer.publish(&live).await.0);
        let got = reader.until("EVENT").await.pop().unwrap();
        assert_eq!((got[1].as_str(), got[2]["id"].as_str()), (Some("feed"), Some(live.id.as_str())), "{text}");
    }
    reader.req("end", r#"{"kinds":[1],"limit":0}"#).await;
    let rest = reader.answer("end").await;
    assert_eq!(rest.len(), 1, "nothing is left over for the search: {rest:?}");
}
