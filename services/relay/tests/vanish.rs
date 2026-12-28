//! NIP-62 request to vanish, through the EVENT handler (`nostr/vanish.rs`).
//! What the stores delete is compared across backends in `db_parity.rs`.
//! Needs the relay test DB for the Postgres tests; they skip otherwise.
mod common;

use common::{make_app_state, make_app_state_with, send_event, setup_test_pool, sign_event, TestIdentity};
use thewired_relay::nostr::event::Event;

const HERE: &str = "ws://localhost:7777";

macro_rules! pool_or_skip {
    () => {
        match setup_test_pool().await {
            Ok(p) => p,
            Err(e) => {
                eprintln!("SKIP: vanish test — DB unreachable ({e}).");
                return;
            }
        }
    };
}

fn tag(name: &str, value: &str) -> Vec<String> {
    vec![name.to_string(), value.to_string()]
}

fn request(who: &TestIdentity, relays: &[&str], created_at: i64) -> Event {
    sign_event(who, 62, relays.iter().map(|r| tag("relay", r)).collect(), "please", created_at)
}

fn answer(frame: serde_json::Value) -> (bool, String) {
    assert_eq!(frame[0], "OK", "{frame}");
    (frame[2].as_bool().unwrap(), frame[3].as_str().unwrap().to_string())
}

#[tokio::test]
async fn a_request_empties_the_account_and_keeps_it_empty() {
    let pool = pool_or_skip!();
    let (state, tx) = make_app_state(pool.clone());
    let alice = TestIdentity::from_seed(91);
    let bob = TestIdentity::from_seed(92);
    let note = sign_event(&alice, 1, vec![], "old", 1_700_000_000);
    let profile = sign_event(&alice, 0, vec![], "{}", 1_700_000_001);
    let bobs = sign_event(&bob, 1, vec![tag("p", &alice.pubkey)], "hi alice", 1_700_000_002);
    for e in [&note, &profile, &bobs] {
        assert!(answer(send_event(&state, &tx, e).await).0);
    }

    let mut live = tx.subscribe();
    let vanish = request(&alice, &[HERE], 1_700_000_100);
    assert_eq!(answer(send_event(&state, &tx, &vanish).await), (true, String::new()));
    assert_eq!(live.try_recv().unwrap().id, vanish.id, "the request reaches live readers");
    for (e, stored) in [(&note, false), (&profile, false), (&bobs, true), (&vanish, true)] {
        assert_eq!(state.pool.get_event_by_id(&e.id).await.unwrap().is_some(), stored, "kind {}", e.kind);
    }

    // Nothing from before comes back, whether the relay had it or not.
    let unseen = sign_event(&alice, 1, vec![], "from another relay", 1_600_000_000);
    for e in [&note, &unseen] {
        let (ok, message) = answer(send_event(&state, &tx, e).await);
        assert!(!ok && message.starts_with("deleted:"), "{message}");
    }
    // Not a ban: what the account publishes later is accepted, and a copy of
    // the old request does not touch it.
    let later = sign_event(&alice, 1, vec![], "back", 1_700_000_200);
    assert!(answer(send_event(&state, &tx, &later).await).0);
    while live.try_recv().is_ok() {}
    assert_eq!(answer(send_event(&state, &tx, &vanish).await), (true, "duplicate:".to_string()));
    assert!(live.try_recv().is_err(), "a replay is not broadcast again");
    assert!(state.pool.get_event_by_id(&later.id).await.unwrap().is_some());
}

#[tokio::test]
async fn only_a_request_for_this_relay_is_honoured() {
    let pool = pool_or_skip!();
    let (state, tx) = make_app_state_with(pool, |c| c.auth_relay_urls = vec!["wss://alias.example.com".into()]);
    let alice = TestIdentity::from_seed(93);
    let mut at = 1_700_000_000;
    for (relays, honoured) in [
        (&["wss://other.example.com"][..], false),
        (&[], false),
        (&["all_relays"], false),
        (&[HERE], true),
        (&["ws://localhost:7777/"], true),
        (&["wss://other.example.com", "wss://alias.example.com"], true),
        (&["ALL_RELAYS"], true),
    ] {
        at += 10;
        let note = sign_event(&alice, 1, vec![], "here", at);
        assert!(answer(send_event(&state, &tx, &note).await).0);
        let vanish = request(&alice, relays, at + 1);
        let (ok, message) = answer(send_event(&state, &tx, &vanish).await);
        assert_eq!(ok, honoured, "{relays:?}: {message}");
        assert_eq!(message.starts_with("invalid:"), !honoured, "{relays:?}: {message}");
        assert_eq!(state.pool.get_event_by_id(&note.id).await.unwrap().is_none(), honoured, "{relays:?}");
        assert_eq!(state.pool.get_event_by_id(&vanish.id).await.unwrap().is_some(), honoured, "{relays:?}");
    }
}

/// A kind 5 against a request has no effect, sent before or after it.
#[tokio::test]
async fn a_deletion_does_not_undo_a_request() {
    let pool = pool_or_skip!();
    let (state, tx) = make_app_state(pool);
    let alice = TestIdentity::from_seed(94);
    let note = sign_event(&alice, 1, vec![], "old", 1_700_000_000);
    assert!(answer(send_event(&state, &tx, &note).await).0);
    let vanish = request(&alice, &[HERE], 1_700_000_100);
    let address = format!("62:{}:", alice.pubkey);
    let undo = |at: i64| sign_event(&alice, 5, vec![tag("e", &vanish.id), tag("a", &address)], "", at);

    assert!(answer(send_event(&state, &tx, &undo(1_700_000_200)).await).0);
    assert_eq!(answer(send_event(&state, &tx, &vanish).await), (true, String::new()));
    assert!(answer(send_event(&state, &tx, &undo(1_700_000_300)).await).0);

    assert!(state.pool.get_event_by_id(&vanish.id).await.unwrap().is_some());
    assert!(!answer(send_event(&state, &tx, &note).await).0);
}

/// A suspended account may still take its own content down, and stays
/// suspended.
#[tokio::test]
async fn a_suspended_account_can_vanish() {
    let pool = pool_or_skip!();
    let (state, tx) = make_app_state(pool.clone());
    let alice = TestIdentity::from_seed(95);
    let note = sign_event(&alice, 1, vec![], "old", 1_700_000_000);
    assert!(answer(send_event(&state, &tx, &note).await).0);
    sqlx::query("INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES ($1, 'admin')")
        .bind(&alice.pubkey)
        .execute(&pool)
        .await
        .unwrap();

    assert!(answer(send_event(&state, &tx, &request(&alice, &[HERE], 1_700_000_100)).await).0);
    assert!(state.pool.get_event_by_id(&note.id).await.unwrap().is_none());
    let (ok, _) = answer(send_event(&state, &tx, &sign_event(&alice, 1, vec![], "new", 1_700_000_200)).await);
    assert!(!ok, "the suspension stands");
}

/// A request is stored without the space membership gate, so one that names a
/// space is refused: it would be a way to post into spaces one is not in.
#[tokio::test]
async fn a_request_cannot_be_posted_into_a_space() {
    let pool = pool_or_skip!();
    let (state, tx) = make_app_state(pool.clone());
    common::insert_space(&pool, "s1").await.unwrap();
    let mallory = TestIdentity::from_seed(100);
    let mut live = tx.subscribe();
    let posted = sign_event(&mallory, 62, vec![tag("relay", "ALL_RELAYS"), tag("h", "s1")], "spam", 1_700_000_000);
    let (ok, message) = answer(send_event(&state, &tx, &posted).await);
    assert!(!ok && message.starts_with("invalid:"), "{message}");
    assert!(state.pool.get_event_by_id(&posted.id).await.unwrap().is_none());
    assert!(live.try_recv().is_err());
}

/// Requests from before the relay acted on them were stored like any event.
/// They are honoured at the next start, once.
#[tokio::test]
async fn requests_stored_earlier_are_honoured_at_start() {
    let pool = pool_or_skip!();
    let (state, _tx) = make_app_state(pool);
    let alice = TestIdentity::from_seed(101);
    let bob = TestIdentity::from_seed(102);
    let note = |who: &TestIdentity, at: i64| sign_event(who, 1, vec![], "note", at);
    let (old, later, bobs) = (note(&alice, 1_700_000_000), note(&alice, 1_700_000_200), note(&bob, 1_700_000_000));
    let asked = request(&alice, &[HERE], 1_700_000_100);
    let elsewhere = request(&bob, &["wss://other.example.com"], 1_700_000_100);
    for e in [&old, &later, &bobs, &asked, &elsewhere] {
        assert!(state.pool.store_event(e).await.unwrap());
    }
    for _ in 0..2 {
        thewired_relay::nostr::vanish::honour_stored(&state).await;
        for (e, stored) in [(&old, false), (&later, true), (&bobs, true), (&asked, true), (&elsewhere, true)] {
            assert_eq!(state.pool.get_event_by_id(&e.id).await.unwrap().is_some(), stored, "kind {}", e.kind);
        }
    }
    assert!(state.pool.is_deleted(&old).await.unwrap());
}

/// Only the account itself can ask: the signature is checked first.
#[tokio::test]
async fn a_forged_request_deletes_nothing() {
    let pool = pool_or_skip!();
    let (state, tx) = make_app_state(pool);
    let alice = TestIdentity::from_seed(96);
    let mallory = TestIdentity::from_seed(97);
    let note = sign_event(&alice, 1, vec![], "mine", 1_700_000_000);
    assert!(answer(send_event(&state, &tx, &note).await).0);
    let forged = Event { pubkey: alice.pubkey.clone(), ..request(&mallory, &[HERE], 1_700_000_100) };
    assert!(!answer(send_event(&state, &tx, &forged).await).0);
    assert!(state.pool.get_event_by_id(&note.id).await.unwrap().is_some());
}

/// A gift wrap addressed to the account goes, the same copy stays out, and a
/// new message is delivered though wraps are dated up to two days back.
#[tokio::test]
async fn wraps_go_and_new_ones_still_arrive() {
    let pool = pool_or_skip!();
    let (state, tx) = make_app_state(pool);
    let alice = TestIdentity::from_seed(98);
    let one_time = TestIdentity::from_seed(99);
    let wrap = |text: &str, at: i64| sign_event(&one_time, 1059, vec![tag("p", &alice.pubkey)], text, at);
    let old = wrap("old", 1_700_000_000);
    assert!(state.pool.store_event(&old).await.unwrap());
    assert!(answer(send_event(&state, &tx, &request(&alice, &[HERE], 1_700_000_100)).await).0);
    assert!(state.pool.get_event_by_id(&old.id).await.unwrap().is_none());
    assert!(!state.pool.store_event(&old).await.unwrap(), "the same wrap came back");
    assert!(state.pool.store_event(&wrap("new, dated back", 1_699_990_000)).await.unwrap());
}

/// The embedded relay: a personal relay that stores events only for the groups
/// it hosts.
#[cfg(feature = "embedded")]
mod embedded {
    use super::*;
    use std::sync::Arc;
    use thewired_relay::config::Config;
    use thewired_relay::db::{sqlite, Db, MemberOp};
    use thewired_relay::protocol::live::LiveSender;
    use thewired_relay::relay_identity::RelayIdentity;
    use thewired_relay::server::AppState;
    use tokio::sync::broadcast;

    const LOOPBACK: &str = "ws://127.0.0.1:7787";

    async fn state_owned_by(owner: &TestIdentity) -> (Arc<AppState>, LiveSender) {
        let (tx, _) = broadcast::channel(64);
        let state = AppState {
            pool: Db::Sqlite(sqlite::connect_memory().await.unwrap()),
            config: Config { rust_env: "test".into(), ..Config::default() },
            broadcast_tx: tx.clone(),
            relay_identity: RelayIdentity::new(None, "test"),
            active_connections: std::sync::atomic::AtomicUsize::new(0),
            relay_url: LOOPBACK.to_string(),
            auth_relay_urls: std::sync::RwLock::new(vec![LOOPBACK.to_string()]),
            hosted_only: true,
            owner_pubkey: Some(owner.pubkey.clone()),
            ip_conns: std::sync::Mutex::new(Default::default()),
            ip_last_connect: std::sync::Mutex::new(Default::default()),
            metrics: Default::default(),
            shadowed: std::sync::RwLock::new(Default::default()),
            community: std::sync::RwLock::new(None),
            runtime: Default::default(),
            dropped_wraps: Default::default(),
        };
        (Arc::new(state), tx)
    }

    #[tokio::test]
    async fn a_member_can_vanish_and_a_stranger_leaves_no_trace() {
        let owner = TestIdentity::from_seed(7);
        let member = TestIdentity::from_seed(8);
        let left = TestIdentity::from_seed(9);
        let stranger = TestIdentity::from_seed(10);
        let (state, tx) = state_owned_by(&owner).await;
        state.pool.create_group("g1", "Group", &owner.pubkey).await.unwrap();
        let joining = [(member.pubkey.clone(), MemberOp::Put(None))];
        state.pool.change_members("g1", &joining, 0).await.unwrap();
        let chat = |who: &TestIdentity| sign_event(who, 9, vec![tag("h", "g1")], "hello", 1_700_000_000);
        // `left` wrote something and is no longer a member.
        for who in [&member, &left] {
            assert!(state.pool.store_event(&chat(who)).await.unwrap());
        }

        for who in [&member, &left] {
            let vanish = request(who, &["ALL_RELAYS"], 1_700_000_100);
            assert_eq!(answer(send_event(&state, &tx, &vanish).await), (true, String::new()));
            assert!(state.pool.get_event_by_id(&chat(who).id).await.unwrap().is_none());
            assert!(state.pool.get_event_by_id(&vanish.id).await.unwrap().is_some());
        }
        assert!(state.pool.members_of(&member.pubkey).await.unwrap().contains("g1"), "membership is the group's");

        let vanish = request(&stranger, &["ALL_RELAYS"], 1_700_000_100);
        assert!(answer(send_event(&state, &tx, &vanish).await).0, "there is nothing to delete");
        assert!(state.pool.get_event_by_id(&vanish.id).await.unwrap().is_none());
    }
}
