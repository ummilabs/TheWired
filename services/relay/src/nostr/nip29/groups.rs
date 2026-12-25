use crate::db::{Db, GroupChange, GroupUpdate};
use crate::nostr::event::Event;

/// Handle kind:9007 -- Create group
pub async fn handle_create_group(db: &Db, event: &Event) -> anyhow::Result<Vec<String>> {
    let group_id = event
        .get_tag_value("h")
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    // SECURITY: refuse to create a relay-native group whose id collides with a
    // backend-authoritative (platform / A-lite) space. Membership is resolved as
    // `app.space_members ∪ relay.group_members`, so without this guard a caller
    // who learns a platform space's id could 9007-create a same-id relay group,
    // become its admin, and gain read/write access to that backend space. The
    // embedded SQLite relay has no platform spaces, so this is always false there.
    if db.platform_space_exists(&group_id).await? {
        return Ok(vec![format!(
            r#"["OK","{}",false,"error: group id is reserved"]"#,
            event.id
        )]);
    }

    // SECURITY (audit 2026-10): a 9007 naming an id this relay already hosts is
    // NOT a create. Without this check (and the conditional seed in the store)
    // any key could re-send 9007 for an existing group and be made its admin,
    // with its own private/closed flags. An exact re-send of the original
    // create was answered before this handler.
    if db.group_exists(&group_id).await? {
        return Ok(vec![format!(
            r#"["OK","{}",false,"error: group already exists"]"#,
            event.id
        )]);
    }

    // The id of a deleted group or space is not given out again: an id stands
    // for one of them and its history.
    if db.group_id_used(&group_id).await? {
        return Ok(vec![format!(
            r#"["OK","{}",false,"error: group id was used before"]"#,
            event.id
        )]);
    }

    // NIP-29 policy marker tags (private = members-only read, closed = join
    // requires invite/approval).
    let marked = |marker: &str| event.tags.iter().any(|t| t.first().is_some_and(|name| name == marker));
    let group = GroupChange::Create {
        creator: &event.pubkey,
        name: &event.content,
        is_private: marked("private"),
        is_closed: marked("closed"),
    };
    if db.manage_group(event, &group_id, group).await? == GroupUpdate::Taken {
        return Ok(vec![format!(
            r#"["OK","{}",false,"error: group already exists"]"#,
            event.id
        )]);
    }

    tracing::info!("Group created: {} by {}", group_id, event.pubkey);
    Ok(vec![format!(
        r#"["OK","{}",true,""]"#,
        event.id
    )])
}

/// Handle kind:9002 -- Edit group metadata (admin only). Reads `name`/`picture`/
/// `about` tags and updates the group; the caller then republishes 39000.
pub async fn handle_edit_metadata(db: &Db, event: &Event) -> anyhow::Result<Vec<String>> {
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

    // Only present tags update their column, so a partial edit never wipes
    // name/picture/about.
    let [name, picture, about] = ["name", "picture", "about"].map(|field| event.get_tag_value(field));
    let edit = GroupChange::Edit { name: name.as_deref(), picture: picture.as_deref(), about: about.as_deref() };
    if db.manage_group(event, &group_id, edit).await? == GroupUpdate::Outdated {
        return Ok(vec![format!(
            r#"["OK","{}",false,"invalid: the group was edited after this event was signed"]"#,
            event.id
        )]);
    }

    tracing::info!("Group metadata edited: {} by {}", group_id, event.pubkey);
    Ok(vec![format!(r#"["OK","{}",true,""]"#, event.id)])
}

/// Handle kind:9008 -- Delete group (admin only)
pub async fn handle_delete_group(db: &Db, event: &Event) -> anyhow::Result<Vec<String>> {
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

    db.manage_group(event, &group_id, GroupChange::Delete).await?;

    tracing::info!("Group deleted: {} by {}", group_id, event.pubkey);
    Ok(vec![format!(r#"["OK","{}",true,""]"#, event.id)])
}
