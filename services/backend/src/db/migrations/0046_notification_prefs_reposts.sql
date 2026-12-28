-- Repost pushes get their own switch. Clients list reposts apart from
-- reactions, and until now the server had no field to keep that choice in.
-- Nullable, and without a default on purpose: NULL means no client ever sent
-- it, and nothing is pushed for it. It must stay apart from FALSE, which is
-- somebody's choice: a client that adopts the server's preferences may take
-- FALSE over, but has to keep its own setting where the server knows nothing.

ALTER TABLE app.notification_preferences
    ADD COLUMN IF NOT EXISTS reposts BOOLEAN;
