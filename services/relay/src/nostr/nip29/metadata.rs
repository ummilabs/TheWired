use std::collections::HashSet;

use crate::db::Db;
use crate::nostr::filter::Filter;
use crate::nostr::wrap_gate::ReadCtx;
use crate::protocol::live::{LiveEvent, LiveSender};
use crate::relay_identity::RelayIdentity;
use crate::server::AppState;

/// Build the tags + content for a kind:39000 group metadata event.
async fn build_group_metadata(
    db: &Db,
    group_id: &str,
) -> anyhow::Result<Option<(Vec<Vec<String>>, String)>> {
    let (name, picture, about, is_private, is_closed) = match db.get_group_metadata(group_id).await? {
        Some(r) => r,
        None => return Ok(None),
    };

    let mut tags = vec![vec!["d".to_string(), group_id.to_string()]];
    // NIP-29 metadata advertises group policy via marker tags.
    tags.push(vec![
        if is_private { "private" } else { "public" }.to_string(),
    ]);
    tags.push(vec![
        if is_closed { "closed" } else { "open" }.to_string(),
    ]);
    tags.push(vec!["name".to_string(), name.clone()]);
    if let Some(p) = &picture {
        tags.push(vec!["picture".to_string(), p.clone()]);
    }
    if let Some(a) = &about {
        tags.push(vec!["about".to_string(), a.clone()]);
    }

    // Content mirrors the human-readable metadata for clients that read it there.
    let content = serde_json::json!({
        "name": name,
        "picture": picture,
        "about": about,
    })
    .to_string();

    Ok(Some((tags, content)))
}

/// The leading tags of a 39001/39002 list event. SECURITY (audit 2026-10): a
/// private group's admin and member lists are members-only. Carrying the
/// group's `h` tag puts them under the same read predicate as the group's
/// content (`access::is_visible_to`, the Pg/SQLite SQL gates, the broadcast
/// filter): anonymous and non-member readers get nothing, members read them.
/// Public groups keep the bare `d` tag so other NIP-29 clients see no change.
/// 39000 is never gated — a non-member needs the name and the private/closed
/// markers to know it must AUTH / request to join.
fn list_tags(group_id: &str, is_private: bool) -> Vec<Vec<String>> {
    let mut tags = vec![vec!["d".to_string(), group_id.to_string()]];
    if is_private {
        tags.push(vec!["h".to_string(), group_id.to_string()]);
    }
    tags
}

/// Build the tags for a kind:39001 group admins event.
async fn build_group_admins(db: &Db, group_id: &str, is_private: bool) -> anyhow::Result<(Vec<Vec<String>>, String)> {
    let admins = db.get_group_admins(group_id).await?;
    let mut tags = list_tags(group_id, is_private);
    for pubkey in &admins {
        tags.push(vec!["p".to_string(), pubkey.clone(), "admin".to_string()]);
    }
    Ok((tags, String::new()))
}

/// Build the tags for a kind:39002 group members event. The list is whole:
/// clients read "not on it" as "not a member" (`MAX_GROUP_MEMBERS`).
async fn build_group_members(db: &Db, group_id: &str, is_private: bool) -> anyhow::Result<(Vec<Vec<String>>, String)> {
    let members = db.get_members(group_id).await?;
    let mut tags = list_tags(group_id, is_private);
    for pubkey in &members {
        tags.push(vec!["p".to_string(), pubkey.clone()]);
    }
    Ok((tags, String::new()))
}

/// Bring the stored lists of who is in a group (39001 and 39002) up to what
/// this version stores. Runs once at start, next to clients; what it has done
/// it does not find again.
pub async fn repair_stored_lists(state: &AppState) {
    // A delete takes them along now.
    match state.pool.delete_lists_without_group().await {
        Ok(0) => {}
        Ok(deleted) => tracing::info!(deleted, "Deleted the lists of groups that are gone"),
        Err(e) => tracing::error!(error = %e, "Could not delete the lists of groups that are gone"),
    }
    let groups = match state.pool.group_ids().await {
        Ok(groups) => groups,
        Err(e) => return tracing::error!(error = %e, "Could not look for groups to check the lists of"),
    };
    let mut signed = 0;
    for group_id in &groups {
        match repair_lists_of(state, group_id).await {
            Ok(repaired) => signed += usize::from(repaired),
            Err(e) => tracing::error!(group_id, error = %e, "Could not check the stored lists of a group"),
        }
    }
    if signed > 0 {
        tracing::info!(groups = signed, "Signed the lists of groups again");
    }
}

/// Sign a group's lists again when a stored one names other people than the
/// group has, or when it is private and one lacks the `h` tag that
/// [`list_tags`] gives it. False when there was nothing to do.
async fn repair_lists_of(state: &AppState, group_id: &str) -> anyhow::Result<bool> {
    let (db, relay) = (&state.pool, &state.relay_identity.pubkey);
    let _turn = state.runtime.group_turns.take(group_id).await;
    let Some((_, _, _, is_private, _)) = db.get_group_metadata(group_id).await? else {
        return Ok(false);
    };
    let lists = Filter { kinds: vec![39001, 39002], d_tags: vec![group_id.to_string()], ..Filter::default() };
    let of_any_group = ReadCtx { serve_all_spaces: true, ..ReadCtx::plain(Some(relay)) };
    let stored = db.query_events_ctx(&lists, &of_any_group).await?;

    let mut current = !is_private || stored.iter().all(|list| list.get_tag_value("h").is_some());
    for list in stored.iter().filter(|list| list.pubkey == *relay) {
        let people = match list.kind {
            39001 => db.get_group_admins(group_id).await?,
            _ => db.get_members(group_id).await?,
        };
        current &= HashSet::<String>::from_iter(people) == HashSet::from_iter(list.get_tag_values("p"));
    }
    if current {
        return Ok(false);
    }
    publish_group_metadata(db, &state.relay_identity, &state.broadcast_tx, group_id).await;
    if is_private {
        // What is left was signed with an earlier key of this relay.
        db.delete_untagged_lists(group_id).await?;
    }
    Ok(true)
}

/// Sign one metadata event with the relay identity, store it in place of the
/// one before, and broadcast it to subscribers.
async fn sign_store_broadcast(
    db: &Db,
    identity: &RelayIdentity,
    broadcast_tx: &LiveSender,
    kind: i32,
    tags: Vec<Vec<String>>,
    content: &str,
) -> anyhow::Result<()> {
    let event = identity.sign_event(kind, tags, content);
    db.replace_addressable(&event).await?;
    let _ = broadcast_tx.send(LiveEvent::shared(event));
    Ok(())
}

/// Regenerate, sign (with the relay identity), store, and broadcast the three
/// NIP-29 group state events (39000 metadata, 39001 admins, 39002 members).
///
/// Called after every state-changing NIP-29 op so that other clients
/// (0xchat / Chachi / Flotilla / Obelisk / our own) can render the group —
/// without this, the relay knows the group state but never publishes it, so
/// imported groups appear empty. Errors are logged and swallowed: failing to
/// publish metadata must not fail the underlying op (the member was still
/// added/removed in the group store).
///
/// The caller holds the group's turn (`intake::GroupTurns`) from the change on.
/// Clients take the member list for who may have the key of an encrypted
/// space, so the one stored last has to be the one of the last change.
pub async fn publish_group_metadata(
    db: &Db,
    identity: &RelayIdentity,
    broadcast_tx: &LiveSender,
    group_id: &str,
) {
    let is_private = match build_group_metadata(db, group_id).await {
        Ok(Some((tags, content))) => {
            let is_private = tags.iter().any(|t| t.first().map(String::as_str) == Some("private"));
            if let Err(e) =
                sign_store_broadcast(db, identity, broadcast_tx, 39000, tags, &content).await
            {
                tracing::warn!(group_id, error = %e, "Failed to publish 39000 metadata");
            }
            is_private
        }
        Ok(None) => {
            // Group no longer exists (e.g. just deleted) — nothing to publish.
            return;
        }
        Err(e) => {
            tracing::warn!(group_id, error = %e, "Failed to build 39000 metadata");
            // Unknown policy: fail closed and gate the lists.
            true
        }
    };

    match build_group_admins(db, group_id, is_private).await {
        Ok((tags, content)) => {
            if let Err(e) =
                sign_store_broadcast(db, identity, broadcast_tx, 39001, tags, &content).await
            {
                tracing::warn!(group_id, error = %e, "Failed to publish 39001 admins");
            }
        }
        Err(e) => tracing::warn!(group_id, error = %e, "Failed to build 39001 admins"),
    }

    match build_group_members(db, group_id, is_private).await {
        Ok((tags, content)) => {
            if let Err(e) =
                sign_store_broadcast(db, identity, broadcast_tx, 39002, tags, &content).await
            {
                tracing::warn!(group_id, error = %e, "Failed to publish 39002 members");
            }
        }
        Err(e) => tracing::warn!(group_id, error = %e, "Failed to build 39002 members"),
    }
}
