-- What a space's moderators see of the reports about their space: one row per
-- report and space (a post can sit in several). The report itself (app.reports)
-- stays the platform admins' copy; a decision on one side leaves the other open.
--
--   target_key     what the report is about, so several people's reports of one
--                  thing count as one thing;
--   target_pubkey  whose it is: the stored event's author, else the report's word;
--   channel_id     where it was posted; null when the event doesn't say (a sealed
--                  message). No foreign key: what was posted in a channel that is
--                  gone stays closed to everyone but admins, as on the relay;
--   held           this server's relay had the post when it was reported. One it
--                  had and no longer has is gone; one it never had lives on the
--                  space's own relay;
--   category       the reason given this time. Someone reported again after the
--                  moderators decided may be reported for another one, while the
--                  admins' copy keeps the first.
--
-- Reports filed before this table existed are the platform admins' alone.
CREATE TABLE IF NOT EXISTS app.space_reports (
    report_id TEXT NOT NULL REFERENCES app.reports(id) ON DELETE CASCADE,
    space_id TEXT NOT NULL REFERENCES app.spaces(id) ON DELETE CASCADE,
    target_key TEXT NOT NULL,
    target_pubkey TEXT,
    channel_id TEXT,
    held BOOLEAN NOT NULL DEFAULT FALSE,
    category TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- What the moderators decided; null while it is open.
    outcome TEXT CHECK (outcome IN ('dismissed', 'deleted', 'muted', 'kicked', 'banned')),
    settled_by TEXT,
    settled_at TIMESTAMPTZ,
    PRIMARY KEY (report_id, space_id)
);
CREATE INDEX IF NOT EXISTS idx_space_reports_target ON app.space_reports (space_id, target_key);
CREATE INDEX IF NOT EXISTS idx_space_reports_open
    ON app.space_reports (space_id, created_at DESC, report_id DESC) WHERE outcome IS NULL;

-- The switch for the push that tells moderators about them.
ALTER TABLE app.notification_preferences
  ADD COLUMN IF NOT EXISTS space_reports BOOLEAN NOT NULL DEFAULT true;
