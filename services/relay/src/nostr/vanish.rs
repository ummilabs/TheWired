//! NIP-62 request to vanish (kind 62): an account asks this relay to delete
//! everything it published here.
//!
//! A request counts when one of its `relay` tags names this relay or is
//! `ALL_RELAYS`. The store then deletes every event the account signed up to
//! the request's `created_at`, deletions (kind 5) included, and the gift wraps
//! addressed to it, and remembers the account and the time so that none of it
//! can be published again (`Db::vanish`). What the account publishes later is
//! accepted as usual; the request is not a ban.
//!
//! The request itself is kept, served and broadcast like any event: it tells
//! other readers of this relay what was asked. A kind 5 against it has no
//! effect. It is accepted from everyone the relay would
//! otherwise refuse, suspended accounts included (`nostr::moderation_gate`).
//!
//! Only events are deleted. Group membership is state the relay keeps for the
//! group, and operator records (suspensions, removed events) are not the
//! account's to erase. The backend reads `relay.vanished` and deletes what it
//! holds about the account (`services/relayDeletionRequests.ts` there).

use std::sync::Arc;

use crate::nostr::event::Event;
use crate::nostr::filter::Filter;
use crate::nostr::wrap_gate::{ReadCtx, KIND_GIFT_WRAP};
use crate::protocol::live::{LiveEvent, LiveSender};
use crate::protocol::nip42::relay_url_allowed;
use crate::server::AppState;

pub const KIND_VANISH: i32 = 62;

/// The `relay` tag value that addresses every relay. Upper case only.
const ALL_RELAYS: &str = "ALL_RELAYS";

/// What honouring a request removed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VanishOutcome {
    /// Events the account had signed.
    pub authored: u64,
    /// Gift wraps addressed to it.
    pub wraps: u64,
}

/// Why this relay does not act on a request, or `None` when it must.
/// `own_urls` are compared like a NIP-42 `relay` tag.
fn refusal(event: &Event, own_urls: &[String]) -> Option<&'static str> {
    // Stored without the space membership gate and out of a moderator's reach,
    // so it must not be a way to post into a space.
    if event.tags.iter().any(|t| t.first().is_some_and(|name| name == "h")) {
        return Some("invalid: a request to vanish belongs to no group");
    }
    let relays = event.get_tag_values("relay");
    if relays.is_empty() {
        return Some("invalid: a request to vanish needs a relay tag");
    }
    if relays.iter().any(|r| r == ALL_RELAYS || relay_url_allowed(r, own_urls)) {
        return None;
    }
    Some("invalid: this request to vanish names another relay")
}

/// Answer a kind 62 whose signature and moderation state are checked.
pub async fn handle_request(
    state: &Arc<AppState>,
    broadcast_tx: &LiveSender,
    event: Event,
) -> Vec<String> {
    let ok = |accepted: bool, message: &str| vec![format!(r#"["OK","{}",{accepted},"{message}"]"#, event.id)];
    if let Some(reason) = refusal(&event, &state.own_relay_urls()) {
        return ok(false, reason);
    }
    let outcome = async {
        if state.hosted_only && !knows_account(state, &event.pubkey).await? {
            return Ok(None);
        }
        state.pool.vanish(&event).await
    };
    match outcome.await {
        Ok(Some(VanishOutcome { authored, wraps })) => {
            tracing::info!(pubkey = &event.pubkey[..12], authored, wraps, "NIP-62 request to vanish");
            let answer = ok(true, "");
            let _ = broadcast_tx.send(LiveEvent::shared(event));
            answer
        }
        Ok(None) => ok(true, "duplicate:"),
        Err(e) => {
            tracing::error!(error = %e, pubkey = &event.pubkey[..12], "Request to vanish failed");
            ok(false, "error: could not delete the account's events, try again")
        }
    }
}

/// Honour the requests this relay stored before it acted on them, once each:
/// they were answered with OK, so nobody sends them again.
pub async fn honour_stored(state: &AppState) {
    let own_urls = state.own_relay_urls();
    let stored = match state.pool.pending_vanish_requests().await {
        Ok(stored) => stored,
        Err(e) => return tracing::error!(error = %e, "Could not read stored requests to vanish"),
    };
    for request in stored.iter().filter(|r| refusal(r, &own_urls).is_none()) {
        match state.pool.vanish(request).await {
            Ok(Some(VanishOutcome { authored, wraps })) => {
                tracing::info!(pubkey = &request.pubkey[..12], authored, wraps, "Stored NIP-62 request honoured");
            }
            Ok(None) => {}
            Err(e) => tracing::error!(error = %e, pubkey = &request.pubkey[..12], "Stored request to vanish failed"),
        }
    }
}

/// Does this relay hold anything of the account's? A personal relay takes
/// events only from its groups' members, so a request from anyone else has
/// nothing to delete, and storing it would be free disk for strangers.
async fn knows_account(state: &AppState, pubkey: &str) -> anyhow::Result<bool> {
    if !state.pool.members_of(pubkey).await?.is_empty() {
        return Ok(true);
    }
    let theirs = [
        Filter { authors: vec![pubkey.to_string()], limit: Some(1), ..Filter::default() },
        Filter { kinds: vec![KIND_GIFT_WRAP], p_tags: vec![pubkey.to_string()], limit: Some(1), ..Filter::default() },
    ];
    for filter in &theirs {
        if !state.pool.query_events_ctx(filter, &ReadCtx::plain(Some(pubkey))).await?.is_empty() {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(relays: &[&str]) -> Event {
        Event {
            id: "id".into(),
            pubkey: "pk".into(),
            created_at: 1,
            kind: KIND_VANISH,
            tags: relays.iter().map(|r| vec!["relay".to_string(), r.to_string()]).collect(),
            content: String::new(),
            sig: String::new(),
        }
    }

    #[test]
    fn only_a_request_that_names_this_relay_counts() {
        let own = ["wss://relay.example.com".to_string()];
        for relays in [
            &["wss://relay.example.com"][..],
            &["wss://Relay.Example.com/"],
            &["wss://other.example.com", "wss://relay.example.com"],
            &["ALL_RELAYS"],
        ] {
            assert_eq!(refusal(&request(relays), &own), None, "{relays:?}");
        }
        let mut in_a_space = request(&["ALL_RELAYS"]);
        in_a_space.tags.push(vec!["h".into(), "space".into()]);
        assert!(refusal(&in_a_space, &own).is_some());
        for relays in [&[][..], &[""], &["all_relays"], &["wss://other.example.com"], &["wss://relay.example.com.evil.com"]] {
            assert!(refusal(&request(relays), &own).is_some_and(|r| r.starts_with("invalid:")), "{relays:?}");
        }
    }
}
