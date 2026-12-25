-- Repost pushes get their own switch. Clients list reposts apart from
-- reactions, and until now the server had no field to keep that choice in.
-- Off until a client says otherwise: someone who turned reposts off in an app
-- that could not tell us must not start getting them.

ALTER TABLE app.notification_preferences
    ADD COLUMN IF NOT EXISTS reposts BOOLEAN NOT NULL DEFAULT FALSE;
