use sqlx::postgres::PgConnection;
use sqlx::PgPool;

use super::event_store;
use crate::nostr::event::Event;

/// What a management event asks of a group.
#[derive(Debug, Clone, Copy)]
pub enum GroupChange<'a> {
    /// A new group. Its creator becomes a member and the admin.
    Create { creator: &'a str, name: &'a str, is_private: bool, is_closed: bool },
    /// People to put in, give a role or take out.
    Members(&'a [(String, MemberOp)]),
    /// New values for the fields that are `Some`.
    Edit { name: Option<&'a str>, picture: Option<&'a str>, about: Option<&'a str> },
    /// The end of the group. Its id is not given out again.
    Delete,
}

/// The role a kind 9000 names for someone. A group here has members and
/// admins; an admin is a member too.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupRole {
    Member,
    Admin,
}

/// What a management event does to one person in a group.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemberOp {
    /// Make them a member, with this role when the event names one. Without a
    /// role a member keeps the one they have.
    Put(Option<GroupRole>),
    /// Take them and their roles out.
    Remove,
}

/// The most members a group takes. The list of them (kind 39002) is signed,
/// stored and sent whole on every change, because clients take it for the full
/// roster and the holders of an encrypted space's key are chosen from it. The
/// size of the group is what bounds it: about 360 KB. A group that is larger
/// already keeps its members.
pub const MAX_GROUP_MEMBERS: i64 = 5_000;

/// How a change to a group went. Everything but `Applied` wrote nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupUpdate {
    /// `changed` when a row about the group was written or removed.
    Applied { changed: bool },
    /// A group with the new one's id exists or was deleted.
    Taken,
    /// Everyone it names, or the group's settings, have a later change on
    /// record.
    Outdated,
    /// It would have left the group without an admin.
    LastAdmin,
    /// It would have taken the group over [`MAX_GROUP_MEMBERS`].
    Full,
    /// The relay has no group with this id.
    NoGroup,
}

/// Carry out a change to a group, made at `at`, and store the event that asks
/// for it: both or neither. A stored event counts as carried out, and one that
/// is not stored can be sent again. (Fixtures have no event.)
pub async fn change_group(
    pool: &PgPool,
    group_id: &str,
    change: GroupChange<'_>,
    at: i64,
    event: Option<&Event>,
) -> anyhow::Result<GroupUpdate> {
    let mut tx = pool.begin().await?;
    let update = match change {
        GroupChange::Create { creator, name, is_private, is_closed } => {
            create(&mut tx, group_id, creator, name, is_private, is_closed).await?
        }
        GroupChange::Members(changes) => change_members(&mut tx, group_id, changes, at).await?,
        GroupChange::Edit { name, picture, about } => edit(&mut tx, group_id, name, picture, about, at).await?,
        GroupChange::Delete => delete(&mut tx, group_id).await?,
    };
    if !matches!(update, GroupUpdate::Applied { .. }) {
        tx.rollback().await?;
        return Ok(update);
    }
    if let Some(event) = event {
        event_store::store_within(&mut tx, event).await?;
    }
    tx.commit().await?;
    Ok(update)
}

/// Create a group, unless one with this id exists or was deleted.
///
/// SECURITY (audit 2026-10): the member/admin seed is conditional on the row
/// insert, inside one transaction. Previously `ON CONFLICT DO NOTHING` on the
/// group row was followed by unconditional member/admin inserts, so any key
/// re-sending 9007 for an existing id became that group's admin.
async fn create(
    tx: &mut PgConnection,
    group_id: &str,
    creator: &str,
    name: &str,
    is_private: bool,
    is_closed: bool,
) -> sqlx::Result<GroupUpdate> {
    let inserted: Option<(String,)> = sqlx::query_as(
        "INSERT INTO relay.groups (group_id, name, is_private, is_closed) VALUES ($1, $2, $3, $4) \
         ON CONFLICT DO NOTHING RETURNING group_id",
    )
    .bind(group_id)
    .bind(name)
    .bind(is_private)
    .bind(is_closed)
    .fetch_optional(&mut *tx)
    .await?;
    // Asked in a statement of its own, after the insert: a delete of the same
    // id that was still running is waited for above and seen here.
    let free = inserted.is_some()
        && !sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM relay.retired_groups WHERE group_id = $1)")
            .bind(group_id)
            .fetch_one(&mut *tx)
            .await?;
    if !free {
        return Ok(GroupUpdate::Taken);
    }
    for sql in member_statements(MemberOp::Put(Some(GroupRole::Admin))) {
        sqlx::query(sql).bind(group_id).bind(creator).execute(&mut *tx).await?;
    }
    Ok(GroupUpdate::Applied { changed: true })
}

/// Does a group with this id exist on the relay?
pub async fn group_exists(pool: &PgPool, group_id: &str) -> anyhow::Result<bool> {
    let row: Option<(i32,)> =
        sqlx::query_as("SELECT 1 FROM relay.groups WHERE group_id = $1 LIMIT 1")
            .bind(group_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.is_some())
}

/// Was this id in use before: by a deleted group, by a deleted space of the
/// backend, or by events that are still stored? Such an id is not given to a
/// new group: it stands for one group and its history.
pub async fn group_id_used(pool: &PgPool, group_id: &str) -> anyhow::Result<bool> {
    let here: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM relay.retired_groups WHERE group_id = $1) \
             OR EXISTS (SELECT 1 FROM relay.events WHERE h_tags @> ARRAY[$1])",
    )
    .bind(group_id)
    .fetch_one(pool)
    .await?;
    if here {
        return Ok(true);
    }
    let deleted_space =
        sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM app.retired_space_ids WHERE space_id = $1)")
            .bind(group_id)
            .fetch_one(pool)
            .await;
    match deleted_space {
        Ok(used) => Ok(used),
        Err(e) if names_missing_table(&e) => Ok(false),
        Err(e) => Err(e.into()),
    }
}

/// Did a query fail because the backend has not created its tables yet?
fn names_missing_table(e: &sqlx::Error) -> bool {
    e.as_database_error().and_then(|d| d.code()).as_deref() == Some("42P01")
}

/// Check if a pubkey is an admin of a group
pub async fn is_admin(pool: &PgPool, group_id: &str, pubkey: &str) -> anyhow::Result<bool> {
    let row: Option<(bool,)> = sqlx::query_as(
        "SELECT EXISTS(SELECT 1 FROM relay.group_roles WHERE group_id = $1 AND pubkey = $2 AND role = 'admin')",
    )
    .bind(group_id)
    .bind(pubkey)
    .fetch_optional(pool)
    .await?;

    Ok(row.map(|r| r.0).unwrap_or(false))
}

/// Check if a pubkey is a member of a group
pub async fn is_member(pool: &PgPool, group_id: &str, pubkey: &str) -> anyhow::Result<bool> {
    let row: Option<(bool,)> = sqlx::query_as(
        "SELECT EXISTS(SELECT 1 FROM relay.group_members WHERE group_id = $1 AND pubkey = $2)",
    )
    .bind(group_id)
    .bind(pubkey)
    .fetch_optional(pool)
    .await?;

    Ok(row.map(|r| r.0).unwrap_or(false))
}

/// Someone with a change later than `at` on record is passed over; of two
/// changes in the same second, the one that arrives last counts.
async fn change_members(
    tx: &mut PgConnection,
    group_id: &str,
    changes: &[(String, MemberOp)],
    at: i64,
) -> sqlx::Result<GroupUpdate> {
    // The row lock takes the changes of a group one at a time: two admins
    // removing each other at once would otherwise both still count the other.
    let group: Option<i32> = sqlx::query_scalar("SELECT 1 FROM relay.groups WHERE group_id = $1 FOR UPDATE")
        .bind(group_id)
        .fetch_optional(&mut *tx)
        .await?;
    if group.is_none() {
        return Ok(GroupUpdate::NoGroup);
    }
    let had_admin = has_admin(&mut *tx, group_id).await?;
    let had_members = member_count(&mut *tx, group_id).await?;

    let mut outdated = 0;
    let mut rows = 0;
    for (pubkey, op) in changes {
        let recorded = sqlx::query(
            "INSERT INTO relay.group_member_changes AS c (group_id, pubkey, changed_at) VALUES ($1, $2, $3) \
             ON CONFLICT (group_id, pubkey) DO UPDATE SET changed_at = EXCLUDED.changed_at \
             WHERE c.changed_at <= EXCLUDED.changed_at",
        )
        .bind(group_id)
        .bind(pubkey)
        .bind(at)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if recorded == 0 {
            outdated += 1;
            continue;
        }
        for sql in member_statements(*op) {
            rows += sqlx::query(sql).bind(group_id).bind(pubkey).execute(&mut *tx).await?.rows_affected();
        }
    }

    let members = member_count(&mut *tx, group_id).await?;
    Ok(if !changes.is_empty() && outdated == changes.len() {
        GroupUpdate::Outdated
    } else if had_admin && !has_admin(&mut *tx, group_id).await? {
        GroupUpdate::LastAdmin
    } else if members > MAX_GROUP_MEMBERS.max(had_members) {
        GroupUpdate::Full
    } else {
        GroupUpdate::Applied { changed: rows > 0 }
    })
}

/// The statements that carry out `op`, each for a group (`$1`) and a pubkey
/// (`$2`).
fn member_statements(op: MemberOp) -> &'static [&'static str] {
    const JOIN: &str =
        "INSERT INTO relay.group_members (group_id, pubkey) VALUES ($1, $2) ON CONFLICT DO NOTHING";
    const PROMOTE: &str =
        "INSERT INTO relay.group_roles (group_id, pubkey, role) VALUES ($1, $2, 'admin') ON CONFLICT DO NOTHING";
    const LEAVE: &str = "DELETE FROM relay.group_members WHERE group_id = $1 AND pubkey = $2";
    const DEMOTE: &str = "DELETE FROM relay.group_roles WHERE group_id = $1 AND pubkey = $2";
    match op {
        MemberOp::Put(None) => &[JOIN],
        MemberOp::Put(Some(GroupRole::Admin)) => &[JOIN, PROMOTE],
        MemberOp::Put(Some(GroupRole::Member)) => &[JOIN, DEMOTE],
        MemberOp::Remove => &[LEAVE, DEMOTE],
    }
}

async fn member_count(tx: &mut PgConnection, group_id: &str) -> sqlx::Result<i64> {
    sqlx::query_scalar("SELECT COUNT(*) FROM relay.group_members WHERE group_id = $1")
        .bind(group_id)
        .fetch_one(tx)
        .await
}

async fn has_admin(tx: &mut PgConnection, group_id: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM relay.group_roles WHERE group_id = $1 AND role = 'admin')")
        .bind(group_id)
        .fetch_one(tx)
        .await
}

/// Does any of the given group ids belong to a private (members-only-read) group?
/// Used to send an `auth-required` CLOSED to anonymous clients (NIP-42).
pub async fn any_private(pool: &PgPool, group_ids: &[String]) -> anyhow::Result<bool> {
    if group_ids.is_empty() {
        return Ok(false);
    }
    let row: Option<(bool,)> = sqlx::query_as(
        "SELECT EXISTS(SELECT 1 FROM relay.groups WHERE group_id = ANY($1) AND is_private = true)",
    )
    .bind(group_ids)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|r| r.0).unwrap_or(false))
}

/// Get all members of a group
pub async fn get_members(pool: &PgPool, group_id: &str) -> anyhow::Result<Vec<String>> {
    let rows: Vec<(String,)> =
        sqlx::query_as("SELECT pubkey FROM relay.group_members WHERE group_id = $1")
            .bind(group_id)
            .fetch_all(pool)
            .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

/// Get the admin pubkeys of a group (role = 'admin'), for the 39001 event.
pub async fn get_admins(pool: &PgPool, group_id: &str) -> anyhow::Result<Vec<String>> {
    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT pubkey FROM relay.group_roles WHERE group_id = $1 AND role = 'admin'",
    )
    .bind(group_id)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

/// Fetch a group's metadata (name, picture, about, is_private, is_closed), for
/// the 39000 event. `None` if the group doesn't exist.
pub async fn get_metadata(
    pool: &PgPool,
    group_id: &str,
) -> anyhow::Result<Option<(String, Option<String>, Option<String>, bool, bool)>> {
    let row = sqlx::query_as(
        "SELECT name, picture, about, is_private, is_closed FROM relay.groups WHERE group_id = $1",
    )
    .bind(group_id)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

/// Is the group closed (join requests ignored)? `None` if the group doesn't exist.
pub async fn is_closed(pool: &PgPool, group_id: &str) -> anyhow::Result<Option<bool>> {
    let row: Option<(bool,)> =
        sqlx::query_as("SELECT is_closed FROM relay.groups WHERE group_id = $1")
            .bind(group_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.map(|r| r.0))
}

/// Set the private/closed access flags.
pub async fn set_flags(
    pool: &PgPool,
    group_id: &str,
    is_private: bool,
    is_closed: bool,
) -> anyhow::Result<()> {
    sqlx::query("UPDATE relay.groups SET is_private = $2, is_closed = $3 WHERE group_id = $1")
        .bind(group_id)
        .bind(is_private)
        .bind(is_closed)
        .execute(pool)
        .await?;
    Ok(())
}

/// Set the fields that are `Some`, unless a later edit is on record.
async fn edit(
    tx: &mut PgConnection,
    group_id: &str,
    name: Option<&str>,
    picture: Option<&str>,
    about: Option<&str>,
    at: i64,
) -> sqlx::Result<GroupUpdate> {
    let edited = sqlx::query(
        "UPDATE relay.groups \
         SET name = COALESCE($2, name), picture = COALESCE($3, picture), \
             about = COALESCE($4, about), edited_at = $5, updated_at = NOW() \
         WHERE group_id = $1 AND edited_at <= $5",
    )
    .bind(group_id)
    .bind(name)
    .bind(picture)
    .bind(about)
    .bind(at)
    .execute(tx)
    .await?
    .rows_affected();
    Ok(if edited > 0 { GroupUpdate::Applied { changed: true } } else { GroupUpdate::Outdated })
}

/// Every group of this relay.
pub async fn group_ids(pool: &PgPool) -> anyhow::Result<Vec<String>> {
    Ok(sqlx::query_scalar("SELECT group_id FROM relay.groups ORDER BY group_id").fetch_all(pool).await?)
}

/// Delete the stored admin and member lists (kinds 39001 and 39002, which only
/// the relay writes) of a group that have no `h` tag, the tag that keeps a
/// list to the members.
pub async fn delete_untagged_lists(pool: &PgPool, group_id: &str) -> anyhow::Result<()> {
    sqlx::query("DELETE FROM relay.events WHERE d_tag = $1 AND kind IN (39001, 39002) AND h_tag IS NULL")
        .bind(group_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Delete such lists of groups the relay no longer has; how many went. A space
/// of the backend has no row in `relay.groups` and is not meant.
pub async fn delete_lists_without_group(pool: &PgPool) -> anyhow::Result<u64> {
    let deleted = sqlx::query(
        "DELETE FROM relay.events e WHERE e.kind IN (39001, 39002) AND e.h_tag IS NULL \
         AND NOT EXISTS (SELECT 1 FROM relay.groups g WHERE g.group_id = e.d_tag) \
         AND NOT EXISTS (SELECT 1 FROM app.spaces s WHERE s.id = e.d_tag)",
    )
    .execute(pool)
    .await;
    match deleted {
        Ok(deleted) => Ok(deleted.rows_affected()),
        Err(e) if names_missing_table(&e) => Ok(0),
        Err(e) => Err(e.into()),
    }
}

/// Delete a group (its member and role rows go by foreign key) with the lists
/// of who was in it, and retire its id.
async fn delete(tx: &mut PgConnection, group_id: &str) -> sqlx::Result<GroupUpdate> {
    for sql in [
        "INSERT INTO relay.retired_groups (group_id) VALUES ($1) ON CONFLICT DO NOTHING",
        "DELETE FROM relay.groups WHERE group_id = $1",
        "DELETE FROM relay.events WHERE d_tag = $1 AND kind IN (39001, 39002)",
    ] {
        sqlx::query(sql).bind(group_id).execute(&mut *tx).await?;
    }
    Ok(GroupUpdate::Applied { changed: true })
}

/// SECURITY: does a backend-authoritative (platform / A-lite) space already own
/// this id? Used to refuse a colliding relay-native 9007 create and to pick
/// the 9005 authority model. Errors propagate (audit 2026-10): a failed lookup
/// used to read as "no collision", so a transient DB error let a 9007 claim a
/// platform space's id and a 9005 fall back to relay-group admins. The
/// embedded SQLite relay never reaches this function (`Db::Sqlite` answers
/// `false` directly).
pub async fn platform_space_exists(pool: &PgPool, group_id: &str) -> anyhow::Result<bool> {
    let collides: Option<(i32,)> = sqlx::query_as("SELECT 1 FROM app.spaces WHERE id = $1 LIMIT 1")
        .bind(group_id)
        .fetch_optional(pool)
        .await?;
    Ok(collides.is_some())
}

/// Does the backend keep the members of this space? It does for every space it
/// has, except those marked NIP-29-native: people are added to and join such a
/// space through its API, which knows its invites, roles and bans.
pub async fn backend_keeps_members(pool: &PgPool, group_id: &str) -> anyhow::Result<bool> {
    let keeps =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM app.spaces WHERE id = $1 AND space_mode <> 'nip29')")
            .bind(group_id)
            .fetch_one(pool)
            .await?;
    Ok(keeps)
}
