-- app.account_deletions.run_after: the purge of this row waits until then.
--
-- NULL means now, which is what DELETE /account does. A request to vanish
-- (kind 62) that reached the relay from another client has no answer yet to
-- "what happens to the spaces this account created", so its purge waits a few
-- minutes for a DELETE /account that brings one.

ALTER TABLE app.account_deletions
    ADD COLUMN IF NOT EXISTS run_after TIMESTAMPTZ;
