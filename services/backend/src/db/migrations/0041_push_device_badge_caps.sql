-- Push devices: a badge baseline and capability flags.
--
-- badge_base is the unread count the app showed when it last reported in
-- (POST /push/seen, sent as the app leaves and returns to the foreground) and
-- badge_at is when. A push's badge is that baseline plus what was queued
-- since, instead of every row since a heartbeat that may be hours old. A
-- device that never reported (an older build) has badge_at NULL and counts
-- from last_seen_at as before.
--
-- caps names what this install can do with a push beyond showing it, e.g.
-- "dm-headless": an Android build that decrypts a data-only dm push in a
-- background task and posts the notification itself.

ALTER TABLE app.push_devices
    ADD COLUMN IF NOT EXISTS badge_base INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS badge_at   TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS caps       JSONB   NOT NULL DEFAULT '[]'::jsonb;
