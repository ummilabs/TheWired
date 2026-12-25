use crate::db::{Db, GroupChange, GroupUpdate, MemberOp};
use crate::nostr::event::Event;
use crate::nostr::nip29::intake;
use crate::nostr::nip29::moderation::{FULL, KEPT_ELSEWHERE, OUTDATED};

/// What a 9021 / 9022 did: the OK frame(s), and whether a member row changed.
/// Group state (39000-39002) is re-signed and broadcast only when it did.
pub struct MembershipOutcome {
    pub frames: Vec<String>,
    pub changed: bool,
}

impl MembershipOutcome {
    fn accepted(event: &Event, message: &str, changed: bool) -> Self {
        MembershipOutcome {
            frames: vec![format!(r#"["OK","{}",true,"{message}"]"#, event.id)],
            changed,
        }
    }

    fn refused(event: &Event, message: &str) -> Self {
        MembershipOutcome {
            frames: vec![format!(r#"["OK","{}",false,"{message}"]"#, event.id)],
            changed: false,
        }
    }
}

/// Handle kind:9021 -- Join request
pub async fn handle_join_request(db: &Db, event: &Event) -> anyhow::Result<MembershipOutcome> {
    let group_id = match event.get_tag_value("h") {
        Some(id) => id,
        None => return Ok(MembershipOutcome::refused(event, "missing h tag")),
    };

    // A space's ban covers the relay group of the same id: rejoining here
    // would undo it.
    if db.is_banned(&group_id, &event.pubkey).await? {
        return Ok(MembershipOutcome::refused(event, "restricted: you are banned from this group"));
    }

    if db.backend_keeps_members(&group_id).await? {
        return Ok(MembershipOutcome::refused(event, KEPT_ELSEWHERE));
    }

    // For open groups, auto-approve; closed groups defer to an admin.
    match db.group_is_closed(&group_id).await? {
        Some(false) => {
            // Open group: auto-add member. A repeat join by a member changes
            // nothing, so it does not count as their last change either.
            if db.group_has_member(&group_id, &event.pubkey).await? {
                intake::keep(db, event).await?;
                return Ok(MembershipOutcome::accepted(event, "", false));
            }
            let joining = [(event.pubkey.clone(), MemberOp::Put(None))];
            match db.manage_group(event, &group_id, GroupChange::Members(&joining)).await? {
                GroupUpdate::Applied { changed } => {
                    tracing::info!("{} joined group {}", event.pubkey, group_id);
                    Ok(MembershipOutcome::accepted(event, "", changed))
                }
                GroupUpdate::Outdated => Ok(MembershipOutcome::refused(event, OUTDATED)),
                GroupUpdate::Full => Ok(MembershipOutcome::refused(event, FULL)),
                GroupUpdate::LastAdmin | GroupUpdate::NoGroup | GroupUpdate::Taken => {
                    Ok(MembershipOutcome::refused(event, "group not found"))
                }
            }
        }
        Some(true) => {
            // Closed group: store request, admin must approve
            intake::keep(db, event).await?;
            Ok(MembershipOutcome::accepted(
                event,
                "join request pending",
                false,
            ))
        }
        None => Ok(MembershipOutcome::refused(event, "group not found")),
    }
}

/// Handle kind:9022 -- Leave group
///
/// Only a member has a leave to record. Membership is the unified one
/// (`Db::is_member`: on Postgres the backend's `app.space_members` as well as
/// `relay.group_members`), so a member of a platform space still leaves
/// through here and the backend still ingests the stored 9022.
pub async fn handle_leave(db: &Db, event: &Event) -> anyhow::Result<MembershipOutcome> {
    let group_id = match event.get_tag_value("h") {
        Some(id) => id,
        None => return Ok(MembershipOutcome::refused(event, "missing h tag")),
    };

    if !db.is_member(&group_id, &event.pubkey).await? {
        return Ok(MembershipOutcome::refused(
            event,
            "restricted: not a member of this group",
        ));
    }

    let leaving = [(event.pubkey.clone(), MemberOp::Remove)];
    let removed = match db.manage_group(event, &group_id, GroupChange::Members(&leaving)).await? {
        GroupUpdate::Applied { changed } => changed,
        // A platform space has no group row: the backend takes the member out
        // when it reads the stored event. (The other two answer a create and
        // an event that adds people.)
        GroupUpdate::NoGroup | GroupUpdate::Taken | GroupUpdate::Full => {
            intake::keep(db, event).await?;
            false
        }
        GroupUpdate::Outdated => return Ok(MembershipOutcome::refused(event, OUTDATED)),
        // The last admin cannot walk away from a group: it would be left
        // unmanageable and undeletable.
        GroupUpdate::LastAdmin => {
            return Ok(MembershipOutcome::refused(
                event,
                "restricted: the last admin cannot leave; delete the group or make someone else an admin",
            ))
        }
    };
    tracing::info!("{} left group {}", event.pubkey, group_id);
    Ok(MembershipOutcome::accepted(event, "", removed))
}
