-- Every NIP-42 AUTH and every membership-gated REQ on the relay resolves
-- "which spaces is this pubkey in" (app.space_members WHERE pubkey = $1).
-- The primary key is (space_id, pubkey), so that lookup was a sequential scan.
--
-- Single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a
-- transaction block. The marker below tells the runner (db/migrate.ts) not to
-- open one, and several statements sent together would be one implicitly.
-- migrate:no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_space_members_pubkey ON app.space_members (pubkey);
