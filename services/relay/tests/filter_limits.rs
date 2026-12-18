//! Filter value lists are capped (`MAX_FILTER_VALUES` per list: ids, authors,
//! kinds and each `#x`). A REQ over the cap is answered `CLOSED` with an
//! `invalid:` reason and nothing is registered; at the cap it is served and
//! its live subscription matches every value it lists.
//!
//! Needs the test Postgres (`pnpm dev:infra`); skips with a warning otherwise.

mod common;

use common::{make_app_state, setup_test_pool, sign_event, TestIdentity};
use std::collections::HashSet;
use std::sync::Arc;
use thewired_relay::nostr::filter::MAX_FILTER_VALUES;
use thewired_relay::protocol::handler::handle_message;
use thewired_relay::protocol::subscription::SubscriptionManager;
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
