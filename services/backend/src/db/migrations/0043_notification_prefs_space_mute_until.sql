-- Space mutes with an end time. muted_spaces is a bare list: the server
-- could not tell "muted for an hour" from "muted", and the client that set a
-- timed mute is usually not running when it ends, so the space's pushes
-- stayed blocked. space_mute_until maps spaceId -> unix seconds (or null for
-- "until unmuted") and the push gate reads the clock itself.

ALTER TABLE app.notification_preferences
    ADD COLUMN IF NOT EXISTS space_mute_until JSONB NOT NULL DEFAULT '{}'::jsonb;
