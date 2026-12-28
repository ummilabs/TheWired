-- migrate:no-transaction
-- Every push counts its account's unread rows for the badge
-- (WHERE pubkey = $1 AND created_at > $2). The queue keeps a week of rows and
-- had no index on pubkey, so each count read the whole table.
--
-- Single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a
-- transaction block, and a multi-statement migration file is sent as one
-- implicit transaction by the runner.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notification_queue_pubkey_created
    ON app.notification_queue (pubkey, created_at);
