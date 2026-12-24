-- Slow mode: when each person last took their turn in a slowed channel.
--
-- One row per (channel, person), written as their message is let through and
-- only where slow mode is on. The relay deletes rows older than the longest
-- interval a channel can have. Kept apart from relay.events, because deleting
-- a message must not give the turn back.

CREATE TABLE IF NOT EXISTS relay.slow_mode_posts (
    channel_id TEXT NOT NULL,
    pubkey     TEXT NOT NULL,
    event_id   TEXT NOT NULL,
    posted_at  TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (channel_id, pubkey)
);
