-- NIP-62 requests to vanish (src/nostr/vanish.rs).
--
-- One row per account that asked: everything it signed with `created_at` at
-- or before `vanished_upto` is deleted and is refused if anyone sends it
-- again. The bound only moves forward. The request itself (`event_id`) stays
-- in relay.events; this row, not that event, is what enforces it.

CREATE TABLE IF NOT EXISTS relay.vanished (
    pubkey        TEXT PRIMARY KEY,
    vanished_upto BIGINT NOT NULL,
    event_id      TEXT NOT NULL,
    recorded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
