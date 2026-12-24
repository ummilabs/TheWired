-- Indexes on relay.events, built without blocking writes.
--
-- This file runs OUTSIDE a transaction, one statement at a time, after the
-- relay has started (src/db/migrations.rs): CREATE INDEX CONCURRENTLY cannot
-- run inside one. A failed build is dropped and tried again at the next start.
-- Until the file is done the same queries answer correctly, only slower.

-- `authors` without `kinds`, newest first; NIP-62 deletions.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_pubkey_created ON relay.events (pubkey, created_at DESC);

-- `#d` without `authors` (idx_events_dtag starts with the author).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_d_tag ON relay.events (d_tag) WHERE d_tag IS NOT NULL;

-- Holds only rows WITH a visibility; every query asks for `visibility IS NULL`
-- or reads the column of a row found another way.
DROP INDEX CONCURRENTLY IF EXISTS relay.idx_events_visibility;
