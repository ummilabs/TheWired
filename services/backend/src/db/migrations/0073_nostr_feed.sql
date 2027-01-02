-- The ranked feed of notes from public relays (docs/NOSTR_FEED.md). These
-- notes are other networks' and never go into relay.events: that table is what
-- our relay serves and search reads. Everything here is a copy that can be
-- collected again, and is deleted after about a week.

CREATE TABLE IF NOT EXISTS app.nostr_feed_posts (
  id          TEXT PRIMARY KEY,
  pubkey      TEXT NOT NULL,
  created_at  BIGINT NOT NULL,
  content     TEXT NOT NULL,
  tags        JSONB NOT NULL,
  sig         TEXT NOT NULL,
  -- The words without links, numbers and signs, hashed; null when too few.
  text_key    TEXT,
  -- What the note points at (a link, a quoted note), hashed.
  link_key    TEXT,
  sensitive   BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at  BIGINT,
  -- What the optional model said (spam, bait, hostile, topic, sensitive).
  labels      JSONB,
  labelled_at TIMESTAMPTZ,
  -- When it came in, by our clock: created_at is whatever the author wrote. For
  -- what was read back after a break it is created_at, as the newest comes first
  -- then.
  stored_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS nostr_feed_posts_created ON app.nostr_feed_posts (created_at);
CREATE INDEX IF NOT EXISTS nostr_feed_posts_author ON app.nostr_feed_posts (pubkey, created_at);

-- One row per person, note and kind of act, however often they did it. A zap's
-- amount is not kept: nobody but the wallet knows whether it was paid.
CREATE TABLE IF NOT EXISTS app.nostr_feed_acts (
  post_id    TEXT NOT NULL,
  pubkey     TEXT NOT NULL,
  act        TEXT NOT NULL CHECK (act IN ('reaction', 'repost', 'comment', 'zap', 'report')),
  event_id   TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (post_id, pubkey, act)
);
CREATE INDEX IF NOT EXISTS nostr_feed_acts_event ON app.nostr_feed_acts (event_id);
CREATE INDEX IF NOT EXISTS nostr_feed_acts_created ON app.nostr_feed_acts (created_at);

-- Deletions, so that a copy from a slower relay does not bring a note back.
CREATE TABLE IF NOT EXISTS app.nostr_feed_deleted (
  event_id   TEXT NOT NULL,
  pubkey     TEXT NOT NULL,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, pubkey)
);
CREATE INDEX IF NOT EXISTS nostr_feed_deleted_at ON app.nostr_feed_deleted (deleted_at);

-- Notes that were looked up and not kept: not found, a reply, or junk. A note
-- that was seen and turned down has final = true and is not asked for again.
CREATE TABLE IF NOT EXISTS app.nostr_feed_lookups (
  id       TEXT PRIMARY KEY,
  tries    INTEGER NOT NULL DEFAULT 1,
  final    BOOLEAN NOT NULL DEFAULT FALSE,
  tried_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Accounts that asked to vanish (NIP-62), and up to when.
CREATE TABLE IF NOT EXISTS app.nostr_feed_vanished (
  pubkey TEXT PRIMARY KEY,
  until  BIGINT NOT NULL
);

-- Follow lists (32 bytes per account) and who is trusted because of them.
CREATE TABLE IF NOT EXISTS app.nostr_feed_follows (
  pubkey     TEXT PRIMARY KEY,
  created_at BIGINT NOT NULL,
  follows    BYTEA NOT NULL,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS app.nostr_feed_people (
  pubkey    TEXT PRIMARY KEY,
  weight    REAL NOT NULL,
  followers INTEGER NOT NULL,
  -- The start accounts and rules this came from, hashed: with others, a much
  -- smaller result is no accident.
  circle    TEXT,
  ranked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Up to when a relay's events have been read and stored.
CREATE TABLE IF NOT EXISTS app.nostr_feed_cursors (
  relay TEXT PRIMARY KEY,
  since BIGINT NOT NULL
);

-- The finished lists. A reader keeps paging the one they started with.
CREATE TABLE IF NOT EXISTS app.nostr_feed_lists (
  id       TEXT PRIMARY KEY,
  name     TEXT NOT NULL,
  built_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  post_ids TEXT[] NOT NULL
);
CREATE INDEX IF NOT EXISTS nostr_feed_lists_latest ON app.nostr_feed_lists (name, built_at DESC);

-- How each pass went, for operators.
CREATE TABLE IF NOT EXISTS app.nostr_feed_builds (
  id       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  built_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ok       BOOLEAN NOT NULL,
  stats    JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS nostr_feed_builds_at ON app.nostr_feed_builds (built_at);

-- The worker's own report, one row.
CREATE TABLE IF NOT EXISTS app.nostr_feed_status (
  id         BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status     JSONB NOT NULL
);

-- What the optional model cost, per UTC day, in millionths of a dollar.
CREATE TABLE IF NOT EXISTS app.nostr_feed_model_days (
  day           DATE PRIMARY KEY,
  requests      INTEGER NOT NULL DEFAULT 0,
  failures      INTEGER NOT NULL DEFAULT 0,
  posts         INTEGER NOT NULL DEFAULT 0,
  input_tokens  BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  micros        BIGINT NOT NULL DEFAULT 0
);
