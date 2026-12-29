-- Whose post a report is about, by this server's own record: the author of the
-- reported event as the relay held it when the report came in, or when a
-- reviewer last opened it. `target_pubkey` stays what it was, the account the
-- reporter named, and anyone can report a spammer's post and name somebody
-- else as its author.
--
-- Kept because a post can be gone by the time a reviewer acts on its report
-- (its author deleted it, it expired). Without this the action would fall back
-- to the account the reporter named, and the author would decide that by
-- deleting the post at the right moment.
--
-- NULL: this server never had the post, the report names none, or it is about
-- a message (a gift wrap is signed by a throwaway key). Reports from before
-- this column get it the first time somebody opens them.
ALTER TABLE app.reports ADD COLUMN IF NOT EXISTS author_pubkey TEXT;
CREATE INDEX IF NOT EXISTS idx_reports_author_pubkey
    ON app.reports (author_pubkey, created_at DESC) WHERE author_pubkey IS NOT NULL;
