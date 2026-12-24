-- What came of asking a profile's domain about its NIP-05 address. One row per
-- account, about the address named in the row: when the profile names another
-- one by now, the row says nothing about it.
CREATE TABLE IF NOT EXISTS app.nip05_checks (
    pubkey       TEXT PRIMARY KEY REFERENCES app.cached_profiles (pubkey) ON DELETE CASCADE,
    nip05        TEXT NOT NULL,
    -- The last two labels of the host that is asked, for the limit per domain.
    domain       TEXT NOT NULL,
    state        TEXT NOT NULL DEFAULT 'unknown' CHECK (state IN ('unknown', 'confirmed', 'mismatch')),
    confirmed_at TIMESTAMPTZ,
    -- Checks in a row that did not confirm it. The wait grows with it.
    failures     INTEGER NOT NULL DEFAULT 0,
    -- Not checked before this time, and only when somebody asked for it since
    -- the last check (wanted).
    due_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    wanted       BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE INDEX IF NOT EXISTS idx_nip05_checks_wanted ON app.nip05_checks (due_at) WHERE wanted;
