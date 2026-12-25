-- An upload row describes a stored file, and now goes with it: whoever deletes
-- the app.blobs row (an owner, a moderator, the account purge) takes the rows
-- of everyone who uploaded the same bytes along.
--
-- Rows left without a file by earlier deletes go first. The key could not be
-- added next to them, and a file that fails here keeps the backend from
-- starting. The locks are the ones ADD CONSTRAINT takes anyway, taken before
-- the clean-up so that a process still serving cannot add such a row between
-- the two statements.
LOCK TABLE app.blobs, app.music_uploads IN SHARE ROW EXCLUSIVE MODE;

DELETE FROM app.music_uploads u
 WHERE NOT EXISTS (SELECT 1 FROM app.blobs b WHERE b.sha256 = u.sha256);

ALTER TABLE app.music_uploads DROP CONSTRAINT IF EXISTS music_uploads_sha256_fkey;

ALTER TABLE app.music_uploads
    ADD CONSTRAINT music_uploads_sha256_fkey
    FOREIGN KEY (sha256) REFERENCES app.blobs (sha256) ON DELETE CASCADE;
