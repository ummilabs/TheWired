-- A browser's push subscription belongs to one account: the one that is signed
-- in on it. The index makes that a rule of the table, so POST /push/subscribe
-- is one upsert. Where an endpoint has several rows, the newest stays.
--
-- The route takes at most 2048 characters. A longer endpoint can only be from
-- before that limit, and an index entry may have no room for it, so the index
-- leaves such rows out. Deleting them here would not help: building an index
-- also reads rows that were deleted a moment ago.

LOCK TABLE app.push_subscriptions IN SHARE ROW EXCLUSIVE MODE;

DELETE FROM app.push_subscriptions s
USING (
    SELECT id, row_number() OVER (PARTITION BY endpoint ORDER BY created_at DESC NULLS LAST, id DESC) AS place
    FROM app.push_subscriptions
) ranked
WHERE ranked.id = s.id AND ranked.place > 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_push_subs_endpoint
    ON app.push_subscriptions (endpoint) WHERE octet_length(endpoint) <= 2048;
