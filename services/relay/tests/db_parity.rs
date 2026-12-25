//! Cross-driver parity harness for the `Db` backend abstraction
//! (Decentralized Spaces M6). The plan requires "a parity test suite across
//! both drivers before cutover" — this is it.
//!
//! The SAME sequence of relay-native operations is run through `Db::Sqlite`
//! (always — in-memory, no deps) and `Db::Pg` (needs the test database, and is
//! skipped or fails without it like the other relay integration tests, see
//! `common`). Both must produce identical observable results.
//!
//! We deliberately exercise only **relay-native** semantics (groups created via
//! 9007 into `relay.groups`). That is exactly the subset the embedded relay
//! uses, and it makes the Postgres `app.space_members ∪ relay.group_members`
//! UNION reduce to its relay-native leg (no `app.*` rows are inserted), so the
//! two backends are comparable.
//!
//! Gated to `--features embedded` (it names `Db::Sqlite`).
#![cfg(feature = "embedded")]

mod common;

use common::{sign_event, TestIdentity};
use thewired_relay::db::group_store::MAX_GROUP_MEMBERS;
use thewired_relay::db::{sqlite, Db, GroupRole, GroupUpdate, MemberOp};
use thewired_relay::nostr::access::is_visible_to;
use thewired_relay::nostr::event::Event;
use thewired_relay::nostr::nip29::metadata::{publish_group_metadata, repair_stored_lists};
use thewired_relay::nostr::wrap_gate::ReadCtx;

/// Both tests truncate the shared Postgres test DB; run them one at a time.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Both stores, empty, each with its name. Only SQLite where there is no test
/// database and none is required (see `common`).
async fn stores(test: &str) -> Vec<(&'static str, Db)> {
    let mut stores = vec![("SQLite", Db::Sqlite(sqlite::connect_memory().await.unwrap()))];
    match common::setup_test_pool().await {
        Ok(pool) => stores.push(("Postgres", Db::Pg(pool))),
        Err(e) => eprintln!("⚠ skipping Postgres arm of the {test} parity test: {e}"),
    }
    stores
}

/// A SQLite store in a file, for tests of what happens at the same moment: in
/// memory it has one connection, so its transactions never meet.
struct FileStore(std::path::PathBuf);

impl FileStore {
    fn new(test: &str) -> Self {
        FileStore(std::env::temp_dir().join(format!("thewired-relay-{}-{test}.sqlite", std::process::id())))
    }

    async fn open(&self) -> Db {
        Db::Sqlite(sqlite::connect(self.0.to_str().unwrap()).await.unwrap())
    }
}

impl Drop for FileStore {
    fn drop(&mut self) {
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", self.0.display()));
        }
    }
}

/// From now on a write to the stored events fails: an `INSERT` or `DELETE` of a
/// row (`NEW` / `OLD`) that `when` is true of. Until [`mend_writes`].
async fn break_writes(db: &Db, write: &str, when: &str) {
    match db {
        Db::Pg(pool) => {
            let sql = format!(
                r#"CREATE OR REPLACE FUNCTION relay.broken() RETURNS trigger LANGUAGE plpgsql AS
                   $$ BEGIN RAISE EXCEPTION 'the "disk" is full'; END $$;
                   CREATE TRIGGER broken BEFORE {write} ON relay.events
                   FOR EACH ROW WHEN ({when}) EXECUTE FUNCTION relay.broken();"#
            );
            sqlx::raw_sql(&sql).execute(pool).await.unwrap();
        }
        Db::Sqlite(pool) => {
            let sql = format!(
                r#"CREATE TRIGGER broken BEFORE {write} ON events WHEN {when}
                   BEGIN SELECT RAISE(ABORT, 'the "disk" is full'); END;"#
            );
            sqlx::raw_sql(&sql).execute(pool).await.unwrap();
        }
    }
}

async fn mend_writes(db: &Db) {
    match db {
        Db::Pg(pool) => {
            sqlx::raw_sql("DROP TRIGGER broken ON relay.events").execute(pool).await.unwrap();
        }
        Db::Sqlite(pool) => {
            sqlx::raw_sql("DROP TRIGGER broken").execute(pool).await.unwrap();
        }
    }
}

/// The admin and member lists stored for a group, whoever may read them.
async fn stored_lists(db: &Db, group: &str) -> Vec<Event> {
    let ctx = ReadCtx { serve_all_spaces: true, ..ReadCtx::plain(Some("ingest")) };
    let mut lists = db
        .query_events_ctx(&filt(serde_json::json!({ "kinds": [39001, 39002], "#d": [group] })), &ctx)
        .await
        .unwrap();
    lists.sort_by_key(|list| list.kind);
    lists
}

fn tag(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|part| part.to_string()).collect()
}

/// Everything observable from running the standard op sequence. `PartialEq` so
/// we can assert the two backends agree field-for-field.
#[derive(Debug, PartialEq)]
struct Obs {
    inserted_first: bool,
    inserted_dup: bool,
    inserted_second: bool,
    by_id_count: usize,
    by_author_count: usize,
    by_kind_ids_newest_first: Vec<String>,
    // --- NIP-50 search honours the rest of the filter (audit 2026-09-18 C-01) ---
    search_all: usize,
    search_by_author: usize,
    search_by_kind_miss: usize,
    search_since: usize,
    search_until: usize,
    tie_lower_replaces_higher: bool,
    tie_higher_refused_after_lower: bool,
    tie_survivor_is_lowest: bool,
    dless_addressable_count: usize,
    group_created: bool,
    group_recreated: bool,
    recreate_made_bob_admin: bool,
    admin_alice: bool,
    member_alice_native: bool,
    members_after_create: Vec<String>,
    members_after_add: Vec<String>,
    group_has_bob: bool,
    unified_member_alice: bool,
    members_of_alice_has_g1: bool,
    any_private_default: bool,
    private_lists_anon: Vec<String>,
    private_lists_stranger: Vec<String>,
    private_lists_member: Vec<String>,
    private_meta_anon: Vec<String>,
    public_lists_anon: Vec<String>,
    members_after_remove: Vec<String>,
    group_has_bob_after_remove: bool,
    existed_before_delete: bool,
    exists_after_delete: bool,
    deleted_is_flagged: bool,
    deleted_reinsert: bool,
    deleted_reinsert_row: bool,
    other_is_flagged: bool,
    deleted_address_old_inserted: bool,
    deleted_address_new_inserted: bool,
    // --- DM wire contract §7: gift-wrap gate, self-wrap flag, NIP-40 ---
    wrap_anon_count: usize,
    wrap_recipient_count: usize,
    wrap_stranger_count: usize,
    wrap_ingest_count: usize,
    wrap_self_published: bool,
    wrap_ids_for_neg: usize,
    expiring_visible_before: usize,
    expiring_visible_after: usize,
    expired_swept: u64,
    // --- space-scoped (h-only) events vs the ingest role ---
    space_anon_count: usize,
    space_stranger_count: usize,
    space_author_count: usize,
    space_ingest_count: usize,
    space_ingest_sees_only_chat: bool,
}

/// Drive a full relay-native lifecycle through `db` and capture observations.
async fn exercise(db: &Db, alice: &TestIdentity, bob: &TestIdentity) -> Obs {
    // --- event store (plain kind-1 notes, no h-tag → no visibility gating) ---
    let note_a = sign_event(alice, 1, vec![], "hello from alice", 100);
    let note_b = sign_event(bob, 1, vec![], "hello from bob", 101);

    let inserted_first = db.store_event(&note_a).await.unwrap();
    let inserted_dup = db.store_event(&note_a).await.unwrap(); // same id → ignored
    let inserted_second = db.store_event(&note_b).await.unwrap();

    // --- replaceable tie-break (audit 2026-10): equal created_at → lowest id
    //     survives whichever arrives first; a d-less addressable collapses to "" ---
    let (tie_lo, tie_hi) = {
        let x = sign_event(alice, 10002, vec![], "x", 300);
        let y = sign_event(alice, 10002, vec![], "y", 300);
        if x.id < y.id { (x, y) } else { (y, x) }
    };
    db.store_event(&tie_hi).await.unwrap();
    let tie_lower_replaces_higher = db.store_event(&tie_lo).await.unwrap();
    let tie_higher_refused_after_lower = db.store_event(&tie_hi).await.unwrap();
    let tie_survivor = db
        .query_events(&filt(serde_json::json!({ "kinds": [10002], "authors": [alice.pubkey] })), None)
        .await
        .unwrap()
        .into_iter()
        .map(|e| e.id)
        .collect::<Vec<_>>();
    let tie_survivor_is_lowest = tie_survivor == vec![tie_lo.id.clone()];
    db.store_event(&sign_event(alice, 30023, vec![], "nod-1", 300)).await.unwrap();
    db.store_event(&sign_event(alice, 30023, vec![], "nod-2", 301)).await.unwrap();
    let dless_addressable_count = db
        .query_events(&filt(serde_json::json!({ "kinds": [30023], "authors": [alice.pubkey] })), None)
        .await
        .unwrap()
        .len();

    let by_id = db
        .query_events(&filt(serde_json::json!({ "ids": [note_a.id] })), None)
        .await
        .unwrap();
    let by_author = db
        .query_events(&filt(serde_json::json!({ "authors": [bob.pubkey] })), None)
        .await
        .unwrap();
    let by_kind = db
        .query_events(&filt(serde_json::json!({ "kinds": [1] })), None)
        .await
        .unwrap();

    // --- NIP-50: `search` plus kinds/authors/since/until all apply at once.
    //     Three public "zebra" notes: alice at 50 and 110, bob at 111. ---
    db.store_event(&sign_event(alice, 1, vec![], "zebra early", 50)).await.unwrap();
    db.store_event(&sign_event(alice, 1, vec![], "zebra crossing", 110)).await.unwrap();
    db.store_event(&sign_event(bob, 1, vec![], "zebra crossing", 111)).await.unwrap();
    let search = |extra: serde_json::Value| {
        let mut f = serde_json::json!({ "search": "zebra" });
        f.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        filt(f)
    };
    let search_all = db.query_events(&search(serde_json::json!({})), None).await.unwrap().len();
    let search_by_author = db
        .query_events(&search(serde_json::json!({ "authors": [alice.pubkey] })), None)
        .await
        .unwrap()
        .len();
    let search_by_kind_miss = db
        .query_events(&search(serde_json::json!({ "kinds": [7] })), None)
        .await
        .unwrap()
        .len();
    let search_since = db.query_events(&search(serde_json::json!({ "since": 100 })), None).await.unwrap().len();
    let search_until = db.query_events(&search(serde_json::json!({ "until": 110 })), None).await.unwrap().len();

    // --- NIP-29 group store ---
    let group_created = db.create_group("g1", "Group One", &alice.pubkey).await.unwrap();
    // Security audit 2026-10: re-creating an existing id is a no-op on BOTH
    // backends — the second caller gains no membership and no admin role.
    let group_recreated = db.create_group("g1", "Hijack", &bob.pubkey).await.unwrap();
    let recreate_made_bob_admin = db.is_admin("g1", &bob.pubkey).await.unwrap()
        || db.group_has_member("g1", &bob.pubkey).await.unwrap();
    let admin_alice = db.is_admin("g1", &alice.pubkey).await.unwrap();
    let member_alice_native = db.group_has_member("g1", &alice.pubkey).await.unwrap();
    let members_after_create = sorted(db.get_members("g1").await.unwrap());

    db.change_members("g1", &[(bob.pubkey.clone(), MemberOp::Put(None))], 0).await.unwrap();
    let members_after_add = sorted(db.get_members("g1").await.unwrap());
    let group_has_bob = db.group_has_member("g1", &bob.pubkey).await.unwrap();

    // unified membership (Pg UNION reduces to relay-native here — no app rows)
    let unified_member_alice = db.is_member("g1", &alice.pubkey).await.unwrap();
    let members_of_alice_has_g1 = db.members_of(&alice.pubkey).await.unwrap().contains("g1");
    let any_private_default = db.any_private(&["g1".into()]).await.unwrap();

    // --- relay-signed group lists: private groups' 39001/39002 are members-only
    //     (security audit 2026-10); 39000 and public groups' lists stay public ---
    {
        use thewired_relay::nostr::nip29::metadata::publish_group_metadata;
        use thewired_relay::relay_identity::RelayIdentity;
        let identity = RelayIdentity::new(None, "test");
        let (btx, _) = tokio::sync::broadcast::channel(16);
        db.create_group("g-priv", "Private", &alice.pubkey).await.unwrap();
        db.set_group_flags("g-priv", true, false).await.unwrap();
        publish_group_metadata(db, &identity, &btx, "g-priv").await;
        publish_group_metadata(db, &identity, &btx, "g1").await; // public, has alice + bob
    }
    let lists = |gid: &str| filt(serde_json::json!({ "kinds": [39001, 39002], "#d": [gid] }));
    let kinds = |evs: Vec<thewired_relay::nostr::event::Event>| sorted(evs.iter().map(|e| e.kind.to_string()).collect());
    let private_lists_anon = kinds(db.query_events(&lists("g-priv"), None).await.unwrap());
    let private_lists_stranger = kinds(db.query_events(&lists("g-priv"), Some(&bob.pubkey)).await.unwrap());
    let private_lists_member = kinds(db.query_events(&lists("g-priv"), Some(&alice.pubkey)).await.unwrap());
    let private_meta_anon = kinds(
        db.query_events(&filt(serde_json::json!({ "kinds": [39000], "#d": ["g-priv"] })), None)
            .await
            .unwrap(),
    );
    let public_lists_anon = kinds(db.query_events(&lists("g1"), None).await.unwrap());

    db.change_members("g1", &[(bob.pubkey.clone(), MemberOp::Remove)], 0).await.unwrap();
    let members_after_remove = sorted(db.get_members("g1").await.unwrap());
    let group_has_bob_after_remove = db.group_has_member("g1", &bob.pubkey).await.unwrap();

    // --- delete round-trip; a tombstoned event stays gone (audit 2026-10) ---
    let existed_before_delete = db.get_event_by_id(&note_a.id).await.unwrap().is_some();
    db.record_deleted_event(&note_a.id, &alice.pubkey, &alice.pubkey).await.unwrap();
    db.delete_event(&note_a.id).await.unwrap();
    let exists_after_delete = db.get_event_by_id(&note_a.id).await.unwrap().is_some();
    let deleted_is_flagged = db.is_deleted(&note_a).await.unwrap();
    let deleted_reinsert = db.store_event(&note_a).await.unwrap();
    let deleted_reinsert_row = db.get_event_by_id(&note_a.id).await.unwrap().is_some();
    let other_is_flagged = db.is_deleted(&note_b).await.unwrap();
    db.record_deleted_address(30023, &alice.pubkey, "p", 100, &alice.pubkey).await.unwrap();
    let addr_old = sign_event(alice, 30023, vec![vec!["d".into(), "p".into()]], "old", 100);
    let addr_new = sign_event(alice, 30023, vec![vec!["d".into(), "p".into()]], "new", 101);
    let deleted_address_old_inserted = db.store_event(&addr_old).await.unwrap();
    let deleted_address_new_inserted = db.store_event(&addr_new).await.unwrap();

    // --- gift wraps: served only to the authenticated recipient (or ingest) ---
    use thewired_relay::nostr::wrap_gate::ReadCtx;
    let ephemeral = TestIdentity::from_seed(9);
    let wrap = sign_event(&ephemeral, 1059, vec![vec!["p".into(), bob.pubkey.clone()]], "cipher", 200);
    db.store_event_flagged(&wrap, true).await.unwrap();
    let wrap_filter = filt(serde_json::json!({ "kinds": [1059], "#p": [bob.pubkey] }));
    let ctx = |authed: Option<&'static str>, all: bool| ReadCtx { authed, serve_all_wraps: all, serve_all_reports: all, serve_all_spaces: all, now: 300, firehose_policy: Default::default() };
    let bob_pk: &'static str = Box::leak(bob.pubkey.clone().into_boxed_str());
    let carol_pk: &'static str = Box::leak(TestIdentity::from_seed(3).pubkey.into_boxed_str());
    let wrap_anon_count = db.query_events_ctx(&wrap_filter, &ctx(None, false)).await.unwrap().len();
    let wrap_recipient_count = db.query_events_ctx(&wrap_filter, &ctx(Some(bob_pk), false)).await.unwrap().len();
    let wrap_stranger_count = db.query_events_ctx(&wrap_filter, &ctx(Some(carol_pk), false)).await.unwrap().len();
    let wrap_ingest_count = db.query_events_ctx(&wrap_filter, &ctx(Some(carol_pk), true)).await.unwrap().len();
    let wrap_self_published = db.is_self_published(&wrap.id).await.unwrap();
    let wrap_ids_for_neg = db.query_event_ids(&wrap_filter, &ctx(Some(bob_pk), false), 100).await.unwrap().len();

    // --- NIP-40: hidden once expired, then swept ---
    let expiring = sign_event(alice, 1, vec![vec!["expiration".into(), "400".into()]], "brief", 102);
    db.store_event(&expiring).await.unwrap();
    let exp_filter = filt(serde_json::json!({ "ids": [expiring.id] }));
    let expiring_visible_before = db.query_events_ctx(&exp_filter, &ctx(None, false)).await.unwrap().len();
    let expiring_visible_after = db
        .query_events_ctx(&exp_filter, &ReadCtx { authed: None, serve_all_wraps: false, serve_all_reports: false, serve_all_spaces: false, now: 400, firehose_policy: Default::default() })
        .await
        .unwrap()
        .len();
    let expired_swept = db.delete_expired(400).await.unwrap();

    // --- space-scoped events: the ingest role reads every space's h-only
    //     events without membership; a visibility-tagged one stays closed to it ---
    let chat = sign_event(alice, 9, vec![vec!["h".into(), "g1".into()]], "hi", 201);
    db.store_event(&chat).await.unwrap();
    let private_track = sign_event(
        alice,
        31683,
        vec![
            vec!["d".into(), "t".into()],
            vec!["title".into(), "T".into()],
            vec!["h".into(), "g1".into()],
            vec!["visibility".into(), "private".into()],
        ],
        "",
        202,
    );
    db.store_event(&private_track).await.unwrap();
    let space_filter = filt(serde_json::json!({ "#h": ["g1"] }));
    let alice_pk: &'static str = Box::leak(alice.pubkey.clone().into_boxed_str());
    let space_anon_count = db.query_events_ctx(&space_filter, &ctx(None, false)).await.unwrap().len();
    let space_stranger_count = db.query_events_ctx(&space_filter, &ctx(Some(carol_pk), false)).await.unwrap().len();
    let space_author_count = db.query_events_ctx(&space_filter, &ctx(Some(alice_pk), false)).await.unwrap().len();
    let space_ingest: Vec<String> = db
        .query_events_ctx(&space_filter, &ctx(Some(carol_pk), true))
        .await
        .unwrap()
        .into_iter()
        .map(|e| e.id)
        .collect();
    let space_ingest_count = space_ingest.len();
    let space_ingest_sees_only_chat = space_ingest == vec![chat.id.clone()];

    Obs {
        inserted_first,
        inserted_dup,
        inserted_second,
        by_id_count: by_id.len(),
        by_author_count: by_author.len(),
        by_kind_ids_newest_first: by_kind.iter().map(|e| e.id.clone()).collect(),
        search_all,
        search_by_author,
        search_by_kind_miss,
        search_since,
        search_until,
        tie_lower_replaces_higher,
        tie_higher_refused_after_lower,
        tie_survivor_is_lowest,
        dless_addressable_count,
        group_created,
        group_recreated,
        recreate_made_bob_admin,
        admin_alice,
        member_alice_native,
        members_after_create,
        members_after_add,
        group_has_bob,
        unified_member_alice,
        members_of_alice_has_g1,
        any_private_default,
        private_lists_anon,
        private_lists_stranger,
        private_lists_member,
        private_meta_anon,
        public_lists_anon,
        members_after_remove,
        group_has_bob_after_remove,
        existed_before_delete,
        exists_after_delete,
        deleted_is_flagged,
        deleted_reinsert,
        deleted_reinsert_row,
        other_is_flagged,
        deleted_address_old_inserted,
        deleted_address_new_inserted,
        wrap_anon_count,
        wrap_recipient_count,
        wrap_stranger_count,
        wrap_ingest_count,
        wrap_self_published,
        wrap_ids_for_neg,
        expiring_visible_before,
        expiring_visible_after,
        expired_swept,
        space_anon_count,
        space_stranger_count,
        space_author_count,
        space_ingest_count,
        space_ingest_sees_only_chat,
    }
}

fn filt(json: serde_json::Value) -> thewired_relay::nostr::filter::Filter {
    serde_json::from_value(json).unwrap()
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

/// The expected, backend-independent outcome of `exercise`.
fn expected(alice: &TestIdentity, bob: &TestIdentity, note_a_id: &str, note_b_id: &str) -> Obs {
    Obs {
        inserted_first: true,
        inserted_dup: false,
        inserted_second: true,
        by_id_count: 1,
        by_author_count: 1,
        // newest-first: note_b (ts 101) before note_a (ts 100)
        by_kind_ids_newest_first: vec![note_b_id.to_string(), note_a_id.to_string()],
        search_all: 3,
        search_by_author: 2,
        search_by_kind_miss: 0,
        search_since: 2,
        search_until: 2,
        tie_lower_replaces_higher: true,
        tie_higher_refused_after_lower: false,
        tie_survivor_is_lowest: true,
        dless_addressable_count: 1,
        group_created: true,
        group_recreated: false,
        recreate_made_bob_admin: false,
        admin_alice: true,
        member_alice_native: true,
        members_after_create: vec![alice.pubkey.clone()],
        members_after_add: sorted(vec![alice.pubkey.clone(), bob.pubkey.clone()]),
        group_has_bob: true,
        unified_member_alice: true,
        members_of_alice_has_g1: true,
        any_private_default: false,
        private_lists_anon: vec![],
        private_lists_stranger: vec![],
        private_lists_member: vec!["39001".into(), "39002".into()],
        private_meta_anon: vec!["39000".into()],
        public_lists_anon: vec!["39001".into(), "39002".into()],
        members_after_remove: vec![alice.pubkey.clone()],
        group_has_bob_after_remove: false,
        existed_before_delete: true,
        exists_after_delete: false,
        deleted_is_flagged: true,
        deleted_reinsert: false,
        deleted_reinsert_row: false,
        other_is_flagged: false,
        deleted_address_old_inserted: false,
        deleted_address_new_inserted: true,
        wrap_anon_count: 0,
        wrap_recipient_count: 1,
        wrap_stranger_count: 0,
        wrap_ingest_count: 1,
        wrap_self_published: true,
        wrap_ids_for_neg: 1,
        expiring_visible_before: 1,
        expiring_visible_after: 0,
        expired_swept: 1,
        space_anon_count: 0,
        space_stranger_count: 0,
        space_author_count: 2,
        space_ingest_count: 1,
        space_ingest_sees_only_chat: true,
    }
}

#[tokio::test]
async fn sqlite_matches_expected_and_postgres() {
    let _serial = SERIAL.lock().await;
    let alice = TestIdentity::from_seed(1);
    let bob = TestIdentity::from_seed(2);
    let note_a_id = sign_event(&alice, 1, vec![], "hello from alice", 100).id;
    let note_b_id = sign_event(&bob, 1, vec![], "hello from bob", 101).id;
    let want = expected(&alice, &bob, &note_a_id, &note_b_id);

    // SQLite arm — always runs (in-memory, no deps).
    let sqlite_db = Db::Sqlite(sqlite::connect_memory().await.unwrap());
    let sqlite_obs = exercise(&sqlite_db, &alice, &bob).await;
    assert_eq!(sqlite_obs, want, "SQLite backend diverged from expected");

    // Postgres arm — only if the test DB is reachable; otherwise skip.
    match common::setup_test_pool().await {
        Ok(pool) => {
            let pg_db = Db::Pg(pool);
            let pg_obs = exercise(&pg_db, &alice, &bob).await;
            assert_eq!(
                pg_obs, sqlite_obs,
                "Postgres and SQLite backends disagree — parity broken"
            );
        }
        Err(e) => {
            eprintln!("⚠ skipping Postgres parity arm (DB unreachable): {e}");
        }
    }
}

/// What a relay-native group admin's 9005s did, in order (see
/// `mod_delete_scope`). `(accepted, target still stored)` per attempt.
type ScopeObs = Vec<(bool, bool)>;

/// Kind-9005 scope (relay-native semantics, the only kind the embedded relay
/// has): a group admin may delete their group's events and nothing else.
async fn mod_delete_scope(db: &Db, alice: &TestIdentity, bob: &TestIdentity) -> ScopeObs {
    use thewired_relay::nostr::nip29::moderation::handle_delete_event;

    db.create_group("g-scope", "Scope", &alice.pubkey).await.unwrap();
    db.create_group("g-other", "Other", &bob.pubkey).await.unwrap();
    let h = |g: &str| vec![vec!["h".to_string(), g.to_string()]];
    let in_group = sign_event(bob, 9, h("g-scope"), "in scope", 500);
    let other_group = sign_event(bob, 9, h("g-other"), "other group", 501);
    let note = sign_event(bob, 1, vec![], "public note", 502);
    for e in [&in_group, &other_group, &note] {
        db.store_event(e).await.unwrap();
    }

    let mut obs = Vec::new();
    let attempts: [(&TestIdentity, Vec<&str>); 5] = [
        (alice, vec![&note.id]),                    // not in any group
        (alice, vec![&other_group.id]),             // another group
        (alice, vec![&in_group.id, &note.id]),      // mixed → all-or-nothing
        (bob, vec![&in_group.id]),                  // not an admin of g-scope
        (alice, vec![&in_group.id]),                // the legitimate delete
    ];
    for (i, (who, targets)) in attempts.iter().enumerate() {
        let mut tags = h("g-scope");
        tags.extend(targets.iter().map(|id| vec!["e".to_string(), id.to_string()]));
        let del = sign_event(who, 9005, tags, &format!("attempt {i}"), 600 + i as i64);
        let reply = handle_delete_event(db, &del).await.unwrap();
        let frame: serde_json::Value = serde_json::from_str(&reply[0]).unwrap();
        let accepted = frame.get(2).and_then(|v| v.as_bool()).unwrap_or(false);
        let still_there = db.get_event_by_id(targets[0]).await.unwrap().is_some();
        obs.push((accepted, still_there));
    }
    obs
}

#[tokio::test]
async fn mod_delete_scope_matches_across_backends() {
    let _serial = SERIAL.lock().await;
    let alice = TestIdentity::from_seed(1);
    let bob = TestIdentity::from_seed(2);
    let want: ScopeObs = vec![(false, true), (false, true), (false, true), (false, true), (true, false)];

    let sqlite_db = Db::Sqlite(sqlite::connect_memory().await.unwrap());
    let sqlite_obs = mod_delete_scope(&sqlite_db, &alice, &bob).await;
    assert_eq!(sqlite_obs, want, "SQLite: 9005 scope diverged from expected");

    match common::setup_test_pool().await {
        Ok(pool) => {
            let pg_obs = mod_delete_scope(&Db::Pg(pool), &alice, &bob).await;
            assert_eq!(pg_obs, sqlite_obs, "Postgres and SQLite disagree on 9005 scope");
        }
        Err(e) => eprintln!("⚠ skipping Postgres arm of the 9005 scope parity test: {e}"),
    }
}

/// One group's management events through the EVENT handler, in order. After
/// each: a label, the OK, and the group's members, admins with a `*`.
type GroupLog = Vec<(&'static str, bool, String, String)>;

async fn group_management(db: Db) -> GroupLog {
    const G: &str = "g-managed";
    let (state, tx) = common::make_app_state_on(db.clone(), |_| {});
    let [alice, bob, carol] = [1, 2, 3].map(TestIdentity::from_seed);
    let people = [("alice", &alice), ("bob", &bob), ("carol", &carol)];
    let at = |t: i64| 1_700_000_000 + t;
    let h = |g: &str| vec!["h".to_string(), g.to_string()];
    let p = |who: &TestIdentity, rest: &[&str]| {
        [&["p", who.pubkey.as_str()], rest].concat().into_iter().map(String::from).collect::<Vec<_>>()
    };
    let event = |who: &TestIdentity, kind: i32, t: i64, more: Vec<Vec<String>>| {
        sign_event(who, kind, [vec![h(G)], more].concat(), "", at(t))
    };
    let mut log: GroupLog = Vec::new();
    // `$authed`: the key the connection is signed in with; the author's own
    // unless given.
    macro_rules! send {
        ($label:expr, $event:expr) => {{
            let event: Event = $event;
            let author = event.pubkey.clone();
            send!($label, event, Some(author.as_str()));
        }};
        ($label:expr, $event:expr, $authed:expr) => {{
            let ok = common::send_event_as(&state, &tx, &$event, $authed).await;
            let admins = db.get_group_admins(G).await.unwrap();
            let members = db.get_members(G).await.unwrap();
            let named = |pk: &String| people.iter().find(|(_, who)| who.pubkey == *pk).unwrap().0;
            let group = members.iter().map(|pk| format!("{}{}", named(pk), if admins.contains(pk) { "*" } else { "" }));
            let group = sorted(group.collect()).join(" ");
            log.push(($label, ok[2].as_bool().unwrap(), ok[3].as_str().unwrap().to_string(), group));
        }};
    }

    let create = event(&alice, 9007, 0, vec![]);
    let join = event(&bob, 9021, 10, vec![]);
    let kick = event(&alice, 9001, 20, vec![p(&bob, &[])]);
    send!("create, signed out", create, None);
    send!("create, signed in as another", create, Some(carol.pubkey.as_str()));
    send!("create", create.clone());
    send!("create again, signed out", create, None);
    send!("join", join.clone());
    send!("kick", kick.clone());
    send!("the same join", join.clone());
    send!("bob takes the join event back", event(&bob, 5, 21, vec![vec!["e".into(), join.id.clone()]]));
    send!("the deleted join", join.clone());
    send!("add made before the kick", event(&alice, 9000, 15, vec![p(&bob, &[])]));
    send!("join made before the kick", event(&bob, 9021, 19, vec![]));
    send!("add", event(&alice, 9000, 30, vec![p(&bob, &[])]));
    send!("the same kick", kick);
    send!("promote", event(&alice, 9000, 40, vec![p(&bob, &["", "admin"])]));
    send!("add with a relay hint", event(&alice, 9000, 41, vec![p(&bob, &["wss://relay.example"])]));
    send!("demote alice", event(&alice, 9000, 50, vec![p(&alice, &["member"])]));
    send!("alice is no admin", event(&alice, 9000, 51, vec![p(&carol, &[])]));
    send!("demote the last admin", event(&bob, 9000, 60, vec![p(&bob, &["member"])]));
    send!("the last admin leaves", event(&bob, 9022, 61, vec![]));
    send!("hand over", event(&bob, 9000, 70, vec![p(&bob, &["member"]), p(&alice, &["admin"])]));
    send!("leave", event(&bob, 9022, 80, vec![]));
    send!("two groups", event(&alice, 9000, 81, vec![h("g-other"), p(&carol, &[])]));
    send!("one group named twice", event(&alice, 9000, 82, vec![h(G), p(&carol, &[])]));

    let rename = |t: i64, name: &str| event(&alice, 9002, t, vec![vec!["name".into(), name.into()]]);
    send!("rename", rename(90, "New"));
    send!("rename made before", rename(85, "Old"));
    assert_eq!(db.get_group_metadata(G).await.unwrap().unwrap().0, "New");

    assert_eq!(stored_lists(&db, G).await.len(), 2);
    send!("delete", event(&alice, 9008, 100, vec![]));
    assert!(stored_lists(&db, G).await.is_empty(), "the lists of who was in it go too");
    send!("take the deleted id", event(&carol, 9007, 101, vec![]));
    send!("the first create", create);
    assert!(!db.create_group(G, "", &carol.pubkey).await.unwrap(), "the store refuses the id too");

    // An id that stored events name without a group behind it.
    let stray = sign_event(&bob, 9, vec![h("g-stray")], "hi", at(0));
    assert!(db.store_event(&stray).await.unwrap());
    send!("take a used id", sign_event(&carol, 9007, vec![h("g-stray")], "", at(1)));
    assert!(!db.group_exists("g-stray").await.unwrap());
    log
}

#[tokio::test]
async fn group_management_matches_across_backends() {
    let _serial = SERIAL.lock().await;
    let changed = "invalid: this member was changed after this event was signed";
    let want: Vec<(&str, bool, &str, &str)> = vec![
        ("create, signed out", false, "auth-required: sign in to manage a group", ""),
        ("create, signed in as another", false, "restricted: sign in with the key that signed this event", ""),
        ("create", true, "", "alice*"),
        ("create again, signed out", true, "duplicate:", "alice*"),
        ("join", true, "", "alice* bob"),
        ("kick", true, "", "alice*"),
        ("the same join", true, "duplicate:", "alice*"),
        ("bob takes the join event back", true, "", "alice*"),
        ("the deleted join", false, "deleted: this event was deleted", "alice*"),
        ("add made before the kick", false, changed, "alice*"),
        ("join made before the kick", false, changed, "alice*"),
        ("add", true, "", "alice* bob"),
        ("the same kick", true, "duplicate:", "alice* bob"),
        ("promote", true, "", "alice* bob*"),
        ("add with a relay hint", true, "", "alice* bob*"),
        ("demote alice", true, "", "alice bob*"),
        ("alice is no admin", false, "not authorized", "alice bob*"),
        ("demote the last admin", false, "restricted: a group must keep at least one admin", "alice bob*"),
        (
            "the last admin leaves",
            false,
            "restricted: the last admin cannot leave; delete the group or make someone else an admin",
            "alice bob*",
        ),
        ("hand over", true, "", "alice* bob"),
        ("leave", true, "", "alice*"),
        ("two groups", false, "invalid: a group management event names one group", "alice*"),
        ("one group named twice", true, "", "alice* carol"),
        ("rename", true, "", "alice* carol"),
        ("rename made before", false, "invalid: the group was edited after this event was signed", "alice* carol"),
        ("delete", true, "", ""),
        ("take the deleted id", false, "error: group id was used before", ""),
        ("the first create", true, "duplicate:", ""),
        ("take a used id", false, "error: group id was used before", ""),
    ];
    for (on, db) in stores("group management").await {
        let got = group_management(db).await;
        let got: Vec<_> = got.iter().map(|(l, ok, msg, group)| (*l, *ok, msg.as_str(), group.as_str())).collect();
        assert_eq!(got, want, "on {on}");
    }
}

/// Deletions (kind 5) that name groups, through the EVENT handler. After each:
/// a label, the OK, and what is left of the events posted at first.
async fn deletions_in_groups(db: Db) -> GroupLog {
    let (state, tx) = common::make_app_state_on(db.clone(), |_| {});
    let [alice, bob, carol] = [1, 2, 3].map(TestIdentity::from_seed);
    for group in ["g-one", "g-two"] {
        assert!(db.create_group(group, "", &alice.pubkey).await.unwrap());
    }
    let bob_is = |op: MemberOp| [(bob.pubkey.clone(), op)];
    db.change_members("g-one", &bob_is(MemberOp::Put(None)), 0).await.unwrap();

    let h = |group: &str| tag(&["h", group]);
    let posted = [
        sign_event(&alice, 9, vec![h("g-one")], "alice1", 100),
        sign_event(&bob, 9, vec![h("g-one")], "bob1", 101),
        sign_event(&bob, 9, vec![h("g-one")], "bob2", 102),
        sign_event(&bob, 9, vec![h("g-one"), h("g-two")], "bob3", 103),
        sign_event(&bob, 30023, vec![tag(&["d", "x:y"]), h("g-one")], "article", 104),
        sign_event(&carol, 1, vec![], "note", 105),
    ];
    for event in &posted {
        assert!(db.store_event(event).await.unwrap());
    }
    let [alice1, bob1, bob2, bob3, _, note] = &posted;
    let unseen = sign_event(&carol, 1, vec![], "unseen", 106);
    let e = |event: &Event| tag(&["e", &event.id]);
    let article = tag(&["a", &format!("30023:{}:x:y", bob.pubkey)]);

    let mut log: GroupLog = Vec::new();
    macro_rules! delete {
        ($label:expr, $who:expr, $tags:expr) => {{
            let deletion = sign_event($who, 5, $tags, "", 200 + log.len() as i64);
            let ok = common::send_event(&state, &tx, &deletion).await;
            let accepted = ok[2].as_bool().unwrap();
            assert_eq!(db.get_event_by_id(&deletion.id).await.unwrap().is_some(), accepted, "{}: stored", $label);
            let mut left = Vec::new();
            for event in &posted {
                if db.get_event_by_id(&event.id).await.unwrap().is_some() {
                    left.push(event.content.as_str());
                }
            }
            log.push(($label, accepted, ok[3].as_str().unwrap().to_string(), left.join(" ")));
        }};
    }
    delete!("a stranger, nothing stored", &carol, vec![h("g-one"), e(&unseen)]);
    delete!("a stranger, their own note", &carol, vec![h("g-one"), e(note)]);
    delete!("no such group", &bob, vec![h("g-none"), e(bob1)]);
    delete!("a member of one of two", &bob, vec![h("g-one"), h("g-two"), e(bob1)]);
    delete!("the message was in both", &bob, vec![h("g-one"), h("g-two"), e(bob3)]);
    delete!("a member", &bob, vec![h("g-one"), e(bob1)]);
    db.change_members("g-one", &bob_is(MemberOp::Remove), 0).await.unwrap();
    delete!("left, a message that is gone", &bob, vec![h("g-one"), e(bob1)]);
    delete!("left, somebody else's message", &bob, vec![h("g-one"), e(alice1)]);
    delete!("left, their message", &bob, vec![h("g-one"), e(bob2)]);
    delete!("left, their article", &bob, vec![h("g-one"), article.clone()]);
    delete!("left, an article that is gone", &bob, vec![h("g-one"), article]);
    delete!("no group", &carol, vec![e(note)]);

    // What was refused left nothing behind that would refuse the event later.
    assert_eq!(common::send_event(&state, &tx, &unseen).await[2], true);
    log
}

#[tokio::test]
async fn deletions_in_groups_match_across_backends() {
    let _serial = SERIAL.lock().await;
    let outside = "restricted: this deletion names a group you are not in";
    let want: Vec<(&str, bool, &str, &str)> = vec![
        ("a stranger, nothing stored", false, outside, "alice1 bob1 bob2 bob3 article note"),
        ("a stranger, their own note", false, outside, "alice1 bob1 bob2 bob3 article note"),
        ("no such group", false, outside, "alice1 bob1 bob2 bob3 article note"),
        ("a member of one of two", false, outside, "alice1 bob1 bob2 bob3 article note"),
        ("the message was in both", true, "", "alice1 bob1 bob2 article note"),
        ("a member", true, "", "alice1 bob2 article note"),
        ("left, a message that is gone", false, outside, "alice1 bob2 article note"),
        ("left, somebody else's message", false, outside, "alice1 bob2 article note"),
        ("left, their message", true, "", "alice1 article note"),
        ("left, their article", true, "", "alice1 note"),
        ("left, an article that is gone", false, outside, "alice1 note"),
        ("no group", true, "", "alice1"),
    ];
    for (on, db) in stores("deletions in groups").await {
        let got = deletions_in_groups(db).await;
        let got: Vec<_> = got.iter().map(|(l, ok, msg, left)| (*l, *ok, msg.as_str(), left.as_str())).collect();
        assert_eq!(got, want, "on {on}");
    }
}

/// What an earlier version left in the stored admin and member lists is put
/// right when the relay starts: a private group's have the `h` tag that keeps
/// them to its members, a group that is gone has none, and a list names the
/// people the group has. Whatever is as it should be stays as it is.
#[tokio::test]
async fn stored_lists_are_put_right_at_start_on_both_backends() {
    let _serial = SERIAL.lock().await;
    let [alice, bob] = [1, 2].map(TestIdentity::from_seed);
    let earlier_key = TestIdentity::from_seed(40);
    for (on, db) in stores("stored lists").await {
        let (state, tx) = common::make_app_state_on(db.clone(), |_| {});
        let relay = &state.relay_identity;
        for (group, private) in
            [("g-private", true), ("g-again", true), ("g-open", false), ("g-behind", false), ("g-failed", false)]
        {
            db.create_group(group, group, &alice.pubkey).await.unwrap();
            db.set_group_flags(group, private, false).await.unwrap();
        }
        for group in ["g-again", "g-failed"] {
            publish_group_metadata(&db, relay, &state.broadcast_tx, group).await;
        }
        // As a relay without the `h` tag stored them, with an earlier key too.
        for group in ["g-private", "g-open", "g-gone", "space"] {
            for kind in [39001, 39002] {
                let tags = || vec![tag(&["d", group]), tag(&["p", &alice.pubkey])];
                assert!(db.store_event(&relay.sign_event(kind, tags(), "")).await.unwrap());
                assert!(db.store_event(&sign_event(&earlier_key, kind, tags(), "", 100)).await.unwrap());
            }
        }
        // The backend keeps the members of this one; the relay has no group row.
        if let Db::Pg(pool) = &db {
            common::insert_platform_space(pool, "space", &alice.pubkey).await.unwrap();
        }
        // Bob is out, and the list stored last still names him.
        let named = [&alice, &bob].map(|who| tag(&["p", &who.pubkey]));
        let behind = relay.sign_event(39002, [vec![tag(&["d", "g-behind"])], named.to_vec()].concat(), "");
        assert!(db.store_event(&behind).await.unwrap());
        // Bob is in, and the new list could not be stored: the one before stays.
        break_writes(&db, "INSERT", "NEW.kind = 39002 AND NEW.d_tag = 'g-failed'").await;
        let join = sign_event(&bob, 9021, vec![tag(&["h", "g-failed"])], "", 200);
        assert_eq!(common::send_event(&state, &tx, &join).await[2], true, "on {on}");
        mend_writes(&db).await;

        // `kind, signed by, h, how many people` of a group's lists; their ids.
        let lists = |group: &'static str| {
            let (db, relay) = (db.clone(), relay.pubkey.clone());
            async move {
                let mut lists = stored_lists(&db, group).await;
                lists.sort_by_key(|list| (list.kind, list.pubkey != relay));
                let signer = |list: &Event| if list.pubkey == relay { "relay" } else { "earlier key" };
                let seen = lists.iter().map(|l| (l.kind, signer(l), l.get_tag_value("h"), l.get_tag_values("p").len()));
                (seen.collect::<Vec<_>>(), lists.iter().map(|list| list.id.clone()).collect::<Vec<_>>())
            }
        };
        let untouched = ["g-again", "g-open", "space"];
        let mut before = Vec::new();
        for group in untouched {
            before.push(lists(group).await);
        }
        let both_keys = [(39001, "relay"), (39001, "earlier key"), (39002, "relay"), (39002, "earlier key")];
        assert_eq!(before[1].0, both_keys.map(|(kind, key)| (kind, key, None, 1)), "on {on}");
        let relay_only = |h: Option<&str>, members: usize| {
            [(39001, "relay", h.map(String::from), 1), (39002, "relay", h.map(String::from), members)]
        };
        assert_eq!(lists("g-failed").await.0, relay_only(None, 1), "on {on}");

        repair_stored_lists(&state).await;
        assert_eq!(lists("g-private").await.0, relay_only(Some("g-private"), 1), "on {on}");
        assert_eq!(lists("g-behind").await.0, relay_only(None, 1), "on {on}");
        assert_eq!(lists("g-failed").await.0, relay_only(None, 2), "on {on}");
        assert!(lists("g-gone").await.0.is_empty(), "on {on}");
        for (group, before) in untouched.iter().zip(before) {
            let kept = if *group == "space" && matches!(db, Db::Sqlite(_)) { Default::default() } else { before };
            assert_eq!(lists(group).await, kept, "{group} on {on}");
        }

        // Done once: there is nothing left to do at the next start.
        let mut after = Vec::new();
        for group in ["g-private", "g-behind", "g-failed"] {
            after.push((group, lists(group).await));
        }
        repair_stored_lists(&state).await;
        for (group, after) in after {
            assert_eq!(lists(group).await, after, "{group} on {on}");
        }
    }
}

/// A group management event or a deletion is carried out and stored, or neither.
/// Its sender is told `error:`, and the same event works when the trouble is
/// over.
#[tokio::test]
async fn an_event_that_failed_can_be_sent_again_on_both_backends() {
    let _serial = SERIAL.lock().await;
    let [alice, bob] = [1, 2].map(TestIdentity::from_seed);
    let at = |t: i64| 1_700_000_000 + t;
    let h = || tag(&["h", "g"]);
    let post = |who: &TestIdentity, text: &str| sign_event(who, 9, vec![h()], text, at(5));
    let (own, other) = (post(&bob, "own"), post(&bob, "other"));
    let article = sign_event(&bob, 30023, vec![tag(&["d", "a"]), h()], "article", at(5));
    let posted = [&own, &article, &other];
    let address = format!("30023:{}:a", bob.pubkey);
    let p_bob = tag(&["p", &bob.pubkey]);

    // Who, the event, the stored event it removes, and what is left after it.
    let steps: Vec<(&TestIdentity, i32, Vec<Vec<String>>, Option<&Event>, &str)> = vec![
        (&alice, 9007, vec![tag(&["private"]), tag(&["closed"])], None, "'' private closed, 1 member, 1 admin: "),
        (&bob, 9021, vec![], None, "'' private closed, 1 member, 1 admin: "),
        (&alice, 9000, vec![p_bob.clone()], None, "'' private closed, 2 members, 1 admin: "),
        (&alice, 9002, vec![tag(&["name", "N"])], None, "'N' private closed, 2 members, 1 admin: own article other"),
        (&bob, 5, vec![tag(&["e", &own.id])], Some(&own), "'N' private closed, 2 members, 1 admin: article other"),
        (&bob, 5, vec![tag(&["a", &address])], Some(&article), "'N' private closed, 2 members, 1 admin: other"),
        (&alice, 9005, vec![tag(&["e", &other.id])], Some(&other), "'N' private closed, 2 members, 1 admin: "),
        (&bob, 9022, vec![], None, "'N' private closed, 1 member, 1 admin: "),
        (&alice, 9000, vec![p_bob.clone()], None, "'N' private closed, 2 members, 1 admin: "),
        (&alice, 9001, vec![p_bob], None, "'N' private closed, 1 member, 1 admin: "),
        (&alice, 9008, vec![], None, "no group: "),
    ];
    for (on, db) in stores("failing writes").await {
        let (state, tx) = common::make_app_state_on(db.clone(), |_| {});
        let left = || async {
            let mut left = Vec::new();
            for event in posted {
                if db.get_event_by_id(&event.id).await.unwrap().is_some() {
                    left.push(event.content.as_str());
                }
            }
            let Some((name, _, _, private, closed)) = db.get_group_metadata("g").await.unwrap() else {
                return format!("no group: {}", left.join(" "));
            };
            let members = db.get_members("g").await.unwrap().len();
            format!(
                "'{name}'{}{}, {members} member{}, {} admin: {}",
                if private { " private" } else { "" },
                if closed { " closed" } else { "" },
                if members == 1 { "" } else { "s" },
                db.get_group_admins("g").await.unwrap().len(),
                left.join(" "),
            )
        };
        for (step, (who, kind, tags, removes, want)) in steps.iter().enumerate() {
            let event = sign_event(who, *kind, [vec![h()], tags.clone()].concat(), "", at(10 + step as i64));
            let label = format!("kind {kind} (step {step}) on {on}");
            if *kind == 9002 {
                for event in posted {
                    assert!(db.store_event(event).await.unwrap());
                }
            }
            let before = left().await;
            let stored = format!("NEW.id = '{}'", event.id);
            let removed = removes.map(|target| ("DELETE", format!("OLD.id = '{}'", target.id)));
            for (write, when) in removed.into_iter().chain([("INSERT", stored)]) {
                break_writes(&db, write, &when).await;
                let answer = common::send_event(&state, &tx, &event).await;
                mend_writes(&db).await;
                assert_eq!(answer[2], false, "{label}, {write} fails");
                assert!(answer[3].as_str().unwrap().starts_with("error:"), "{label}, {write} fails: {answer}");
                assert_eq!(left().await, before, "{label}, {write} fails");
                assert!(db.get_event_by_id(&event.id).await.unwrap().is_none(), "{label}, {write} fails");
            }
            let answers = [common::send_event(&state, &tx, &event).await, common::send_event(&state, &tx, &event).await];
            assert_eq!((&answers[0][2], &answers[1][2]), (&true.into(), &true.into()), "{label}: {answers:?}");
            assert_eq!((answers[0][3] == "duplicate:", &answers[1][3]), (false, &"duplicate:".into()), "{label}");
            assert_eq!(left().await, *want, "{label}");
        }
    }
}

/// Two orders for one group at the same moment are carried out one after the
/// other, so the second sees what the first left: two admins who remove each
/// other do not leave the group without one.
#[tokio::test]
async fn two_orders_at_the_same_moment_on_both_backends() {
    let _serial = SERIAL.lock().await;
    let [alice, bob] = [1, 2].map(TestIdentity::from_seed);
    let file = FileStore::new("two-orders");
    let mut stores = stores("two orders").await;
    stores[0].1 = file.open().await;
    for (on, db) in stores {
        for round in 0..20 {
            let group = format!("g-{round}");
            db.create_group(&group, "", &alice.pubkey).await.unwrap();
            let promoted = [(bob.pubkey.clone(), MemberOp::Put(Some(GroupRole::Admin)))];
            db.change_members(&group, &promoted, 1).await.unwrap();

            let without = |who: &TestIdentity| [(who.pubkey.clone(), MemberOp::Remove)];
            let (no_alice, no_bob) = (without(&alice), without(&bob));
            let (one, other) =
                tokio::join!(db.change_members(&group, &no_alice, 2), db.change_members(&group, &no_bob, 2));
            let (one, other) = (one.unwrap(), other.unwrap());
            let applied = GroupUpdate::Applied { changed: true };
            assert!(
                [(applied, GroupUpdate::LastAdmin), (GroupUpdate::LastAdmin, applied)].contains(&(one, other)),
                "round {round} on {on}: {one:?}, {other:?}"
            );
            assert_eq!(db.get_group_admins(&group).await.unwrap().len(), 1, "round {round} on {on}");
        }
    }
}

/// Events for one group that arrive at the same moment are handled one after
/// the other, up to the lists signed after each. Of two copies one counts, and
/// the member list stored last names everybody.
#[tokio::test]
async fn events_at_the_same_moment_on_both_backends() {
    let _serial = SERIAL.lock().await;
    let alice = TestIdentity::from_seed(1);
    let others: Vec<TestIdentity> = (10..26).map(TestIdentity::from_seed).collect();
    let everybody = sorted(others.iter().chain([&alice]).map(|who| who.pubkey.clone()).collect());
    let file = FileStore::new("same-moment");
    let mut stores = stores("same moment").await;
    stores[0].1 = file.open().await;
    for (on, db) in stores {
        let (state, tx) = common::make_app_state_on(db.clone(), |_| {});
        for round in 0..12 {
            let h = vec![tag(&["h", &format!("g-{round}")])];
            let create = sign_event(&alice, 9007, h.clone(), "", 100);
            let (one, other) =
                tokio::join!(common::send_event(&state, &tx, &create), common::send_event(&state, &tx, &create));
            assert_eq!((&one[2], &other[2]), (&true.into(), &true.into()), "round {round} on {on}: {one}, {other}");
            let messages = [&one[3], &other[3]].map(|message| message.as_str().unwrap().to_string());
            assert_eq!(sorted(messages.to_vec()), ["", "duplicate:"], "round {round} on {on}");

            let joins: Vec<Event> = others.iter().map(|who| sign_event(who, 9021, h.clone(), "", 101)).collect();
            let answers = futures::future::join_all(joins.iter().map(|join| common::send_event(&state, &tx, join))).await;
            assert!(answers.iter().all(|ok| ok[2] == true), "round {round} on {on}: {answers:?}");
            let lists = stored_lists(&db, &format!("g-{round}")).await;
            assert_eq!(lists.len(), 2, "round {round} on {on}");
            assert_eq!(sorted(lists[1].get_tag_values("p")), everybody, "round {round} on {on}");
        }
    }
}

/// A group takes `MAX_GROUP_MEMBERS`. One that has more keeps them and can
/// still be managed.
#[tokio::test]
async fn a_group_takes_a_bounded_number_of_members_on_both_backends() {
    let _serial = SERIAL.lock().await;
    let full = "restricted: this group is full";
    let [alice, bob, carol] = [1, 2, 3].map(TestIdentity::from_seed);
    // Members nobody signs for, as many as it takes for `total`.
    async fn fill(db: &Db, group: &str, total: i64) {
        let others = total - db.get_members(group).await.unwrap().len() as i64;
        match db {
            Db::Pg(pool) => {
                let sql = "INSERT INTO relay.group_members (group_id, pubkey) \
                           SELECT $1, lpad(to_hex(n), 64, '0') FROM generate_series(1, $2) AS n";
                sqlx::query(sql).bind(group).bind(others).execute(pool).await.unwrap();
            }
            Db::Sqlite(pool) => {
                let sql = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2) \
                           INSERT INTO group_members (group_id, pubkey) SELECT ?1, printf('%064x', i) FROM n";
                sqlx::query(sql).bind(group).bind(others).execute(pool).await.unwrap();
            }
        }
        assert_eq!(db.get_members(group).await.unwrap().len() as i64, total);
    }
    for (on, db) in stores("group size").await {
        let (state, tx) = common::make_app_state_on(db.clone(), |_| {});
        let at = |t: i64| 1_700_000_000 + t;
        let answer = |event: Event| {
            let (state, tx) = (state.clone(), tx.clone());
            async move {
                let ok = common::send_event(&state, &tx, &event).await;
                (ok[2].as_bool().unwrap(), ok[3].as_str().unwrap().to_string())
            }
        };
        let accepted = (true, String::new());
        let refused = (false, full.to_string());
        for (group, total) in [("g-room", MAX_GROUP_MEMBERS - 1), ("g-over", MAX_GROUP_MEMBERS + 10)] {
            db.create_group(group, "", &alice.pubkey).await.unwrap();
            fill(&db, group, total).await;
        }
        let h = |group: &str| tag(&["h", group]);
        let p = |who: &TestIdentity, role: &str| tag(&["p", &who.pubkey, role]);

        // Room for one, not for two.
        let two = sign_event(&alice, 9000, vec![h("g-room"), p(&bob, ""), p(&carol, "")], "", at(1));
        assert_eq!(answer(two.clone()).await, refused, "on {on}");
        assert!(!db.group_has_member("g-room", &bob.pubkey).await.unwrap(), "on {on}: all or nothing");
        assert!(db.get_event_by_id(&two.id).await.unwrap().is_none(), "on {on}");
        assert_eq!(answer(sign_event(&bob, 9021, vec![h("g-room")], "", at(2))).await, accepted, "on {on}");
        assert_eq!(answer(sign_event(&carol, 9021, vec![h("g-room")], "", at(3))).await, refused, "on {on}");
        // A repeated join, a new role and a leave add nobody.
        assert_eq!(answer(sign_event(&bob, 9021, vec![h("g-room")], "", at(4))).await, accepted, "on {on}");
        let promote = sign_event(&alice, 9000, vec![h("g-room"), p(&bob, "admin")], "", at(5));
        assert_eq!(answer(promote).await, accepted, "on {on}");
        assert!(db.is_admin("g-room", &bob.pubkey).await.unwrap(), "on {on}");
        assert_eq!(answer(sign_event(&bob, 9022, vec![h("g-room")], "", at(6))).await, accepted, "on {on}");
        assert_eq!(answer(sign_event(&carol, 9021, vec![h("g-room")], "", at(7))).await, accepted, "on {on}");

        // Larger already: nobody is put out, and nobody new comes in.
        let somebody = format!("{:064x}", 1);
        let role = |role| [(somebody.clone(), MemberOp::Put(Some(role)))];
        let change = db.change_members("g-over", &role(GroupRole::Admin), at(1)).await.unwrap();
        assert_eq!(change, GroupUpdate::Applied { changed: true }, "on {on}");
        assert_eq!(answer(sign_event(&bob, 9021, vec![h("g-over")], "", at(2))).await, refused, "on {on}");
        let kick = sign_event(&alice, 9001, vec![h("g-over"), tag(&["p", &somebody])], "", at(3));
        assert_eq!(answer(kick).await, accepted, "on {on}");
        assert_eq!(db.get_members("g-over").await.unwrap().len() as i64, MAX_GROUP_MEMBERS + 9, "on {on}");
    }
}

/// The publish gate for an event that names several groups: its author is a
/// member of each one this relay knows, and of one at least.
#[tokio::test]
async fn publishing_to_several_groups_matches_across_backends() {
    let _serial = SERIAL.lock().await;
    let [alice, bob] = [1, 2].map(TestIdentity::from_seed);
    let elsewhere: Vec<String> = (0..16).map(|i| format!("elsewhere-{i}")).collect();
    let with_elsewhere = |n: usize| [vec!["a"], elsewhere[..n].iter().map(String::as_str).collect()].concat();
    let cases = [
        (vec!["a"], true),
        (vec!["b"], false),
        (vec!["a", "b"], false),
        (vec!["b", "a"], false),
        (vec!["a", "a"], true),
        (with_elsewhere(1), true),
        (with_elsewhere(15), true),
        (with_elsewhere(16), false),
        (vec!["elsewhere-0"], false),
    ];
    for (on, db) in stores("publish gate").await {
        let (state, tx) = common::make_app_state_on(db.clone(), |_| {});
        for group in ["a", "b"] {
            db.create_group(group, "", &alice.pubkey).await.unwrap();
        }
        db.change_members("a", &[(bob.pubkey.clone(), MemberOp::Put(None))], 0).await.unwrap();
        for (i, (groups, accepted)) in cases.iter().enumerate() {
            for (who, accepted) in [(&bob, *accepted), (&alice, groups.contains(&"a") && groups.len() <= 16 || groups[0] == "b")] {
                let track = common::sign_music_track(who, groups, &format!("track-{i}"));
                let ok = common::send_event(&state, &tx, &track).await;
                assert_eq!(ok[2], accepted, "{groups:?} on {on}: {ok}");
                assert_eq!(db.get_event_by_id(&track.id).await.unwrap().is_some(), accepted, "{groups:?} on {on}");
            }
        }
    }
}

/// Who gets what from a REQ, a search and a NEG listing (docs/MUSIC_VISIBILITY.md,
/// "Who may view"), against the rule live events go through (`is_visible_to`).
#[tokio::test]
async fn the_read_policy_is_the_same_live_and_on_both_backends() {
    let _serial = SERIAL.lock().await;
    let [alice, bob, carol, dave, erin] = [1, 2, 3, 4, 5].map(TestIdentity::from_seed);
    let h = |group: &str| tag(&["h", group]);
    let p = |who: &TestIdentity, role: &str| tag(&["p", &who.pubkey, "", role]);
    let private = || tag(&["visibility", "private"]);
    // Alice's releases. She is in both groups, bob in `a`, carol in `b`.
    let releases: [(&str, Vec<Vec<String>>); 12] = [
        ("open", vec![]),
        ("in-a", vec![h("a")]),
        ("in-b", vec![h("b")]),
        ("in-a-and-b", vec![h("a"), h("b")]),
        ("in-b-and-elsewhere", vec![h("elsewhere"), h("b")]),
        ("elsewhere", vec![h("elsewhere")]),
        ("empty-tags-first", vec![tag(&["h"]), h("b"), tag(&["visibility"])]),
        ("private", vec![private()]),
        ("private-in-a", vec![h("a"), private()]),
        ("private-with-dave", vec![private(), p(&dave, "collaborator"), p(&erin, "featured")]),
        ("in-a-with-dave", vec![h("a"), p(&dave, "editor"), p(&erin, "producer")]),
        ("unlisted-dave-no-role", vec![tag(&["visibility", "unlisted"]), tag(&["p", &dave.pubkey])]),
    ];
    let all: Vec<&str> = releases.iter().map(|(name, _)| *name).collect();
    let readers: [(&str, Option<&TestIdentity>, bool, Vec<&str>); 7] = [
        ("the author", Some(&alice), false, all.clone()),
        ("a member of a", Some(&bob), false, vec!["open", "in-a", "in-a-and-b", "in-a-with-dave"]),
        (
            "a member of b",
            Some(&carol),
            false,
            vec!["open", "in-b", "in-a-and-b", "in-b-and-elsewhere", "empty-tags-first"],
        ),
        (
            "named with a role that opens it, or none",
            Some(&dave),
            false,
            vec!["open", "private-with-dave", "in-a-with-dave", "unlisted-dave-no-role"],
        ),
        ("credited", Some(&erin), false, vec!["open"]),
        ("signed out", None, false, vec!["open"]),
        (
            "the backend",
            Some(&erin),
            true,
            all.iter().filter(|name| !name.starts_with("private") && !name.starts_with("unlisted")).copied().collect(),
        ),
    ];
    for (on, db) in stores("read policy").await {
        for group in ["a", "b"] {
            db.create_group(group, "", &alice.pubkey).await.unwrap();
        }
        for (group, who) in [("a", &bob), ("b", &carol)] {
            db.change_members(group, &[(who.pubkey.clone(), MemberOp::Put(None))], 0).await.unwrap();
        }
        let events: Vec<Event> = releases
            .iter()
            .enumerate()
            .map(|(i, (name, tags))| {
                let tags = [vec![tag(&["d", name]), tag(&["title", name])], tags.clone()].concat();
                sign_event(&alice, 31683, tags, "melody", 1_000 + i as i64)
            })
            .collect();
        for event in &events {
            assert!(db.store_event(event).await.unwrap());
        }
        for (reader, who, backend, want) in &readers {
            let authed = who.map(|who| who.pubkey.as_str());
            let ctx = ReadCtx { serve_all_spaces: *backend, ..ReadCtx::plain(authed) };
            let member_of = match authed {
                Some(pubkey) => db.members_of(pubkey).await.unwrap(),
                None => Default::default(),
            };
            let name_of = |id: &str| events.iter().find(|e| e.id == id).unwrap().get_tag_value("d").unwrap();
            let in_order = |ids: Vec<String>| {
                let mut names: Vec<String> = ids.iter().map(|id| name_of(id)).collect();
                names.sort_by_key(|name| all.iter().position(|n| n == name));
                names
            };

            let live = events
                .iter()
                .filter(|e| is_visible_to(e, authed, |hs| *backend || hs.iter().any(|h| member_of.contains(h))))
                .map(|e| e.id.clone())
                .collect();
            assert_eq!(in_order(live), *want, "{reader}, live");
            let kinds = filt(serde_json::json!({ "kinds": [31683] }));
            let search = filt(serde_json::json!({ "kinds": [31683], "search": "melody" }));
            for (path, filter) in [("REQ", &kinds), ("search", &search)] {
                let got = db.query_events_ctx(filter, &ctx).await.unwrap();
                assert_eq!(in_order(got.into_iter().map(|e| e.id).collect()), *want, "{reader}, {path} on {on}");
            }
            let got = db.query_event_ids(&kinds, &ctx, 100).await.unwrap();
            assert_eq!(in_order(got.into_iter().map(|(_, id)| id).collect()), *want, "{reader}, NEG on {on}");
        }
    }
}

/// What the deletion ledger recorded (see `deletion_ledger`).
#[derive(Debug, PartialEq)]
struct LedgerObs {
    /// The author's note is accepted after a stranger's kind 5 named its id.
    stored_after_strangers_kind5: bool,
    /// The author's own kind 5 then sticks: recorded, the row gone, a
    /// re-publish refused.
    authors_deletion_recorded: bool,
    authors_copy_gone: bool,
    republish_inserted: bool,
    /// A kind 5 for someone else's stored event leaves a ledger row keyed to
    /// its sender, or removes the event.
    foreign_target_recorded: bool,
    foreign_target_still_stored: bool,
    /// A moderator's 9005 records (target, author of the target).
    mod_deleted_recorded_for_author: bool,
    mod_deleted_recorded_for_moderator: bool,
}

/// NIP-09 ledger keyed by (event id, author) on both backends.
async fn deletion_ledger(db: &Db, alice: &TestIdentity, bob: &TestIdentity) -> LedgerObs {
    use thewired_relay::nostr::event::Event;
    use thewired_relay::nostr::nip29::moderation::{handle_delete_event, handle_deletion};

    let mallory = TestIdentity::from_seed(5);
    let kind5 = |who: &TestIdentity, target: &str, ts: i64| {
        sign_event(
            who,
            5,
            vec![vec!["e".to_string(), target.to_string()]],
            "",
            ts,
        )
    };
    let keyed_to = |e: &Event, pubkey: &str| Event {
        pubkey: pubkey.to_string(),
        ..e.clone()
    };

    // A stranger names an id the relay has not seen yet; the author then
    // publishes it and deletes it.
    let note = sign_event(alice, 1, vec![], "ledger note", 700);
    handle_deletion(db, &kind5(&mallory, &note.id, 701))
        .await
        .unwrap();
    let stored_after_strangers_kind5 = db.store_event(&note).await.unwrap();
    handle_deletion(db, &kind5(alice, &note.id, 702))
        .await
        .unwrap();
    let authors_deletion_recorded = db.is_deleted(&note).await.unwrap();
    let authors_copy_gone = db.get_event_by_id(&note.id).await.unwrap().is_none();
    let republish_inserted = db.store_event(&note).await.unwrap();

    // A stranger's kind 5 for an event the relay holds and bob authored.
    let foreign = sign_event(bob, 1, vec![], "bob keeps this", 703);
    db.store_event(&foreign).await.unwrap();
    handle_deletion(db, &kind5(&mallory, &foreign.id, 704))
        .await
        .unwrap();
    let foreign_target_recorded = db
        .is_deleted(&keyed_to(&foreign, &mallory.pubkey))
        .await
        .unwrap();
    let foreign_target_still_stored = db.get_event_by_id(&foreign.id).await.unwrap().is_some();

    // 9005 by a group admin over a member's message.
    db.create_group("g-ledger", "Ledger", &alice.pubkey)
        .await
        .unwrap();
    db.change_members("g-ledger", &[(bob.pubkey.clone(), MemberOp::Put(None))], 0).await.unwrap();
    let chat = sign_event(
        bob,
        9,
        vec![vec!["h".to_string(), "g-ledger".to_string()]],
        "spam",
        705,
    );
    db.store_event(&chat).await.unwrap();
    let mod_del = sign_event(
        alice,
        9005,
        vec![
            vec!["h".to_string(), "g-ledger".to_string()],
            vec!["e".to_string(), chat.id.clone()],
        ],
        "",
        706,
    );
    handle_delete_event(db, &mod_del).await.unwrap();
    let mod_deleted_recorded_for_author = db.is_deleted(&chat).await.unwrap();
    let mod_deleted_recorded_for_moderator = db
        .is_deleted(&keyed_to(&chat, &alice.pubkey))
        .await
        .unwrap();

    LedgerObs {
        stored_after_strangers_kind5,
        authors_deletion_recorded,
        authors_copy_gone,
        republish_inserted,
        foreign_target_recorded,
        foreign_target_still_stored,
        mod_deleted_recorded_for_author,
        mod_deleted_recorded_for_moderator,
    }
}

#[tokio::test]
async fn deletion_ledger_matches_across_backends() {
    let _serial = SERIAL.lock().await;
    let alice = TestIdentity::from_seed(1);
    let bob = TestIdentity::from_seed(2);
    let want = LedgerObs {
        stored_after_strangers_kind5: true,
        authors_deletion_recorded: true,
        authors_copy_gone: true,
        republish_inserted: false,
        foreign_target_recorded: false,
        foreign_target_still_stored: true,
        mod_deleted_recorded_for_author: true,
        mod_deleted_recorded_for_moderator: false,
    };

    let sqlite_db = Db::Sqlite(sqlite::connect_memory().await.unwrap());
    let sqlite_obs = deletion_ledger(&sqlite_db, &alice, &bob).await;
    assert_eq!(
        sqlite_obs, want,
        "SQLite: deletion ledger diverged from expected"
    );

    match common::setup_test_pool().await {
        Ok(pool) => {
            let pg_obs = deletion_ledger(&Db::Pg(pool), &alice, &bob).await;
            assert_eq!(
                pg_obs, sqlite_obs,
                "Postgres and SQLite disagree on the deletion ledger"
            );
        }
        Err(e) => eprintln!("⚠ skipping Postgres arm of the deletion ledger parity test: {e}"),
    }
}

/// What a NIP-62 request to vanish did (see `vanish_sequence`).
#[derive(Debug, PartialEq)]
struct VanishObs {
    first: Option<(u64, u64)>,
    replay: Option<(u64, u64)>,
    earlier_request: Option<(u64, u64)>,
    /// Labels of what is still stored afterwards.
    left: Vec<&'static str>,
    /// Labels `is_deleted` covers, and the ones a re-publish brings back.
    covered: Vec<&'static str>,
    came_back: Vec<&'static str>,
    request_survives_delete: bool,
    /// The next request removes what was published since.
    second: Option<(u64, u64)>,
    swept: Vec<&'static str>,
}

async fn vanish_sequence(db: &Db, alice: &TestIdentity, bob: &TestIdentity) -> VanishObs {
    use thewired_relay::nostr::event::Event;
    let p = |who: &TestIdentity| vec!["p".to_string(), who.pubkey.clone()];
    let one_time = TestIdentity::from_seed(40);
    let request = |ts: i64| sign_event(alice, 62, vec![vec!["relay".into(), "ALL_RELAYS".into()]], "", ts);
    let events: Vec<(&'static str, Event)> = vec![
        ("note", sign_event(alice, 1, vec![], "old", 100)),
        ("list", sign_event(alice, 10002, vec![], "", 101)),
        ("article", sign_event(alice, 30023, vec![vec!["d".into(), "x".into()]], "", 102)),
        ("kind5", sign_event(alice, 5, vec![vec!["e".into(), "f".repeat(64)]], "", 103)),
        ("self-wrap", sign_event(alice, 1059, vec![p(alice)], "", 104)),
        ("at-the-bound", sign_event(alice, 1, vec![], "same second", 200)),
        ("newer", sign_event(alice, 1, vec![], "new", 201)),
        ("wrap-in", sign_event(&one_time, 1059, vec![p(alice)], "a", 105)),
        ("wrap-later", sign_event(&one_time, 1059, vec![p(alice)], "b", 202)),
        ("wrap-other", sign_event(&one_time, 1059, vec![p(bob)], "c", 106)),
        ("wrap-out", sign_event(alice, 1059, vec![p(bob)], "d", 107)),
        ("mention", sign_event(bob, 1, vec![p(alice)], "hi", 108)),
    ];
    for (label, e) in &events {
        assert!(db.store_event(e).await.unwrap(), "{label}");
    }
    // Without effect on the request, though dated after it.
    db.record_deleted_address(62, &alice.pubkey, "", 900, &alice.pubkey).await.unwrap();
    let count = |o: Option<thewired_relay::nostr::vanish::VanishOutcome>| o.map(|o| (o.authored, o.wraps));
    let bound = request(200);
    assert!(db.pending_vanish_requests().await.unwrap().is_empty());
    let first = count(db.vanish(&bound).await.unwrap());
    assert!(db.pending_vanish_requests().await.unwrap().is_empty(), "the kept request is honoured");
    let replay = count(db.vanish(&bound).await.unwrap());
    let earlier_request = count(db.vanish(&request(150)).await.unwrap());

    let (mut left, mut covered, mut came_back) = (vec![], vec![], vec![]);
    for (label, e) in &events {
        let stored = db.get_event_by_id(&e.id).await.unwrap().is_some();
        if stored {
            left.push(*label);
        }
        if db.is_deleted(e).await.unwrap() {
            covered.push(*label);
        }
        if db.store_event(e).await.unwrap() {
            came_back.push(*label);
        }
    }
    let deleted = db.delete_event(&bound.id).await.unwrap();
    let request_survives_delete = !deleted
        && !db.is_deleted(&bound).await.unwrap()
        && db.get_event_by_id(&bound.id).await.unwrap().is_some();
    let second = count(db.vanish(&request(300)).await.unwrap());

    // An insert that was in flight while the request ran: put the row in
    // under another author, then hand it to the vanished one.
    let late = sign_event(bob, 1, vec![], "in flight", 110);
    db.store_event(&late).await.unwrap();
    match db {
        Db::Pg(pool) => {
            sqlx::query("UPDATE relay.events SET pubkey = $1 WHERE id = $2").bind(&alice.pubkey).bind(&late.id).execute(pool).await.unwrap();
        }
        Db::Sqlite(pool) => {
            sqlx::query("UPDATE events SET pubkey = ? WHERE id = ?").bind(&alice.pubkey).bind(&late.id).execute(pool).await.unwrap();
        }
    }
    assert_eq!(db.delete_expired(0).await.unwrap(), 0, "the count is of expired events only");
    let mut swept = vec![];
    for (label, id) in [("late", &late.id), ("request", &request(300).id), ("mention", &events[11].1.id)] {
        if db.get_event_by_id(id).await.unwrap().is_none() {
            swept.push(label);
        }
    }
    VanishObs { first, replay, earlier_request, left, covered, came_back, request_survives_delete, second, swept }
}

#[tokio::test]
async fn request_to_vanish_matches_across_backends() {
    let _serial = SERIAL.lock().await;
    let alice = TestIdentity::from_seed(1);
    let bob = TestIdentity::from_seed(2);
    let want = VanishObs {
        // The self-wrap is counted as a wrap, which are deleted first.
        first: Some((6, 2)),
        replay: None,
        earlier_request: None,
        left: vec!["newer", "wrap-later", "wrap-other", "mention"],
        covered: vec!["note", "list", "article", "kind5", "self-wrap", "at-the-bound", "wrap-in", "wrap-out"],
        came_back: vec![],
        request_survives_delete: true,
        // `newer`, the first request, and the wrap that came later.
        second: Some((2, 1)),
        swept: vec!["late"],
    };
    let sqlite_db = Db::Sqlite(sqlite::connect_memory().await.unwrap());
    let sqlite_obs = vanish_sequence(&sqlite_db, &alice, &bob).await;
    assert_eq!(sqlite_obs, want, "SQLite: request to vanish diverged from expected");
    match common::setup_test_pool().await {
        Ok(pool) => {
            let pg_obs = vanish_sequence(&Db::Pg(pool), &alice, &bob).await;
            assert_eq!(pg_obs, sqlite_obs, "Postgres and SQLite disagree on a request to vanish");
        }
        Err(e) => eprintln!("⚠ skipping Postgres arm of the vanish parity test: {e}"),
    }
}

/// Single-letter tag filters: both stores return exactly what the live matcher
/// (`Filter::matches`) lets through.
#[tokio::test]
async fn tag_filters_match_the_live_matcher_on_both_backends() {
    let _serial = SERIAL.lock().await;
    let alice = TestIdentity::from_seed(1);
    let long = "l".repeat(256);
    let wide = |others: usize| (0..others).map(|i| format!("other{i}")).chain(["nostr".to_string()]).collect::<Vec<_>>();
    let tag = |parts: &[&str]| parts.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let events: Vec<_> = [
        vec![tag(&["t", "nostr"])],
        vec![tag(&["t", "Nostr"])],
        vec![tag(&["t", "music", "nostr"])],
        vec![tag(&["t", "a"]), tag(&["t", "nostr"]), tag(&["r", "https://example.com/a:b"])],
        vec![tag(&["T", "nostr"])],
        vec![tag(&["a", "30023:pk:nostr"])],
        vec![tag(&["t"])],
        vec![tag(&["t", ""])],
        vec![tag(&["topic", "nostr"])],
        vec![tag(&["r", &format!("{long}one")])],
        vec![tag(&["r", &format!("{long}two")])],
        vec![tag(&["r", &long])],
        vec![tag(&["r", "é\"quoted\\ {brace},"])],
        vec![tag(&["r", "\" || true) || (@[1] == \""])],
        vec![tag(&["r", "tab\tnewline\n\u{1}\u{7f}\u{1F3B5}"])],
        vec![tag(&["nostr", "t"])],
        vec![],
    ]
    .into_iter()
    .enumerate()
    .map(|(i, tags)| sign_event(&alice, 1, tags, &format!("n{i}"), 1_000 + i as i64))
    .collect();
    let filters = [
        serde_json::json!({ "#t": ["nostr"] }),
        serde_json::json!({ "#t": ["nostr", "Nostr", "none"] }),
        serde_json::json!({ "#T": ["nostr"] }),
        serde_json::json!({ "#t": ["none"] }),
        serde_json::json!({ "#t": [""] }),
        serde_json::json!({ "#a": ["30023:pk:nostr"] }),
        serde_json::json!({ "#t": ["nostr"], "#r": ["https://example.com/a:b"] }),
        serde_json::json!({ "#t": ["nostr"], "#r": ["other"] }),
        serde_json::json!({ "#r": [long] }),
        serde_json::json!({ "#r": [format!("{long}one")] }),
        serde_json::json!({ "#r": [format!("{long}three")] }),
        serde_json::json!({ "#r": [format!("{long}two"), long] }),
        serde_json::json!({ "#r": ["é\"quoted\\ {brace},"] }),
        serde_json::json!({ "#r": ["\" || true) || (@[1] == \""] }),
        serde_json::json!({ "#r": ["tab\tnewline\n\u{1}\u{7f}\u{1F3B5}"] }),
        // The widest filter that uses the index, and one past it.
        serde_json::json!({ "#t": wide(24) }),
        serde_json::json!({ "#t": wide(25), "kinds": [1] }),
        serde_json::json!({ "#t": ["nostr"], "authors": [alice.pubkey], "since": 1_002 }),
    ];
    let mut stores = vec![Db::Sqlite(sqlite::connect_memory().await.unwrap())];
    match common::setup_test_pool().await {
        Ok(pool) => stores.push(Db::Pg(pool)),
        Err(e) => eprintln!("⚠ skipping Postgres arm of the tag filter parity test: {e}"),
    }
    for db in &stores {
        for e in &events {
            assert!(db.store_event(e).await.unwrap());
        }
        for f in &filters {
            let filter = filt(f.clone());
            let want: Vec<&str> = events.iter().rev().filter(|e| filter.matches(e)).map(|e| e.content.as_str()).collect();
            let got = db.query_events(&filter, None).await.unwrap();
            let got: Vec<&str> = got.iter().map(|e| e.content.as_str()).collect();
            assert_eq!(got, want, "{f} on {}", if matches!(db, Db::Pg(_)) { "Postgres" } else { "SQLite" });
        }
    }
}

/// Who a `p` tag lets into a protected event: the live rule in memory
/// (`nostr::access`) and the stored-query predicate of each backend have to
/// give one answer. Bob is named by every event and is in none of the groups.
#[tokio::test]
async fn a_p_tag_lets_the_same_people_in_live_and_on_both_backends() {
    use thewired_relay::nostr::access::is_visible_to;
    let _serial = SERIAL.lock().await;
    let alice = TestIdentity::from_seed(1);
    let bob = TestIdentity::from_seed(2);

    // Shared with people by name, so naming someone lets them in. Everything
    // else in a space is for its members, whoever it names.
    let shared = [4291, 9001, 30119, 31683, 33123];
    let named_only = [
        1, 6, 7, 9, 16, 20, 21, 22, 1018, 1063, 1068, 1111, 1222, 1244, 1311, 4290, 9000, 9021, 9022, 9735, 30023,
        30311, 30312, 31685, 31686, 31922, 31923, 34235, 34236, 39001, 39002, 39999,
    ];
    let t = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let mut events = Vec::new();
    let mut want = Vec::new();
    for kind in shared.into_iter().chain(named_only) {
        let by_name = shared.contains(&kind);
        for (shape, scope, role, opens) in [
            ("space", vec![t(&["h", "g-p"])], "", by_name),
            ("space, with a role", vec![t(&["h", "g-p"])], "collaborator", by_name),
            ("space, as a credit", vec![t(&["h", "g-p"])], "featured", false),
            // Private means private to the people it names, whatever it is.
            ("private", vec![t(&["visibility", "private"])], "", true),
            ("private, in a space", vec![t(&["h", "g-p"]), t(&["visibility", "private"])], "", true),
            ("private, as a credit", vec![t(&["visibility", "private"])], "featured", false),
        ] {
            let mut tags = scope;
            tags.push(t(&["d", &format!("{kind} {shape}")]));
            tags.push(t(&["p", &bob.pubkey, "", role]));
            let event = sign_event(&alice, kind, tags, shape, 700);
            want.push((kind, shape, opens));
            assert_eq!(is_visible_to(&event, Some(&bob.pubkey), |_| false), opens, "live: kind {kind}, {shape}");
            events.push(event);
        }
    }

    let mut backends = vec![("SQLite", Db::Sqlite(sqlite::connect_memory().await.unwrap()))];
    match common::setup_test_pool().await {
        Ok(pool) => backends.push(("Postgres", Db::Pg(pool))),
        Err(e) => eprintln!("⚠ skipping the Postgres arm of the p-tag test: {e}"),
    }
    for (name, db) in backends {
        for (event, (kind, shape, opens)) in events.iter().zip(&want) {
            assert!(db.store_event(event).await.unwrap(), "{name}: kind {kind}, {shape} not stored");
            let by_id = filt(serde_json::json!({ "ids": [event.id] }));
            let served = !db.query_events(&by_id, Some(&bob.pubkey)).await.unwrap().is_empty();
            assert_eq!(served, *opens, "{name}: kind {kind}, {shape}");
        }
    }
}
