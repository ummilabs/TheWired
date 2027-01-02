use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

use crate::nostr::event::{Event, KIND_SPACE_CONFIG_CHANGED};
use crate::nostr::filter::Filter;
use crate::nostr::firehose::FirehosePolicy;
use crate::nostr::membership_gate::{
    distinct_h_tags, evaluate_publish_gate, SpaceMembership,
};
use crate::nostr::moderation_gate;
use crate::nostr::nip29::intake::{self, GroupTurn};
use crate::nostr::post_rules::{slow_mode_refusal, SlowMode};
use crate::nostr::report_gate;
use crate::nostr::space_nudge;
use crate::nostr::verify::verify_event;
use crate::nostr::wrap_gate::{self, ReadCtx, WrapAuthGate, WrapIntake, WrapIntakeGate};
use crate::protocol::live::{LiveEvent, LiveSender};
use crate::protocol::nip42;
use crate::protocol::outbox::{Outbox, PeerGone};
use crate::protocol::rate_limit::{lane_of, Lane, PubkeyLimiter, PUBKEY_RATE_LIMITED};
use crate::protocol::stored::{read_stored, AnswerBuffer, ReadBounds, StoredError};
use crate::protocol::subscription::{Allowance, SubscriptionManager, SIGN_IN_TO_HOLD_MORE};
use crate::server::AppState;

/// NIP-77 frame size limit (bytes) for the relay side of a reconciliation.
const NEG_FRAME_SIZE_LIMIT: u64 = 60_000;

/// The read context of a connection: who it is, whether it may read every
/// gift wrap (ingest role, or a gate mode other than `enforce`), every report
/// (ingest role, or the report gate off), every space-scoped event (ingest
/// role only — no gate mode opens space chat to strangers), and "now".
pub fn read_ctx<'a>(state: &'a AppState, authed_pubkey: &'a Option<String>) -> ReadCtx<'a> {
    let authed = authed_pubkey.as_deref();
    let ingest = authed.is_some_and(|pk| state.config.is_ingest(pk));
    ReadCtx {
        authed,
        serve_all_wraps: ingest || state.config.wrap_auth_gate != WrapAuthGate::Enforce,
        serve_all_reports: ingest || !state.config.report_read_gate,
        serve_all_spaces: ingest,
        now: wrap_gate::unix_now(),
        // The ingest role reads the relay whole: its own-relay REQ asks for
        // kinds 0/1/5/7/9/… in one filter, and the backend must keep seeing
        // every author's profiles, deletions and group metadata to index and
        // moderate correctly. What the community timeline shows is decided
        // again on the backend's own surfaces.
        firehose_policy: if ingest { FirehosePolicy::All } else { state.config.firehose_policy },
    }
}

/// Char-boundary-safe prefix for logging untrusted strings (#113). Slicing an
/// unverified event's id/pubkey with `&s[..12]` panics on a short string or a
/// multi-byte char straddling the boundary; this never panics.
fn log_prefix(s: &str) -> &str {
    let mut end = s.len().min(12);
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// `["OK", <id>, <accepted>, <message>]`, JSON-escaped. For the answers sent
/// before an event is verified, while its id is still client text that may
/// hold a quote, a backslash or a control character. For a 64-hex id and a
/// plain message the bytes are those of the `format!` spelling used after
/// verification.
pub fn ok_frame(id: &str, accepted: bool, message: &str) -> String {
    serde_json::json!(["OK", id, accepted, message]).to_string()
}

/// How many times one connection writes a log line for each kind of gate
/// decision. Past that the decision is only counted: on the connection (its
/// `Client disconnected` line carries the totals) and relay-wide (`/metrics`).
/// A gate decides once per event or per REQ, so a line for every decision
/// grows with traffic and crowds the rest out of a size-capped log; the first
/// few still show what a connection is doing and why it was refused.
pub const GATE_LOG_LINES_PER_CONNECTION: u64 = 3;

/// One kind of gate decision, counted on one connection.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct GateCount(u64);

impl GateCount {
    /// Count one decision. True while it should still get a log line, i.e.
    /// for the first [`GATE_LOG_LINES_PER_CONNECTION`] on this connection.
    pub fn record(&mut self) -> bool {
        self.0 = self.0.saturating_add(1);
        self.0 <= GATE_LOG_LINES_PER_CONNECTION
    }

    pub fn get(self) -> u64 {
        self.0
    }

    /// The count as a log field that is left out while it is zero.
    pub fn nonzero(self) -> Option<u64> {
        (self.0 > 0).then_some(self.0)
    }
}

/// What the gates decided for one connection. The connection owns it, hands
/// it to [`handle_message_tallied`] with every frame and reports it when the
/// socket closes. Any new gate follows the same rule: count here and in
/// [`Metrics`](crate::server::Metrics), log through [`GateCount::record`].
#[derive(Debug, Default)]
pub struct GateTally {
    /// Anonymous REQs for kind 1059 answered under `warn` (`enforce` closes them).
    pub wrap_reqs_would_deny: GateCount,
    /// Live wraps sent under `warn` that `enforce` would have withheld.
    /// Counted in the connection loop and never logged per wrap.
    pub live_wraps_would_deny: u64,
    /// Published wraps stored under intake `warn` that `enforce` would refuse.
    pub wrap_intake_would_refuse: GateCount,
    /// Published wraps the intake gate refused.
    pub wrap_intake_refused: GateCount,
    /// Published events refused for their kind (`RELAY_BLOCKED_KINDS`).
    pub blocked_kind_refused: GateCount,
    /// Published events refused because their key was over its budget.
    pub pubkey_rate_limited: GateCount,
    /// REQs refused because the connection holds all it may (`Allowance`).
    pub subscription_refused: GateCount,
}

/// Route one client frame for a caller with no connection to account to
/// (tests, tools): gate decisions are counted relay-wide only. A connection
/// calls [`handle_message_tallied`].
pub async fn handle_message(
    text: &str,
    state: &Arc<AppState>,
    subscriptions: &Arc<Mutex<SubscriptionManager>>,
    authed_pubkey: &mut Option<String>,
    space_memberships: &mut HashSet<String>,
    auth_challenge: &str,
    broadcast_tx: &LiveSender,
) -> Vec<String> {
    let mut gates = GateTally::default();
    handle_message_tallied(
        text,
        state,
        subscriptions,
        authed_pubkey,
        space_memberships,
        auth_challenge,
        broadcast_tx,
        &mut gates,
    )
    .await
}

/// Like [`handle_message_into`], returning the answer as a list. For callers
/// with no socket to write to: the whole answer is in memory.
#[allow(clippy::too_many_arguments)]
pub async fn handle_message_tallied(
    text: &str,
    state: &Arc<AppState>,
    subscriptions: &Arc<Mutex<SubscriptionManager>>,
    authed_pubkey: &mut Option<String>,
    space_memberships: &mut HashSet<String>,
    auth_challenge: &str,
    broadcast_tx: &LiveSender,
    gates: &mut GateTally,
) -> Vec<String> {
    let mut frames: Vec<String> = Vec::new();
    // Collecting into a list cannot fail.
    let _ = handle_message_into(
        text,
        state,
        subscriptions,
        authed_pubkey,
        space_memberships,
        auth_challenge,
        broadcast_tx,
        gates,
        &mut frames,
    )
    .await;
    frames
}

/// Route one client frame to its handler and write the answer to `out`,
/// counting gate decisions on the connection's tally. `Err` means the peer is
/// gone and the connection should end.
#[allow(clippy::too_many_arguments)]
pub async fn handle_message_into<O: Outbox>(
    text: &str,
    state: &Arc<AppState>,
    subscriptions: &Arc<Mutex<SubscriptionManager>>,
    authed_pubkey: &mut Option<String>,
    space_memberships: &mut HashSet<String>,
    auth_challenge: &str,
    broadcast_tx: &LiveSender,
    gates: &mut GateTally,
    out: &mut O,
) -> Result<(), PeerGone> {
    let msg: serde_json::Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return out.send(r#"["NOTICE","invalid JSON"]"#.to_string()).await,
    };

    let msg_type = msg.get(0).and_then(|v| v.as_str()).unwrap_or("");

    tracing::debug!(msg_type, "Received");

    let answer = match msg_type {
        "EVENT" => handle_event(msg, state, broadcast_tx, authed_pubkey, gates).await,
        // The one answer that can be large: written as it is read.
        "REQ" => return handle_req(msg, state, subscriptions, authed_pubkey, gates, out).await,
        "CLOSE" => handle_close(msg, subscriptions).await,
        "AUTH" => handle_auth(msg, state, authed_pubkey, space_memberships, auth_challenge).await,
        // NIP-77 negentropy set reconciliation (docs/DM_WIRE_CONTRACT.md §7.5).
        "NEG-OPEN" => handle_neg_open(msg, state, subscriptions, authed_pubkey).await,
        "NEG-MSG" => handle_neg_msg(msg, subscriptions).await,
        "NEG-CLOSE" => handle_neg_close(msg, subscriptions).await,
        _ => {
            tracing::debug!(msg_type, "Unknown message type");
            vec![format!(r#"["NOTICE","unknown message type: {msg_type}"]"#)]
        }
    };
    for frame in answer {
        out.send(frame).await?;
    }
    Ok(())
}

/// Ask or charge the budget of `event`'s key (`protocol::rate_limit`). `None`
/// when the event has none: a gift wrap, an ephemeral event, or one of the
/// ingest role, which is the operator's own backend.
fn with_pubkey_budget<R>(
    state: &AppState,
    event: &Event,
    f: impl FnOnce(&mut PubkeyLimiter, Lane, u32, Duration) -> R,
) -> Option<R> {
    let config = &state.config;
    if config.is_ingest(&event.pubkey) {
        return None;
    }
    let lane = lane_of(event, wrap_gate::unix_now())?;
    let window = Duration::from_secs(config.pubkey_rate_window_secs);
    let mut limiter = state.runtime.pubkey_rate.lock().unwrap_or_else(|e| e.into_inner());
    Some(f(&mut limiter, lane, config.pubkey_rate_max_events, window))
}

/// Charge an event the relay just took from a client to its key's budget and
/// hand it to the live subscribers. A re-sent event that is already stored
/// never gets here, so nobody can use up another person's budget by repeating
/// their events.
fn accept_live(state: &AppState, broadcast_tx: &LiveSender, event: Event) {
    with_pubkey_budget(state, &event, |limiter, lane, max, window| {
        limiter.charge(&event.pubkey, lane, max, window, Instant::now())
    });
    let _ = broadcast_tx.send(LiveEvent::shared(event));
}

/// Has `event`'s key used up its budget? Only for a verified event.
fn over_pubkey_budget(state: &AppState, event: &Event) -> bool {
    with_pubkey_budget(state, event, |limiter, lane, max, window| {
        !limiter.allows(&event.pubkey, lane, max, window, Instant::now())
    })
    .unwrap_or(false)
}

/// Did a NIP-29 management handler report success? Its OK frame looks like
/// `["OK","<id>",true,""]`; a failure has `,false,`. Used to decide whether to
/// republish group metadata (we don't want to re-emit 39000-2 on a rejected op).
fn op_succeeded(result: &[String]) -> bool {
    result.iter().any(|r| r.contains(",true,"))
}

/// After a successful state-changing NIP-29 op, regenerate + sign + broadcast
/// the group's 39000/39001/39002 events so every client can re-render it.
async fn republish_metadata_if_ok(
    state: &Arc<AppState>,
    broadcast_tx: &LiveSender,
    result: &[String],
    group_id: Option<String>,
) {
    if !op_succeeded(result) {
        return;
    }
    if let Some(group_id) = group_id {
        crate::nostr::nip29::metadata::publish_group_metadata(
            &state.pool,
            &state.relay_identity,
            broadcast_tx,
            &group_id,
        )
        .await;
    }
}

/// The answer to a management event or a deletion that failed. It is not
/// stored, so the client may send it again.
fn not_carried_out(event: &Event, e: anyhow::Error) -> Vec<String> {
    tracing::error!(event_id = log_prefix(&event.id), kind = event.kind, error = %e, "Could not carry out an event");
    vec![ok_frame(&event.id, false, "error: could not carry out this event")]
}

/// The OK frame(s) of a 9021 / 9022 and whether it changed a member row (an
/// error changed nothing the relay knows of).
fn membership_answer(
    outcome: anyhow::Result<crate::nostr::nip29::membership::MembershipOutcome>,
    event: &Event,
) -> (Vec<String>, bool) {
    match outcome {
        Ok(outcome) => (outcome.frames, outcome.changed),
        Err(e) => (not_carried_out(event, e), false),
    }
}

/// Broadcast a NIP-29 management event or a deletion ONLY if its handler, which
/// also stores it, reported success (#68). Previously these went out
/// unconditionally, so a non-admin's rejected 9000/9001/9005/... still
/// propagated to every subscriber.
fn broadcast_if_ok(state: &AppState, broadcast_tx: &LiveSender, result: &[String], event: Event) {
    if op_succeeded(result) {
        accept_live(state, broadcast_tx, event);
    }
}

/// The turn a group management event or a deletion is handled in (`None` for
/// any other event), or the answer to one that must not reach its handler
/// (`nostr::nip29::intake`).
async fn turn_to_manage<'a>(
    state: &'a AppState,
    event: &Event,
    authed: Option<&str>,
) -> Result<Option<GroupTurn<'a>>, String> {
    let manages_group = intake::is_management_kind(event.kind);
    if !manages_group && event.kind != 5 {
        return Ok(None);
    }
    let refusal = manages_group.then(|| intake::refusal(event, authed)).flatten();
    let turn = match refusal {
        None => Some(state.runtime.group_turns.take_for(event).await),
        Some(_) => None,
    };
    // Stored means carried out. Asked first, so that a client sending the
    // event again gets the success it missed, signed in or not. Fails closed:
    // the event may have been carried out already.
    match state.pool.get_event_by_id(&event.id).await {
        Ok(None) => {}
        Ok(Some(_)) => return Err(ok_frame(&event.id, true, "duplicate:")),
        Err(e) => {
            tracing::error!(error = %e, event_id = log_prefix(&event.id), "Duplicate lookup failed; rejecting publish");
            return Err(ok_frame(&event.id, false, "error: could not check for an earlier copy"));
        }
    }
    let Some(reason) = refusal else { return Ok(turn) };
    tracing::debug!(
        event_id = log_prefix(&event.id),
        kind = event.kind,
        pubkey = log_prefix(&event.pubkey),
        reason,
        "Rejected publish: group management"
    );
    Err(ok_frame(&event.id, false, reason))
}

/// The `OK false` a restricted (hosted_only) relay answers to a write that is
/// not for a group it hosts.
fn hosted_only_rejection(event: &Event) -> String {
    format!(
        r#"["OK","{}",false,"restricted: this relay only accepts events for groups it hosts"]"#,
        event.id
    )
}

/// Does any of these ids name a group this relay hosts? A lookup error counts
/// as "no" (fail closed).
async fn names_hosted_group(state: &AppState, h_tags: &[String]) -> bool {
    for h in h_tags {
        if state.pool.group_exists(h).await.unwrap_or(false) {
            return true;
        }
    }
    false
}

/// hosted_only policy for a kind 5: accepted only when at least one `e`
/// target is an event this relay holds AND the sender authored, or when an
/// own `a` target names an address this relay holds. Naming a hosted group
/// in `h` is not enough — a deletion of nothing is still free storage.
async fn hosted_deletion_allowed(state: &AppState, event: &Event) -> bool {
    let mut checked = 0usize;
    for tag in &event.tags {
        if checked >= crate::nostr::nip29::moderation::MAX_DELETION_TARGETS {
            break;
        }
        match (tag.first().map(String::as_str), tag.get(1)) {
            (Some("e"), Some(id)) => {
                checked += 1;
                if let Ok(Some(target)) = state.pool.get_event_by_id(id).await {
                    if target.pubkey == event.pubkey {
                        return true;
                    }
                }
            }
            (Some("a"), Some(addr)) => {
                checked += 1;
                let parts: Vec<&str> = addr.splitn(3, ':').collect();
                if parts.len() == 3 && parts[1] == event.pubkey {
                    if let Ok(kind) = parts[0].parse::<i32>() {
                        let filter = Filter {
                            authors: vec![event.pubkey.clone()],
                            kinds: vec![kind],
                            d_tags: vec![parts[2].to_string()],
                            limit: Some(1),
                            ..Filter::default()
                        };
                        let ctx = ReadCtx::plain(Some(&event.pubkey));
                        if matches!(state.pool.query_events_ctx(&filter, &ctx).await, Ok(v) if !v.is_empty()) {
                            return true;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    false
}

async fn handle_event(
    msg: serde_json::Value,
    state: &Arc<AppState>,
    broadcast_tx: &LiveSender,
    authed_pubkey: &Option<String>,
    gates: &mut GateTally,
) -> Vec<String> {
    let event: Event = match serde_json::from_value(msg.get(1).cloned().unwrap_or_default()) {
        Ok(e) => e,
        Err(_) => return vec![r#"["NOTICE","invalid event"]"#.to_string()],
    };

    // Until the signature check below passes, `event.id` is whatever the
    // client sent: every answer up to and including that check's own goes
    // through `ok_frame`.

    // Kinds the operator refuses from clients (`RELAY_BLOCKED_KINDS`). Decided
    // from the kind alone and before the (CPU-bound) signature check, so
    // refusing an event costs one set lookup however many arrive. Counted like
    // the other gates; the line is debug-only because a refused kind tends to
    // come in volume. Events the relay signs itself never pass through here.
    if state.config.blocked_kinds.contains(&event.kind) {
        state.metrics.blocked_kind_refused.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if gates.blocked_kind_refused.record() {
            tracing::debug!(
                event_id = log_prefix(&event.id),
                kind = event.kind,
                "Rejected publish: blocked kind"
            );
        }
        return vec![ok_frame(
            &event.id,
            false,
            &format!("blocked: kind {} is not accepted by this relay", event.kind),
        )];
    }

    // created_at bounds (audit 2026-10): negative or far-future timestamps are
    // refused before the (CPU-bound) signature check.
    if !crate::nostr::event::created_at_in_bounds(event.created_at, wrap_gate::unix_now()) {
        return vec![ok_frame(
            &event.id,
            false,
            "invalid: created_at is negative or too far in the future",
        )];
    }

    // The size limits advertised in NIP-11 (`max_event_tags`,
    // `max_content_length`), checked before the signature like the bounds
    // above. Group state the relay signs itself never comes through here.
    if let Some(reason) = crate::nostr::event::size_limit_violation(&event) {
        return vec![ok_frame(&event.id, false, &reason)];
    }

    // Mass mentions (`RELAY_MAX_P_TAGS`), `e` and `p` tags that name no event
    // and no key, more spaces than one event may name, and music proposals and
    // notes that do not say which release they are about. Read from the event
    // alone, like the limits above.
    if let Some(reason) = crate::nostr::event::p_tag_violation(&event, state.config.max_p_tags)
        .or_else(|| crate::nostr::event::hex_tag_violation(&event))
        .or_else(|| crate::nostr::membership_gate::h_tag_violation(&event))
        .or_else(|| crate::music::kinds::reference_violation(&event))
    {
        return vec![ok_frame(&event.id, false, &reason)];
    }

    // NIP-40: an already-expired event is dropped on receipt.
    if wrap_gate::is_expired(&event, wrap_gate::unix_now()) {
        return vec![ok_frame(&event.id, false, "invalid: event expired")];
    }

    // NIP-17 self-wrap detection: a gift wrap published by a socket that is
    // authenticated as the wrap's own recipient is the sender's copy. Recorded
    // so the backend push planner can skip it (§7.3).
    let self_published = wrap_gate::is_self_published(&event, authed_pubkey.as_deref());

    // Verify signature off the async runtime — schnorr verify + SHA-256 is
    // CPU-bound and would otherwise block the Tokio event loop (RELAY_OPTIMIZATIONS §3).
    let event_for_verify = event.clone();
    let valid = tokio::task::spawn_blocking(move || verify_event(&event_for_verify))
        .await
        .unwrap_or(false);
    if !valid {
        tracing::debug!(
            event_id = log_prefix(&event.id),
            pubkey = log_prefix(&event.pubkey),
            "Rejected: invalid signature"
        );
        return vec![ok_frame(&event.id, false, "invalid: signature verification failed")];
    }

    // Per-pubkey budget (`protocol::rate_limit`), over all the key's
    // connections. After the signature check, so nobody can spend another
    // key's budget, and before any lookup.
    if over_pubkey_budget(state, &event) {
        state.metrics.pubkey_rate_limited.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if gates.pubkey_rate_limited.record() {
            tracing::info!(
                pubkey = log_prefix(&event.pubkey),
                kind = event.kind,
                "Rejected publish: pubkey over its event budget"
            );
        }
        return vec![ok_frame(&event.id, false, PUBKEY_RATE_LIMITED)];
    }

    // NIP-29 group metadata (39000-39009) is RELAY-generated: the relay signs and
    // writes its own group state directly (never accepting it over EVENT), so any
    // inbound one is a forgery trying to spoof the admin/member lists (#112).
    if crate::nostr::event::is_relay_generated_kind(event.kind) {
        return vec![format!(
            r#"["OK","{}",false,"restricted: kind {} is relay-generated"]"#,
            event.id, event.kind
        )];
    }

    // Clients act on the backend's word that a space changed or was deleted
    // (`nostr::space_nudge`).
    if event.kind == KIND_SPACE_CONFIG_CHANGED {
        if !state.config.is_ingest(&event.pubkey) {
            return vec![ok_frame(&event.id, false, "restricted: only this relay's backend publishes kind 20900")];
        }
        if space_nudge::is_old(&event, wrap_gate::unix_now()) {
            return vec![ok_frame(&event.id, false, "invalid: kind 20900 is passed on within a minute")];
        }
    }

    // Operator moderation (App Store 1.2): an event the operator removed is
    // never stored again, and a suspended account may only delete its own
    // content. Checked before every kind-specific path, NIP-29 ops included.
    // Fails closed like the membership gate: a lookup error rejects the write.
    // The connection's own account counts as well as the event's author: a
    // gift wrap is signed by a throwaway key.
    let mstate = match state.pool.moderation_state(&event.id, &event.pubkey, authed_pubkey.as_deref()).await {
        Ok(mstate) => {
            if let Some(reason) = moderation_gate::block_reason(event.kind, &mstate) {
                tracing::info!(
                    event_id = log_prefix(&event.id),
                    pubkey = log_prefix(&event.pubkey),
                    session_suspended = mstate.session_suspended,
                    kind = event.kind,
                    reason,
                    "Rejected publish: operator moderation",
                );
                return vec![format!(r#"["OK","{}",false,"{}"]"#, event.id, reason)];
            }
            // A shadowed author's write goes through as normal (it must not
            // learn it is shadowed); make sure the live-broadcast filter
            // already knows the pubkey before this event is fanned out, even
            // if the periodic refresh hasn't run since the operator acted. The
            // same for a removed post put back while its author is suspended,
            // the one post of theirs that still gets this far.
            if mstate.shadowed || (mstate.suspended && moderation_gate::hidden_by_suspension(event.kind)) {
                state.note_shadowed(&event.pubkey);
            }
            mstate
        }
        Err(e) => {
            tracing::error!(
                error = %e,
                event_id = log_prefix(&event.id),
                "Moderation lookup failed; rejecting publish",
            );
            return vec![format!(
                r#"["OK","{}",false,"error: could not check moderation state"]"#,
                event.id
            )];
        }
    };

    // NIP-62: a request to vanish has a path of its own.
    if event.kind == crate::nostr::vanish::KIND_VANISH {
        return crate::nostr::vanish::handle_request(state, broadcast_tx, event).await;
    }

    // Gift-wrap intake (`RELAY_WRAP_INTAKE_GATE`): a public relay with no
    // write auth is otherwise everyone's DM inbox. A kind-1059 lands here only
    // when a recipient has a relay list stored here that admits it (a 10050
    // naming this relay, or a 10002 with no 10050), or when its recipient is
    // the authenticated publisher. Postgres only; the embedded relay skips it.
    if let Some(frame) = wrap_intake_refusal(state, &event, authed_pubkey.as_deref(), gates).await {
        return vec![frame];
    }

    // Deletions stick (security audit 2026-10): an event a prior NIP-09 /
    // NIP-29 deletion covers is refused, whoever re-sends it. Fails closed.
    match state.pool.is_deleted(&event).await {
        Ok(true) => {
            tracing::debug!(event_id = log_prefix(&event.id), kind = event.kind, "Rejected publish: deleted");
            return vec![format!(r#"["OK","{}",false,"deleted: this event was deleted"]"#, event.id)];
        }
        Ok(false) => {}
        Err(e) => {
            tracing::error!(error = %e, event_id = log_prefix(&event.id), "Deletion lookup failed; rejecting publish");
            return vec![format!(
                r#"["OK","{}",false,"error: could not check deletion state"]"#,
                event.id
            )];
        }
    }

    // A shadowed account's direct messages reach nobody but themselves, like
    // everything else it writes. After every other check, so it gets the same
    // answers as anyone.
    if moderation_gate::drops_silently(event.kind, &mstate, self_published) {
        let new = state.dropped_wraps.lock().map(|mut dropped| dropped.note(&event.id)).unwrap_or(true);
        return vec![ok_frame(&event.id, true, if new { "" } else { "duplicate:" })];
    }

    // #115 — music events (31683/33123/30119) must carry the structural tags the
    // client relies on (title + d). Previously stored unvalidated.
    if crate::music::kinds::is_music_kind(event.kind)
        && !crate::music::kinds::validate_music_event(event.kind, &event.tags)
    {
        return vec![format!(
            r#"["OK","{}",false,"invalid: music events require title and d tags"]"#,
            event.id
        )];
    }

    // Held until the event is answered.
    let _turn = match turn_to_manage(state, &event, authed_pubkey.as_deref()).await {
        Ok(turn) => turn,
        Err(frame) => return vec![frame],
    };

    // Handle NIP-29 moderation events. Each handler stores the event together
    // with what it changes.
    match event.kind {
        9000 => {
            let group_id = event.get_tag_value("h");
            let result = crate::nostr::nip29::moderation::handle_put_user(&state.pool, &event)
                .await
                .unwrap_or_else(|e| not_carried_out(&event, e));
            broadcast_if_ok(state, broadcast_tx, &result, event);
            republish_metadata_if_ok(state, broadcast_tx, &result, group_id).await;
            return result;
        }
        9001 => {
            let group_id = event.get_tag_value("h");
            let result =
                crate::nostr::nip29::moderation::handle_remove_user(&state.pool, &event)
                    .await
                    .unwrap_or_else(|e| not_carried_out(&event, e));
            broadcast_if_ok(state, broadcast_tx, &result, event);
            republish_metadata_if_ok(state, broadcast_tx, &result, group_id).await;
            return result;
        }
        9002 => {
            let group_id = event.get_tag_value("h");
            let result = crate::nostr::nip29::groups::handle_edit_metadata(&state.pool, &event)
                .await
                .unwrap_or_else(|e| not_carried_out(&event, e));
            broadcast_if_ok(state, broadcast_tx, &result, event);
            republish_metadata_if_ok(state, broadcast_tx, &result, group_id).await;
            return result;
        }
        9007 => {
            // SECURITY: on a restricted (embedded/personal) relay, only the
            // owner may create groups — otherwise a stranger could spam groups
            // and fill the host's disk.
            if state.hosted_only
                && state.owner_pubkey.as_deref() != Some(event.pubkey.as_str())
            {
                return vec![format!(
                    r#"["OK","{}",false,"restricted: only the relay owner can create groups"]"#,
                    event.id
                )];
            }
            let group_id = event.get_tag_value("h");
            let result = crate::nostr::nip29::groups::handle_create_group(&state.pool, &event)
                .await
                .unwrap_or_else(|e| not_carried_out(&event, e));
            broadcast_if_ok(state, broadcast_tx, &result, event);
            republish_metadata_if_ok(state, broadcast_tx, &result, group_id).await;
            return result;
        }
        9008 => {
            let result = crate::nostr::nip29::groups::handle_delete_group(&state.pool, &event)
                .await
                .unwrap_or_else(|e| not_carried_out(&event, e));
            broadcast_if_ok(state, broadcast_tx, &result, event);
            return result;
        }
        5 => {
            // SECURITY (audit 2026-10): on a restricted relay a kind 5 is
            // only accepted when it deletes something this relay holds for
            // the sender — otherwise a stranger could store unlimited "deletions"
            // of ids that never existed here (the general hosted-only guard
            // below never ran for kind 5).
            if state.hosted_only && !hosted_deletion_allowed(state, &event).await {
                return vec![hosted_only_rejection(&event)];
            }
            let result = match crate::nostr::nip29::moderation::handle_deletion(&state.pool, &event).await {
                Ok(outcome) => outcome.frames,
                Err(e) => not_carried_out(&event, e),
            };
            broadcast_if_ok(state, broadcast_tx, &result, event);
            return result;
        }
        9005 => {
            let result =
                crate::nostr::nip29::moderation::handle_delete_event(&state.pool, &event)
                    .await
                    .unwrap_or_else(|e| not_carried_out(&event, e));
            broadcast_if_ok(state, broadcast_tx, &result, event);
            return result;
        }
        9021 => {
            let group_id = event.get_tag_value("h");
            let outcome =
                crate::nostr::nip29::membership::handle_join_request(&state.pool, &event).await;
            let (result, changed) = membership_answer(outcome, &event);
            broadcast_if_ok(state, broadcast_tx, &result, event);
            // Re-sign the group state only when the member list changed: a
            // repeat join, or a pending request to a closed group, leaves it
            // as it was.
            if changed {
                republish_metadata_if_ok(state, broadcast_tx, &result, group_id).await;
            }
            return result;
        }
        // NIP-29 management kinds the relay does not implement (edit status,
        // add/remove permission, set role, create invite). They used to fall
        // through to the regular-content path and were stored for any group
        // member; other NIP-29 clients read them as authoritative group
        // changes. Accept them from the group's admins only (audit 2026-10).
        9003 | 9004 | 9006 | 9009 | 9020 => {
            let authorized = match event.get_tag_value("h") {
                Some(gid) => state.pool.is_admin(&gid, &event.pubkey).await.unwrap_or(false),
                None => false,
            };
            if !authorized {
                return vec![format!(
                    r#"["OK","{}",false,"restricted: not authorized"]"#,
                    event.id
                )];
            }
            // An admin's event is stored like regular group content below.
        }
        9022 => {
            let group_id = event.get_tag_value("h");
            // SECURITY (audit 2026-10): on a restricted relay only a current
            // member of a hosted group has a leave to record; anything else
            // was a free stored event for a stranger.
            if state.hosted_only {
                let is_member = match &group_id {
                    Some(gid) => state.pool.group_has_member(gid, &event.pubkey).await.unwrap_or(false),
                    None => false,
                };
                if !is_member {
                    return vec![hosted_only_rejection(&event)];
                }
            }
            let outcome = crate::nostr::nip29::membership::handle_leave(&state.pool, &event).await;
            let (result, changed) = membership_answer(outcome, &event);
            broadcast_if_ok(state, broadcast_tx, &result, event);
            // A platform-space member has no relay member row: the 9022 is
            // stored for the backend, the relay's group state is unchanged.
            if changed {
                republish_metadata_if_ok(state, broadcast_tx, &result, group_id).await;
            }
            return result;
        }
        _ => {}
    }

    // Distinct h tags, in tag order. Multi-space events (music) may list
    // several, at most MAX_H_TAGS; each is resolved once below.
    let h_tags = distinct_h_tags(&event);

    // SECURITY: a restricted relay (embedded/personal, possibly publicly
    // tunneled) is NOT a general-purpose relay — it only stores content for the
    // NIP-29 groups it hosts. Reject any regular event that isn't h-tagged to an
    // existing group (any of its h tags will do), so a stranger can't fill the
    // host's disk with arbitrary events (open-relay abuse).
    if state.hosted_only && !names_hosted_group(state, &h_tags).await {
        return vec![hosted_only_rejection(&event)];
    }

    // Publish-side membership gate. NIP-29 management kinds matched above and
    // returned early; everything reaching here is regular content. If it's
    // h-tagged (space-scoped) and the kind is subject to the gate, we must
    // verify the author is a current member of EVERY listed space the relay
    // resolves (`app.space_members` ∪ `relay.group_members`) — otherwise a
    // kicked user keeps posting via the same WebSocket (the per-connection
    // membership cache is read-side only and stale post-kick), or shares a
    // track into a space they are not in. An event the operator is putting back
    // passed this gate when it was new.
    if !h_tags.is_empty()
        && !mstate.put_back
        && crate::nostr::membership_gate::requires_h_membership_check(event.kind)
    {
        // What the author is posting, where, and when: a mute can cover one
        // channel, and a channel has settings of its own.
        let posting = crate::nostr::channel_gate::Posting::of(&event);
        if posting.answers.len() > crate::nostr::channel_gate::MAX_ANSWERS {
            return vec![ok_frame(&event.id, false, "invalid: a reaction or a vote in a space answers at most 8 messages")];
        }
        let now = wrap_gate::unix_now();
        // Resolve each distinct id once (at most MAX_H_TAGS — enforced above).
        let mut statuses: Vec<SpaceMembership> = Vec::with_capacity(h_tags.len());
        let mut slowed: Vec<SlowMode> = Vec::new();
        for h in &h_tags {
            let standing = state.pool.space_membership(h, &event.pubkey, &posting, now)
                .await
                .unwrap_or_else(|e| {
                    // Fail closed: a DB error during the gate check rejects
                    // the publish rather than leaking it past the kick.
                    tracing::error!(
                        error = %e,
                        space_id = %h,
                        pubkey = log_prefix(&event.pubkey),
                        "Membership lookup failed; rejecting publish",
                    );
                    SpaceMembership::NonMember.into()
                });
            statuses.push(standing.membership);
            slowed.extend(standing.slow_mode);
        }
        if let Some(reason) = evaluate_publish_gate(&event, &statuses).refusal() {
            // Name the space that failed the check (first one the author is not
            // free to post in, else the first id) so the log says which
            // membership was missing.
            let offending = statuses
                .iter()
                .position(|s| !matches!(s, SpaceMembership::Member | SpaceMembership::Unknown))
                .and_then(|i| h_tags.get(i))
                .or_else(|| h_tags.first())
                .map(String::as_str)
                .unwrap_or("");
            tracing::info!(
                pubkey = log_prefix(&event.pubkey),
                space_id = %offending,
                h_tags = h_tags.len(),
                kind = event.kind,
                reason,
                "Rejected publish: membership gate",
            );
            return vec![format!(
                r#"["OK","{}",false,"{}"]"#,
                event.id, reason
            )];
        }
        // Slow mode comes last: only what is about to be stored takes a turn.
        if !slowed.is_empty() {
            match state.pool.claim_slow_mode(&event, posting.edits.as_deref(), &slowed).await {
                Ok(None) => {}
                Ok(Some(until)) => {
                    let reason = slow_mode_refusal(until, now);
                    tracing::info!(
                        pubkey = log_prefix(&event.pubkey),
                        channel_id = %slowed[0].channel,
                        kind = event.kind,
                        until,
                        "Rejected publish: slow mode",
                    );
                    return vec![format!(r#"["OK","{}",false,"{}"]"#, event.id, reason)];
                }
                Err(e) => {
                    tracing::error!(error = %e, event_id = log_prefix(&event.id), "Slow mode lookup failed");
                    return vec![format!(r#"["OK","{}",false,"error: could not check slow mode"]"#, event.id)];
                }
            }
        }
    }

    // NIP-01 ephemeral kinds (20000–29999) are relayed to live subscribers
    // but never persisted: they are refetch hints (kind 20900 space-config
    // nudges, typing/presence style signals), not history, and would only
    // bloat `relay.events` for REQs that must never return them anyway.
    if event.is_ephemeral() {
        if event.kind == KIND_SPACE_CONFIG_CHANGED && !state.runtime.nudges.first(&event, wrap_gate::unix_now()) {
            return vec![ok_frame(&event.id, true, "duplicate:")];
        }
        tracing::debug!(
            event_id = log_prefix(&event.id),
            kind = event.kind,
            pubkey = log_prefix(&event.pubkey),
            "Ephemeral event broadcast (not stored)"
        );
        let id = event.id.clone();
        accept_live(state, broadcast_tx, event);
        return vec![format!(r#"["OK","{}",true,""]"#, id)];
    }

    // Store regular events
    match state.pool.store_event_flagged(&event, self_published).await {
        Ok(true) => {
            tracing::debug!(
                event_id = log_prefix(&event.id),
                kind = event.kind,
                pubkey = log_prefix(&event.pubkey),
                "Event stored"
            );
            let id = event.id.clone();
            accept_live(state, broadcast_tx, event);
            vec![format!(r#"["OK","{}",true,""]"#, id)]
        }
        Ok(false) => {
            tracing::trace!(event_id = log_prefix(&event.id), "Duplicate event");
            vec![format!(r#"["OK","{}",true,"duplicate:"]"#, event.id)]
        }
        Err(e) => {
            tracing::error!(
                event_id = log_prefix(&event.id),
                kind = event.kind,
                error = %e,
                "Failed to store event"
            );
            vec![format!(r#"["OK","{}",false,"error: {e}"]"#, event.id)]
        }
    }
}

/// The `OK false` frame for a kind-1059 the intake gate refuses, or `None`
/// when the event is to be stored (every non-wrap, gate off, embedded relay,
/// a recipient with a qualifying list here, a self-wrap, or `warn` mode —
/// which counts the would-be refusal instead). One list lookup per
/// wrap, never per recipient; none at all for a self-wrap or an over-cap
/// wrap. Like the moderation gate, `enforce` fails closed on a lookup error;
/// `warn` keeps accepting. Every decision is counted (relay-wide and on the
/// connection); only a connection's first few are logged
/// ([`GATE_LOG_LINES_PER_CONNECTION`]).
async fn wrap_intake_refusal(
    state: &Arc<AppState>,
    event: &Event,
    authed: Option<&str>,
    gates: &mut GateTally,
) -> Option<String> {
    let gate = state.config.wrap_intake_gate;
    if !wrap_gate::intake_needs_dm_relay_lookup(gate, event, authed) {
        return None;
    }
    let recipients = wrap_gate::wrap_recipients(event);
    let lists = if recipients.is_empty() || recipients.len() > wrap_gate::MAX_WRAP_RECIPIENTS {
        // Settled from the event alone; no lookup.
        Vec::new()
    } else {
        match state.pool.relay_lists_for(&recipients).await {
            Ok(Some(lists)) => lists,
            // A backend without an intake gate (embedded SQLite): the
            // personal relay's own write policy applies instead.
            Ok(None) => return None,
            Err(e) => {
                tracing::error!(error = %e, event_id = log_prefix(&event.id), "Relay list lookup failed");
                if gate == WrapIntakeGate::Enforce {
                    return Some(format!(
                        r#"["OK","{}",false,"error: could not check DM relay lists"]"#,
                        event.id
                    ));
                }
                return None;
            }
        }
    };
    let own_urls = state.auth_relay_urls.read().unwrap_or_else(|e| e.into_inner()).clone();
    let recipient = recipients.first().map(|p| log_prefix(p)).unwrap_or_default();
    match wrap_gate::wrap_intake(gate, event, authed, &lists, &own_urls) {
        WrapIntake::Store => None,
        WrapIntake::StoreAndLog(why) => {
            state.metrics.wrap_intake_would_refuse.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if gates.wrap_intake_would_refuse.record() {
                tracing::info!(
                    event_id = log_prefix(&event.id),
                    recipient,
                    recipients = recipients.len(),
                    reason = why.label(),
                    "wrap intake (warn): enforce would refuse this kind 1059"
                );
            }
            None
        }
        WrapIntake::Refuse(why) => {
            state.metrics.wrap_intake_refused.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if gates.wrap_intake_refused.record() {
                tracing::info!(
                    event_id = log_prefix(&event.id),
                    recipient,
                    recipients = recipients.len(),
                    reason = why.label(),
                    "Rejected publish: wrap intake"
                );
            }
            Some(format!(r#"["OK","{}",false,"{}"]"#, event.id, why.message()))
        }
    }
}

/// Longest subscription id accepted (NIP-11 `max_subid_length`). NIP-01 says
/// 64; some clients build longer ones, and every EVENT frame repeats the id.
pub const MAX_SUB_ID_LEN: usize = 256;

/// Why a REQ was not run.
enum ReqRefusal {
    /// Nothing to answer to: the frame has no usable sub id or filter.
    Notice(&'static str),
    Closed { sub_id: String, reason: String },
}

/// Read and check a REQ: the sub id and its filters.
fn parse_req(msg: &serde_json::Value) -> Result<(String, Vec<Filter>), ReqRefusal> {
    let Some(sub_id) = msg.get(1).and_then(|v| v.as_str()).map(str::to_string) else {
        return Err(ReqRefusal::Notice("missing subscription ID"));
    };
    if sub_id.len() > MAX_SUB_ID_LEN {
        let reason = format!("invalid: subscription ID too long (max {MAX_SUB_ID_LEN})");
        return Err(ReqRefusal::Closed { sub_id, reason });
    }

    // NIP-01: a REQ may carry MULTIPLE filters (msg[2..]); an event matches the
    // subscription if it matches ANY of them. Previously only the first was honored
    // (#19), silently dropping the rest.
    const MAX_FILTERS: usize = 16;
    let items = msg.as_array().map(|a| &a[2..]).unwrap_or_default();
    if items.is_empty() {
        return Err(ReqRefusal::Notice("invalid filter"));
    }
    if items.len() > MAX_FILTERS {
        return Err(ReqRefusal::Closed { sub_id, reason: "invalid: too many filters".to_string() });
    }
    let mut filters = Vec::with_capacity(items.len());
    for item in items {
        match serde_json::from_value::<Filter>(item.clone()) {
            Ok(f) => filters.push(f),
            Err(_) => return Err(ReqRefusal::Notice("invalid filter")),
        }
    }
    // Bound each value list (ids, authors, kinds, every #x): a live
    // subscription keeps its filters for the life of the socket and every
    // broadcast event is matched against them.
    if let Some(list) = filters.iter().find_map(Filter::oversized_list) {
        let max = crate::nostr::filter::MAX_FILTER_VALUES;
        return Err(ReqRefusal::Closed { sub_id, reason: format!("invalid: too many values in {list} (max {max})") });
    }
    Ok((sub_id, filters))
}

/// Refuse a REQ. An earlier subscription under the id ends too: the client is
/// told it is closed, and would otherwise go on getting its events.
async fn close_req<O: Outbox>(
    subscriptions: &Mutex<SubscriptionManager>,
    out: &mut O,
    sub_id: &str,
    reason: &str,
) -> Result<(), PeerGone> {
    subscriptions.lock().await.remove(sub_id);
    out.send(closed_frame(sub_id, reason)).await
}

/// Would an anonymous REQ for these `#h` values come back empty only because
/// nobody is signed in? True for a private NIP-29 group and for a platform
/// space (whose content is always members-only). An open NIP-29 group, and an
/// id this relay does not know, are answered like any other filter. A failed
/// lookup counts as no: the query that follows reports the store's trouble.
async fn needs_auth_to_read(state: &AppState, h_tags: &[String]) -> bool {
    if h_tags.is_empty() {
        return false;
    }
    if state.pool.any_private(h_tags).await.unwrap_or(false) {
        return true;
    }
    nip42::any_platform_space(&state.pool, h_tags).await.unwrap_or(false)
}

async fn handle_req<O: Outbox>(
    msg: serde_json::Value,
    state: &Arc<AppState>,
    subscriptions: &Arc<Mutex<SubscriptionManager>>,
    authed_pubkey: &Option<String>,
    gates: &mut GateTally,
    out: &mut O,
) -> Result<(), PeerGone> {
    let (sub_id, filters) = match parse_req(&msg) {
        Ok(req) => req,
        Err(ReqRefusal::Notice(text)) => return out.send(serde_json::json!(["NOTICE", text]).to_string()).await,
        Err(ReqRefusal::Closed { sub_id, reason }) => return close_req(subscriptions, out, &sub_id, &reason).await,
    };
    drop(msg);

    // NIP-42: an anonymous client REQ-ing a members-only group or space gets an
    // explicit `auth-required` CLOSED so it knows to AUTH and retry, rather than
    // an empty EOSE it would take for "no messages". Members and open groups are
    // unaffected. Checked on the union of all filters' h_tags.
    if authed_pubkey.is_none() {
        let mut h_union: Vec<String> = filters.iter().flat_map(|f| f.h_tags.iter().cloned()).collect();
        h_union.sort_unstable();
        h_union.dedup();
        if needs_auth_to_read(state, &h_union).await {
            return close_req(subscriptions, out, &sub_id, "auth-required: this group requires authentication").await;
        }
    }

    // NIP-17: gift wraps are served only to their authenticated recipient
    // (docs/DM_WIRE_CONTRACT.md §7.1). An anonymous REQ that explicitly asks
    // for kind 1059 gets an `auth-required` CLOSED so the client AUTHs and
    // retries; in `warn` mode we serve as before and count the would-be
    // denial (a connection's first few are also logged).
    if authed_pubkey.is_none() && wrap_gate::filters_want_wraps(&filters) {
        match state.config.wrap_auth_gate {
            WrapAuthGate::Enforce => {
                let reason = "auth-required: gift wraps are served only to their recipient";
                return close_req(subscriptions, out, &sub_id, reason).await;
            }
            WrapAuthGate::Warn => {
                state.metrics.wrap_gate_would_deny_reqs.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if gates.wrap_reqs_would_deny.record() {
                    tracing::info!(sub_id, "wrap gate (warn): anonymous REQ for kind 1059 would be denied");
                }
            }
            WrapAuthGate::Off => {}
        }
    }

    // NIP-56: a report names its reporter, so it is served only to its author
    // (or the ingest role). An anonymous REQ that explicitly asks for kind
    // 1984 is told to AUTH; one that merely could match gets them excluded.
    if authed_pubkey.is_none()
        && state.config.report_read_gate
        && report_gate::filters_want_reports(&filters)
    {
        let reason = "auth-required: reports are served only to their author";
        return close_req(subscriptions, out, &sub_id, reason).await;
    }

    // Register the subscription (all filters) for live events. Before the
    // stored query, so a REQ over the subscription cap costs no query. No live
    // event can be sent ahead of the stored ones: the connection reads the
    // live channel only between client frames.
    let filter_count = filters.len();
    let signed_in = authed_pubkey.is_some();
    let added = subscriptions.lock().await.add_within(Allowance::of(signed_in), sub_id.clone(), filters.clone());
    if let Err(reason) = added {
        state.metrics.subscription_refused.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if gates.subscription_refused.record() {
            tracing::info!(sub_id, filters = filter_count, signed_in, reason, "REQ refused: the connection holds all it may");
        }
        let reason = if signed_in { format!("error: {reason}") } else { SIGN_IN_TO_HOLD_MORE.to_string() };
        return close_req(subscriptions, out, &sub_id, &reason).await;
    }

    let ctx = read_ctx(state, authed_pubkey);
    let mut buffer = AnswerBuffer::new(state.config.req_buffer_bytes);
    let bounds = ReadBounds { page_rows: state.config.req_page_rows, max_events: usize::MAX };
    let stored = match read_stored(&state.pool, &sub_id, filters, &ctx, bounds, &mut buffer, out).await {
        Ok(results) => {
            tracing::debug!(sub_id, filters = filter_count, results, "REQ");
            buffer.flush(out).await
        }
        Err(StoredError::PeerGone) => Err(PeerGone),
        // A store that cannot answer (pool exhausted, query error) is told to the
        // client as CLOSED, never as EOSE. Both clients stamp their
        // since-watermark on EOSE, so a silent empty (or cut short) answer would
        // put the undelivered backlog outside their next catch-up window. The
        // sub does not stay registered either, nor an earlier one under the same
        // id, which this REQ was meant to replace: the client was told it is
        // closed and will re-REQ. Events of a page read before the failure may
        // have been sent; clients dedupe by id.
        Err(StoredError::Query(e)) => {
            tracing::warn!(
                sub_id,
                filters = filter_count,
                error = %e,
                "REQ query failed; CLOSED instead of EOSE"
            );
            return close_req(subscriptions, out, &sub_id, "error: query failed").await;
        }
        // Not reachable: this read has no event cap.
        Err(StoredError::TooMany) => Ok(()),
    };
    stored?;
    out.send(serde_json::json!(["EOSE", sub_id]).to_string()).await
}

/// `["CLOSED", <subId>, <reason>]`, JSON-escaped (a sub id is client text).
pub fn closed_frame(sub_id: &str, reason: &str) -> String {
    serde_json::json!(["CLOSED", sub_id, reason]).to_string()
}

/// Clock-skew margin (seconds) subtracted from the lag window start: an event
/// is stored (its `first_seen` stamped) a moment before it is broadcast.
const RESYNC_MARGIN_SECS: i64 = 5;

/// The resync shape of one client filter: the same filter restricted to rows
/// the relay first stored since `missed_since` (server time, so a NIP-59
/// backdated `created_at` cannot escape it). For a filter that can match kind
/// 1059 the client's `since` is dropped, mirroring the live rule
/// (`Filter::matches` ignores `since` for wraps) — otherwise a wrap backdated
/// below a near-"now" `since` would be lost by the lag the resync repairs.
pub fn resync_filter(filter: &Filter, missed_since: i64) -> Filter {
    let mut f = filter.clone();
    f.first_seen_since = Some(missed_since - RESYNC_MARGIN_SECS);
    if f.kinds.is_empty() || f.kinds.contains(&wrap_gate::KIND_GIFT_WRAP) {
        f.since = None;
    }
    f
}

/// How a resync ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Resync {
    /// This many EVENT frames were sent.
    Done(usize),
    /// The missed window holds more than `max_events` events.
    TooLarge,
}

/// Re-run every open subscription of a connection whose broadcast receiver
/// lagged, over the window it missed (`missed_since`, unix seconds: when it
/// last kept up), and send the EVENT frames (no EOSE: these subscriptions
/// already had theirs). Clients dedupe by id. Ephemeral kinds are not stored,
/// so a lag can still lose those: they are refetch hints, not history. A
/// subscription whose query fails is skipped (logged); it is not closed, since
/// live matching for it still works. A search is not run again: it takes no
/// live events ([`Filter::matches`]).
pub async fn resync_into<O: Outbox>(
    state: &Arc<AppState>,
    subscriptions: &Arc<Mutex<SubscriptionManager>>,
    authed_pubkey: &Option<String>,
    missed_since: i64,
    max_events: usize,
    out: &mut O,
) -> Result<Resync, PeerGone> {
    let ctx = read_ctx(state, authed_pubkey);
    let snapshot = subscriptions.lock().await.snapshot();
    let mut buffer = AnswerBuffer::new(state.config.req_buffer_bytes);
    let mut total = 0usize;
    for (sub_id, filters) in snapshot {
        let filters: Vec<Filter> =
            filters.iter().filter(|f| f.search.is_none()).map(|f| resync_filter(f, missed_since)).collect();
        let filter_count = filters.len();
        let bounds = ReadBounds { page_rows: state.config.req_page_rows, max_events: max_events - total };
        match read_stored(&state.pool, &sub_id, filters, &ctx, bounds, &mut buffer, out).await {
            Ok(n) => total += n,
            Err(StoredError::TooMany) => return Ok(Resync::TooLarge),
            Err(StoredError::PeerGone) => return Err(PeerGone),
            Err(StoredError::Query(e)) => {
                tracing::warn!(sub_id, filters = filter_count, error = %e, "Resync query failed; subscription skipped");
            }
        }
    }
    buffer.flush(out).await?;
    Ok(Resync::Done(total))
}

/// [`resync_into`] with no cap, returning the frames as a list (tests, tools).
pub async fn resync_subscriptions(
    state: &Arc<AppState>,
    subscriptions: &Arc<Mutex<SubscriptionManager>>,
    authed_pubkey: &Option<String>,
    missed_since: i64,
) -> Vec<String> {
    let mut frames: Vec<String> = Vec::new();
    let _ = resync_into(state, subscriptions, authed_pubkey, missed_since, usize::MAX, &mut frames).await;
    frames
}

/// `["NEG-OPEN", <subId>, <filter>, <initialMessageHex>]` → the relay builds a
/// sealed (created_at, id) vector for everything the filter matches under the
/// connection's read context, answers the initiator's first frame and keeps
/// the vector for follow-up NEG-MSGs.
async fn handle_neg_open(
    msg: serde_json::Value,
    state: &Arc<AppState>,
    subscriptions: &Arc<Mutex<SubscriptionManager>>,
    authed_pubkey: &Option<String>,
) -> Vec<String> {
    let sub_id = match msg.get(1).and_then(|v| v.as_str()) {
        Some(id) if !id.is_empty() && id.len() <= 64 => id.to_string(),
        _ => return vec![r#"["NOTICE","NEG-OPEN: missing subscription ID"]"#.to_string()],
    };
    let filter: Filter = match msg.get(2).cloned().map(serde_json::from_value) {
        Some(Ok(f)) => f,
        _ => return vec![format!(r#"["NEG-ERR","{}","error: invalid filter"]"#, sub_id)],
    };
    if let Some(list) = filter.oversized_list() {
        let max = crate::nostr::filter::MAX_FILTER_VALUES;
        return vec![format!(
            r#"["NEG-ERR","{}","invalid: too many values in {} (max {})"]"#,
            sub_id, list, max
        )];
    }
    let initial = match msg.get(3).and_then(|v| v.as_str()).map(hex::decode) {
        Some(Ok(bytes)) if !bytes.is_empty() => bytes,
        _ => return vec![format!(r#"["NEG-ERR","{}","error: invalid initial message"]"#, sub_id)],
    };

    if authed_pubkey.is_none()
        && wrap_gate::filters_want_wraps(std::slice::from_ref(&filter))
        && state.config.wrap_auth_gate == WrapAuthGate::Enforce
    {
        return vec![format!(
            r#"["NEG-ERR","{}","blocked: auth-required: gift wraps are served only to their recipient"]"#,
            sub_id
        )];
    }
    if authed_pubkey.is_none()
        && state.config.report_read_gate
        && report_gate::filters_want_reports(std::slice::from_ref(&filter))
    {
        return vec![format!(
            r#"["NEG-ERR","{}","blocked: auth-required: reports are served only to their author"]"#,
            sub_id
        )];
    }

    let ctx = read_ctx(state, authed_pubkey);
    let max = crate::db::event_store::MAX_NEG_IDS;
    let rows = match state.pool.query_event_ids(&filter, &ctx, max).await {
        Ok(rows) => rows,
        Err(e) => {
            tracing::error!(sub_id, error = %e, "NEG-OPEN query failed");
            return vec![format!(r#"["NEG-ERR","{}","error: query failed"]"#, sub_id)];
        }
    };
    if rows.len() as i64 > max {
        return vec![format!(r#"["NEG-ERR","{}","blocked: too many records"]"#, sub_id)];
    }

    let mut storage = negentropy::NegentropyStorageVector::with_capacity(rows.len());
    for (created_at, id) in &rows {
        let Ok(bytes) = hex::decode(id) else { continue };
        let Ok(id) = negentropy::Id::from_slice(&bytes) else { continue };
        if storage.insert((*created_at).max(0) as u64, id).is_err() {
            return vec![format!(r#"["NEG-ERR","{}","error: storage"]"#, sub_id)];
        }
    }
    if storage.seal().is_err() {
        return vec![format!(r#"["NEG-ERR","{}","error: storage"]"#, sub_id)];
    }

    let response = match reconcile_frame(&storage, &initial) {
        Ok(bytes) => bytes,
        Err(reason) => return vec![format!(r#"["NEG-ERR","{}","error: {reason}"]"#, sub_id)],
    };

    let signed_in = authed_pubkey.is_some();
    let opened = subscriptions.lock().await.neg_open(sub_id.clone(), storage, Allowance::of(signed_in));
    if let Err(reason) = opened {
        let reason = if signed_in { reason } else { SIGN_IN_TO_HOLD_MORE };
        return vec![format!(r#"["NEG-ERR","{}","blocked: {}"]"#, sub_id, reason)];
    }
    tracing::debug!(sub_id, records = rows.len(), "NEG-OPEN");
    vec![format!(r#"["NEG-MSG","{}","{}"]"#, sub_id, hex::encode(response))]
}

/// `["NEG-MSG", <subId>, <hex>]` from the initiator → one reconciliation round.
async fn handle_neg_msg(
    msg: serde_json::Value,
    subscriptions: &Arc<Mutex<SubscriptionManager>>,
) -> Vec<String> {
    let sub_id = match msg.get(1).and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return vec![r#"["NOTICE","NEG-MSG: missing subscription ID"]"#.to_string()],
    };
    let query = match msg.get(2).and_then(|v| v.as_str()).map(hex::decode) {
        Some(Ok(bytes)) if !bytes.is_empty() => bytes,
        _ => return vec![format!(r#"["NEG-ERR","{}","error: invalid message"]"#, sub_id)],
    };
    let mut subs = subscriptions.lock().await;
    let Some(storage) = subs.neg_use(&sub_id) else {
        return vec![format!(r#"["NEG-ERR","{}","closed: no such session"]"#, sub_id)];
    };
    match reconcile_frame(storage, &query) {
        Ok(bytes) => vec![format!(r#"["NEG-MSG","{}","{}"]"#, sub_id, hex::encode(bytes))],
        Err(reason) => vec![format!(r#"["NEG-ERR","{}","error: {reason}"]"#, sub_id)],
    }
}

async fn handle_neg_close(
    msg: serde_json::Value,
    subscriptions: &Arc<Mutex<SubscriptionManager>>,
) -> Vec<String> {
    if let Some(sub_id) = msg.get(1).and_then(|v| v.as_str()) {
        subscriptions.lock().await.neg_close(sub_id);
    }
    vec![]
}

/// Run one relay-side reconciliation round over a sealed storage vector. The
/// crate keeps no cross-frame state on the responder (timestamps reset per
/// frame), so a fresh `Negentropy` per frame is correct.
fn reconcile_frame(
    storage: &negentropy::NegentropyStorageVector,
    query: &[u8],
) -> Result<Vec<u8>, String> {
    let mut neg = negentropy::Negentropy::borrowed(storage, NEG_FRAME_SIZE_LIMIT)
        .map_err(|e| e.to_string())?;
    neg.reconcile(query).map_err(|e| e.to_string())
}

async fn handle_close(
    msg: serde_json::Value,
    subscriptions: &Arc<Mutex<SubscriptionManager>>,
) -> Vec<String> {
    if let Some(sub_id) = msg.get(1).and_then(|v| v.as_str()) {
        tracing::debug!(sub_id, "CLOSE");
        let mut subs = subscriptions.lock().await;
        subs.remove(sub_id);
        vec![format!(r#"["CLOSED","{}",""]"#, sub_id)]
    } else {
        vec![r#"["NOTICE","missing subscription ID"]"#.to_string()]
    }
}

/// Handle NIP-42 AUTH message: verify kind:22242 event, set authenticated pubkey,
/// and warm the per-connection space membership cache used by the broadcast filter.
async fn handle_auth(
    msg: serde_json::Value,
    state: &Arc<AppState>,
    authed_pubkey: &mut Option<String>,
    space_memberships: &mut HashSet<String>,
    challenge: &str,
) -> Vec<String> {
    let event: Event = match serde_json::from_value(msg.get(1).cloned().unwrap_or_default()) {
        Ok(e) => e,
        Err(_) => return vec![r#"["NOTICE","invalid AUTH event"]"#.to_string()],
    };

    // The `relay` tag must name one of this relay's own addresses. A personal
    // (hosted_only) relay is reachable via several (loopback/LAN/tunnel), so
    // the set holds all of them — it is never "any URL" (security audit
    // 2026-10: that allowed challenge forwarding from a hostile relay).
    let allowed_relay_urls = state
        .auth_relay_urls
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    if !crate::protocol::nip42::verify_auth_event(&event, challenge, &allowed_relay_urls, now) {
        tracing::debug!(
            event_id = log_prefix(&event.id),
            "AUTH failed: invalid challenge/relay/signature"
        );
        return vec![format!(
            r#"["OK","{}",false,"auth-required: verification failed"]"#,
            event.id
        )];
    }

    tracing::info!(
        pubkey = log_prefix(&event.pubkey),
        "Client authenticated (NIP-42)"
    );
    *authed_pubkey = Some(event.pubkey.clone());

    // Populate the broadcast-path membership cache from BOTH membership worlds
    // (app.space_members ∪ relay.group_members). Failures are logged but
    // non-fatal — the cache stays empty and h-tagged broadcasts will be hidden,
    // which is the safe default. Initial REQs still honour membership via the
    // SQL filter in event_store.
    match state.pool.members_of(&event.pubkey).await {
        Ok(set) => {
            tracing::debug!(
                pubkey = log_prefix(&event.pubkey),
                space_count = set.len(),
                "Loaded space memberships for broadcast filter"
            );
            *space_memberships = set;
        }
        Err(e) => {
            tracing::warn!(
                pubkey = log_prefix(&event.pubkey),
                error = %e,
                "Failed to load space memberships (h-tagged broadcasts will be hidden until reconnect)"
            );
        }
    }

    vec![format!(r#"["OK","{}",true,""]"#, event.id)]
}

#[cfg(test)]
mod gate_tally_tests {
    use super::*;

    /// A connection logs its first few decisions of a kind and counts the
    /// rest: the count keeps going after the lines stop.
    #[test]
    fn gate_count_logs_the_first_few_and_counts_them_all() {
        let mut count = GateCount::default();
        assert_eq!(count.nonzero(), None, "nothing counted: the field is left out of the log line");
        let logged: Vec<bool> = (0..10).map(|_| count.record()).collect();
        let cap = GATE_LOG_LINES_PER_CONNECTION as usize;
        assert!(logged[..cap].iter().all(|l| *l), "{logged:?}");
        assert!(logged[cap..].iter().all(|l| !*l), "{logged:?}");
        assert_eq!(count.get(), 10);
        assert_eq!(count.nonzero(), Some(10));
    }

    /// Each kind of decision has its own budget: a connection that used up
    /// its lines for one still logs its first of another.
    #[test]
    fn each_gate_decision_has_its_own_line_budget() {
        let mut tally = GateTally::default();
        for _ in 0..(GATE_LOG_LINES_PER_CONNECTION * 5) {
            tally.wrap_intake_refused.record();
        }
        assert!(!tally.wrap_intake_refused.record());
        assert!(tally.wrap_intake_would_refuse.record());
        assert!(tally.wrap_reqs_would_deny.record());
    }

    /// The count cannot wrap around and start logging again.
    #[test]
    fn gate_count_saturates() {
        let mut count = GateCount(u64::MAX - 1);
        assert!(!count.record());
        assert!(!count.record());
        assert_eq!(count.get(), u64::MAX);
    }
}

#[cfg(test)]
mod resync_tests {
    use super::*;

    /// The resync keeps the client's filter but pins it to the missed window
    /// by server receipt time; a filter that can match wraps drops `since`
    /// (as live matching does), one that cannot keeps it.
    #[test]
    fn resync_filter_pins_first_seen_and_mirrors_live_since_rule() {
        let inbox = Filter { kinds: vec![1059], since: Some(1_000_000), limit: Some(500), ..Default::default() };
        let r = resync_filter(&inbox, 2_000_000);
        assert_eq!(r.first_seen_since, Some(2_000_000 - RESYNC_MARGIN_SECS));
        assert_eq!(r.since, None, "backdated wraps must be recoverable");
        assert_eq!(r.limit, Some(500));

        let feed = Filter { kinds: vec![1, 9], since: Some(1_000_000), ..Default::default() };
        let r = resync_filter(&feed, 2_000_000);
        assert_eq!(r.since, Some(1_000_000), "non-wrap kinds keep the client's since");
        assert_eq!(r.first_seen_since, Some(2_000_000 - RESYNC_MARGIN_SECS));

        let any = Filter { since: Some(1_000_000), ..Default::default() };
        assert_eq!(resync_filter(&any, 2_000_000).since, None, "no kinds = may match wraps");
    }
}
