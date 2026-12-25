//! `created_at` bounds on the write path (audit 2026-10): a negative or
//! far-future timestamp is refused before anything else runs. Far-future
//! events otherwise sit at the top of every newest-first feed and win every
//! replaceable-event race for good. The size limits the relay advertises in
//! NIP-11 (`max_event_tags`, `max_content_length`) are enforced on the same
//! path.
//!
//! Needs the test Postgres (`pnpm dev:infra`); skips with a warning otherwise.

mod common;

use common::{make_app_state, send_event, setup_test_pool, sign_event, unreachable_pool, TestIdentity};
use thewired_relay::nostr::event::{
    MAX_CONTENT_LENGTH, MAX_EVENT_TAGS, MAX_FUTURE_CREATED_AT_SECS,
};
use thewired_relay::nostr::membership_gate::MAX_H_TAGS;

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

fn parse_ok(value: &serde_json::Value) -> (bool, String) {
    assert_eq!(value.get(0).and_then(|v| v.as_str()), Some("OK"), "expected OK frame, got {value:?}");
    (
        value.get(2).and_then(|v| v.as_bool()).unwrap_or(false),
        value.get(3).and_then(|v| v.as_str()).unwrap_or_default().to_string(),
    )
}

#[tokio::test]
async fn far_future_and_negative_created_at_are_refused() {
    let pool = match setup_test_pool().await { Ok(p) => p, Err(e) => { eprintln!("skip: {e}"); return; } };
    let (state, tx) = make_app_state(pool);
    let alice = TestIdentity::from_seed(91);

    for (label, ts) in [
        ("a day ahead", now() + 86_400),
        ("just past the bound", now() + MAX_FUTURE_CREATED_AT_SECS + 60),
        ("negative", -1),
    ] {
        let ev = sign_event(&alice, 1, vec![], label, ts);
        let (ok, msg) = parse_ok(&send_event(&state, &tx, &ev).await);
        assert!(!ok && msg.starts_with("invalid:"), "{label}: got ok={ok} msg={msg}");
        assert!(state.pool.get_event_by_id(&ev.id).await.unwrap().is_none(), "{label}: not stored");
    }

    // Honest skew and old timestamps are fine.
    for (label, ts) in [("now", now()), ("a minute ahead", now() + 60), ("years ago", 1_600_000_000), ("epoch", 0)] {
        let ev = sign_event(&alice, 1, vec![], label, ts);
        let (ok, msg) = parse_ok(&send_event(&state, &tx, &ev).await);
        assert!(ok, "{label}: must be accepted, got {msg}");
    }
}

/// How many spaces an event may name does not depend on its kind, and a music
/// proposal or note says which release it is about. Both are read from the
/// event alone: a lookup in this store, which nothing reaches, would answer
/// `error:`.
#[tokio::test]
async fn what_an_event_names_is_checked_before_any_lookup() {
    let (state, tx) = make_app_state(unreachable_pool().await);
    let alice = TestIdentity::from_seed(93);
    let answer = |kind: i32, tags: Vec<Vec<String>>| {
        let (state, tx, event) = (state.clone(), tx.clone(), sign_event(&alice, kind, tags, "", now()));
        async move { parse_ok(&send_event(&state, &tx, &event).await) }
    };
    let spaces = |n: usize| (0..n).map(|i| vec!["h".to_string(), format!("s{i}")]).collect::<Vec<_>>();
    for kind in [1, 5, 9, 1984, 9000, 9005, 9021, 31683] {
        let (ok, msg) = answer(kind, spaces(MAX_H_TAGS + 1)).await;
        assert_eq!((ok, msg.as_str()), (false, "invalid: too many h tags"), "kind {kind}");
        let (_, msg) = answer(kind, spaces(MAX_H_TAGS)).await;
        assert!(msg.starts_with("error:"), "kind {kind} at the cap gets as far as a lookup: {msg}");
    }

    let tags = |names: &[&str]| names.iter().map(|n| vec![n.to_string(), "33123:pk:album".to_string()]).collect();
    for (kind, names, want) in [
        (31685, vec!["d", "p"], "invalid: kind 31685 needs a a tag"),
        (31686, vec!["a"], "invalid: kind 31686 needs a d tag"),
    ] {
        let (ok, msg) = answer(kind, tags(&names)).await;
        assert_eq!((ok, msg.as_str()), (false, want));
    }
    assert!(answer(31686, tags(&["d", "a"])).await.1.starts_with("error:"));
}

/// NIP-11 advertises `max_event_tags` and `max_content_length`; a published
/// event over either is refused and not stored, one at the limit is
/// accepted. Group state the relay signs itself is not held to the tag limit.
#[tokio::test]
async fn events_over_the_advertised_size_limits_are_refused() {
    let pool = match setup_test_pool().await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("skip: {e}");
            return;
        }
    };
    let (state, tx) = make_app_state(pool.clone());
    let alice = TestIdentity::from_seed(92);
    let tags = |n: usize| -> Vec<Vec<String>> {
        (0..n)
            .map(|i| vec!["t".to_string(), format!("t{i}")])
            .collect()
    };

    let cases = [
        (
            "too many tags",
            tags(MAX_EVENT_TAGS + 1),
            String::new(),
            false,
        ),
        (
            "tags at the limit",
            tags(MAX_EVENT_TAGS),
            String::new(),
            true,
        ),
        (
            "content too long",
            vec![],
            "a".repeat(MAX_CONTENT_LENGTH + 1),
            false,
        ),
        (
            "content at the limit",
            vec![],
            "b".repeat(MAX_CONTENT_LENGTH),
            true,
        ),
        // Counted in characters: two bytes each, still at the limit.
        (
            "wide content at the limit",
            vec![],
            "é".repeat(MAX_CONTENT_LENGTH),
            true,
        ),
    ];
    for (i, (label, tags, content, accepted)) in cases.into_iter().enumerate() {
        let ev = sign_event(&alice, 1, tags, &content, now() - i as i64);
        let (ok, msg) = parse_ok(&send_event(&state, &tx, &ev).await);
        let stored = state.pool.get_event_by_id(&ev.id).await.unwrap().is_some();
        if accepted {
            assert!(
                ok && stored,
                "{label}: must be accepted, got ok={ok} msg={msg}"
            );
        } else {
            assert!(
                !ok && msg.starts_with("invalid:"),
                "{label}: got ok={ok} msg={msg}"
            );
            assert!(!stored, "{label}: not stored");
        }
    }

    // The relay's own 39002 for a group larger than the tag limit is still
    // signed, stored and complete.
    let gid = "big-group";
    state
        .pool
        .create_group(gid, "Big", &alice.pubkey)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO relay.group_members (group_id, pubkey) \
         SELECT $1, lpad(to_hex(n), 64, '0') FROM generate_series(1, $2) AS n",
    )
    .bind(gid)
    .bind(MAX_EVENT_TAGS as i32 + 100)
    .execute(&pool)
    .await
    .unwrap();
    thewired_relay::nostr::nip29::metadata::publish_group_metadata(
        &state.pool,
        &state.relay_identity,
        &tx,
        gid,
    )
    .await;
    let (p_tags,): (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM relay.events e, jsonb_array_elements(e.tags) t \
         WHERE e.kind = 39002 AND e.d_tag = $1 AND t->>0 = 'p'",
    )
    .bind(gid)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        p_tags,
        MAX_EVENT_TAGS as i64 + 101,
        "creator + every inserted member"
    );
}
