-- What a report is about, by this server's own record and not by its
-- reporter's word. A report names an event id, sometimes an address
-- (kind:pubkey:d) and an account; anyone can report a spammer's post and name
-- somebody else as its author, or name one person's event and another's
-- address.
--
--   author_pubkey    whose post it is: the author of the reported event as the
--                    relay held it (stored, or kept from a takedown), else of
--                    the event stored at the reported address. NULL when this
--                    server had no such post: then the account in
--                    `target_pubkey`, the reporter's word, is all there is;
--   post_coordinate  the post's own address when it has one. Never the
--                    report's, unless the post was found by it;
--   post_checked_at  when the record was asked. Once, when the report comes
--                    in. NULL for a report from before these columns, which is
--                    asked the first time somebody lists, opens or acts on it.
--
-- Asked once and kept, because what the relay holds can change between the
-- moment a reviewer looks at a report and the moment they act on it: the
-- author deletes the post, or somebody publishes an event with the reported id.
-- Neither may move a suspension or a removal to another account or post.
ALTER TABLE app.reports ADD COLUMN IF NOT EXISTS author_pubkey TEXT;
ALTER TABLE app.reports ADD COLUMN IF NOT EXISTS post_coordinate TEXT;
ALTER TABLE app.reports ADD COLUMN IF NOT EXISTS post_checked_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_reports_author_pubkey
    ON app.reports (author_pubkey, created_at DESC) WHERE author_pubkey IS NOT NULL;
