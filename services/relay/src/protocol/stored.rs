//! Reading stored events for a subscription in bounded pieces.
//!
//! A REQ may ask for 16 filters of 500 events, and an event may be 128 KiB:
//! about a gigabyte if the answer is built before it is sent. Here each filter
//! is read a page at a time ([`FilterPages`]), and what is waiting to be sent
//! is flushed whenever it passes a byte budget ([`AnswerBuffer`]). An answer
//! that fits the budget is still sent newest first across all filters; a
//! larger one is newest first within each flushed piece, which NIP-01 allows
//! (it orders the events of a filter, not of a subscription).

use std::collections::HashSet;

use crate::db::Db;
use crate::nostr::event::Event;
use crate::nostr::filter::Filter;
use crate::nostr::wrap_gate::ReadCtx;
use crate::protocol::live::event_frame;
use crate::protocol::outbox::{Outbox, PeerGone};

/// The most events one filter returns (NIP-11 `max_limit`). The store clamps
/// to the same number.
pub const MAX_LIMIT: i64 = 500;

/// The most events a NIP-50 search returns, whatever limit it asks for. Ranked
/// results cannot be read in pages, so they are in memory together.
const MAX_SEARCH_RESULTS: i64 = 100;

/// How much one [`read_stored`] may read.
#[derive(Debug, Clone, Copy)]
pub struct ReadBounds {
    /// Rows read from the store at a time (`RELAY_REQ_PAGE_ROWS`).
    pub page_rows: i64,
    /// Events after which it stops with [`StoredError::TooMany`].
    pub max_events: usize,
}

/// One filter's stored events, newest first, a page per call.
///
/// The cursor is the `created_at` of the last row, inclusive, because several
/// events can share a second: the next page asks for the rows already returned
/// from that second on top of the page size, and drops them again.
pub struct FilterPages {
    filter: Filter,
    remaining: i64,
    page_rows: i64,
    /// Ids already returned with `created_at` equal to the cursor.
    at_cursor: HashSet<String>,
    /// Rank-ordered results (NIP-50) have no `created_at` cursor to resume
    /// from, so they are one page.
    single_page: bool,
}

impl FilterPages {
    pub fn new(filter: Filter, page_rows: i64) -> Self {
        let page_rows = page_rows.clamp(1, MAX_LIMIT);
        let single_page = filter.search.is_some();
        let max = if single_page { MAX_SEARCH_RESULTS } else { MAX_LIMIT };
        let page_rows = if single_page { max } else { page_rows };
        let remaining = filter.limit.unwrap_or(max).clamp(0, max);
        Self { filter, remaining, page_rows, at_cursor: HashSet::new(), single_page }
    }

    /// The next page, or `None` when the filter is answered.
    pub async fn next_page(&mut self, db: &Db, ctx: &ReadCtx<'_>) -> anyhow::Result<Option<Vec<Event>>> {
        if self.remaining <= 0 {
            return Ok(None);
        }
        let repeated = self.at_cursor.len() as i64;
        let want = self.remaining.min(self.page_rows) + repeated;
        self.filter.limit = Some(want);
        let mut events = db.query_events_ctx(&self.filter, ctx).await?;
        let exhausted = self.single_page || (events.len() as i64) < want;

        events.retain(|e| !self.at_cursor.contains(&e.id));
        // The store may order events of one second differently each time, so a
        // page can hold more new ones than were asked for.
        events.truncate(self.remaining as usize);
        let Some(last) = events.last().map(|e| e.created_at) else {
            self.remaining = 0;
            return Ok(None);
        };
        if self.filter.until != Some(last) {
            self.at_cursor.clear();
        }
        self.at_cursor.extend(events.iter().filter(|e| e.created_at == last).map(|e| e.id.clone()));
        self.filter.until = Some(last);
        self.remaining = if exhausted { 0 } else { self.remaining - events.len() as i64 };
        Ok(Some(events))
    }
}

/// EVENT frames waiting to be sent, and their size.
pub struct AnswerBuffer {
    frames: Vec<(i64, String)>,
    bytes: usize,
    budget: usize,
}

impl AnswerBuffer {
    pub fn new(budget: usize) -> Self {
        Self { frames: Vec::new(), bytes: 0, budget }
    }

    pub fn push(&mut self, sub_id: &str, event: Event) {
        let frame = event_frame(sub_id, &serde_json::to_string(&event).unwrap_or_default());
        self.bytes += frame.len();
        self.frames.push((event.created_at, frame));
    }

    pub fn over_budget(&self) -> bool {
        self.bytes > self.budget
    }

    /// Send everything held, newest first. Each frame is freed as it goes.
    pub async fn flush<O: Outbox>(&mut self, out: &mut O) -> Result<(), PeerGone> {
        let mut frames = std::mem::take(&mut self.frames);
        self.bytes = 0;
        frames.sort_by_key(|(created_at, _)| std::cmp::Reverse(*created_at));
        for (_, frame) in frames {
            out.send(frame).await?;
        }
        Ok(())
    }
}

/// Why an answer stopped before its end.
#[derive(Debug)]
pub enum StoredError {
    /// The store failed. Frames of earlier pages may have been sent already.
    Query(anyhow::Error),
    PeerGone,
    /// More events than the caller allows.
    TooMany,
}

impl From<PeerGone> for StoredError {
    fn from(_: PeerGone) -> Self {
        StoredError::PeerGone
    }
}

/// Read every filter of `sub_id` into `buffer`, each event once, flushing to
/// `out` whenever the buffer passes its budget. Whatever is left in the buffer
/// at the end is the caller's to flush. Returns the number of events.
pub async fn read_stored<O: Outbox>(
    db: &Db,
    sub_id: &str,
    filters: Vec<Filter>,
    ctx: &ReadCtx<'_>,
    bounds: ReadBounds,
    buffer: &mut AnswerBuffer,
    out: &mut O,
) -> Result<usize, StoredError> {
    let mut seen: HashSet<String> = HashSet::new();
    let single = filters.len() == 1;
    let mut count = 0usize;
    for filter in filters {
        let mut pages = FilterPages::new(filter, bounds.page_rows);
        while let Some(events) = pages.next_page(db, ctx).await.map_err(StoredError::Query)? {
            for event in events {
                // One filter never repeats an event; several may overlap.
                if !single && !seen.insert(event.id.clone()) {
                    continue;
                }
                count += 1;
                if count > bounds.max_events {
                    return Err(StoredError::TooMany);
                }
                buffer.push(sub_id, event);
            }
            if buffer.over_budget() {
                buffer.flush(out).await?;
            }
        }
    }
    Ok(count)
}
