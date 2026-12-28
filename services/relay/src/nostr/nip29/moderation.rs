use std::collections::{HashMap, HashSet};

use crate::db::{Db, GroupChange, GroupRole, GroupUpdate, MemberOp};
use crate::nostr::event::Event;
use crate::nostr::filter::Filter;
use crate::nostr::membership_gate::distinct_h_tags;
use crate::nostr::mod_delete::{
    may_manage_messages, target_channel, target_in_group, ChannelRef, MANAGE_MESSAGES, MAX_TARGETS,
};
use crate::nostr::wrap_gate::unix_now;

/// Answer to a change someone made before the last one to the same member.
pub const OUTDATED: &str = "invalid: this member was changed after this event was signed";

/// Answer to adding or joining when the group has `MAX_GROUP_MEMBERS`.
pub const FULL: &str = "restricted: this group is full";

/// Answer to adding or joining where the backend, not the relay, keeps the
/// members (`Db::backend_keeps_members`).
pub const KEPT_ELSEWHERE: &str = "restricted: this space takes its members through the app, not over the relay";

/// Handle kind:9000 -- Put user (add to group, or change their role)
///
/// The elements after the pubkey in a `p` tag are roles (NIP-29). `admin` makes
/// an admin and `member` takes that back; a relay hint or a role this relay
/// does not have leaves the person's role as it is.
pub async fn handle_put_user(db: &Db, event: &Event) -> anyhow::Result<Vec<String>> {
    let group_id = match event.get_tag_value("h") {
        Some(id) => id,
        None => return Ok(vec![format!(r#"["OK","{}",false,"missing h tag"]"#, event.id)]),
    };

    if db.backend_keeps_members(&group_id).await? {
        return Ok(vec![format!(r#"["OK","{}",false,"{KEPT_ELSEWHERE}"]"#, event.id)]);
    }
    if !db.is_admin(&group_id, &event.pubkey).await? {
        return Ok(vec![format!(
            r#"["OK","{}",false,"not authorized"]"#,
            event.id
        )]);
    }

    let named_role = |tag: &[String]| {
        let names = |role: &str| tag.iter().skip(2).any(|r| r == role);
        match (names("admin"), names("member")) {
            (true, _) => Some(GroupRole::Admin),
            (false, true) => Some(GroupRole::Member),
            (false, false) => None,
        }
    };
    let targets: Vec<(String, MemberOp)> = event
        .tags
        .iter()
        .filter(|t| t.first().map(|s| s.as_str()) == Some("p"))
        .filter_map(|t| Some((t.get(1)?.clone(), MemberOp::Put(named_role(t)))))
        .collect();

    // Adding someone does not lift their ban; that is its own decision.
    for (pubkey, _) in &targets {
        if db.is_banned(&group_id, pubkey).await? {
            return Ok(vec![format!(
                r#"["OK","{}",false,"restricted: that account is banned from this group"]"#,
                event.id
            )]);
        }
    }

    change_members(db, event, &group_id, &targets).await
}

/// Handle kind:9001 -- Remove user (kick from group)
pub async fn handle_remove_user(db: &Db, event: &Event) -> anyhow::Result<Vec<String>> {
    let group_id = match event.get_tag_value("h") {
        Some(id) => id,
        None => return Ok(vec![format!(r#"["OK","{}",false,"missing h tag"]"#, event.id)]),
    };

    if !db.is_admin(&group_id, &event.pubkey).await? {
        return Ok(vec![format!(
            r#"["OK","{}",false,"not authorized"]"#,
            event.id
        )]);
    }

    let targets: Vec<(String, MemberOp)> = event
        .tags
        .iter()
        .filter(|t| t.first().map(|s| s.as_str()) == Some("p"))
        .filter_map(|t| Some((t.get(1)?.clone(), MemberOp::Remove)))
        .collect();

    change_members(db, event, &group_id, &targets).await
}

/// Carry out a 9000 / 9001 and answer it.
///
/// A group must keep at least one admin: an event that would take the last one
/// out, or their role, leaves the group with nobody able to moderate or delete
/// it, so all of it is refused.
async fn change_members(
    db: &Db,
    event: &Event,
    group_id: &str,
    targets: &[(String, MemberOp)],
) -> anyhow::Result<Vec<String>> {
    let refusal = match db.manage_group(event, group_id, GroupChange::Members(targets)).await? {
        GroupUpdate::Applied { .. } => {
            tracing::info!(group_id, kind = event.kind, members = targets.len(), "Group members changed");
            return Ok(vec![format!(r#"["OK","{}",true,""]"#, event.id)]);
        }
        GroupUpdate::Outdated => OUTDATED,
        GroupUpdate::LastAdmin => "restricted: a group must keep at least one admin",
        GroupUpdate::Full => FULL,
        GroupUpdate::NoGroup | GroupUpdate::Taken => "group not found",
    };
    Ok(vec![format!(r#"["OK","{}",false,"{refusal}"]"#, event.id)])
}

/// What a kind-5 did: the OK frame(s), how many distinct `e`/`a` targets it
/// named, and how many stored rows it actually removed.
pub struct DeletionOutcome {
    pub frames: Vec<String>,
    pub targets: usize,
    pub removed: u64,
}

/// Upper bound on distinct `e` + `a` targets in one kind 5: each costs a
/// lookup and a tombstone row. Clients delete one or a handful at a time.
pub const MAX_DELETION_TARGETS: usize = 100;

/// Handle kind:5 -- NIP-09 deletion (author deletes own events).
///
/// Deletions stick (security audit 2026-10): every target is also recorded in
/// the deletion tables, so a re-publish of the deleted event is refused.
/// `e` targets are recorded keyed with the SENDER as author — NIP-09 asks
/// relays to remember deletions of events they have not seen, and because a
/// valid event's id commits to its pubkey, a stranger's kind 5 can only ever
/// block ids the stranger signed. An `e` target this relay holds and someone
/// else authored is neither deleted nor recorded. `a` targets are honoured
/// only for the sender's own address and bound to the deletion's `created_at`.
///
/// The deletion is stored and sent to the groups its `h` tags name, so its
/// author has to have a place in each ([`outside_group`]). Nothing is deleted
/// or recorded before that is settled.
pub async fn handle_deletion(db: &Db, event: &Event) -> anyhow::Result<DeletionOutcome> {
    let reject = |msg: &str| DeletionOutcome {
        frames: vec![format!(r#"["OK","{}",false,"{msg}"]"#, event.id)],
        targets: 0,
        removed: 0,
    };

    let mut e_targets: Vec<String> = Vec::new();
    let mut a_targets: Vec<String> = Vec::new();
    for tag in &event.tags {
        match (tag.first().map(String::as_str), tag.get(1)) {
            (Some("e"), Some(id)) if !id.is_empty() && !e_targets.contains(id) => e_targets.push(id.clone()),
            (Some("a"), Some(addr)) if !addr.is_empty() && !a_targets.contains(addr) => a_targets.push(addr.clone()),
            _ => {}
        }
    }
    let targets = e_targets.len() + a_targets.len();
    if targets == 0 {
        // A kind 5 that deletes nothing is not a deletion; storing it would
        // only be free disk for whoever sends it.
        return Ok(reject("invalid: deletion names no e or a target"));
    }
    if targets > MAX_DELETION_TARGETS {
        return Ok(reject("invalid: too many deletion targets"));
    }

    // The `e` targets to delete, each with whether it is stored here, and the
    // groups the stored ones are in.
    let mut doomed: Vec<(&String, bool)> = Vec::new();
    let mut filed_in: HashSet<String> = HashSet::new();
    for target_id in &e_targets {
        let stored = db.get_event_by_id(target_id).await?;
        // Someone else's event: nothing of the sender's to delete or remember.
        if matches!(&stored, Some(target) if target.pubkey != event.pubkey) {
            continue;
        }
        doomed.push((target_id, stored.is_some()));
        filed_in.extend(stored.iter().flat_map(|target| target.get_tag_values("h")));
    }
    let addresses: Vec<(i32, &str)> = a_targets.iter().filter_map(|addr| own_address(addr, &event.pubkey)).collect();

    if outside_group(db, event, &filed_in, &addresses).await? {
        return Ok(reject("restricted: this deletion names a group you are not in"));
    }

    // Recorded before anything is removed, so a re-publish racing the deletion
    // finds the record (same order as kind 9005). Of an address, the versions
    // created at/before the deletion go (newer ones supersede it).
    for (target_id, _) in &doomed {
        db.record_deleted_event(target_id, &event.pubkey, &event.pubkey).await?;
    }
    for (kind, d_tag) in &addresses {
        db.record_deleted_address(*kind, &event.pubkey, d_tag, event.created_at, &event.pubkey).await?;
    }
    let stored: Vec<&str> = doomed.iter().filter(|(_, stored)| *stored).map(|(id, _)| id.as_str()).collect();
    let removed = db.delete_and_store(event, &stored, &addresses).await?;

    tracing::info!(pubkey = &event.pubkey[..12], targets, removed, "NIP-09 deletion");
    Ok(DeletionOutcome {
        frames: vec![format!(r#"["OK","{}",true,""]"#, event.id)],
        targets,
        removed,
    })
}

/// Kind and `d` of an `a` value that names one of `pubkey`'s own addresses.
fn own_address<'a>(addr: &'a str, pubkey: &str) -> Option<(i32, &'a str)> {
    let mut parts = addr.splitn(3, ':');
    let kind = parts.next()?.parse().ok()?;
    if parts.next()? != pubkey {
        return None;
    }
    Some((kind, parts.next()?))
}

/// Does a deletion name a group its author has no place in? They have one in a
/// group they are a member of, and in one that an event they delete is in: who
/// left a group still deletes what they posted there. `filed_in` holds the
/// groups of the `e` targets; the addresses are looked up only when it and the
/// membership leave a group open.
async fn outside_group(
    db: &Db,
    event: &Event,
    filed_in: &HashSet<String>,
    addresses: &[(i32, &str)],
) -> anyhow::Result<bool> {
    let mut open: Vec<String> = Vec::new();
    for group in distinct_h_tags(event) {
        if !filed_in.contains(&group) && !db.is_member(&group, &event.pubkey).await? {
            open.push(group);
        }
    }
    for (kind, d_tag) in addresses {
        if open.is_empty() {
            break;
        }
        let address = Filter {
            authors: vec![event.pubkey.clone()],
            kinds: vec![*kind],
            d_tags: vec![d_tag.to_string()],
            limit: Some(1),
            ..Filter::default()
        };
        for stored in db.query_events(&address, Some(&event.pubkey)).await? {
            open.retain(|group| !stored.get_tag_values("h").contains(group));
        }
    }
    Ok(!open.is_empty())
}

/// Handle kind:9005 -- NIP-29 moderator deletion (see `nostr::mod_delete`).
///
/// All-or-nothing: every target the relay still holds must belong to this
/// group and fall within the sender's authority, or nothing is deleted and
/// the event is rejected (so it is neither stored nor broadcast). Targets the
/// relay no longer holds are skipped; clients apply the 9005 to their copies.
pub async fn handle_delete_event(db: &Db, event: &Event) -> anyhow::Result<Vec<String>> {
    let reject = |msg: &str| -> anyhow::Result<Vec<String>> {
        Ok(vec![format!(r#"["OK","{}",false,"{msg}"]"#, event.id)])
    };
    let group_id = match event.get_tag_value("h") {
        Some(id) => id,
        None => return reject("missing h tag"),
    };

    let mut targets: Vec<String> = Vec::new();
    for id in event.get_tag_values("e") {
        if !targets.contains(&id) {
            targets.push(id);
        }
    }
    if targets.is_empty() {
        return reject("invalid: no e tag");
    }
    if targets.len() > MAX_TARGETS {
        return reject("invalid: too many e tags");
    }

    // Which world owns the id decides who may moderate in it. A platform
    // space wins over a same-id relay group (the seeded demo spaces have both).
    let platform = db.platform_space_exists(&group_id).await?;
    if !platform {
        let native_admin =
            db.group_exists(&group_id).await? && db.is_admin(&group_id, &event.pubkey).await?;
        if !native_admin {
            return reject(NOT_AUTHORIZED);
        }
    }

    let now = unix_now();
    let mut grants: HashMap<ChannelRef, bool> = HashMap::new();
    let mut doomed: Vec<(&String, String)> = Vec::new();
    for id in &targets {
        let Some(target) = db.get_event_by_id(id).await? else {
            continue;
        };
        if !target_in_group(&target, &group_id) {
            return reject("invalid: event is not in this group");
        }
        if platform
            && !platform_may_moderate(db, &group_id, &event.pubkey, target_channel(&target), now, &mut grants)
                .await?
        {
            return reject(NOT_AUTHORIZED);
        }
        doomed.push((id, target.pubkey));
    }
    // Every target already gone: the 9005 still propagates to clients holding
    // a copy, so the sender must still be a moderator of the space.
    if doomed.is_empty()
        && platform
        && !platform_may_moderate(db, &group_id, &event.pubkey, ChannelRef::Unscoped, now, &mut grants).await?
    {
        return reject(NOT_AUTHORIZED);
    }

    // Tombstone first (keyed with the real author), then remove: a moderated
    // message must not come back when someone re-sends it (security audit
    // 2026-10).
    for (id, author) in &doomed {
        db.record_deleted_event(id, author, &event.pubkey).await?;
    }
    let ids: Vec<&str> = doomed.iter().map(|(id, _)| id.as_str()).collect();
    let deleted = db.delete_and_store(event, &ids, &[]).await?;

    tracing::info!(
        group_id,
        moderator = &event.pubkey[..12],
        platform,
        deleted,
        "NIP-29 mod deletion"
    );
    Ok(vec![format!(r#"["OK","{}",true,""]"#, event.id)])
}

const NOT_AUTHORIZED: &str = "restricted: not authorized";

/// MANAGE_MESSAGES for one channel of a platform space, memoized per 9005.
async fn platform_may_moderate(
    db: &Db,
    space_id: &str,
    pubkey: &str,
    channel: ChannelRef,
    now: i64,
    cache: &mut HashMap<ChannelRef, bool>,
) -> anyhow::Result<bool> {
    if let Some(&allowed) = cache.get(&channel) {
        return Ok(allowed);
    }
    let facts = db.permission_facts(space_id, pubkey, MANAGE_MESSAGES, &channel, now).await?;
    let allowed = may_manage_messages(&facts);
    cache.insert(channel, allowed);
    Ok(allowed)
}
