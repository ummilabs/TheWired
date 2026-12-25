use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures::{SinkExt, StreamExt};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, watch, Mutex};

use crate::nostr::access;
use crate::nostr::channel_gate;
use crate::nostr::event::{Event, KIND_SPACE_CONFIG_CHANGED};
use crate::nostr::report_gate;
use crate::nostr::wrap_gate::{self, ReadCtx, WrapAuthGate};
use crate::protocol::conn_slots::{client_key, ConnSlot};
use crate::protocol::handler::{self, Resync};
use crate::protocol::live::event_frame;
use crate::protocol::nip42;
use crate::protocol::outbox::{Outbox, PeerGone};
use crate::server::AppState;

/// How long the per-connection space view (memberships + channel limits,
/// [`SpaceViewCache`]) is trusted before we re-query it. The publish-side gate
/// (handler.rs) enforces membership authoritatively per-EVENT, so this cache
/// only governs *receiving*. A 30 s staleness window means someone who was
/// removed keeps receiving for at most 30 s; the events that announce it end
/// the view at once ([`ends_space_caches`], [`moves_reader`]).
/// Refresh is *lazy* — only triggered when an h-tagged event is about to be
/// forwarded — so idle connections do not poll the DB.
const MEMBERSHIP_TTL: Duration = Duration::from_secs(30);

/// After a failed space-view refresh, how long to wait before the next try
/// (so a database outage costs one query per socket per interval, not one per
/// live event). For a nudge about a space the view does not list, also how old
/// it is before it is read again, and how long ago the space may have gone from
/// it ([`hears_of_space`]).
const SPACE_VIEW_RETRY: Duration = Duration::from_secs(5);

/// One socket's view of its reader's spaces, for live delivery: the groups
/// they belong to and their channel limits there (`nostr::channel_gate`).
/// Both come from ONE statement and are only ever replaced together, so the
/// limits a live event is judged with always describe the same moment as the
/// membership set it is judged with. (Kept apart, a socket could pair "member
/// of S" with limits read before the join — or after a leave — and pass S's
/// hidden channels.)
#[derive(Default)]
struct SpaceViewCache {
    memberships: HashSet<String>,
    limits: channel_gate::ChannelLimits,
    /// When the view was read; `None` while unknown or ended early.
    refreshed_at: Option<Instant>,
    /// `memberships` has been read, however long ago. Ending the view leaves it.
    read_before: bool,
    /// Groups that a later read no longer listed, with the time of that read.
    left: HashMap<String, Instant>,
    /// No new attempt before this, after a failure.
    retry_at: Option<Instant>,
}

impl SpaceViewCache {
    /// The view, or `None` while it has never been read (or was ended).
    fn known(&self) -> Option<(&HashSet<String>, &channel_gate::ChannelLimits)> {
        self.refreshed_at.map(|_| (&self.memberships, &self.limits))
    }

    /// The groups the reader belonged to at the last read, even one that was
    /// ended since; `at_auth` stands in until there has been one.
    fn last_memberships<'a>(&'a self, at_auth: &'a HashSet<String>) -> &'a HashSet<String> {
        if self.read_before { &self.memberships } else { at_auth }
    }

    /// Did the reader belong to this group until a read a moment ago?
    fn just_left(&self, group_id: &str) -> bool {
        self.left.get(group_id).is_some_and(|read_at| read_at.elapsed() < SPACE_VIEW_RETRY)
    }

    /// Ends the view: the next space event reads it again.
    fn end(&mut self) {
        self.refreshed_at = None;
        self.retry_at = None;
    }
}

/// Re-read the reader's space view when it is unknown or older than
/// [`MEMBERSHIP_TTL`]. Lazy: only when a space event is about to be
/// forwarded, so idle sockets do not poll the database. A failed read keeps
/// the old view (still self-consistent) and waits [`SPACE_VIEW_RETRY`]; until
/// the first read succeeds the caller holds back space events, so a database
/// hiccup never opens a hidden channel.
async fn maybe_refresh_space_view(
    state: &Arc<AppState>,
    authed_pubkey: &Option<String>,
    at_auth: &HashSet<String>,
    cache: &mut SpaceViewCache,
) {
    let Some(pk) = authed_pubkey else { return };
    if cache.refreshed_at.is_some_and(|t| t.elapsed() < MEMBERSHIP_TTL) {
        return;
    }
    refresh_space_view(state, pk, at_auth, cache).await;
}

/// Re-read the space view, unless a read failed a moment ago.
async fn refresh_space_view(
    state: &Arc<AppState>,
    pk: &str,
    at_auth: &HashSet<String>,
    cache: &mut SpaceViewCache,
) {
    if cache.retry_at.is_some_and(|t| Instant::now() < t) {
        return;
    }
    match state.pool.live_space_view(pk).await {
        Ok((memberships, limits)) => {
            let now = Instant::now();
            let gone: Vec<String> = cache.last_memberships(at_auth).difference(&memberships).cloned().collect();
            cache.left.retain(|_, read_at| now.duration_since(*read_at) < SPACE_VIEW_RETRY);
            cache.left.extend(gone.into_iter().map(|group_id| (group_id, now)));
            cache.memberships = memberships;
            cache.limits = limits;
            cache.refreshed_at = Some(now);
            cache.read_before = true;
            cache.retry_at = None;
        }
        Err(e) => {
            cache.retry_at = Some(Instant::now() + SPACE_VIEW_RETRY);
            tracing::warn!(
                pubkey = &pk[..12.min(pk.len())],
                error = %e,
                "Space view refresh failed; keeping the previous one"
            );
        }
    }
}

/// Does this reader get a nudge about a space that one of their subscriptions
/// asks for? The members of the space do, and the ingest role. The last read
/// decides, however old it is, and so does the one before for a moment: a space
/// that was just deleted has no members in the database any more, and they are
/// the ones to tell. (Someone who was removed may hear of it a little longer; a
/// nudge carries no data.) A space it does not list may have been joined since,
/// so the view is read again, unless it is less than [`SPACE_VIEW_RETRY`] old
/// and nothing has ended it.
async fn hears_of_space(
    state: &Arc<AppState>,
    nudge: &Event,
    ctx: &ReadCtx<'_>,
    at_auth: &HashSet<String>,
    view: &mut SpaceViewCache,
) -> bool {
    let Some(pk) = ctx.authed else { return false };
    let spaces = nudge.get_tag_values("d");
    let in_one = |view: &SpaceViewCache| {
        spaces.iter().any(|d| view.last_memberships(at_auth).contains(d) || view.just_left(d))
    };
    if ctx.serve_all_spaces || in_one(view) {
        return true;
    }
    if view.refreshed_at.is_some_and(|t| t.elapsed() < SPACE_VIEW_RETRY) {
        return false;
    }
    refresh_space_view(state, pk, at_auth, view).await;
    in_one(view)
}

/// Does this event tell a reader in `memberships` to drop their caches? Roles,
/// channels and members all decide what a reader may see, so the backend's
/// nudge about one of their spaces ends the view early.
fn ends_space_caches(state: &AppState, event: &Event, memberships: &HashSet<String>) -> bool {
    event.kind == KIND_SPACE_CONFIG_CHANGED
        && state.config.is_ingest(&event.pubkey)
        && event.get_tag_values("d").iter().any(|d| memberships.contains(d))
}

/// Did this event put `reader` into a relay group or take them out of one
/// (NIP-29: added, removed, joined, left)? The relay applies such an event
/// before it broadcasts it, so the reader's space view is out of date from
/// here on. The nudge above is for the backend's own spaces only.
fn moves_reader(event: &Event, reader: Option<&str>) -> bool {
    match (event.kind, reader) {
        (9000 | 9001, Some(pk)) => event.get_tag_values("p").iter().any(|p| p == pk),
        (9021 | 9022, Some(pk)) => event.pubkey == pk,
        _ => false,
    }
}

/// Maximum incoming WebSocket message size (128 KiB). Enforced at the upgrade
/// (`server.rs`: tungstenite message AND frame cap, so an oversized frame is
/// refused before it is buffered — the library default was 64 MiB per
/// message, security audit 2026-10) and re-checked here. Advertised as NIP-11
/// `max_message_length`.
pub(crate) const MAX_MESSAGE_SIZE: usize = 128 * 1024;

/// Has a socket gone quiet for longer than the configured idle timeout? A zero
/// timeout disables the check. Any inbound frame (text, pong, even a client
/// ping) counts as activity; server-sent frames do not — a peer whose phone
/// was backgrounded keeps *receiving* nothing and *sending* nothing, and that
/// is exactly the socket we want to reclaim.
fn idle_expired(last_activity: Instant, idle_timeout: Duration) -> bool {
    idle_timeout > Duration::ZERO && last_activity.elapsed() >= idle_timeout
}

/// How many pings must have gone out since the last inbound frame before an
/// idle socket is reaped: every ping the idle period has room for, except the
/// one that falls on its boundary. A client that is only *receiving* (a long
/// REQ backlog streamed to a slow link) never gets pinged while the stream is
/// in flight — the connection task is busy writing — so with this guard the
/// reaper cannot cut it on the first tick after the stream ends. A dead peer
/// still goes: pings to it are written (into the socket buffer) on every tick
/// and never answered.
fn pings_before_reap(idle_timeout: Duration, ping_every: Duration) -> u32 {
    let ping_every = ping_every.max(Duration::from_millis(1));
    let fits = idle_timeout.as_millis().div_ceil(ping_every.as_millis()) as u32;
    fits.saturating_sub(1).max(1)
}

/// Reap only when the socket has been silent past the timeout AND the pings
/// that silence should have drawn an answer to were actually sent.
fn should_reap(last_activity: Instant, idle_timeout: Duration, ping_every: Duration, pings_unanswered: u32) -> bool {
    idle_expired(last_activity, idle_timeout) && pings_unanswered >= pings_before_reap(idle_timeout, ping_every)
}

/// The message type of an inbound frame (`["EVENT", …]` → `EVENT`) read
/// without parsing the whole JSON, so the rate limiter can classify a frame
/// before paying for it. `None` for anything that is not an array opening
/// with a plain string.
pub fn frame_type(text: &str) -> Option<&str> {
    let rest = text.trim_start().strip_prefix('[')?.trim_start().strip_prefix('"')?;
    let end = rest.find('"')?;
    let t = &rest[..end];
    (!t.is_empty() && !t.contains('\\')).then_some(t)
}

/// AUTH frames a not-yet-authenticated connection may send uncounted. A real
/// client needs one, maybe a retry while its signer wakes; past this the
/// frames count like any other, so a flood of (cheaply rejected) AUTHs still
/// pays its way.
pub const FREE_AUTH_FRAMES: u32 = 8;

/// Which inbound frames count toward the per-connection rate budget. Frames
/// that cost the relay a write or a query (EVENT, REQ, NEG-OPEN), a NEG-MSG
/// (a reconciliation round over up to 20 000 ids) and anything unparseable
/// count. CLOSE and NEG-CLOSE do not — they only free resources, so refusing
/// them can never relieve pressure. AUTH is exempt only while `auth_exempt`:
/// the connection is not yet authenticated (it needs AUTH to *read* at all)
/// and has not used its [`FREE_AUTH_FRAMES`]. Once authenticated, every AUTH
/// is a Schnorr verify plus a membership query against a challenge that is
/// constant for the connection, so a replayed one must count.
pub fn counts_toward_rate_limit(frame_type: Option<&str>, auth_exempt: bool) -> bool {
    match frame_type {
        Some("CLOSE" | "NEG-CLOSE") => false,
        Some("AUTH") => !auth_exempt,
        _ => true,
    }
}

/// The machine-readable prefix of every rate-limit answer (OK / CLOSED /
/// NEG-ERR / NOTICE). Clients treat it as retryable with backoff.
pub const RATE_LIMITED: &str = "rate-limited: slow down";

/// What a refused frame gets: the answer frame, and for a REQ the sub id the
/// client was just told is CLOSED — an earlier subscription under that id
/// must stop streaming too, or the client hears "closed" while events keep
/// arriving.
#[derive(Debug, PartialEq, Eq)]
pub struct Refusal {
    pub reply: String,
    pub closed_sub: Option<String>,
}

/// The answer for a counted frame the limiter refused — the frame is NOT
/// processed, but the client is told so it can retry instead of timing out:
/// `["OK", id, false, "rate-limited: …"]` for an EVENT (the wrap was not
/// stored), `["CLOSED", sub, "rate-limited: …"]` for a REQ (the subscription
/// was not registered), `["NEG-ERR", sub, "rate-limited: …"]` for a NEG-OPEN
/// or NEG-MSG. `None` when the frame has nothing to answer to (the per-window
/// NOTICE is all it gets).
pub fn rate_limited_reply(text: &str) -> Option<Refusal> {
    let msg: serde_json::Value = serde_json::from_str(text).ok()?;
    let kind = msg.get(0)?.as_str()?;
    let mut closed_sub = None;
    let frame = match kind {
        "EVENT" => {
            let id = msg.get(1)?.get("id")?.as_str()?;
            serde_json::json!(["OK", id, false, RATE_LIMITED])
        }
        "REQ" => {
            let sub = msg.get(1)?.as_str()?;
            closed_sub = Some(sub.to_string());
            serde_json::json!(["CLOSED", sub, RATE_LIMITED])
        }
        "NEG-OPEN" | "NEG-MSG" => serde_json::json!(["NEG-ERR", msg.get(1)?.as_str()?, RATE_LIMITED]),
        _ => return None,
    };
    Some(Refusal { reply: frame.to_string(), closed_sub })
}

/// Does this IP get the cold-start allowance? Only the first connection it
/// opens within a rate window does; `last_connect` is stamped either way and
/// pruned of entries older than a window.
pub fn grant_cold_start(
    last_connect: &mut std::collections::HashMap<std::net::IpAddr, Instant>,
    ip: std::net::IpAddr,
    now: Instant,
    window: Duration,
) -> bool {
    last_connect.retain(|_, t| now.duration_since(*t) < window);
    last_connect.insert(ip, now).is_none()
}

/// Fixed-window per-connection rate limiter over *counted* frames (see
/// [`counts_toward_rate_limit`]). The first window after connect gets the
/// larger `cold_max` allowance: the desktop client re-opens every
/// subscription at once on (re)connect — well over 100 REQs plus NIP-77 chunk
/// REQ/CLOSE pairs — and refusing those made the inbox stay empty.
pub struct RateLimiter {
    window: Duration,
    max: u32,
    cold_max: u32,
    connected_at: Instant,
    window_start: Instant,
    counted: u32,
}

/// What the limiter says about one counted frame.
#[derive(Debug, PartialEq, Eq)]
pub enum RateVerdict {
    Allowed,
    /// Refused; `first` is true for the first refusal in this window (send the
    /// one NOTICE then).
    Refused { first: bool },
}

impl RateLimiter {
    pub fn new(window: Duration, max: u32, cold_max: u32, now: Instant) -> Self {
        Self {
            window: window.max(Duration::from_secs(1)),
            max,
            cold_max: cold_max.max(max),
            connected_at: now,
            window_start: now,
            counted: 0,
        }
    }

    /// A zero `max` disables limiting.
    pub fn enabled(&self) -> bool {
        self.max > 0
    }

    /// The allowance in force at `now`: the cold-start one during the first
    /// window after connect, the steady-state one after.
    pub fn limit_at(&self, now: Instant) -> u32 {
        if now.duration_since(self.connected_at) < self.window {
            self.cold_max
        } else {
            self.max
        }
    }

    /// Count one frame at `now`.
    pub fn count(&mut self, now: Instant) -> RateVerdict {
        if now.duration_since(self.window_start) >= self.window {
            self.window_start = now;
            self.counted = 0;
        }
        self.counted = self.counted.saturating_add(1);
        let limit = self.limit_at(now);
        if self.counted > limit {
            RateVerdict::Refused { first: self.counted == limit + 1 }
        } else {
            RateVerdict::Allowed
        }
    }
}

/// Longest request-header value kept for a log line.
pub const LOG_HEADER_MAX_CHARS: usize = 120;

/// A request header as it may appear in a log line. The value comes from an
/// untrusted client, so only printable ASCII is kept (header values are ASCII
/// by specification; control characters and anything else that could dress up
/// a log line are dropped) and at most [`LOG_HEADER_MAX_CHARS`] of it. `None`
/// when the header is missing or nothing printable is left.
pub fn header_for_log(headers: &axum::http::HeaderMap, name: &str) -> Option<String> {
    let kept: String = headers
        .get(name)?
        .as_bytes()
        .iter()
        .copied()
        .filter(|b| (0x20..=0x7e).contains(b))
        .map(char::from)
        .skip_while(|c| *c == ' ')
        .take(LOG_HEADER_MAX_CHARS)
        .collect();
    let kept = kept.trim_end();
    (!kept.is_empty()).then(|| kept.to_string())
}

/// What the upgrade request says about the client, for the two log lines a
/// connection writes. A missing header is left out of the line.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ClientHeaders {
    pub user_agent: Option<String>,
    /// Set by browsers; a native client usually sends none.
    pub origin: Option<String>,
    /// `Cf-Worker`: the zone a request made from a Cloudflare Worker belongs to.
    pub cf_worker: Option<String>,
}

impl ClientHeaders {
    pub fn from_headers(headers: &axum::http::HeaderMap) -> Self {
        Self {
            user_agent: header_for_log(headers, "user-agent"),
            origin: header_for_log(headers, "origin"),
            cf_worker: header_for_log(headers, "cf-worker"),
        }
    }
}

/// Bytes sent on one connection before it is worth a log line of its own
/// while still open; the next line comes at ten times that, and so on.
pub const HEAVY_CONNECTION_FIRST_MARK: u64 = 100_000_000;

/// Payload bytes of the text frames sent on one connection, and the next
/// total at which the connection is reported as heavy. Counting is separate
/// from reporting so a burst of frames is counted without a decision per
/// frame; the connection loop asks [`take_passed_mark`](Self::take_passed_mark)
/// once per turn.
#[derive(Debug)]
pub struct SentBytes {
    total: u64,
    next_mark: Option<u64>,
}

impl Default for SentBytes {
    fn default() -> Self {
        Self { total: 0, next_mark: Some(HEAVY_CONNECTION_FIRST_MARK) }
    }
}

impl SentBytes {
    pub fn add(&mut self, len: usize) {
        self.total = self.total.saturating_add(len as u64);
    }

    pub fn total(&self) -> u64 {
        self.total
    }

    /// The highest mark the total has passed since the last call, if any.
    /// Each mark is returned once, so a connection writes one line per
    /// tenfold step however many frames it took to get there.
    pub fn take_passed_mark(&mut self) -> Option<u64> {
        let mut passed = None;
        while let Some(mark) = self.next_mark {
            if self.total < mark {
                break;
            }
            passed = Some(mark);
            self.next_mark = mark.checked_mul(10);
        }
        passed
    }
}

type WsSink = futures::stream::SplitSink<WebSocket, Message>;

/// The sending half of one socket. Every frame the relay writes goes through
/// it, so every write is bounded by `RELAY_WS_SEND_TIMEOUT_SECS`: a client that
/// stops reading fills its socket buffer and then holds this task, a database
/// answer and its place in the live channel for as long as it likes. After a
/// write fails or times out nothing more is written.
struct WsOut {
    sink: WsSink,
    /// `None` waits for the client as long as it takes.
    timeout: Option<Duration>,
    stopping: watch::Receiver<bool>,
    sent: SentBytes,
    /// EVENT frames sent: stored events answering a REQ, live ones, resyncs.
    events_sent: u64,
    broken: bool,
    timed_out: bool,
}

impl WsOut {
    fn new(sink: WsSink, timeout_secs: u64, stopping: watch::Receiver<bool>) -> Self {
        Self {
            sink,
            timeout: (timeout_secs > 0).then(|| Duration::from_secs(timeout_secs)),
            stopping,
            sent: SentBytes::default(),
            events_sent: 0,
            broken: false,
            timed_out: false,
        }
    }

    async fn send_message(&mut self, message: Message) -> Result<(), PeerGone> {
        if self.broken {
            return Err(PeerGone);
        }
        let write = self.sink.send(message);
        let written = match self.timeout {
            None => write.await.is_ok(),
            Some(limit) => match tokio::time::timeout(limit, write).await {
                Ok(result) => result.is_ok(),
                Err(_) => {
                    self.timed_out = true;
                    false
                }
            },
        };
        if !written {
            self.broken = true;
            return Err(PeerGone);
        }
        Ok(())
    }

    /// Say goodbye. Best effort: the socket is about to be dropped.
    async fn close(&mut self, frame: Option<(u16, &'static str)>) {
        let frame = frame.map(|(code, reason)| CloseFrame { code, reason: reason.into() });
        let _ = self.send_message(Message::Close(frame)).await;
    }

    /// Close a socket that cannot keep up: a NOTICE the client logs, then a
    /// 1013 (Try Again Later) close so its reconnect logic re-REQs.
    async fn close_too_slow(&mut self) {
        let notice = serde_json::json!(["NOTICE", "resync: too slow, reconnect"]).to_string();
        let _ = self.send(notice).await;
        self.close(Some((1013, "slow consumer: reconnect and re-REQ"))).await;
    }
}

impl Outbox for WsOut {
    async fn send(&mut self, frame: String) -> Result<(), PeerGone> {
        let is_event = is_event_frame(&frame);
        // A long answer ends where it is when the relay stops; the client
        // gets no EOSE for it and asks again after it reconnects.
        if is_event && *self.stopping.borrow() {
            return Err(PeerGone);
        }
        let len = frame.len();
        self.send_message(Message::Text(frame.into())).await?;
        self.sent.add(len);
        if is_event {
            self.events_sent += 1;
        }
        Ok(())
    }
}

/// Is this outgoing frame an `["EVENT", <sub>, …]`?
fn is_event_frame(frame: &str) -> bool {
    frame.starts_with(r#"["EVENT","#)
}

/// More resync frames than this and the connection missed more than it can
/// plausibly drain on top of what it is already behind on: close it (1013)
/// instead of pushing a resync it will lag through again.
const RESYNC_MAX_FRAMES: usize = 2048;

/// After the relay's own close frame, how long to read on for the client's.
/// Dropping a socket with unread input resets it, and the client may then
/// never see why it was closed.
const CLOSE_HANDSHAKE_WAIT: Duration = Duration::from_secs(1);

/// Visibility check for broadcast events (no per-broadcast DB query), with
/// the DM wire contract's gift-wrap gate and NIP-40 expiration applied:
///   0. Expired events are never forwarded; a kind-1059 wrap goes only to
///      its authenticated recipient (or the ingest role / non-enforcing gate);
///      a kind-1984 report only to its authenticated author (or the ingest role).
/// Then the ordinary rules:
/// Order:
///   1. Public events (no visibility, no h-tag) → visible to everyone.
///   2. Unauthenticated clients → never see protected events.
///   3. Author always sees own events.
///   4. People an event is shared with by name see it (`nostr::access`).
///   5. h-tagged (space-scoped) events: visible if the authed pubkey is a
///      member of ANY listed space, per the cached set populated on AUTH from
///      `app.space_members`. Without this, members of a space never receive
///      live broadcasts of kind:9 from other members — only history via
///      REQ — so chat appears frozen until you switch and re-enter.
#[cfg(test)]
fn is_event_visible_to(
    event: &Event,
    authed_pubkey: &Option<String>,
    space_memberships: &HashSet<String>,
) -> bool {
    let ctx = ReadCtx::plain(authed_pubkey.as_deref());
    is_event_visible_to_ctx(event, &ctx, space_memberships)
}

fn is_event_visible_to_ctx(
    event: &Event,
    ctx: &ReadCtx<'_>,
    space_memberships: &HashSet<String>,
) -> bool {
    if wrap_gate::is_expired(event, ctx.now) {
        return false;
    }
    if !wrap_gate::wrap_visible(event, ctx) {
        return false;
    }
    if !report_gate::report_visible(event, ctx) {
        return false;
    }
    // The shared read policy (nostr::access): author / role-aware p-tag grant
    // / any-of membership for h-only events. The per-connection membership
    // cache stands in for the DB lookup the stored-query SQL does; the ingest
    // role (`serve_all_spaces`) counts as a member of every space.
    access::is_visible_to(event, ctx.authed, |h_tags| {
        ctx.serve_all_spaces || h_tags.iter().any(|h| space_memberships.contains(h))
    })
}

/// The subscriptions of a connection that receive `event` live: every one a
/// filter matches — except, under `RELAY_FIREHOSE_POLICY=community`, that a
/// firehose filter (`nostr::firehose`) does not count for an author outside
/// the community unless the reader is that author (or holds the ingest role,
/// whose context carries policy `all`). A subscription whose targeted filter
/// (author, mention, thread…) matches is still served, so the live path
/// agrees with the stored one.
pub fn live_matching_subs(
    state: &AppState,
    subs: &crate::protocol::subscription::SubscriptionManager,
    event: &Event,
    ctx: &ReadCtx<'_>,
) -> Vec<String> {
    if state.firehose_serves_ctx(&event.pubkey, ctx) {
        subs.matching_subs(event)
    } else {
        subs.matching_subs_where(event, |f| !crate::nostr::firehose::is_firehose(f))
    }
}

/// Per-client WebSocket connection handler. `addr` is the socket's peer (the
/// proxy, behind one); `client_ip` is the address the connection is counted
/// and logged under, and `client` what its upgrade request said about it.
///
/// A connection writes two info lines, `Client connected` and `Client
/// disconnected`; the second carries what it was sent and what the gates
/// decided for it. No line is written per frame or per event: a decision that
/// repeats is counted and reported there.
pub async fn handle_connection(
    socket: WebSocket,
    state: Arc<AppState>,
    mut slot: ConnSlot,
    addr: SocketAddr,
    client_ip: std::net::IpAddr,
    client: ClientHeaders,
) {
    let (sink, mut receiver) = socket.split();
    let mut stopping = state.runtime.stopping.subscribe();
    let mut out = WsOut::new(sink, state.config.ws_send_timeout_secs, stopping.clone());

    // Per-address connection cap (docs/DM_WIRE_CONTRACT.md §7.6). Counted on
    // the proxy-resolved client IP; the slot gives the place back when dropped.
    if !slot.claim_address(client_ip) {
        state.metrics.ip_connections_refused.fetch_add(1, Ordering::Relaxed);
        tracing::warn!(remote = %addr, client = %client_ip, "Connection cap reached for IP");
        let notice = r#"["NOTICE","rate-limited: too many connections from your address"]"#;
        let _ = out.send(notice.to_string()).await;
        out.close(None).await;
        return;
    }

    let mut broadcast_rx = state.broadcast_tx.subscribe();
    let conn_count = state.active_connections.load(Ordering::Relaxed);
    let connected_at = std::time::Instant::now();
    let mut events_received: u64 = 0;
    // Gate decisions made for this connection; reported once, on disconnect.
    let mut gates = handler::GateTally::default();

    tracing::info!(
        remote = %addr,
        client = %client_ip,
        user_agent = client.user_agent.as_deref(),
        origin = client.origin.as_deref(),
        cf_worker = client.cf_worker.as_deref(),
        connections = conn_count,
        "Client connected"
    );

    let subscriptions = Arc::new(Mutex::new(
        crate::protocol::subscription::SubscriptionManager::new(),
    ));
    let mut authed_pubkey: Option<String> = None;
    // Groups the reader belongs to, as AUTH read them. Live delivery judges
    // space events with `space_view` instead (memberships and channel limits
    // read together); this set only stands in until that is first read.
    let mut space_memberships: HashSet<String> = HashSet::new();
    let mut space_view = SpaceViewCache::default();
    // Per-connection rate window — always on; nothing else limits WebSocket
    // traffic (the Caddy proxy routes the relay around the gateway).
    let rate_window = Duration::from_secs(state.config.rate_window_secs.max(1));
    let cold_start = {
        let mut m = state.ip_last_connect.lock().unwrap_or_else(|e| e.into_inner());
        grant_cold_start(&mut m, client_key(client_ip), Instant::now(), rate_window)
    };
    let mut limiter = RateLimiter::new(
        rate_window,
        state.config.rate_max_msgs,
        if cold_start { state.config.rate_cold_start_max_msgs } else { state.config.rate_max_msgs },
        Instant::now(),
    );
    // AUTH frames sent before authenticating (see `FREE_AUTH_FRAMES`).
    let mut auth_frames_unauthed: u32 = 0;
    // Broadcast lag: when this connection last had to be resynced from storage,
    // and the last moment (unix seconds) its receiver was known to be caught
    // up — the start of the window a resync has to cover. "Caught up" means the
    // channel held nothing unread, not merely that a recv succeeded: a receiver
    // draining a backlog is behind by everything still queued, and a lag then
    // skips events stored before that recv.
    let mut last_resync_at: Option<Instant> = None;
    let mut last_kept_up_at: i64 = wrap_gate::unix_now();
    // A connection whose receiver lags twice within this window is too slow
    // to keep up even after a resync; it is closed with a reason so the client
    // reconnects and re-REQs on its own schedule instead of being fed a second
    // resync it cannot drain either.
    let resync_cooldown = Duration::from_secs(state.config.resync_cooldown_secs);
    let auth_challenge = nip42::generate_challenge();
    // Keepalive: ping on a timer and drop sockets that stay silent. A socket
    // the OS killed under a backgrounded app never sends a FIN, so without
    // this it would hold a `max_conns_per_ip` slot until TCP keepalive gives
    // up (often >10 min) — long enough to lock a user out of their own cap.
    let ping_enabled = state.config.ws_ping_interval_secs > 0;
    let ping_every = Duration::from_secs(state.config.ws_ping_interval_secs.max(1));
    let idle_timeout = Duration::from_secs(state.config.ws_idle_timeout_secs);
    let mut last_activity: Instant = Instant::now();
    // Pings sent since the last inbound frame (see `pings_before_reap`).
    let mut pings_unanswered: u32 = 0;
    let mut ping_tick = tokio::time::interval_at(tokio::time::Instant::now() + ping_every, ping_every);
    ping_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    // Send NIP-42 AUTH challenge on connect
    let auth_msg = format!(r#"["AUTH","{}"]"#, auth_challenge);
    let _ = out.send(auth_msg).await;

    'connection: loop {
        // A connection that has been sent a lot says so while it is still
        // open: one line at the first mark and one per tenfold step after.
        if let Some(mark) = out.sent.take_passed_mark() {
            tracing::warn!(
                remote = %addr,
                client = %client_ip,
                user_agent = client.user_agent.as_deref(),
                origin = client.origin.as_deref(),
                cf_worker = client.cf_worker.as_deref(),
                authed = authed_pubkey.is_some(),
                duration_secs = connected_at.elapsed().as_secs(),
                events_sent = out.events_sent,
                bytes_sent = out.sent.total(),
                mark_bytes = mark,
                "Connection passed a sent-bytes mark"
            );
        }
        tokio::select! {
            // The relay is stopping: tell the client, so it reconnects right
            // away instead of finding a dead socket.
            _ = async { let _ = stopping.wait_for(|stop| *stop).await; } => break,

            // Handle incoming WebSocket messages from the client
            ws_msg = receiver.next() => {
                if let Some(Ok(_)) = &ws_msg {
                    last_activity = Instant::now();
                    pings_unanswered = 0;
                }
                match ws_msg {
                    Some(Ok(Message::Text(text))) => {
                        if text.len() > MAX_MESSAGE_SIZE {
                            let notice = format!(
                                r#"["NOTICE","message too large: {} bytes (max {})"]"#,
                                text.len(), MAX_MESSAGE_SIZE
                            );
                            if out.send(notice).await.is_err() {
                                break;
                            }
                            continue;
                        }
                        // Rate limit on counted frames. A refused frame is NOT
                        // processed, but it is always answered (OK false /
                        // CLOSED / NEG-ERR with the `rate-limited:` prefix) so
                        // the client retries with backoff instead of timing
                        // out on a wrap that was never stored or believing a
                        // REQ that was never registered. One NOTICE per window.
                        let kind = frame_type(&text);
                        let auth_exempt = authed_pubkey.is_none() && auth_frames_unauthed < FREE_AUTH_FRAMES;
                        if kind == Some("AUTH") && authed_pubkey.is_none() {
                            auth_frames_unauthed = auth_frames_unauthed.saturating_add(1);
                        }
                        if limiter.enabled() && counts_toward_rate_limit(kind, auth_exempt) {
                            if let RateVerdict::Refused { first } = limiter.count(Instant::now()) {
                                state.metrics.rate_limited_frames.fetch_add(1, Ordering::Relaxed);
                                if first {
                                    tracing::info!(
                                        remote = %addr,
                                        client = %client_ip,
                                        limit = limiter.limit_at(Instant::now()),
                                        "Rate limit reached; refusing counted frames for the rest of the window"
                                    );
                                    let notice = serde_json::json!(["NOTICE", RATE_LIMITED]).to_string();
                                    if out.send(notice).await.is_err() {
                                        break;
                                    }
                                }
                                if let Some(refusal) = rate_limited_reply(&text) {
                                    if let Some(sub_id) = &refusal.closed_sub {
                                        subscriptions.lock().await.remove(sub_id);
                                    }
                                    if out.send(refusal.reply).await.is_err() {
                                        break;
                                    }
                                }
                                continue;
                            }
                        }
                        events_received += 1;
                        let authed_before = authed_pubkey.clone();
                        let answered = handler::handle_message_into(
                            &text,
                            &state,
                            &subscriptions,
                            &mut authed_pubkey,
                            &mut space_memberships,
                            &auth_challenge,
                            &state.broadcast_tx,
                            &mut gates,
                            &mut out,
                        )
                        .await;
                        if answered.is_err() {
                            break;
                        }
                        // Another identity: its space view is read afresh. (A
                        // re-AUTH as the same pubkey keeps the view, which is
                        // still one consistent snapshot.)
                        if authed_pubkey != authed_before {
                            space_view = SpaceViewCache::default();
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    // A transport-level error (a frame over the size cap, a
                    // protocol violation): the stream is unusable, so end the
                    // connection rather than spin on repeated errors.
                    Some(Err(e)) => {
                        tracing::debug!(remote = %addr, client = %client_ip, error = %e, "WebSocket error; closing");
                        out.close(None).await;
                        break;
                    }
                    _ => {}
                }
            }

            // Keepalive tick: reclaim a silent socket, else ping it.
            _ = ping_tick.tick(), if ping_enabled => {
                if should_reap(last_activity, idle_timeout, ping_every, pings_unanswered) {
                    tracing::info!(
                        remote = %addr,
                        client = %client_ip,
                        idle_secs = last_activity.elapsed().as_secs(),
                        pings_unanswered,
                        "Dropping idle connection"
                    );
                    out.close(None).await;
                    break;
                }
                if out.send_message(Message::Ping(axum::body::Bytes::new())).await.is_err() {
                    break;
                }
                pings_unanswered = pings_unanswered.saturating_add(1);
                // A reconciliation gets no longer than the connection itself.
                // (`closed:` is NIP-77's word for one the relay ended.)
                if idle_timeout > Duration::ZERO {
                    let ended = subscriptions.lock().await.neg_close_idle(idle_timeout);
                    for sub_id in ended {
                        let frame = serde_json::json!(["NEG-ERR", sub_id, "closed: idle for too long"]);
                        if out.send(frame.to_string()).await.is_err() {
                            break 'connection;
                        }
                    }
                }
                // A quiet relay sends no broadcasts to stamp the watermark on.
                if broadcast_rx.is_empty() {
                    last_kept_up_at = wrap_gate::unix_now();
                }
            }

            // Handle broadcast events from other connections
            broadcast_result = broadcast_rx.recv() => {
                match broadcast_result {
                    Ok(event) => {
                        if broadcast_rx.is_empty() {
                            last_kept_up_at = wrap_gate::unix_now();
                        }
                        // The backend's nudge for one of the reader's spaces,
                        // or their own move in or out of a relay group, ends
                        // their space view early.
                        let memberships_now = space_view.known().map_or(&space_memberships, |(m, _)| m);
                        if ends_space_caches(&state, &event, memberships_now)
                            || moves_reader(&event, authed_pubkey.as_deref())
                        {
                            space_view.end();
                        }
                        let ctx = handler::read_ctx(&state, &authed_pubkey);
                        let space_event = !event.get_tag_values("h").is_empty();
                        if space_event && !ctx.serve_all_spaces && ctx.authed.is_some() {
                            // Space events are judged with one snapshot: the
                            // groups the reader belongs to and the channels
                            // they may not view there (nostr::channel_gate),
                            // re-read lazily so a kicked member stops receiving
                            // within MEMBERSHIP_TTL. Held back while unknown.
                            maybe_refresh_space_view(&state, &authed_pubkey, &space_memberships, &mut space_view).await;
                            let Some((memberships, limits)) = space_view.known() else {
                                continue;
                            };
                            if !is_event_visible_to_ctx(&event, &ctx, memberships)
                                || !channel_gate::channel_visible(&event, limits)
                            {
                                continue;
                            }
                        } else if !is_event_visible_to_ctx(&event, &ctx, &space_memberships) {
                            // Visibility check: don't send protected events to unauthorized clients
                            continue;
                        }
                        // Shadowed author (migration 008): only they see it live.
                        if crate::nostr::moderation_gate::hidden_by_shadow(event.kind)
                            && state.is_shadowed_for(&event.pubkey, ctx.authed)
                        {
                            continue;
                        }
                        let subs = subscriptions.lock().await;
                        let matching = live_matching_subs(&state, &subs, &event, &ctx);
                        drop(subs);
                        // It has no `h` tag, so the checks above let it pass.
                        if event.kind == KIND_SPACE_CONFIG_CHANGED
                            && !matching.is_empty()
                            && !hears_of_space(&state, &event, &ctx, &space_memberships, &mut space_view).await
                        {
                            continue;
                        }

                        // Gate in `warn` mode: a wrap about to be sent to a
                        // connection `enforce` would not serve it to. Counted
                        // (per connection and relay-wide), never logged per
                        // wrap: a busy relay forwards wraps all day, and a
                        // line for each crowds everything else out of the log.
                        if !matching.is_empty()
                            && event.kind == wrap_gate::KIND_GIFT_WRAP
                            && state.config.wrap_auth_gate == WrapAuthGate::Warn
                        {
                            // The ingest role reads every wrap in every mode.
                            let ingest = ctx.authed.is_some_and(|pk| state.config.is_ingest(pk));
                            if !wrap_gate::wrap_visible(&event, &ReadCtx { serve_all_wraps: ingest, ..ctx }) {
                                gates.live_wraps_would_deny += 1;
                                state.metrics.wrap_gate_would_deny.fetch_add(1, Ordering::Relaxed);
                            }
                        }

                        for sub_id in matching {
                            if out.send(event_frame(&sub_id, event.json())).await.is_err() {
                                break 'connection;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        // This connection fell more than the channel capacity
                        // behind the live fan-out (it was busy streaming a
                        // backlog to a slow socket, or waiting on the store):
                        // `n` live events it may have matched are gone from
                        // the channel. Tell the client, then resync every
                        // open subscription from storage so nothing is lost
                        // silently; a connection that lags again right away
                        // is closed with a reason so its client reconnects.
                        state.metrics.broadcast_lagged_connections.fetch_add(1, Ordering::Relaxed);
                        state.metrics.broadcast_skipped_events.fetch_add(n, Ordering::Relaxed);
                        let now = Instant::now();
                        let too_slow = last_resync_at.is_some_and(|t| now.duration_since(t) < resync_cooldown);
                        tracing::warn!(
                            remote = %addr,
                            client = %client_ip,
                            skipped = n,
                            closing = too_slow,
                            "Broadcast receiver lagged"
                        );
                        if too_slow {
                            out.close_too_slow().await;
                            break;
                        }
                        last_resync_at = Some(now);
                        let notice = serde_json::json!(["NOTICE", format!("resync: {n} events skipped")]).to_string();
                        if out.send(notice).await.is_err() {
                            break;
                        }
                        // The watermark stays put: the receiver now sits at the
                        // oldest retained event with up to a full channel still
                        // unread, so it is not caught up until that drains.
                        let resync_from = last_kept_up_at;
                        match handler::resync_into(
                            &state,
                            &subscriptions,
                            &authed_pubkey,
                            resync_from,
                            RESYNC_MAX_FRAMES,
                            &mut out,
                        )
                        .await
                        {
                            Ok(Resync::Done(_)) => {}
                            Ok(Resync::TooLarge) => {
                                tracing::warn!(remote = %addr, client = %client_ip, "Resync too large; closing");
                                out.close_too_slow().await;
                                break;
                            }
                            Err(PeerGone) => break,
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        break;
                    }
                }
            }
        }
    }

    if *stopping.borrow() {
        // 1012: Service Restart.
        out.close(Some((1012, "relay restarting"))).await;
        let goodbye = async { while let Some(Ok(_)) = receiver.next().await {} };
        let _ = tokio::time::timeout(CLOSE_HANDSHAKE_WAIT, goodbye).await;
    }
    if out.timed_out {
        state.metrics.send_timeouts.fetch_add(1, Ordering::Relaxed);
    }
    // The gate fields appear only when the gate decided something for this
    // connection, so an ordinary disconnect stays one short line.
    tracing::info!(
        remote = %addr,
        client = %client_ip,
        authed = authed_pubkey.is_some(),
        duration_secs = connected_at.elapsed().as_secs(),
        events_received,
        events_sent = out.events_sent,
        bytes_sent = out.sent.total(),
        stopped_reading = out.timed_out.then_some(true),
        wrap_reqs_would_deny = gates.wrap_reqs_would_deny.nonzero(),
        live_wraps_would_deny = (gates.live_wraps_would_deny > 0).then_some(gates.live_wraps_would_deny),
        wrap_intake_would_refuse = gates.wrap_intake_would_refuse.nonzero(),
        wrap_intake_refused = gates.wrap_intake_refused.nonzero(),
        blocked_kind_refused = gates.blocked_kind_refused.nonzero(),
        pubkey_rate_limited = gates.pubkey_rate_limited.nonzero(),
        subscription_refused = gates.subscription_refused.nonzero(),
        "Client disconnected"
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event_with(kind: i32, pubkey: &str, tags: Vec<Vec<String>>) -> Event {
        Event {
            id: "test_id".to_string(),
            pubkey: pubkey.to_string(),
            created_at: 1_000_000,
            kind,
            tags,
            content: String::new(),
            sig: "test_sig".to_string(),
        }
    }

    fn empty_set() -> HashSet<String> {
        HashSet::new()
    }

    fn set_with(spaces: &[&str]) -> HashSet<String> {
        spaces.iter().map(|s| s.to_string()).collect()
    }

    /// Public events (no visibility tag, no h-tag) are always visible,
    /// even to anonymous clients.
    #[test]
    fn public_events_visible_to_anonymous() {
        let evt = event_with(1, "alice", vec![]);
        assert!(is_event_visible_to(&evt, &None, &empty_set()));
    }

    /// Anonymous clients never see protected events (h-tagged or visibility-tagged).
    #[test]
    fn anonymous_blocked_from_protected_events() {
        let h_tagged = event_with(9, "alice", vec![vec!["h".into(), "space_x".into()]]);
        let visibility_tagged = event_with(
            1,
            "alice",
            vec![vec!["visibility".into(), "private".into()]],
        );
        assert!(!is_event_visible_to(&h_tagged, &None, &empty_set()));
        assert!(!is_event_visible_to(&visibility_tagged, &None, &empty_set()));
    }

    /// Authors always see their own protected events even if not space-members.
    #[test]
    fn author_always_sees_own_event() {
        let evt = event_with(9, "alice", vec![vec!["h".into(), "space_x".into()]]);
        assert!(is_event_visible_to(
            &evt,
            &Some("alice".into()),
            &empty_set()
        ));
    }

    /// p-tagged collaborators see protected events even if not space-members;
    /// someone a chat message only mentions does not.
    #[test]
    fn p_tag_shares_a_release_but_a_mention_does_not() {
        let tags = || vec![vec!["h".into(), "space_x".into()], vec!["p".into(), "bob".into()]];
        let track = event_with(31683, "alice", tags());
        assert!(is_event_visible_to(&track, &Some("bob".into()), &empty_set()));
        let chat = event_with(9, "alice", tags());
        assert!(!is_event_visible_to(&chat, &Some("bob".into()), &empty_set()));
        assert!(is_event_visible_to(&chat, &Some("bob".into()), &set_with(&["space_x"])));
    }

    /// Being added, removed, joining and leaving move one person: the one named
    /// in the first two, the author of the last two.
    #[test]
    fn a_membership_event_moves_only_the_person_it_is_about() {
        for kind in [9000, 9001] {
            let evt = event_with(kind, "admin", vec![vec!["h".into(), "g".into()], vec!["p".into(), "bob".into()]]);
            let moved = ["bob", "admin", "carol"].map(|pk| moves_reader(&evt, Some(pk)));
            assert_eq!(moved, [true, false, false], "kind {kind}");
        }
        for kind in [9021, 9022] {
            let evt = event_with(kind, "bob", vec![vec!["h".into(), "g".into()], vec!["p".into(), "carol".into()]]);
            let moved = ["bob", "carol"].map(|pk| moves_reader(&evt, Some(pk)));
            assert_eq!(moved, [true, false], "kind {kind}");
        }
        let chat = event_with(9, "bob", vec![vec!["h".into(), "g".into()], vec!["p".into(), "bob".into()]]);
        assert!(!moves_reader(&chat, Some("bob")));
        assert!(!moves_reader(&event_with(9021, "bob", vec![]), None));
    }

    /// THE PHASE 2 FIX: h-tagged events reach members of the space via broadcast.
    /// Before this fix, only authors and p-tagged users received broadcasts —
    /// space members never saw live messages from other members.
    #[test]
    fn space_member_sees_h_tagged_broadcast() {
        let evt = event_with(9, "alice", vec![vec!["h".into(), "space_x".into()]]);
        let memberships = set_with(&["space_x"]);
        assert!(is_event_visible_to(
            &evt,
            &Some("bob".into()),
            &memberships
        ));
    }

    /// Non-members of a space do NOT receive its broadcasts.
    #[test]
    fn non_member_blocked_from_h_tagged_broadcast() {
        let evt = event_with(9, "alice", vec![vec!["h".into(), "space_x".into()]]);
        let memberships = set_with(&["space_y"]); // bob is in space_y, not space_x
        assert!(!is_event_visible_to(
            &evt,
            &Some("bob".into()),
            &memberships
        ));
    }

    /// Empty membership set → h-tagged events from others are hidden.
    /// Guards against the cache failing to populate (e.g., DB error on AUTH).
    #[test]
    fn empty_memberships_blocks_other_authors_h_tagged() {
        let evt = event_with(9, "alice", vec![vec!["h".into(), "space_x".into()]]);
        assert!(!is_event_visible_to(
            &evt,
            &Some("bob".into()),
            &empty_set()
        ));
    }

    /// Multi-space events: a member of ANY listed space receives the broadcast,
    /// including when their space is the second h tag.
    #[test]
    fn multi_h_member_of_second_space_sees_broadcast() {
        let evt = event_with(
            31683,
            "alice",
            vec![
                vec!["h".into(), "space_x".into()],
                vec!["h".into(), "space_y".into()],
            ],
        );
        assert!(is_event_visible_to(&evt, &Some("bob".into()), &set_with(&["space_y"])));
        assert!(is_event_visible_to(&evt, &Some("bob".into()), &set_with(&["space_x"])));
    }

    /// Multi-space events stay hidden from a member of none of the listed spaces.
    #[test]
    fn multi_h_non_member_of_all_blocked() {
        let evt = event_with(
            31683,
            "alice",
            vec![
                vec!["h".into(), "space_x".into()],
                vec!["h".into(), "space_y".into()],
            ],
        );
        assert!(!is_event_visible_to(&evt, &Some("bob".into()), &set_with(&["space_z"])));
        assert!(!is_event_visible_to(&evt, &Some("bob".into()), &empty_set()));
    }

    /// Multi-space events are never public: anonymous clients are blocked.
    #[test]
    fn multi_h_anonymous_blocked() {
        let evt = event_with(
            31683,
            "alice",
            vec![
                vec!["h".into(), "space_x".into()],
                vec!["h".into(), "space_y".into()],
            ],
        );
        assert!(!is_event_visible_to(&evt, &None, &set_with(&["space_x", "space_y"])));
    }

    /// TTL guard: the lazy refresh should only fire when the view exceeds
    /// `MEMBERSHIP_TTL`. We can't drive the actual `maybe_refresh_space_view`
    /// here without a DB, but we can sanity-check the arithmetic that decides
    /// whether to skip vs. refresh.
    #[test]
    fn ttl_guard_skips_recent_refresh() {
        let recent = Instant::now();
        assert!(
            recent.elapsed() < MEMBERSHIP_TTL,
            "a just-stamped Instant must be considered fresh — \
             otherwise we'd refresh on every broadcast event after AUTH"
        );
    }

    /// DM wire contract §7.1: a gift wrap reaches only its authenticated
    /// recipient — never anonymous sockets, never other authed users — unless
    /// the connection holds the ingest role.
    #[test]
    fn gift_wrap_only_to_recipient_or_ingest() {
        let evt = event_with(1059, "ephemeral", vec![vec!["p".into(), "bob".into()]]);
        assert!(!is_event_visible_to(&evt, &None, &empty_set()));
        assert!(is_event_visible_to(&evt, &Some("bob".into()), &empty_set()));
        assert!(!is_event_visible_to(&evt, &Some("carol".into()), &empty_set()));
        let ingest = ReadCtx { authed: Some("backend"), serve_all_wraps: true, serve_all_reports: true, serve_all_spaces: true, now: 0, firehose_policy: Default::default() };
        assert!(is_event_visible_to_ctx(&evt, &ingest, &empty_set()));
    }

    /// NIP-56: a live report reaches only its authenticated author or the
    /// ingest role — never the account it reports, never anonymous sockets.
    #[test]
    fn report_only_to_its_author_or_ingest() {
        let evt = event_with(1984, "alice", vec![vec!["p".into(), "mallory".into(), "spam".into()]]);
        assert!(!is_event_visible_to(&evt, &None, &empty_set()));
        assert!(is_event_visible_to(&evt, &Some("alice".into()), &empty_set()));
        assert!(!is_event_visible_to(&evt, &Some("mallory".into()), &empty_set()));
        let ingest = ReadCtx { authed: Some("backend"), serve_all_wraps: true, serve_all_reports: true, serve_all_spaces: true, now: 0, firehose_policy: Default::default() };
        assert!(is_event_visible_to_ctx(&evt, &ingest, &empty_set()));
    }

    /// The backend ingest role reads every space's chat live without being a
    /// member (space-mention pushes, live activity). A `visibility`-tagged
    /// event is not a space event: it stays author/grantee-only for the role
    /// too, whether or not it also carries an `h` tag.
    #[test]
    fn ingest_role_reads_space_chat_but_not_private_events() {
        let ingest = ReadCtx {
            authed: Some("backend"),
            serve_all_wraps: true,
            serve_all_reports: true,
            serve_all_spaces: true,
            now: 0,
            firehose_policy: Default::default(),
        };
        let chat = event_with(9, "alice", vec![vec!["h".into(), "space_x".into()]]);
        assert!(is_event_visible_to_ctx(&chat, &ingest, &empty_set()));
        assert!(
            !is_event_visible_to(&chat, &Some("backend".into()), &empty_set()),
            "the same key without the role is an ordinary non-member"
        );
        let private = event_with(31683, "alice", vec![vec!["visibility".into(), "private".into()]]);
        assert!(!is_event_visible_to_ctx(&private, &ingest, &empty_set()));
        let unlisted_in_space = event_with(
            31683,
            "alice",
            vec![
                vec!["h".into(), "space_x".into()],
                vec!["visibility".into(), "unlisted".into()],
            ],
        );
        assert!(!is_event_visible_to_ctx(&unlisted_in_space, &ingest, &empty_set()));
    }

    /// NIP-40: an expired event is never forwarded, even a public one.
    #[test]
    fn expired_events_are_never_broadcast() {
        let evt = event_with(1, "alice", vec![vec!["expiration".into(), "100".into()]]);
        let live = ReadCtx { authed: None, serve_all_wraps: false, serve_all_reports: false, serve_all_spaces: false, now: 99, firehose_policy: Default::default() };
        let dead = ReadCtx { authed: None, serve_all_wraps: false, serve_all_reports: false, serve_all_spaces: false, now: 100, firehose_policy: Default::default() };
        assert!(is_event_visible_to_ctx(&evt, &live, &empty_set()));
        assert!(!is_event_visible_to_ctx(&evt, &dead, &empty_set()));
    }

    /// Visibility-tagged events without an h-tag still respect author / p-tag.
    /// Membership cache doesn't apply when there's no h-tag.
    #[test]
    fn visibility_tagged_uses_author_and_p_tag_only() {
        let evt = event_with(
            31683,
            "alice",
            vec![
                vec!["visibility".into(), "private".into()],
                vec!["p".into(), "bob".into()],
            ],
        );
        // Bob is p-tagged → visible
        assert!(is_event_visible_to(&evt, &Some("bob".into()), &empty_set()));
        // Carol is not author, not p-tagged, no h-tag to fall back to → hidden
        assert!(!is_event_visible_to(
            &evt,
            &Some("carol".into()),
            &set_with(&["any_space"])
        ));
    }

    /// p-tag ROLES decide grants exactly as on the backend: a `featured` credit
    /// (or any unknown role) is not access; member roles and role-less are.
    #[test]
    fn p_tag_roles_decide_broadcast_grants() {
        let evt = event_with(
            31683,
            "alice",
            vec![
                vec!["visibility".into(), "private".into()],
                vec!["p".into(), "fay".into(), "".into(), "featured".into()],
                vec!["p".into(), "col".into(), "".into(), "collaborator".into()],
                vec!["p".into(), "ed".into(), "".into(), "editor".into()],
            ],
        );
        assert!(!is_event_visible_to(&evt, &Some("fay".into()), &empty_set()), "featured is a credit");
        assert!(is_event_visible_to(&evt, &Some("col".into()), &empty_set()));
        assert!(is_event_visible_to(&evt, &Some("ed".into()), &empty_set()));
    }

    /// A private event shared into a space is NOT widened to the space: a
    /// member without a grant is hidden on broadcast, as on stored REQ.
    #[test]
    fn private_in_space_is_not_widened_to_members() {
        let evt = event_with(
            31683,
            "alice",
            vec![
                vec!["h".into(), "space_x".into()],
                vec!["visibility".into(), "private".into()],
                vec!["p".into(), "bob".into(), "".into(), "collaborator".into()],
            ],
        );
        assert!(!is_event_visible_to(&evt, &Some("carol".into()), &set_with(&["space_x"])));
        assert!(is_event_visible_to(&evt, &Some("bob".into()), &empty_set()));
        assert!(is_event_visible_to(&evt, &Some("alice".into()), &empty_set()));
    }

    /// A p-tag grant on an h-only event admits a non-member (same as the
    /// backend's /music/resolve + blob layer).
    #[test]
    fn granted_non_member_sees_h_tagged_broadcast() {
        let evt = event_with(
            31683,
            "alice",
            vec![
                vec!["h".into(), "space_x".into()],
                vec!["p".into(), "bob".into(), "".into(), "collaborator".into()],
                vec!["p".into(), "fay".into(), "".into(), "featured".into()],
            ],
        );
        assert!(is_event_visible_to(&evt, &Some("bob".into()), &empty_set()));
        assert!(!is_event_visible_to(&evt, &Some("fay".into()), &empty_set()));
    }

    /// The reaper needs the pings the idle period has room for (minus the
    /// boundary one) to have actually gone out: 30 s / 90 s → 2, the
    /// test harness's 1 s / 2 s → 1, degenerate configs → at least 1.
    #[test]
    fn pings_before_reap_counts_the_idle_period() {
        assert_eq!(pings_before_reap(Duration::from_secs(90), Duration::from_secs(30)), 2);
        assert_eq!(pings_before_reap(Duration::from_secs(2), Duration::from_secs(1)), 1);
        assert_eq!(pings_before_reap(Duration::from_secs(1), Duration::from_secs(30)), 1);
        assert_eq!(pings_before_reap(Duration::from_secs(100), Duration::from_secs(30)), 3);
    }

    /// A socket silent past the timeout is reaped only once the pings went
    /// out — a connection that was busy streaming (no pings sent) survives
    /// the first tick after the stream, a dead peer (pings sent, no pong) not.
    #[test]
    fn should_reap_requires_sent_pings() {
        let idle = Duration::from_secs(90);
        let every = Duration::from_secs(30);
        if let Some(stale) = Instant::now().checked_sub(Duration::from_secs(120)) {
            assert!(!should_reap(stale, idle, every, 0), "no ping was sent: streaming, not idle");
            assert!(!should_reap(stale, idle, every, 1));
            assert!(should_reap(stale, idle, every, 2), "the pings went unanswered");
        }
        assert!(!should_reap(Instant::now(), idle, every, 5), "fresh activity is never idle");
        assert!(!should_reap(Instant::now(), Duration::ZERO, every, 5), "0 = never drop");
    }

    #[test]
    fn frame_type_peeks_without_parsing() {
        assert_eq!(frame_type(r#"["EVENT",{"id":"x"}]"#), Some("EVENT"));
        assert_eq!(frame_type("  [ \"REQ\" , \"s\", {}]"), Some("REQ"));
        assert_eq!(frame_type(r#"["NEG-OPEN","n",{},"00"]"#), Some("NEG-OPEN"));
        assert_eq!(frame_type(r#"{"not":"an array"}"#), None);
        assert_eq!(frame_type(r#"[1,2]"#), None);
        assert_eq!(frame_type(r#"["", 1]"#), None);
        assert_eq!(frame_type("garbage"), None);
    }

    /// EVENT, REQ, NEG-OPEN, NEG-MSG and junk are counted; CLOSE and
    /// NEG-CLOSE are not; AUTH only while the connection may still AUTH for
    /// free (unauthenticated, under the free-frame cap).
    #[test]
    fn exempt_frames_do_not_count() {
        for exempt in [true, false] {
            for t in ["EVENT", "REQ", "NEG-OPEN", "NEG-MSG", "COUNT", "BOGUS"] {
                assert!(counts_toward_rate_limit(Some(t), exempt), "{t} must count");
            }
            assert!(counts_toward_rate_limit(None, exempt), "unparseable frames count");
            for t in ["CLOSE", "NEG-CLOSE"] {
                assert!(!counts_toward_rate_limit(Some(t), exempt), "{t} must be exempt");
            }
        }
        assert!(!counts_toward_rate_limit(Some("AUTH"), true), "pre-auth AUTH is free");
        assert!(counts_toward_rate_limit(Some("AUTH"), false), "a post-auth (or 9th) AUTH costs a verify + query");
    }

    /// The cold-start allowance goes to the first connection an IP opens in
    /// a window; a reconnect loop gets the steady limit; old stamps expire.
    #[test]
    fn cold_start_once_per_ip_per_window() {
        let ip: std::net::IpAddr = "10.0.0.1".parse().unwrap();
        let other: std::net::IpAddr = "10.0.0.2".parse().unwrap();
        let w = Duration::from_secs(10);
        let t0 = Instant::now();
        let mut m = std::collections::HashMap::new();
        assert!(grant_cold_start(&mut m, ip, t0, w));
        assert!(!grant_cold_start(&mut m, ip, t0 + Duration::from_secs(3), w), "reconnect inside the window");
        assert!(grant_cold_start(&mut m, other, t0, w), "another IP is unaffected");
        assert!(grant_cold_start(&mut m, ip, t0 + Duration::from_secs(14), w), "a window later it is granted again");
        assert_eq!(m.len(), 1, "stale stamps are pruned");
    }

    /// Every refused frame that has something to answer to is answered with
    /// the `rate-limited:` prefix, as the matching frame type.
    #[test]
    fn rate_limited_replies_match_the_frame() {
        let ok = rate_limited_reply(r#"["EVENT",{"id":"abc","kind":1}]"#).unwrap();
        assert_eq!(ok.closed_sub, None);
        let ok: serde_json::Value = serde_json::from_str(&ok.reply).unwrap();
        assert_eq!(ok[0], "OK");
        assert_eq!(ok[1], "abc");
        assert_eq!(ok[2], false);
        assert!(ok[3].as_str().unwrap().starts_with("rate-limited:"));

        let closed = rate_limited_reply(r#"["REQ","s\"1",{"kinds":[1]}]"#).unwrap();
        assert_eq!(closed.closed_sub.as_deref(), Some("s\"1"), "an earlier sub under this id must be dropped");
        let closed: serde_json::Value = serde_json::from_str(&closed.reply).unwrap();
        assert_eq!(closed[0], "CLOSED");
        assert_eq!(closed[1], "s\"1", "sub ids are JSON-escaped");
        assert!(closed[2].as_str().unwrap().starts_with("rate-limited:"));

        let neg = rate_limited_reply(r#"["NEG-OPEN","n",{},"00"]"#).unwrap().reply;
        assert!(neg.starts_with(r#"["NEG-ERR","n","rate-limited:"#), "{neg}");
        let neg_msg = rate_limited_reply(r#"["NEG-MSG","n","00"]"#).unwrap().reply;
        assert!(neg_msg.starts_with(r#"["NEG-ERR","n","rate-limited:"#), "{neg_msg}");

        assert_eq!(rate_limited_reply(r#"["EVENT",{"kind":1}]"#), None, "no id → nothing to answer");
        assert_eq!(rate_limited_reply(r#"["AUTH",{}]"#), None);
        assert_eq!(rate_limited_reply("junk"), None);
    }

    /// Fixed window: the (max+1)th counted frame is refused with `first`, later
    /// ones without; a new window resets; the first window after connect
    /// uses the cold-start allowance, which is never below the steady one.
    #[test]
    fn rate_limiter_windows_and_cold_start() {
        let t0 = Instant::now();
        let w = Duration::from_secs(10);
        let mut l = RateLimiter::new(w, 3, 5, t0);
        assert!(l.enabled());
        // Cold start: 5 allowed.
        for _ in 0..5 {
            assert_eq!(l.count(t0), RateVerdict::Allowed);
        }
        assert_eq!(l.count(t0), RateVerdict::Refused { first: true });
        assert_eq!(l.count(t0), RateVerdict::Refused { first: false });
        // Next window: steady-state 3.
        let t1 = t0 + w;
        for _ in 0..3 {
            assert_eq!(l.count(t1), RateVerdict::Allowed);
        }
        assert_eq!(l.count(t1), RateVerdict::Refused { first: true });

        let cold_below = RateLimiter::new(w, 300, 10, t0);
        assert_eq!(cold_below.limit_at(t0), 300, "cold allowance never below the steady one");
        assert!(!RateLimiter::new(w, 0, 0, t0).enabled(), "0 disables");
    }

    /// Keepalive: a zero timeout never expires; a fresh socket is not idle; a
    /// socket silent for longer than the timeout is.
    #[test]
    fn idle_expired_respects_timeout_and_zero_disables() {
        let fresh = Instant::now();
        assert!(!idle_expired(fresh, Duration::from_secs(90)));
        assert!(!idle_expired(fresh, Duration::ZERO));
        // `checked_sub`: a monotonic clock younger than 91 s (a just-booted CI
        // box) cannot represent these instants; the fresh-socket cases above
        // already pin the behaviour, so only then skip the stale ones.
        if let Some(stale) = Instant::now().checked_sub(Duration::from_secs(91)) {
            assert!(idle_expired(stale, Duration::from_secs(90)));
            assert!(!idle_expired(stale, Duration::ZERO), "0 = never drop");
        }
        if let Some(borderline) = Instant::now().checked_sub(Duration::from_secs(90)) {
            assert!(idle_expired(borderline, Duration::from_secs(90)), "the 3rd unanswered ping drops");
        }
    }
}

#[cfg(test)]
mod client_log_tests {
    use super::*;
    use axum::http::{HeaderMap, HeaderValue};

    fn headers(pairs: &[(&'static str, &[u8])]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.insert(*name, HeaderValue::from_bytes(value).expect("header value"));
        }
        map
    }

    #[test]
    fn reads_the_three_headers_whatever_their_case() {
        let mut map = headers(&[("user-agent", b"nostr-client/1.2 (linux)"), ("origin", b"https://app.example")]);
        map.insert("Cf-Worker".parse::<axum::http::HeaderName>().unwrap(), HeaderValue::from_static("example.workers.dev"));
        assert_eq!(
            ClientHeaders::from_headers(&map),
            ClientHeaders {
                user_agent: Some("nostr-client/1.2 (linux)".into()),
                origin: Some("https://app.example".into()),
                cf_worker: Some("example.workers.dev".into()),
            }
        );
    }

    #[test]
    fn missing_headers_are_none() {
        assert_eq!(ClientHeaders::from_headers(&HeaderMap::new()), ClientHeaders::default());
        let only_ua = ClientHeaders::from_headers(&headers(&[("user-agent", b"curl/8")]));
        assert_eq!(only_ua.user_agent.as_deref(), Some("curl/8"));
        assert_eq!(only_ua.origin, None);
        assert_eq!(only_ua.cf_worker, None);
    }

    #[test]
    fn long_values_are_cut_to_the_limit() {
        let long = "a".repeat(LOG_HEADER_MAX_CHARS * 40);
        let got = header_for_log(&headers(&[("user-agent", long.as_bytes())]), "user-agent").unwrap();
        assert_eq!(got.len(), LOG_HEADER_MAX_CHARS);

        let exact = "b".repeat(LOG_HEADER_MAX_CHARS);
        assert_eq!(header_for_log(&headers(&[("user-agent", exact.as_bytes())]), "user-agent").unwrap(), exact);
    }

    #[test]
    fn control_characters_and_non_ascii_bytes_are_dropped() {
        // A tab is the one control character a header value may carry; the
        // bytes above 0x7f are what a UTF-8 bidi override or a C1 control
        // looks like on the wire. None of it reaches the log line.
        let raw = b"good\tclient\xe2\x80\xae/1.0 \xc2\x85level=ERROR";
        let got = header_for_log(&headers(&[("user-agent", raw)]), "user-agent").unwrap();
        assert_eq!(got, "goodclient/1.0 level=ERROR");
        assert!(got.bytes().all(|b| (0x20..=0x7e).contains(&b)));
    }

    #[test]
    fn dropped_bytes_do_not_use_up_the_limit() {
        let mut raw = vec![0xffu8; 500];
        raw.extend_from_slice(b"tail");
        assert_eq!(header_for_log(&headers(&[("origin", &raw)]), "origin").as_deref(), Some("tail"));
    }

    #[test]
    fn a_value_with_nothing_printable_is_none() {
        assert_eq!(header_for_log(&headers(&[("user-agent", b"")]), "user-agent"), None);
        assert_eq!(header_for_log(&headers(&[("user-agent", b"  \t ")]), "user-agent"), None);
        assert_eq!(header_for_log(&headers(&[("user-agent", b"\xff\xfe")]), "user-agent"), None);
    }

    #[test]
    fn surrounding_spaces_are_trimmed() {
        assert_eq!(
            header_for_log(&headers(&[("user-agent", b"  spaced out  ")]), "user-agent").as_deref(),
            Some("spaced out")
        );
    }

    #[test]
    fn sent_bytes_reports_each_tenfold_mark_once() {
        let mut sent = SentBytes::default();
        assert_eq!(sent.take_passed_mark(), None);

        sent.add((HEAVY_CONNECTION_FIRST_MARK - 1) as usize);
        assert_eq!(sent.take_passed_mark(), None, "one byte short of the first mark");

        sent.add(1);
        assert_eq!(sent.take_passed_mark(), Some(HEAVY_CONNECTION_FIRST_MARK));
        assert_eq!(sent.take_passed_mark(), None, "a mark is reported once");

        sent.add((HEAVY_CONNECTION_FIRST_MARK * 5) as usize);
        assert_eq!(sent.take_passed_mark(), None, "600 MB: between marks");

        sent.add((HEAVY_CONNECTION_FIRST_MARK * 4) as usize);
        assert_eq!(sent.take_passed_mark(), Some(HEAVY_CONNECTION_FIRST_MARK * 10));
        assert_eq!(sent.total(), HEAVY_CONNECTION_FIRST_MARK * 10);
    }

    #[test]
    fn sent_bytes_reports_only_the_highest_mark_a_burst_passed() {
        let mut sent = SentBytes::default();
        sent.add((HEAVY_CONNECTION_FIRST_MARK * 250) as usize);
        assert_eq!(sent.take_passed_mark(), Some(HEAVY_CONNECTION_FIRST_MARK * 100));
        assert_eq!(sent.take_passed_mark(), None);
        sent.add((HEAVY_CONNECTION_FIRST_MARK * 750) as usize);
        assert_eq!(sent.take_passed_mark(), Some(HEAVY_CONNECTION_FIRST_MARK * 1000));
    }

    #[test]
    fn sent_bytes_saturates_and_stops_reporting() {
        let mut sent = SentBytes { total: u64::MAX - 1, next_mark: Some(HEAVY_CONNECTION_FIRST_MARK) };
        sent.add(10);
        assert_eq!(sent.total(), u64::MAX);
        assert!(sent.take_passed_mark().is_some());
        assert_eq!(sent.take_passed_mark(), None, "no mark is left past the last power of ten");
    }

    #[test]
    fn event_frames_are_told_apart_from_other_answers() {
        assert!(is_event_frame(r#"["EVENT","sub",{"id":"x"}]"#));
        assert!(!is_event_frame(r#"["EOSE","sub"]"#));
        assert!(!is_event_frame(r#"["OK","id",true,""]"#));
        assert!(!is_event_frame(r#"["NOTICE","EVENT"]"#));
    }
}
