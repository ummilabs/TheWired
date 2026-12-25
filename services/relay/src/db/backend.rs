//! Database backend abstraction for the relay (Decentralized Spaces M6).
//!
//! The production relay runs against Postgres; the embedded in-process relay
//! (shipped inside the Tauri client so a user can "host on my own machine")
//! runs against a single-file SQLite database. Both speak the same Nostr/NIP-29
//! protocol, so rather than duplicate the WebSocket handler we route every
//! database call through this `Db` enum.
//!
//! Design rules:
//!   - **The `Pg` arm is byte-for-byte today's code.** Each method simply calls
//!     the existing free function in `event_store` / `group_store` /
//!     `membership_source` / `nip50`. Threading `Db` through the handler later
//!     is therefore a mechanical `event_store::store_event(&pool, e)` →
//!     `db.store_event(e)` rename with zero behavioural change to production.
//!   - **The `Sqlite` arm encodes the genuine semantic divergence**, not just a
//!     SQL dialect swap: the embedded relay has no `app.space_members` / `app.spaces`
//!     schema, so membership is *relay-native only* (`sqlite_groups`, no UNION),
//!     and visibility gating is the same inline predicate over
//!     the relay-native group tables (`sqlite::push_authed_gate`).
//!   - The `Sqlite` variant + every SQLite match arm is gated behind the
//!     `embedded` Cargo feature, so the production binary never links the SQLite
//!     driver and `match self { Db::Pg(p) => … }` stays exhaustive.

use crate::nostr::event::Event;
use crate::nostr::filter::Filter;
use crate::nostr::membership_gate::Standing;
use crate::nostr::channel_gate::ChannelLimits;
use crate::nostr::channel_gate::Posting;
use crate::nostr::mod_delete::{ChannelRef, ManageMessagesFacts};
use crate::nostr::nip29::intake::change_time;
use crate::nostr::post_rules::SlowMode;
use crate::nostr::vanish::VanishOutcome;
use crate::nostr::wrap_gate::{ReadCtx, StoredRelayList};
use sqlx::PgPool;
use std::collections::HashSet;

#[cfg(feature = "embedded")]
use sqlx::SqlitePool;

use super::{community, dm_relay_list, event_store, group_store, membership_source, moderation, slow_mode, space_permissions};
use crate::protocol::nip50;

use super::group_store::{GroupChange, GroupUpdate, MemberOp};
#[cfg(feature = "embedded")]
use super::{sqlite, sqlite_groups};

/// A relay storage backend: multi-tenant Postgres, or embedded single-file
/// SQLite.
#[derive(Clone)]
pub enum Db {
    Pg(PgPool),
    #[cfg(feature = "embedded")]
    Sqlite(SqlitePool),
}

impl Db {
    // ---- event store -----------------------------------------------------

    /// Store an event (handles replaceable/addressable supersession). Returns
    /// true if a new row was inserted.
    pub async fn store_event(&self, event: &Event) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => event_store::store_event(p, event).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::store_event(p, event).await,
        }
    }

    /// Store an event, recording the self-published gift-wrap flag
    /// (docs/DM_WIRE_CONTRACT.md §7.3) and its NIP-40 expiration.
    pub async fn store_event_flagged(&self, event: &Event, self_published: bool) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => event_store::store_event_flagged(p, event, self_published).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::store_event_flagged(p, event, self_published).await,
        }
    }

    /// Query events under a full read context (ingest role, gate mode, now).
    pub async fn query_events_ctx(&self, filter: &Filter, ctx: &ReadCtx<'_>) -> anyhow::Result<Vec<Event>> {
        match self {
            Db::Pg(p) => event_store::query_events_ctx(p, filter, ctx).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::query_events_ctx(p, filter, ctx).await,
        }
    }

    /// `(created_at, id)` pairs for NIP-77 reconciliation, oldest first, at
    /// most `max + 1` rows.
    pub async fn query_event_ids(&self, filter: &Filter, ctx: &ReadCtx<'_>, max: i64) -> anyhow::Result<Vec<(i64, String)>> {
        match self {
            Db::Pg(p) => event_store::query_event_ids(p, filter, ctx, max).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::query_event_ids(p, filter, ctx, max).await,
        }
    }

    /// The periodic sweep: expired events (NIP-40), whose count it returns,
    /// and any event a request to vanish covers that slipped in beside it.
    pub async fn delete_expired(&self, now: i64) -> anyhow::Result<u64> {
        let vanished = match self {
            Db::Pg(p) => event_store::delete_vanished(p).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::delete_vanished(p).await,
        };
        match vanished {
            Ok(0) => {}
            Ok(removed) => tracing::info!(removed, "Swept events of vanished accounts (NIP-62)"),
            Err(e) => tracing::warn!(error = %e, "Sweep of vanished accounts failed"),
        }
        match self {
            Db::Pg(p) => event_store::delete_expired(p, now).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::delete_expired(p, now).await,
        }
    }

    /// Gift-wrap retention by first-seen age (Postgres only; the embedded
    /// relay stores no wraps).
    pub async fn delete_wraps_older_than_days(&self, days: u32) -> anyhow::Result<u64> {
        match self {
            Db::Pg(p) => event_store::delete_wraps_older_than_days(p, days).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(_) => Ok(0),
        }
    }

    /// Was this stored event a self-published gift wrap?
    pub async fn is_self_published(&self, event_id: &str) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => event_store::is_self_published(p, event_id).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::is_self_published(p, event_id).await,
        }
    }

    /// Operator moderation state for a write by `pubkey`, over a connection
    /// signed in as `session`. The embedded relay has no operator moderation
    /// and always answers "nothing".
    pub async fn moderation_state(
        &self,
        event_id: &str,
        pubkey: &str,
        session: Option<&str>,
    ) -> anyhow::Result<moderation::ModerationState> {
        match self {
            Db::Pg(p) => moderation::moderation_state(p, event_id, pubkey, session).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(_) => Ok(moderation::ModerationState::default()),
        }
    }

    /// Every currently shadowed pubkey (migration 008). The embedded relay
    /// has no operator moderation, so its set is always empty.
    pub async fn shadowed_pubkeys(&self) -> anyhow::Result<std::collections::HashSet<String>> {
        match self {
            Db::Pg(p) => moderation::shadowed_pubkeys(p).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(_) => Ok(Default::default()),
        }
    }

    /// The community author set for the firehose policy (`db::community`),
    /// recomputed from every source plus `relay_pubkey` (the relay's own
    /// NIP-29 signing key, so relay-generated group metadata is never hidden)
    /// and mirrored into `relay.community_authors`. `None` on a backend
    /// without a community: the embedded relay is a personal relay whose
    /// firehose is everyone.
    pub async fn refresh_community_authors(&self, own_relay_urls: &[String], relay_pubkey: &str) -> anyhow::Result<Option<HashSet<String>>> {
        match self {
            Db::Pg(p) => {
                let mut set = community::community_authors(p, own_relay_urls).await?;
                set.insert(relay_pubkey.to_string());
                community::sync_community_table(p, &set).await?;
                Ok(Some(set))
            }
            #[cfg(feature = "embedded")]
            Db::Sqlite(_) => Ok(None),
        }
    }

    /// The kind-10002/10050 relay lists stored for any of `pubkeys`, for the
    /// gift-wrap intake gate. `None` on a backend that has no intake gate: the
    /// embedded relay is a personal relay whose own write policy (hosted-only)
    /// applies, so the handler skips the gate entirely rather than treating
    /// "no list found" as a refusal.
    pub async fn relay_lists_for(&self, pubkeys: &[String]) -> anyhow::Result<Option<Vec<StoredRelayList>>> {
        match self {
            Db::Pg(p) => dm_relay_list::relay_lists_for(p, pubkeys).await.map(Some),
            #[cfg(feature = "embedded")]
            Db::Sqlite(_) => Ok(None),
        }
    }

    /// Query events matching a filter, with visibility/membership gating driven
    /// by `authed_pubkey` on BOTH backends (#18).
    pub async fn query_events(
        &self,
        filter: &Filter,
        authed_pubkey: Option<&str>,
    ) -> anyhow::Result<Vec<Event>> {
        match self {
            Db::Pg(p) => event_store::query_events(p, filter, authed_pubkey).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::query_events(p, filter, authed_pubkey).await,
        }
    }

    /// Fetch a single event by id (author verification on deletion).
    pub async fn get_event_by_id(&self, event_id: &str) -> anyhow::Result<Option<Event>> {
        match self {
            Db::Pg(p) => event_store::get_event_by_id(p, event_id).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::get_event_by_id(p, event_id).await,
        }
    }

    /// Remember that `event_id` (authored by `pubkey`) was deleted, so a
    /// re-publish is refused (security audit 2026-10). `deleted_by` is the
    /// author (kind 5) or the moderator (kind 9005).
    pub async fn record_deleted_event(&self, event_id: &str, pubkey: &str, deleted_by: &str) -> anyhow::Result<()> {
        match self {
            Db::Pg(p) => event_store::record_deleted_event(p, event_id, pubkey, deleted_by).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::record_deleted_event(p, event_id, pubkey, deleted_by).await,
        }
    }

    /// Remember a NIP-09 `a`-tag deletion: versions of `(kind, pubkey, d_tag)`
    /// created at or before `deleted_upto` are refused from now on.
    pub async fn record_deleted_address(
        &self,
        kind: i32,
        pubkey: &str,
        d_tag: &str,
        deleted_upto: i64,
        deleted_by: &str,
    ) -> anyhow::Result<()> {
        match self {
            Db::Pg(p) => event_store::record_deleted_address(p, kind, pubkey, d_tag, deleted_upto, deleted_by).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::record_deleted_address(p, kind, pubkey, d_tag, deleted_upto, deleted_by).await,
        }
    }

    /// Stored requests to vanish that were not honoured, oldest first.
    pub async fn pending_vanish_requests(&self) -> anyhow::Result<Vec<Event>> {
        match self {
            Db::Pg(p) => event_store::pending_vanish_requests(p).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::pending_vanish_requests(p).await,
        }
    }

    /// Honour a NIP-62 request to vanish (`nostr::vanish`). `None` when the
    /// same or a later request of the account was honoured before.
    pub async fn vanish(&self, request: &Event) -> anyhow::Result<Option<VanishOutcome>> {
        match self {
            Db::Pg(p) => event_store::vanish(p, request).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::vanish(p, request).await,
        }
    }

    /// Does a recorded deletion cover this event? The write path answers
    /// `deleted:` when it does.
    pub async fn is_deleted(&self, event: &Event) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => event_store::is_deleted(p, event).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::is_deleted(p, event).await,
        }
    }

    /// Delete an event by id.
    pub async fn delete_event(&self, event_id: &str) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => event_store::delete_event(p, event_id).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::delete_event(p, event_id).await,
        }
    }

    /// Carry out a deletion and store it, all of it or nothing: the events with
    /// these ids, and the author's own at these addresses up to the deletion's
    /// date. How many events went.
    pub async fn delete_and_store(
        &self,
        deletion: &Event,
        ids: &[&str],
        addresses: &[(i32, &str)],
    ) -> anyhow::Result<u64> {
        match self {
            Db::Pg(p) => event_store::delete_and_store(p, deletion, ids, addresses).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::delete_and_store(p, deletion, ids, addresses).await,
        }
    }

    /// NIP-50 full-text search, visibility-gated by `authed_pubkey` (#18).
    pub async fn search_events(
        &self,
        query: &str,
        limit: i64,
        authed_pubkey: Option<&str>,
    ) -> anyhow::Result<Vec<Event>> {
        match self {
            Db::Pg(p) => nip50::search_events(p, query, limit, authed_pubkey).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::search_events(p, query, limit, authed_pubkey).await,
        }
    }

    // ---- NIP-29 group store ---------------------------------------------

    /// Carry out what a management event asks of a group and store the event:
    /// both or neither. It counts from the time it was made (`change_time`): a
    /// later change stays.
    pub async fn manage_group(
        &self,
        event: &Event,
        group_id: &str,
        change: GroupChange<'_>,
    ) -> anyhow::Result<GroupUpdate> {
        self.change_group(group_id, change, change_time(event), Some(event)).await
    }

    async fn change_group(
        &self,
        group_id: &str,
        change: GroupChange<'_>,
        at: i64,
        event: Option<&Event>,
    ) -> anyhow::Result<GroupUpdate> {
        match self {
            Db::Pg(p) => group_store::change_group(p, group_id, change, at, event).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::change_group(p, group_id, change, at, event).await,
        }
    }

    /// Fixture: a public, open group that no event asked for. False when the
    /// id is taken.
    pub async fn create_group(&self, group_id: &str, name: &str, creator: &str) -> anyhow::Result<bool> {
        let group = GroupChange::Create { creator, name, is_private: false, is_closed: false };
        Ok(self.change_group(group_id, group, 0, None).await? != GroupUpdate::Taken)
    }

    /// Fixture: a change of members that no event asked for.
    pub async fn change_members(
        &self,
        group_id: &str,
        changes: &[(String, MemberOp)],
        at: i64,
    ) -> anyhow::Result<GroupUpdate> {
        self.change_group(group_id, GroupChange::Members(changes), at, None).await
    }

    /// Does a group with this id exist on the relay?
    pub async fn group_exists(&self, group_id: &str) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => group_store::group_exists(p, group_id).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::group_exists(p, group_id).await,
        }
    }

    /// Was this id in use before (a deleted group or space, or one that stored
    /// events still name)? It is not given to a new group.
    pub async fn group_id_used(&self, group_id: &str) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => group_store::group_id_used(p, group_id).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::group_id_used(p, group_id).await,
        }
    }

    /// Is the pubkey an admin of the group?
    pub async fn is_admin(&self, group_id: &str, pubkey: &str) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => group_store::is_admin(p, group_id, pubkey).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::is_admin(p, group_id, pubkey).await,
        }
    }

    /// Relay-native membership check (`relay.group_members` only — no UNION).
    /// Used by NIP-29 op handlers (add/remove/edit) where the authority is the
    /// relay's own group table.
    pub async fn group_has_member(&self, group_id: &str, pubkey: &str) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => group_store::is_member(p, group_id, pubkey).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::is_member(p, group_id, pubkey).await,
        }
    }

    /// Do any of these group ids belong to a private group? (drives the
    /// NIP-42 `auth-required` CLOSED for anonymous REQs.)
    pub async fn any_private(&self, group_ids: &[String]) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => group_store::any_private(p, group_ids).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::any_private(p, group_ids).await,
        }
    }

    /// All members of a group.
    pub async fn get_members(&self, group_id: &str) -> anyhow::Result<Vec<String>> {
        match self {
            Db::Pg(p) => group_store::get_members(p, group_id).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::get_members(p, group_id).await,
        }
    }

    /// Admin pubkeys of a group (for the 39001 event).
    pub async fn get_group_admins(&self, group_id: &str) -> anyhow::Result<Vec<String>> {
        match self {
            Db::Pg(p) => group_store::get_admins(p, group_id).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::get_admins(p, group_id).await,
        }
    }

    /// Group metadata (name, picture, about, is_private, is_closed) for the
    /// 39000 event. `None` if the group doesn't exist.
    pub async fn get_group_metadata(
        &self,
        group_id: &str,
    ) -> anyhow::Result<Option<(String, Option<String>, Option<String>, bool, bool)>> {
        match self {
            Db::Pg(p) => group_store::get_metadata(p, group_id).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::get_metadata(p, group_id).await,
        }
    }

    /// Is the group closed (join requests ignored)? `None` if not found.
    pub async fn group_is_closed(&self, group_id: &str) -> anyhow::Result<Option<bool>> {
        match self {
            Db::Pg(p) => group_store::is_closed(p, group_id).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::is_closed(p, group_id).await,
        }
    }

    /// Fixture: set the private/closed access flags of a group. (A 9007 sets
    /// them as it creates one.)
    pub async fn set_group_flags(
        &self,
        group_id: &str,
        is_private: bool,
        is_closed: bool,
    ) -> anyhow::Result<()> {
        match self {
            Db::Pg(p) => group_store::set_flags(p, group_id, is_private, is_closed).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::set_flags(p, group_id, is_private, is_closed).await,
        }
    }

    /// Every group of this relay.
    pub async fn group_ids(&self) -> anyhow::Result<Vec<String>> {
        match self {
            Db::Pg(p) => group_store::group_ids(p).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::group_ids(p).await,
        }
    }

    /// Delete the stored admin and member lists of a group that have no `h`
    /// tag, the tag that keeps a list to the members.
    pub async fn delete_untagged_lists(&self, group_id: &str) -> anyhow::Result<()> {
        match self {
            Db::Pg(p) => group_store::delete_untagged_lists(p, group_id).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::delete_untagged_lists(p, group_id).await,
        }
    }

    /// Delete such lists of groups the relay no longer has; how many went.
    pub async fn delete_lists_without_group(&self) -> anyhow::Result<u64> {
        match self {
            Db::Pg(p) => group_store::delete_lists_without_group(p).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::delete_lists_without_group(p).await,
        }
    }

    /// SECURITY: does a backend-authoritative space already own this id? (9007
    /// collision guard). The embedded relay has no `app.*` → always `false`.
    pub async fn platform_space_exists(&self, group_id: &str) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => group_store::platform_space_exists(p, group_id).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(_) => Ok(false),
        }
    }

    /// Does the backend keep this space's members, so that nobody is added or
    /// joins over the relay? The embedded relay has no backend.
    pub async fn backend_keeps_members(&self, group_id: &str) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => group_store::backend_keeps_members(p, group_id).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(_) => Ok(false),
        }
    }

    /// Platform-space permission facts for a moderator (9005 authority). The
    /// embedded relay has no `app.*` role tables and no platform spaces, so it
    /// answers "no grants" (its 9005s go through `is_admin`).
    pub async fn permission_facts(
        &self,
        space_id: &str,
        pubkey: &str,
        permission: &str,
        channel: &ChannelRef,
        now: i64,
    ) -> anyhow::Result<ManageMessagesFacts> {
        match self {
            Db::Pg(p) => space_permissions::permission_facts(p, space_id, pubkey, permission, channel, now).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(_) => Ok(ManageMessagesFacts::default()),
        }
    }

    /// The platform-space channels `pubkey` may not view (nostr::channel_gate),
    /// for the live broadcast path. The embedded relay has no platform spaces.
    pub async fn channel_limits(&self, pubkey: &str) -> anyhow::Result<ChannelLimits> {
        match self {
            Db::Pg(p) => space_permissions::channel_limits(p, pubkey).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(_) => Ok(ChannelLimits::default()),
        }
    }

    /// The groups `pubkey` belongs to and their channel limits, read together
    /// (`space_permissions::live_space_view`), for the live broadcast path.
    /// The embedded relay has no platform spaces, so no limits.
    pub async fn live_space_view(&self, pubkey: &str) -> anyhow::Result<(HashSet<String>, ChannelLimits)> {
        match self {
            Db::Pg(p) => space_permissions::live_space_view(p, pubkey).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => Ok((sqlite_groups::members_of(p, pubkey).await?, ChannelLimits::default())),
        }
    }

    // ---- the relay's own group state (39000-39002) -------------------------

    /// Store an addressable event the relay signed in place of the one before.
    pub async fn replace_addressable(&self, event: &Event) -> anyhow::Result<()> {
        match self {
            Db::Pg(p) => event_store::replace_addressable(p, event).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite::replace_addressable(p, event).await,
        }
    }

    // ---- unified membership (broadcast cache + read gate) ----------------

    /// Membership for read-gating / broadcast visibility. **This is where the
    /// two backends genuinely diverge**: Postgres UNIONs
    /// `app.space_members ∪ relay.group_members` (preserving platform + A-lite
    /// behaviour); the embedded relay is relay-native only.
    pub async fn is_member(&self, group_id: &str, pubkey: &str) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => membership_source::is_member(p, group_id, pubkey).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::is_member(p, group_id, pubkey).await,
        }
    }

    /// Does the pubkey have an active ban in this space? The embedded relay
    /// has no `app.bans`, so nobody is.
    pub async fn is_banned(&self, group_id: &str, pubkey: &str) -> anyhow::Result<bool> {
        match self {
            Db::Pg(p) => membership_source::is_banned(p, group_id, pubkey).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(_) => Ok(false),
        }
    }

    /// The author's standing for the multi-space publish gate: `Unknown` when
    /// the relay hosts no space/group with this id, else whether they are a
    /// member and, on Postgres, banned, muted (in the space, or where they are
    /// posting) at `now`, or limited by the space's settings. Same
    /// UNION-vs-native split as `is_member`.
    pub async fn space_membership(
        &self,
        group_id: &str,
        pubkey: &str,
        posting: &Posting,
        now: i64,
    ) -> anyhow::Result<Standing> {
        match self {
            Db::Pg(p) => membership_source::space_membership(p, group_id, pubkey, posting, now).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => Ok(sqlite_groups::space_membership(p, group_id, pubkey).await?.into()),
        }
    }

    /// Take the author's turn for this event in these slowed channels, or say
    /// from when they may post again (`slow_mode::claim`). The embedded relay
    /// has no channels, so nobody waits.
    pub async fn claim_slow_mode(
        &self,
        event: &Event,
        edits: Option<&str>,
        slowed: &[SlowMode],
    ) -> anyhow::Result<Option<i64>> {
        match self {
            Db::Pg(p) => slow_mode::claim(p, &event.id, &event.pubkey, edits, slowed).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(_) => Ok(None),
        }
    }

    /// Forget slow-mode turns that are long over.
    pub async fn prune_slow_mode(&self) -> anyhow::Result<u64> {
        match self {
            Db::Pg(p) => slow_mode::prune(p).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(_) => Ok(0),
        }
    }

    /// The set of group ids a pubkey belongs to (populates the per-connection
    /// broadcast-visibility cache on AUTH). UNION on Postgres, relay-native on
    /// the embedded relay.
    pub async fn members_of(&self, pubkey: &str) -> anyhow::Result<HashSet<String>> {
        match self {
            Db::Pg(p) => membership_source::members_of(p, pubkey).await,
            #[cfg(feature = "embedded")]
            Db::Sqlite(p) => sqlite_groups::members_of(p, pubkey).await,
        }
    }
}
