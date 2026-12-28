//! The migration ledger (`db/migrations.rs`): each file runs once, a database
//! from before the ledger is adopted without re-running its files, and both
//! end up with the same schema. Every test here rebuilds the `relay` schema.
//! Needs the relay test DB; skips otherwise.
mod common;

use common::{sign_event, try_connect_pool, TestIdentity};
use serde_json::json;
use sqlx::PgPool;
use thewired_relay::db::migrations::{apply_schema, build_indexes, run_migrations};
use thewired_relay::db::Db;

/// 001-010 the way every relay before the ledger applied them, at each start.
const BEFORE_THE_LEDGER: [&str; 10] = [
    include_str!("../migrations/001_initial.sql"),
    include_str!("../migrations/002_visibility_column.sql"),
    include_str!("../migrations/003_tag_columns.sql"),
    include_str!("../migrations/004_h_tags_column.sql"),
    include_str!("../migrations/005_expiration_selfwrap.sql"),
    include_str!("../migrations/006_moderation.sql"),
    include_str!("../migrations/007_deletions.sql"),
    include_str!("../migrations/008_shadow_mode.sql"),
    include_str!("../migrations/009_community_authors.sql"),
    include_str!("../migrations/010_deleted_events_author_key.sql"),
];

macro_rules! empty_db_or_skip {
    () => {
        match try_connect_pool().await {
            Ok(pool) => {
                sqlx::raw_sql("DROP SCHEMA IF EXISTS relay CASCADE").execute(&pool).await.unwrap();
                pool
            }
            Err(e) => {
                eprintln!("SKIP: migration test — DB unreachable ({e}).");
                return;
            }
        }
    };
}

async fn start_an_old_relay(pool: &PgPool, files: usize) {
    for sql in &BEFORE_THE_LEDGER[..files] {
        sqlx::raw_sql(sql).execute(pool).await.unwrap();
    }
}

/// Every migration there is.
const VERSIONS: [i32; 15] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 17];

/// (version, adopted), in order.
async fn ledger(pool: &PgPool) -> Vec<(i32, bool)> {
    sqlx::query_as("SELECT version, adopted FROM relay.schema_migrations ORDER BY version").fetch_all(pool).await.unwrap()
}

/// Everything the `relay` schema consists of, as text.
async fn schema(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT 'column ' || table_name || ' ' || ordinal_position || ' ' || column_name || ' ' || udt_name || ' ' \
                || is_nullable || ' ' || COALESCE(column_default, '-') \
         FROM information_schema.columns WHERE table_schema = 'relay' \
         UNION ALL SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = 'relay' \
         UNION ALL SELECT 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) \
         FROM pg_constraint WHERE connamespace = 'relay'::regnamespace \
         UNION ALL SELECT 'function ' || pg_get_functiondef(oid) FROM pg_proc WHERE pronamespace = 'relay'::regnamespace \
         UNION ALL SELECT 'invalid ' || indexrelid::regclass FROM pg_index WHERE NOT indisvalid \
         ORDER BY 1",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn index_exists(pool: &PgPool, name: &str) -> bool {
    sqlx::query_scalar("SELECT to_regclass('relay.' || $1) IS NOT NULL").bind(name).fetch_one(pool).await.unwrap()
}

#[tokio::test]
async fn a_fresh_and_an_adopted_database_end_up_identical() {
    let pool = empty_db_or_skip!();
    run_migrations(&pool).await.unwrap();
    let fresh = schema(&pool).await;
    let fresh_ledger = ledger(&pool).await;
    assert_eq!(fresh_ledger, VERSIONS.into_iter().map(|v| (v, false)).collect::<Vec<_>>());
    assert!(fresh.iter().any(|l| l.contains("idx_events_pubkey_created")), "{fresh:#?}");
    assert!(!fresh.iter().any(|l| l.starts_with("invalid") || l.contains("idx_events_visibility")), "{fresh:#?}");

    sqlx::raw_sql("DROP SCHEMA relay CASCADE").execute(&pool).await.unwrap();
    start_an_old_relay(&pool, 10).await;
    start_an_old_relay(&pool, 10).await; // it did so at every start
    run_migrations(&pool).await.unwrap();
    assert_eq!(schema(&pool).await, fresh);
    assert_eq!(ledger(&pool).await, VERSIONS.into_iter().map(|v| (v, v <= 10)).collect::<Vec<_>>());

    // Later starts change nothing.
    let recorded: Vec<String> = sqlx::query_scalar("SELECT applied_at::text FROM relay.schema_migrations ORDER BY version").fetch_all(&pool).await.unwrap();
    run_migrations(&pool).await.unwrap();
    let after: Vec<String> = sqlx::query_scalar("SELECT applied_at::text FROM relay.schema_migrations ORDER BY version").fetch_all(&pool).await.unwrap();
    assert_eq!(recorded, after);
    assert_eq!(schema(&pool).await, fresh);
}

/// Adopting runs none of 001-010's statements: an index one of them would
/// create stays dropped, and rows its backfills and deletes would touch stay.
#[tokio::test]
async fn adoption_does_not_run_the_old_files_again() {
    let pool = empty_db_or_skip!();
    start_an_old_relay(&pool, 10).await;
    let alice = TestIdentity::from_seed(1);
    let note = sign_event(&alice, 1, vec![], "stored although a deletion is on record", 100);
    sqlx::raw_sql("DROP INDEX relay.idx_events_htag_kind").execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO relay.events (id, pubkey, created_at, kind, tags, content, sig) VALUES ($1, $2, 100, 1, '[]', '', '')")
        .bind(&note.id)
        .bind(&note.pubkey)
        .execute(&pool)
        .await
        .unwrap();
    let deletion = sign_event(&alice, 5, vec![vec!["e".into(), note.id.clone()]], "", 101);
    sqlx::query("INSERT INTO relay.events (id, pubkey, created_at, kind, tags, content, sig, e_tags) VALUES ($1, $2, 101, 5, $3, '', '', ARRAY[$4])")
        .bind(&deletion.id)
        .bind(&deletion.pubkey)
        .bind(sqlx::types::Json(&deletion.tags))
        .bind(&note.id)
        .execute(&pool)
        .await
        .unwrap();

    run_migrations(&pool).await.unwrap();

    assert!(!index_exists(&pool, "idx_events_htag_kind").await, "a file from before the ledger ran again");
    let (events,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM relay.events").fetch_one(&pool).await.unwrap();
    let (deletions,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM relay.deleted_events").fetch_one(&pool).await.unwrap();
    assert_eq!((events, deletions), (2, 0), "010's repair ran again");
}

/// A database that stopped at an older release gets the files it is missing.
#[tokio::test]
async fn a_database_from_an_older_release_runs_only_what_it_lacks() {
    let pool = empty_db_or_skip!();
    run_migrations(&pool).await.unwrap();
    let fresh = schema(&pool).await;
    for files in [1, 6, 9] {
        sqlx::raw_sql("DROP SCHEMA relay CASCADE").execute(&pool).await.unwrap();
        start_an_old_relay(&pool, files).await;
        run_migrations(&pool).await.unwrap();
        assert_eq!(ledger(&pool).await, VERSIONS.into_iter().map(|v| (v, v <= files as i32)).collect::<Vec<_>>());
        assert_eq!(schema(&pool).await, fresh, "from {files} files");
    }
}

/// Going back to a relay without the ledger re-runs 001-010 on the new schema.
#[tokio::test]
async fn an_older_relay_still_starts_on_the_new_schema() {
    let pool = empty_db_or_skip!();
    run_migrations(&pool).await.unwrap();
    start_an_old_relay(&pool, 10).await;
    run_migrations(&pool).await.unwrap();
}

#[tokio::test]
async fn relays_starting_together_apply_each_file_once() {
    let pool = empty_db_or_skip!();
    let (a, b, c) = tokio::join!(run_migrations(&pool), run_migrations(&pool), run_migrations(&pool));
    a.unwrap();
    b.unwrap();
    c.unwrap();
    assert_eq!(ledger(&pool).await.len(), VERSIONS.len());
}

/// A file that fails leaves neither its changes nor a ledger row.
#[tokio::test]
async fn a_failed_file_is_rolled_back_and_tried_again() {
    let pool = empty_db_or_skip!();
    start_an_old_relay(&pool, 10).await;
    // 011's last statement adds a constraint of this name.
    sqlx::raw_sql(
        "INSERT INTO relay.events (id, pubkey, created_at, kind, tags, content, sig) VALUES ('x', 'pk', 1, 1, '[]', '', ''); \
         ALTER TABLE relay.events ADD CONSTRAINT events_h_tag_mirror CHECK (true);",
    )
    .execute(&pool)
    .await
    .unwrap();
    let err = apply_schema(&pool).await.unwrap_err();
    assert!(err.to_string().contains("011_h_tags_not_null"), "{err}");
    assert_eq!(ledger(&pool).await.last(), Some(&(10, true)), "the files before it stay recorded");
    let (untouched,): (bool,) = sqlx::query_as("SELECT h_tags IS NULL FROM relay.events").fetch_one(&pool).await.unwrap();
    assert!(untouched, "011's backfill was not rolled back");

    sqlx::raw_sql("ALTER TABLE relay.events DROP CONSTRAINT events_h_tag_mirror").execute(&pool).await.unwrap();
    run_migrations(&pool).await.unwrap();
    assert_eq!(ledger(&pool).await.len(), VERSIONS.len());
}

/// A reader that holds the table only delays the start, and others get through
/// while it does.
#[tokio::test]
async fn a_table_in_use_delays_a_file_without_failing_it() {
    let pool = empty_db_or_skip!();
    start_an_old_relay(&pool, 10).await;
    let mut reader = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM relay.events").fetch_all(&mut *reader).await.unwrap();
    let release = async {
        tokio::time::sleep(std::time::Duration::from_secs(4)).await;
        reader.rollback().await.unwrap();
    };
    let (applied, ()) = tokio::join!(run_migrations(&pool), release);
    applied.unwrap();
    assert_eq!(ledger(&pool).await.len(), VERSIONS.len());
}

/// The relay serves between the two phases: every query works, unindexed.
/// An interrupted build leaves an invalid index that is dropped and rebuilt.
#[tokio::test]
async fn queries_work_before_the_indexes_and_an_invalid_one_is_rebuilt() {
    let pool = empty_db_or_skip!();
    apply_schema(&pool).await.unwrap();
    assert!(!index_exists(&pool, "idx_events_pubkey_created").await);
    let db = Db::Pg(pool.clone());
    for (seed, ts) in [(1, 100), (2, 101)] {
        let tags = vec![vec!["d".into(), "same".into()]];
        assert!(db.store_event(&sign_event(&TestIdentity::from_seed(seed), 30023, tags, "", ts)).await.unwrap());
    }
    let by_d_tag = serde_json::from_value(serde_json::json!({ "#d": ["same"] })).unwrap();
    assert_eq!(db.query_events(&by_d_tag, None).await.unwrap().len(), 2);

    // Two rows share the value, so this build fails and leaves its index.
    sqlx::query("CREATE UNIQUE INDEX CONCURRENTLY idx_events_d_tag ON relay.events (d_tag)").execute(&pool).await.unwrap_err();
    assert!(index_exists(&pool, "idx_events_d_tag").await);

    build_indexes(&pool).await.unwrap();
    let (valid, unique): (bool, bool) =
        sqlx::query_as("SELECT indisvalid, indisunique FROM pg_index WHERE indexrelid = 'relay.idx_events_d_tag'::regclass")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(valid && !unique);
    assert_eq!(db.query_events(&by_d_tag, None).await.unwrap().len(), 2);
}

/// 011 on rows written before the store filled both columns, or by hand.
#[tokio::test]
async fn h_tags_are_filled_and_the_public_marker_is_enforced() {
    let pool = empty_db_or_skip!();
    start_an_old_relay(&pool, 10).await;
    let row = |id: &str, tags: &str, h_tag: &str, h_tags: &str| {
        format!(
            "INSERT INTO relay.events (id, pubkey, created_at, kind, tags, content, sig, h_tag, h_tags, p_tags) \
             VALUES ('{id}', 'pk', 1, 1, '{tags}', '', '', {h_tag}, {h_tags}, NULL);"
        )
    };
    let rows = [
        row("public", r#"[["t","x"]]"#, "NULL", "NULL"),
        row("one", r#"[["h","s1"],["p","bob"]]"#, "'s1'", "NULL"),
        row("two", r#"[["h","s1"],["h","s2"]]"#, "'s1'", "NULL"),
        // The first h has no value: the scalar said "public".
        row("valueless-first", r#"[["h"],["h","s2"]]"#, "NULL", "NULL"),
        row("filled-but-public", r#"[["h","s3"]]"#, "NULL", "ARRAY['s3']"),
        row("scalar-only", r#"[]"#, "'s4'", "'{}'"),
        row("columns-left-out", r#"[["t","x"],["h","s6"]]"#, "NULL", "'{}'"),
        row("fine", r#"[["h","s5"]]"#, "'s5'", "ARRAY['s5']"),
    ];
    sqlx::raw_sql(&rows.concat()).execute(&pool).await.unwrap();
    run_migrations(&pool).await.unwrap();

    let got: Vec<(String, Option<String>, Vec<String>)> =
        sqlx::query_as("SELECT id, h_tag, h_tags FROM relay.events ORDER BY id").fetch_all(&pool).await.unwrap();
    let got: Vec<(&str, Option<&str>, Vec<&str>)> =
        got.iter().map(|(id, h, hs)| (id.as_str(), h.as_deref(), hs.iter().map(String::as_str).collect())).collect();
    assert_eq!(
        got,
        [
            ("columns-left-out", Some("s6"), vec!["s6"]),
            ("filled-but-public", Some("s3"), vec!["s3"]),
            ("fine", Some("s5"), vec!["s5"]),
            ("one", Some("s1"), vec!["s1"]),
            ("public", None, vec![]),
            ("scalar-only", Some("s4"), vec!["s4"]),
            ("two", Some("s1"), vec!["s1", "s2"]),
            ("valueless-first", Some("s2"), vec!["s2"]),
        ]
    );
    let (p_tags,): (Vec<String>,) = sqlx::query_as("SELECT p_tags FROM relay.events WHERE id = 'one'").fetch_one(&pool).await.unwrap();
    assert_eq!(p_tags, ["bob"]);

    // From now on the two columns cannot disagree, whoever writes.
    for (h_tag, h_tags) in [("NULL", "ARRAY['s1']"), ("'s1'", "'{}'"), ("'s2'", "ARRAY['s1','s2']"), ("NULL", "NULL")] {
        let refused = sqlx::raw_sql(&row("bad", "[]", h_tag, h_tags)).execute(&pool).await;
        assert!(refused.is_err(), "h_tag {h_tag}, h_tags {h_tags} was accepted");
    }
    // A writer that names neither gets a public row.
    sqlx::raw_sql("INSERT INTO relay.events (id, pubkey, created_at, kind, tags, content, sig) VALUES ('bare', 'pk', 1, 1, '[]', '', '')")
        .execute(&pool)
        .await
        .unwrap();
}

/// The planner picks the index made for each filter once a table has some size.
#[tokio::test]
async fn filters_are_served_from_their_indexes() {
    let pool = empty_db_or_skip!();
    run_migrations(&pool).await.unwrap();
    sqlx::raw_sql(
        "INSERT INTO relay.events (id, pubkey, created_at, kind, tags, content, sig, d_tag) \
         SELECT 'id' || i, 'author' || i % 500, i, 30023, \
                jsonb_build_array(jsonb_build_array('t', 'topic' || i % 1000), jsonb_build_array('d', 'd' || i)), \
                repeat('x', 200), '', 'd' || i \
         FROM generate_series(1, 20000) i; \
         ANALYZE relay.events;",
    )
    .execute(&pool)
    .await
    .unwrap();
    for (condition, index) in [
        (r#"tags @? 'strict $[*] ? (@[0] == "t" && (@[1] == "topic7" || @[1] == "topic8"))'"#, "idx_events_tags"),
        (r#"tags @? 'strict $[*] ? (@[0] == "t" && (@[1] == "nobody"))'"#, "idx_events_tags"),
        ("pubkey = ANY(ARRAY['author7'])", "idx_events_pubkey_created"),
        ("d_tag = ANY(ARRAY['d7'])", "idx_events_d_tag"),
    ] {
        let sql = format!("EXPLAIN SELECT content FROM relay.events WHERE {condition} ORDER BY created_at DESC LIMIT 500");
        let plan: Vec<String> = sqlx::query_scalar(&sql).fetch_all(&pool).await.unwrap();
        assert!(plan.iter().any(|l| l.contains(index)), "{condition}: {plan:#?}");
    }
}

/// 014 fills its columns from what is stored: which groups were deleted, and
/// when each member and each group's settings last changed.
#[tokio::test]
async fn group_history_is_read_from_the_stored_events() {
    let pool = empty_db_or_skip!();
    start_an_old_relay(&pool, 10).await;
    let group = "0123456789abcdef".repeat(4);
    sqlx::query("INSERT INTO relay.groups (group_id, name) VALUES ($1, 'G'), ('made-again', 'M')").bind(&group).execute(&pool).await.unwrap();
    let ahead = common::ws::now() + 100_000;
    let [admin, bob, carol, dave, erin, frank] = ["a", "b", "c", "d", "e", "f"].map(|digit| digit.repeat(64));
    // As long as the index over the `p` values of all events takes it.
    let mut long: String = (1..=42).map(|seed| TestIdentity::from_seed(seed).pubkey).collect();
    long.truncate(2660);
    let rows = [
        (&admin, 9008, 50, json!([["h", "gone"]])),
        (&admin, 9008, 50, json!([["h", "made-again"]])),
        (&admin, 9000, 100, json!([["h", group], ["p", bob], ["p", carol, "admin"], ["p"], ["e", "x"]])),
        (&admin, 9001, 120, json!([["h", group], ["p", bob]])),
        // No keys: nobody's change.
        (&admin, 9001, 130, json!([["h", group], ["p", long], ["p", "bob"], ["p", bob.to_uppercase()]])),
        (&dave, 9022, 95, json!([["h", group]])),
        (&dave, 9021, 90, json!([["h", group]])),
        (&erin, 9021, ahead, json!([["h", group]])),
        (&frank, 9021, 10, json!([["h", "gone"]])),
        (&frank, 9, 10, json!([["h", group], ["p", frank]])),
        (&admin, 9002, 110, json!([["h", group], ["name", "G"]])),
        (&admin, 9002, 105, json!([["h", group], ["name", "F"]])),
    ];
    for (i, (pubkey, kind, at, tags)) in rows.iter().enumerate() {
        sqlx::query("INSERT INTO relay.events (id, pubkey, created_at, kind, tags, content, sig) VALUES ($1, $2, $3, $4, $5::jsonb, '', '')")
            .bind(format!("event-{i}"))
            .bind(pubkey)
            .bind(at)
            .bind(kind)
            .bind(tags)
            .execute(&pool)
            .await
            .unwrap();
    }

    run_migrations(&pool).await.unwrap();

    let retired: Vec<String> = sqlx::query_scalar("SELECT group_id FROM relay.retired_groups").fetch_all(&pool).await.unwrap();
    assert_eq!(retired, ["gone"], "a group that exists is not retired");
    let changes: Vec<(String, String, i64)> =
        sqlx::query_as("SELECT group_id, pubkey, changed_at FROM relay.group_member_changes ORDER BY pubkey").fetch_all(&pool).await.unwrap();
    let changes: Vec<(&str, &str, i64)> = changes.iter().map(|(g, p, at)| (g.as_str(), p.as_str(), *at)).collect();
    let g = group.as_str();
    assert_eq!(changes[..3], [(g, bob.as_str(), 120), (g, carol.as_str(), 100), (g, dave.as_str(), 95)]);
    assert!(matches!(changes[3..], [(in_group, who, at)] if in_group == g && who == erin && at < ahead), "a time ahead counts as now: {changes:?}");
    let edited: Vec<(String, i64)> =
        sqlx::query_as("SELECT group_id, edited_at FROM relay.groups ORDER BY group_id").fetch_all(&pool).await.unwrap();
    assert_eq!(edited, [(group.clone(), 110), ("made-again".to_string(), 0)]);
}
