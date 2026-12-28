//! A REQ is read from the store in pages and sent in pieces
//! (`protocol::stored`). None of that may show in what the client gets: every
//! event once, newest first, no more than the filter's `limit`.
//!
//! The same cases run on Postgres and, with `--features embedded`, on SQLite.

mod common;

use common::ws::note;
use common::TestIdentity;
use thewired_relay::db::Db;
use thewired_relay::nostr::event::Event;
use thewired_relay::nostr::filter::Filter;
use thewired_relay::nostr::wrap_gate::ReadCtx;
use thewired_relay::protocol::stored::{read_stored, AnswerBuffer, ReadBounds, StoredError};

/// Every test truncates the shared test DB; run them one at a time.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const T0: i64 = 1_700_000_000;

/// 40 notes over 6 seconds, the last 25 of them in one: a page of 7 ends in
/// the middle of a second again and again.
fn notes(who: &TestIdentity) -> Vec<Event> {
    let second = |i: i64| if i < 15 { i / 3 } else { 5 };
    (0..40).map(|i| note(who, &format!("note {i}"), T0 + second(i))).collect()
}

fn filter(json: &str) -> Filter {
    serde_json::from_str(json).unwrap()
}

/// `(created_at, id)` of every EVENT frame a REQ would send.
async fn read(db: &Db, filters: Vec<Filter>, page_rows: i64, budget: usize) -> Vec<(i64, String)> {
    let mut buffer = AnswerBuffer::new(budget);
    let mut frames: Vec<String> = Vec::new();
    let bounds = ReadBounds { page_rows, max_events: usize::MAX };
    let ctx = ReadCtx::plain(None);
    let n = read_stored(db, "s", filters, &ctx, bounds, &mut buffer, &mut frames).await.expect("read");
    buffer.flush(&mut frames).await.unwrap();
    assert_eq!(n, frames.len());
    frames
        .iter()
        .map(|f| {
            let v: serde_json::Value = serde_json::from_str(f).unwrap();
            assert_eq!((&v[0], &v[1]), (&"EVENT".into(), &"s".into()));
            (v[2]["created_at"].as_i64().unwrap(), v[2]["id"].as_str().unwrap().to_string())
        })
        .collect()
}

fn sorted_ids(events: &[(i64, String)]) -> Vec<String> {
    let mut ids: Vec<String> = events.iter().map(|(_, id)| id.clone()).collect();
    ids.sort();
    ids
}

fn assert_newest_first(events: &[(i64, String)]) {
    assert!(events.windows(2).all(|w| w[0].0 >= w[1].0), "not newest first: {events:?}");
}

async fn paging_does_not_show(db: &Db) {
    let (alice, bob) = (TestIdentity::from_seed(1), TestIdentity::from_seed(2));
    let all = notes(&alice);
    for e in &all {
        assert!(db.store_event(e).await.unwrap());
    }
    let mut want: Vec<String> = all.iter().map(|e| e.id.clone()).collect();
    want.sort();

    // Every page size, with and without flushing in between.
    for page_rows in [1, 7, 25, 40, 41, 500] {
        for budget in [0, usize::MAX] {
            let got = read(db, vec![filter(r#"{"kinds":[1]}"#)], page_rows, budget).await;
            assert_eq!(sorted_ids(&got), want, "page {page_rows}, budget {budget}");
            assert_newest_first(&got);
        }
    }

    // `limit` counts events, wherever the pages end.
    for limit in [0, 1, 7, 8, 26, 39, 40, 100] {
        let got = read(db, vec![filter(&format!(r#"{{"kinds":[1],"limit":{limit}}}"#))], 7, 0).await;
        assert_eq!(got.len(), limit.min(40), "limit {limit}");
        assert_newest_first(&got);
        let distinct: std::collections::HashSet<_> = got.iter().collect();
        assert_eq!(distinct.len(), got.len(), "an event was sent twice at limit {limit}");
    }

    // The filter's own `until` and `since` still bound the pages.
    let got = read(db, vec![filter(&format!(r#"{{"kinds":[1],"since":{},"until":{}}}"#, T0 + 1, T0 + 3))], 2, 0).await;
    assert_eq!(got.len(), 9);
    assert!(got.iter().all(|(t, _)| (T0 + 1..=T0 + 3).contains(t)), "{got:?}");

    // Filters that overlap: each event once, merged newest first.
    let other = note(&bob, "bob's", T0 + 2);
    assert!(db.store_event(&other).await.unwrap());
    let filters = vec![
        filter(&format!(r#"{{"authors":["{}"]}}"#, alice.pubkey)),
        filter(r#"{"kinds":[1]}"#),
        filter(&format!(r#"{{"ids":["{}"]}}"#, all[0].id)),
    ];
    let got = read(db, filters, 7, usize::MAX).await;
    assert_eq!(got.len(), 41);
    assert_newest_first(&got);

    // A search is ranked, not paged: it reads its limit whatever the page size.
    let search = read(db, vec![filter(r#"{"search":"note","limit":30}"#)], 7, 0).await;
    assert_eq!(search.len(), 30);

    // A reader that allows only so many events stops there.
    let mut buffer = AnswerBuffer::new(usize::MAX);
    let bounds = ReadBounds { page_rows: 7, max_events: 10 };
    let ctx = ReadCtx::plain(None);
    let stopped =
        read_stored(db, "s", vec![filter(r#"{"kinds":[1]}"#)], &ctx, bounds, &mut buffer, &mut Vec::<String>::new()).await;
    assert!(matches!(stopped, Err(StoredError::TooMany)), "{stopped:?}");
}

#[tokio::test]
async fn paging_does_not_show_on_postgres() {
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    paging_does_not_show(&Db::Pg(pool)).await;
}

#[cfg(feature = "embedded")]
#[tokio::test]
async fn paging_does_not_show_on_sqlite() {
    let pool = thewired_relay::db::sqlite::connect_memory().await.unwrap();
    paging_does_not_show(&Db::Sqlite(pool)).await;
}

/// What is held for one REQ is bounded by the budget plus one page, however
/// much the filters match.
#[tokio::test]
async fn an_answer_is_sent_in_pieces_no_larger_than_the_budget_and_a_page() {
    use thewired_relay::protocol::outbox::{Outbox, PeerGone};
    /// A client that goes away after its first frame.
    struct OneFrame(usize);
    impl Outbox for OneFrame {
        async fn send(&mut self, _: String) -> Result<(), PeerGone> {
            self.0 += 1;
            if self.0 > 1 { Err(PeerGone) } else { Ok(()) }
        }
    }
    let _serial = SERIAL.lock().await;
    let pool = pg_or_skip!();
    let db = Db::Pg(pool);
    for e in notes(&TestIdentity::from_seed(1)) {
        db.store_event(&e).await.unwrap();
    }
    // The first page already passes the budget, so the read ends there: the
    // rest of the answer is never fetched for a client that is gone.
    let mut buffer = AnswerBuffer::new(100);
    let bounds = ReadBounds { page_rows: 5, max_events: usize::MAX };
    let mut out = OneFrame(0);
    let ctx = ReadCtx::plain(None);
    let got = read_stored(&db, "s", vec![filter(r#"{"kinds":[1]}"#)], &ctx, bounds, &mut buffer, &mut out).await;
    assert!(matches!(got, Err(StoredError::PeerGone)), "{got:?}");
    assert_eq!(out.0, 2);
}
