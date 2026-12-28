-- app.protected_media: which of an owner's files a private or space release of
-- theirs has named, and at which address.
--
-- The read gate decides from the releases that are in relay.events now
-- (services/blobAccess.ts). When the last one that named a file is deleted, or
-- replaced by a version with another file, nothing there says any more that
-- the file was not for everyone. These rows do.
--
-- The backend writes them from relay.events (services/protectedMedia.ts), the
-- ones that are there now at its first start. They go with the ownership.

CREATE TABLE IF NOT EXISTS app.protected_media (
    sha256 TEXT NOT NULL,
    pubkey TEXT NOT NULL,
    kind   INTEGER NOT NULL,
    d_tag  TEXT NOT NULL,
    PRIMARY KEY (sha256, pubkey, kind, d_tag),
    FOREIGN KEY (sha256, pubkey) REFERENCES app.blob_owners (sha256, pubkey) ON DELETE CASCADE
);
