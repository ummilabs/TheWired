-- Files of a post that was taken down and has to be kept as evidence: a report
-- that it is about a child, or an admin's choice. The file leaves everything
-- that serves files, like any other that is taken down, but its bytes move to
-- <BLOB_DIR>/held/<sha256> instead of being deleted (services/heldFiles.ts).
-- The row is what stops the deletion, so it is written first. Nothing removes
-- a row or its file by itself: how long the law wants them kept is for the
-- operator to decide (`pnpm reports held-drop`).
--
-- One file can be held for several posts. No foreign keys: it has to outlive
-- the report, the post and the account.
CREATE TABLE IF NOT EXISTS app.held_files (
    sha256      TEXT NOT NULL,
    event_id    TEXT NOT NULL,
    pubkey      TEXT NOT NULL,
    report_id   TEXT,
    type        TEXT,
    size        BIGINT,
    uploaded_at BIGINT,
    held_by     TEXT NOT NULL,
    held_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (sha256, event_id)
);

-- The new reason a report can give.
ALTER TABLE app.reports DROP CONSTRAINT IF EXISTS reports_category_check;
ALTER TABLE app.reports ADD CONSTRAINT reports_category_check CHECK (category IN
    ('child_safety', 'spam', 'harassment', 'nudity', 'illegal', 'impersonation', 'malware', 'copyright', 'other'));

-- The queue's order: what is about a child first, then the newest.
CREATE INDEX IF NOT EXISTS idx_reports_open_order
    ON app.reports ((category = 'child_safety') DESC, created_at DESC, id DESC) WHERE status = 'open';
