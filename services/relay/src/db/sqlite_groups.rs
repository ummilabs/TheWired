//! SQLite-backed NIP-29 group store for the embedded in-process relay
//! (Decentralized Spaces M6). A parity mirror of the Postgres `group_store`,
//! adapted for SQLite:
//!   - `relay.`/`app.` schema prefixes dropped (single-file db),
//!   - `$1`/`$2` placeholders → `?`,
//!   - `ON CONFLICT DO NOTHING` → `INSERT OR IGNORE`,
//!   - `group_id = ANY($1)` → `IN (?, …)` via a `QueryBuilder`,
//!   - booleans stored as INTEGER 0/1.
//!
//! Crucially the embedded relay has **no `app.space_members`**: membership is
//! relay-native only. So `is_member`/`members_of` here are the relay-native arm
//! of `membership_source` — there is nothing to UNION against.
//!
//! The `groups`/`group_members`/`group_roles` tables are created by the schema
//! in [`super::sqlite::connect`].

use sqlx::{QueryBuilder, Sqlite, SqliteConnection, SqlitePool};
use std::collections::HashSet;

use super::group_store::{GroupChange, GroupRole, GroupUpdate, MemberOp, MAX_GROUP_MEMBERS};
use super::sqlite;
use crate::nostr::event::Event;
use crate::nostr::membership_gate::SpaceMembership;

/// Carry out a change to a group and store the event that asks for it: both or
/// neither (same contract as the Postgres store).
///
/// Each change begins with a write: a transaction that starts with a read
/// cannot take the write lock once another one has written.
pub async fn change_group(
    pool: &SqlitePool,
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
        sqlite::store_within(&mut tx, event).await?;
    }
    tx.commit().await?;
    Ok(update)
}

/// Create a group, unless one with this id exists or was deleted: the
/// member/admin seed must never run for an existing group.
async fn create(
    tx: &mut SqliteConnection,
    group_id: &str,
    creator: &str,
    name: &str,
    is_private: bool,
    is_closed: bool,
) -> sqlx::Result<GroupUpdate> {
    let inserted =
        sqlx::query("INSERT OR IGNORE INTO groups (group_id, name, is_private, is_closed) VALUES (?, ?, ?, ?)")
            .bind(group_id)
            .bind(name)
            .bind(is_private)
            .bind(is_closed)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            > 0;
    let free = inserted
        && !sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM retired_groups WHERE group_id = ?)")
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

/// Does a group row already exist? (mirrors the platform-collision guard:
/// the embedded relay rejects a 9007 for an id it already hosts.)
pub async fn group_exists(pool: &SqlitePool, group_id: &str) -> anyhow::Result<bool> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT 1 FROM groups WHERE group_id = ?")
            .bind(group_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.is_some())
}

/// Was this id in use before: by a deleted group, or by events that are still
/// stored? Such an id is not given to a new group.
pub async fn group_id_used(pool: &SqlitePool, group_id: &str) -> anyhow::Result<bool> {
    let used: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM retired_groups WHERE group_id = ?1) \
             OR EXISTS (SELECT 1 FROM event_tags WHERE tag_name = 'h' AND tag_value = ?1)",
    )
    .bind(group_id)
    .fetch_one(pool)
    .await?;
    Ok(used)
}

/// Set the fields that are `Some`, unless a later edit is on record.
async fn edit(
    tx: &mut SqliteConnection,
    group_id: &str,
    name: Option<&str>,
    picture: Option<&str>,
    about: Option<&str>,
    at: i64,
) -> sqlx::Result<GroupUpdate> {
    let edited = sqlx::query(
        "UPDATE groups SET \
            name    = COALESCE(?2, name), \
            picture = COALESCE(?3, picture), \
            about   = COALESCE(?4, about), \
            edited_at = ?5 \
         WHERE group_id = ?1 AND edited_at <= ?5",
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

/// Set the private/closed access flags (M5 gated reads).
pub async fn set_flags(
    pool: &SqlitePool,
    group_id: &str,
    is_private: bool,
    is_closed: bool,
) -> anyhow::Result<()> {
    sqlx::query("UPDATE groups SET is_private = ?, is_closed = ? WHERE group_id = ?")
        .bind(is_private)
        .bind(is_closed)
        .bind(group_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Is the pubkey an admin of the group?
pub async fn is_admin(pool: &SqlitePool, group_id: &str, pubkey: &str) -> anyhow::Result<bool> {
    let row: Option<(i64,)> = sqlx::query_as(
        "SELECT 1 FROM group_roles WHERE group_id = ? AND pubkey = ? AND role = 'admin'",
    )
    .bind(group_id)
    .bind(pubkey)
    .fetch_optional(pool)
    .await?;
    Ok(row.is_some())
}

/// Is the pubkey a member of the group? (relay-native only — no
/// `app.space_members` to UNION against on the embedded relay.)
pub async fn is_member(pool: &SqlitePool, group_id: &str, pubkey: &str) -> anyhow::Result<bool> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT 1 FROM group_members WHERE group_id = ? AND pubkey = ?")
            .bind(group_id)
            .bind(pubkey)
            .fetch_optional(pool)
            .await?;
    Ok(row.is_some())
}

/// Three-way membership for the multi-space publish gate (relay-native arm
/// of `membership_source::space_membership`): unknown group → `Unknown`;
/// otherwise `Member` / `NonMember` per `group_members`.
pub async fn space_membership(
    pool: &SqlitePool,
    group_id: &str,
    pubkey: &str,
) -> anyhow::Result<SpaceMembership> {
    if !group_exists(pool, group_id).await? {
        return Ok(SpaceMembership::Unknown);
    }
    Ok(if is_member(pool, group_id, pubkey).await? {
        SpaceMembership::Member
    } else {
        SpaceMembership::NonMember
    })
}

/// Put people in, give them a role or take them out (same contract as the
/// Postgres store).
async fn change_members(
    tx: &mut SqliteConnection,
    group_id: &str,
    changes: &[(String, MemberOp)],
    at: i64,
) -> sqlx::Result<GroupUpdate> {
    let group = sqlx::query("UPDATE groups SET edited_at = edited_at WHERE group_id = ?")
        .bind(group_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if group == 0 {
        return Ok(GroupUpdate::NoGroup);
    }
    let had_admin = has_admin(&mut *tx, group_id).await?;
    let had_members = member_count(&mut *tx, group_id).await?;

    let mut outdated = 0;
    let mut rows = 0;
    for (pubkey, op) in changes {
        let recorded = sqlx::query(
            "INSERT INTO group_member_changes (group_id, pubkey, changed_at) VALUES (?, ?, ?) \
             ON CONFLICT (group_id, pubkey) DO UPDATE SET changed_at = excluded.changed_at \
             WHERE group_member_changes.changed_at <= excluded.changed_at",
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

/// The statements that carry out `op`, each for a group and a pubkey.
fn member_statements(op: MemberOp) -> &'static [&'static str] {
    const JOIN: &str = "INSERT OR IGNORE INTO group_members (group_id, pubkey) VALUES (?, ?)";
    const PROMOTE: &str = "INSERT OR IGNORE INTO group_roles (group_id, pubkey, role) VALUES (?, ?, 'admin')";
    const LEAVE: &str = "DELETE FROM group_members WHERE group_id = ? AND pubkey = ?";
    const DEMOTE: &str = "DELETE FROM group_roles WHERE group_id = ? AND pubkey = ?";
    match op {
        MemberOp::Put(None) => &[JOIN],
        MemberOp::Put(Some(GroupRole::Admin)) => &[JOIN, PROMOTE],
        MemberOp::Put(Some(GroupRole::Member)) => &[JOIN, DEMOTE],
        MemberOp::Remove => &[LEAVE, DEMOTE],
    }
}

async fn member_count(tx: &mut SqliteConnection, group_id: &str) -> sqlx::Result<i64> {
    sqlx::query_scalar("SELECT COUNT(*) FROM group_members WHERE group_id = ?")
        .bind(group_id)
        .fetch_one(tx)
        .await
}

async fn has_admin(tx: &mut SqliteConnection, group_id: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM group_roles WHERE group_id = ? AND role = 'admin')")
        .bind(group_id)
        .fetch_one(tx)
        .await
}

/// Does any of the given group ids belong to a private (members-only-read)
/// group? Used to send an `auth-required` CLOSED to anonymous clients (NIP-42).
pub async fn any_private(pool: &SqlitePool, group_ids: &[String]) -> anyhow::Result<bool> {
    if group_ids.is_empty() {
        return Ok(false);
    }
    let mut qb: QueryBuilder<Sqlite> =
        QueryBuilder::new("SELECT 1 FROM groups WHERE is_private = 1 AND group_id IN (");
    let mut sep = qb.separated(", ");
    for id in group_ids {
        sep.push_bind(id.clone());
    }
    qb.push(") LIMIT 1");
    let row: Option<(i64,)> = qb.build_query_as().fetch_optional(pool).await?;
    Ok(row.is_some())
}

/// All members of a group.
pub async fn get_members(pool: &SqlitePool, group_id: &str) -> anyhow::Result<Vec<String>> {
    let rows: Vec<(String,)> =
        sqlx::query_as("SELECT pubkey FROM group_members WHERE group_id = ?")
            .bind(group_id)
            .fetch_all(pool)
            .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

/// Admin pubkeys of a group (role = 'admin'), for the 39001 event.
pub async fn get_admins(pool: &SqlitePool, group_id: &str) -> anyhow::Result<Vec<String>> {
    let rows: Vec<(String,)> =
        sqlx::query_as("SELECT pubkey FROM group_roles WHERE group_id = ? AND role = 'admin'")
            .bind(group_id)
            .fetch_all(pool)
            .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

/// Group metadata (name, picture, about, is_private, is_closed), for the 39000
/// event. `None` if the group doesn't exist.
pub async fn get_metadata(
    pool: &SqlitePool,
    group_id: &str,
) -> anyhow::Result<Option<(String, Option<String>, Option<String>, bool, bool)>> {
    let row = sqlx::query_as(
        "SELECT name, picture, about, is_private, is_closed FROM groups WHERE group_id = ?",
    )
    .bind(group_id)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

/// Is the group closed? `None` if the group doesn't exist.
pub async fn is_closed(pool: &SqlitePool, group_id: &str) -> anyhow::Result<Option<bool>> {
    let row: Option<(bool,)> =
        sqlx::query_as("SELECT is_closed FROM groups WHERE group_id = ?")
            .bind(group_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.map(|r| r.0))
}

/// Every group of this relay.
pub async fn group_ids(pool: &SqlitePool) -> anyhow::Result<Vec<String>> {
    Ok(sqlx::query_scalar("SELECT group_id FROM groups ORDER BY group_id").fetch_all(pool).await?)
}

/// Delete the stored admin and member lists of a group that have no `h` tag.
pub async fn delete_untagged_lists(pool: &SqlitePool, group_id: &str) -> anyhow::Result<()> {
    sqlx::query("DELETE FROM events WHERE d_tag = ? AND kind IN (39001, 39002) AND h_tag IS NULL")
        .bind(group_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Delete such lists of groups the relay no longer has; how many went.
pub async fn delete_lists_without_group(pool: &SqlitePool) -> anyhow::Result<u64> {
    let deleted = sqlx::query(
        "DELETE FROM events WHERE kind IN (39001, 39002) AND h_tag IS NULL \
         AND NOT EXISTS (SELECT 1 FROM groups g WHERE g.group_id = events.d_tag)",
    )
    .execute(pool)
    .await?;
    Ok(deleted.rows_affected())
}

/// Delete a group (its member and role rows go by foreign key) with the lists
/// of who was in it, and retire its id.
async fn delete(tx: &mut SqliteConnection, group_id: &str) -> sqlx::Result<GroupUpdate> {
    for sql in [
        "INSERT OR IGNORE INTO retired_groups (group_id) VALUES (?)",
        "DELETE FROM groups WHERE group_id = ?",
        "DELETE FROM events WHERE d_tag = ? AND kind IN (39001, 39002)",
    ] {
        sqlx::query(sql).bind(group_id).execute(&mut *tx).await?;
    }
    Ok(GroupUpdate::Applied { changed: true })
}

/// The set of group ids the pubkey belongs to (relay-native arm of
/// `membership_source::members_of`). Populates the broadcast-visibility cache.
pub async fn members_of(pool: &SqlitePool, pubkey: &str) -> anyhow::Result<HashSet<String>> {
    let rows: Vec<(String,)> =
        sqlx::query_as("SELECT group_id FROM group_members WHERE pubkey = ?")
            .bind(pubkey)
            .fetch_all(pool)
            .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;

    async fn pool() -> SqlitePool {
        let p = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(super::super::sqlite::SCHEMA).execute(&p).await.unwrap();
        p
    }

    const CHANGED: GroupUpdate = GroupUpdate::Applied { changed: true };
    const UNCHANGED: GroupUpdate = GroupUpdate::Applied { changed: false };

    async fn create_group(p: &SqlitePool, group_id: &str, name: &str, creator: &str) -> bool {
        let group = GroupChange::Create { creator, name, is_private: false, is_closed: false };
        change_group(p, group_id, group, 0, None).await.unwrap() == CHANGED
    }

    async fn change(p: &SqlitePool, group_id: &str, pubkey: &str, op: MemberOp, at: i64) -> GroupUpdate {
        let changes = [(pubkey.to_string(), op)];
        change_group(p, group_id, GroupChange::Members(&changes), at, None).await.unwrap()
    }

    #[tokio::test]
    async fn create_seeds_creator_as_admin_member() {
        let p = pool().await;
        assert!(create_group(&p, "g1", "Group One", "alice").await);

        assert!(is_member(&p, "g1", "alice").await.unwrap());
        assert!(is_admin(&p, "g1", "alice").await.unwrap());
        assert!(group_exists(&p, "g1").await.unwrap());
        assert!(!group_exists(&p, "nope").await.unwrap());
        assert!(!is_member(&p, "g1", "bob").await.unwrap());
        assert!(!is_admin(&p, "g1", "bob").await.unwrap());
    }

    /// Security audit 2026-10: a second create of an existing id writes nothing
    /// — the would-be creator gains neither membership nor the admin role.
    #[tokio::test]
    async fn create_of_existing_group_seeds_nothing() {
        let p = pool().await;
        assert!(create_group(&p, "g1", "Group One", "alice").await);
        assert!(!create_group(&p, "g1", "Hijack", "bob").await);

        assert!(!is_member(&p, "g1", "bob").await.unwrap());
        assert!(!is_admin(&p, "g1", "bob").await.unwrap());
        assert!(is_admin(&p, "g1", "alice").await.unwrap());
        let (name,): (String,) = sqlx::query_as("SELECT name FROM groups WHERE group_id = 'g1'")
            .fetch_one(&p)
            .await
            .unwrap();
        assert_eq!(name, "Group One");
    }

    #[tokio::test]
    async fn add_and_remove_member_cascades_roles() {
        let p = pool().await;
        create_group(&p, "g1", "G", "alice").await;
        assert_eq!(change(&p, "g1", "bob", MemberOp::Put(None), 1).await, CHANGED, "a new member");
        assert_eq!(change(&p, "g1", "bob", MemberOp::Put(None), 2).await, UNCHANGED, "already a member");
        assert_eq!(change(&p, "g1", "bob", MemberOp::Put(Some(GroupRole::Admin)), 3).await, CHANGED);

        assert!(is_member(&p, "g1", "bob").await.unwrap());
        assert!(is_admin(&p, "g1", "bob").await.unwrap());

        let mut members = get_members(&p, "g1").await.unwrap();
        members.sort();
        assert_eq!(members, vec!["alice".to_string(), "bob".to_string()]);

        assert_eq!(change(&p, "g1", "bob", MemberOp::Remove, 4).await, CHANGED, "a member left");
        assert!(!is_member(&p, "g1", "bob").await.unwrap());
        assert!(!is_admin(&p, "g1", "bob").await.unwrap()); // role cascaded
        assert_eq!(get_members(&p, "g1").await.unwrap(), vec!["alice".to_string()]);
        assert_eq!(change(&p, "g1", "bob", MemberOp::Remove, 5).await, UNCHANGED, "nothing left to remove");
    }

    #[tokio::test]
    async fn members_of_unions_across_groups() {
        let p = pool().await;
        create_group(&p, "g1", "G1", "alice").await;
        create_group(&p, "g2", "G2", "bob").await;
        change(&p, "g2", "alice", MemberOp::Put(None), 1).await;

        let alice = members_of(&p, "alice").await.unwrap();
        assert_eq!(alice, HashSet::from(["g1".to_string(), "g2".to_string()]));
        let bob = members_of(&p, "bob").await.unwrap();
        assert_eq!(bob, HashSet::from(["g2".to_string()]));
    }

    #[tokio::test]
    async fn space_membership_three_way() {
        let p = pool().await;
        create_group(&p, "g1", "G1", "alice").await;
        assert_eq!(space_membership(&p, "g1", "alice").await.unwrap(), SpaceMembership::Member);
        assert_eq!(space_membership(&p, "g1", "bob").await.unwrap(), SpaceMembership::NonMember);
        assert_eq!(space_membership(&p, "nope", "alice").await.unwrap(), SpaceMembership::Unknown);
    }

    #[tokio::test]
    async fn private_flag_drives_any_private() {
        let p = pool().await;
        create_group(&p, "pub", "Public", "alice").await;
        create_group(&p, "priv", "Private", "alice").await;
        set_flags(&p, "priv", true, true).await.unwrap();

        assert!(!any_private(&p, &["pub".into()]).await.unwrap());
        assert!(any_private(&p, &["priv".into()]).await.unwrap());
        assert!(any_private(&p, &["pub".into(), "priv".into()]).await.unwrap());
        assert!(!any_private(&p, &[]).await.unwrap());
    }

    #[tokio::test]
    async fn set_metadata_is_coalescing() {
        let p = pool().await;
        create_group(&p, "g1", "Original", "alice").await;
        let edit = GroupChange::Edit { name: None, picture: Some("https://img/x.png"), about: Some("about text") };
        assert_eq!(change_group(&p, "g1", edit, 1, None).await.unwrap(), CHANGED);

        let row: (String, Option<String>, Option<String>) = sqlx::query_as(
            "SELECT name, picture, about FROM groups WHERE group_id = ?",
        )
        .bind("g1")
        .fetch_one(&p)
        .await
        .unwrap();
        // name untouched (None), picture+about set.
        assert_eq!(row.0, "Original");
        assert_eq!(row.1.as_deref(), Some("https://img/x.png"));
        assert_eq!(row.2.as_deref(), Some("about text"));
    }
}
