//! A post that is sent again at the moment it is taken down. The copy has
//! passed every check when the removal is recorded, and must not be stored
//! after it. The relay and whoever takes the post down take turns on one lock
//! per event (`event_lock_key` in `db::event_store`): each test holds it the
//! way one side does and lets the other side run into it.
//!
//! Needs the test Postgres (`pnpm dev:infra`); skips with a warning otherwise.

mod common;

use common::{add_member, insert_platform_space, make_app_state, send_event, setup_test_pool, sign_event, TestIdentity};
use sqlx::PgPool;
use std::ops::RangeInclusive;
use std::sync::Arc;
use std::time::Duration;
use thewired_relay::nostr::event::Event;
use thewired_relay::server::AppState;
use tokio::sync::broadcast;
use tokio::task::JoinHandle;

/// Every test truncates the shared test DB; run them one at a time.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const SPACE: &str = "copy-space";

/// The lock as the backend takes it for a removal (`tombstone` in
/// services/backend/src/services/platformModeration.ts).
const REMOVING: &str = "SELECT pg_advisory_xact_lock(('x' || left($1, 16))::bit(64)::bigint)";
/// The lock as the relay holds it while it stores an event.
const STORING: &str = "SELECT pg_advisory_xact_lock_shared(('x' || left($1, 16))::bit(64)::bigint)";

macro_rules! pool_or_skip {
    () => {
        match setup_test_pool().await {
            Ok(p) => p,
            Err(e) => {
                eprintln!("SKIP: relay integration test — DB unreachable ({e}).");
                return;
            }
        }
    };
}

/// Send an event on a connection of its own, without waiting for the answer.
fn send(state: &Arc<AppState>, tx: &broadcast::Sender<Event>, event: &Event) -> JoinHandle<serde_json::Value> {
    let (state, tx, event) = (state.clone(), tx.clone(), event.clone());
    tokio::spawn(async move { send_event(&state, &tx, &event).await })
}

async fn is_stored(state: &AppState, event: &Event) -> bool {
    state.pool.get_event_by_id(&event.id).await.unwrap().is_some()
}

/// Until somebody in this database waits for an advisory lock.
async fn somebody_waits(pool: &PgPool) {
    for _ in 0..500 {
        let (waiting,): (i64,) = sqlx::query_as(
            "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted \
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting > 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("nobody waited for the lock");
}

/// A note whose id starts with one of these digits. The key is a signed
/// number, so the upper half of the ids has negative ones.
fn note(author: &TestIdentity, first: RangeInclusive<char>) -> Event {
    (0..)
        .map(|n| sign_event(author, 1, vec![], &format!("take {n}"), 1_700_000_000))
        .find(|e| e.id.starts_with(|c| first.contains(&c)))
        .unwrap()
}

#[tokio::test]
async fn a_copy_sent_while_the_operator_removes_the_post_is_not_stored() {
    let _serial = SERIAL.lock().await;
    let pool = pool_or_skip!();
    let (state, tx) = make_app_state(pool.clone());
    let author = TestIdentity::from_seed(0x61);
    for first in ['0'..='7', '8'..='f'] {
        let post = note(&author, first);
        assert_eq!(send(&state, &tx, &post).await.unwrap()[2], true);

        let mut removal = pool.begin().await.unwrap();
        sqlx::query(REMOVING).bind(&post.id).execute(&mut *removal).await.unwrap();
        let copy = send(&state, &tx, &post);
        somebody_waits(&pool).await;
        sqlx::query("INSERT INTO relay.tombstones (event_id, pubkey, kind, removed_by) VALUES ($1, $2, 1, 'admin')")
            .bind(&post.id)
            .bind(&author.pubkey)
            .execute(&mut *removal)
            .await
            .unwrap();
        sqlx::query("DELETE FROM relay.events WHERE id = $1").bind(&post.id).execute(&mut *removal).await.unwrap();
        removal.commit().await.unwrap();

        copy.await.unwrap();
        assert!(!is_stored(&state, &post).await, "the copy was stored after the removal");
    }
}

/// The other way round: the relay is storing a copy when the delete comes in.
/// The delete lets it finish, so that it finds everything there is to delete.
#[tokio::test]
async fn a_delete_waits_for_a_copy_that_is_being_stored() {
    let _serial = SERIAL.lock().await;
    let pool = pool_or_skip!();
    let (owner, author) = (TestIdentity::from_seed(0x62), TestIdentity::from_seed(0x63));
    insert_platform_space(&pool, SPACE, &owner.pubkey).await.unwrap();
    for who in [&owner, &author] {
        add_member(&pool, SPACE, &who.pubkey).await.unwrap();
    }
    let (state, tx) = make_app_state(pool.clone());
    let h = || vec!["h".to_string(), SPACE.to_string()];

    // A moderator's delete, then an author's own.
    for (kind, by) in [(9005, &owner), (5, &author)] {
        let message = sign_event(&author, 9, vec![h()], &format!("gone by {kind}"), 1_700_000_000);
        assert!(state.pool.store_event(&message).await.unwrap(), "setup: message not stored");

        let mut storing = pool.begin().await.unwrap();
        sqlx::query(STORING).bind(&message.id).execute(&mut *storing).await.unwrap();
        let deletion = sign_event(by, kind, vec![h(), vec!["e".into(), message.id.clone()]], "", 1_700_000_100);
        let deleting = send(&state, &tx, &deletion);
        somebody_waits(&pool).await;
        assert!(is_stored(&state, &message).await, "kind {kind} deleted before the copy was through");
        storing.commit().await.unwrap();

        let answer = deleting.await.unwrap();
        assert_eq!(answer[2], true, "{answer}");
        assert!(!is_stored(&state, &message).await, "kind {kind} left the message");
        let answer = send(&state, &tx, &message).await.unwrap();
        assert_eq!(answer[2], false, "{answer}");
        assert!(!is_stored(&state, &message).await, "the message is back after kind {kind}");
    }
}

/// Several people send the same event at once, as every client does with what
/// it reads elsewhere. Nobody waits for the others.
#[tokio::test]
async fn copies_do_not_wait_for_each_other() {
    let _serial = SERIAL.lock().await;
    let pool = pool_or_skip!();
    let (state, tx) = make_app_state(pool.clone());
    let post = note(&TestIdentity::from_seed(0x64), '0'..='f');

    let mut storing = pool.begin().await.unwrap();
    sqlx::query(STORING).bind(&post.id).execute(&mut *storing).await.unwrap();
    let answer = tokio::time::timeout(Duration::from_secs(5), send(&state, &tx, &post)).await.expect("it waited").unwrap();
    assert_eq!(answer[2], true, "{answer}");
    assert!(is_stored(&state, &post).await);
    storing.rollback().await.unwrap();
}
