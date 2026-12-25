-- Account deletions that start from a request to vanish (kind 62) which our
-- relay took from some client, and not from DELETE /account.
--
-- app.account_deletions.from_relay: this row stands for such a request. Its
-- purge goes by the date of the request, and nobody was asked what happens to
-- the spaces the account created.
--
-- app.relay_requests_since: one row, written when the backend first looks for
-- such requests. Only what the relay took after that moment starts a deletion.
-- An earlier `since` takes in the older requests as well.

ALTER TABLE app.account_deletions
    ADD COLUMN IF NOT EXISTS from_relay BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS app.relay_requests_since (
    only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
    since    TIMESTAMPTZ NOT NULL DEFAULT now()
);
