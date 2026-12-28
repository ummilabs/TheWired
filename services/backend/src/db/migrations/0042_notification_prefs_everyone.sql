-- `@everyone` pings in space chat become pushes (for authors who hold
-- MENTION_EVERYONE). Two switches gate them per account: one for all spaces,
-- and a list of spaces the account turned them off for.

ALTER TABLE app.notification_preferences
    ADD COLUMN IF NOT EXISTS everyone              BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS everyone_muted_spaces JSONB   NOT NULL DEFAULT '[]'::jsonb;
