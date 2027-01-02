-- A space's own emoji: names for images stored on this server.
--
-- The image is named by its hash and tied to the stored file. A file that is
-- removed (by its owner, or by a moderator) takes its emoji with it, so the
-- list never names a picture nobody can load, and never one that can change.
CREATE TABLE IF NOT EXISTS app.space_emoji (
    space_id TEXT NOT NULL REFERENCES app.spaces(id) ON DELETE CASCADE,
    shortcode TEXT NOT NULL,
    sha256 TEXT NOT NULL REFERENCES app.blobs(sha256) ON DELETE CASCADE,
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (space_id, shortcode)
);
-- ":Crate:" and ":crate:" read the same.
CREATE UNIQUE INDEX IF NOT EXISTS uq_space_emoji_name ON app.space_emoji (space_id, LOWER(shortcode));
CREATE INDEX IF NOT EXISTS idx_space_emoji_blob ON app.space_emoji (sha256);
