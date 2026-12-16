-- relay.deleted_events: one row per (event id, author) instead of per event id.
--
-- Migration 007 keyed the table on event_id alone while every lookup matches
-- (event_id, pubkey). A row recorded for an id under one pubkey therefore
-- kept any later deletion of the same id under another pubkey from being
-- recorded (ON CONFLICT DO NOTHING), and the event's real author could not
-- make their own deletion stick. With the composite key each author's
-- deletion gets its own row.
--
-- Runs once: the block only acts while the primary key still has one column.
-- In that same pass it records the deletions an earlier key swallowed: for
-- each stored kind 5 whose `e` target already had a row under a different
-- pubkey, the author of the kind 5 gets a row of their own (skipped when the
-- target is still stored and belongs to someone else, as the handler now
-- does), then removes any copy of an event that its own author's recorded
-- deletion should have kept out. An older binary keeps working against the
-- new key: its inserts name no conflict target.

DO $$
DECLARE
    pk_name TEXT;
    pk_cols INT;
BEGIN
    SELECT c.conname, array_length(c.conkey, 1)
      INTO pk_name, pk_cols
      FROM pg_constraint c
     WHERE c.conrelid = 'relay.deleted_events'::regclass
       AND c.contype = 'p';

    IF pk_cols = 1 THEN
        EXECUTE format('ALTER TABLE relay.deleted_events DROP CONSTRAINT %I', pk_name);
        ALTER TABLE relay.deleted_events
            ADD CONSTRAINT deleted_events_pkey PRIMARY KEY (event_id, pubkey);

        INSERT INTO relay.deleted_events (event_id, pubkey, deleted_by)
        SELECT DISTINCT t.elem->>1, k.pubkey, k.pubkey
          FROM relay.events k
         CROSS JOIN LATERAL jsonb_array_elements(k.tags) AS t(elem)
         WHERE k.kind = 5
           AND t.elem->>0 = 'e'
           AND COALESCE(t.elem->>1, '') <> ''
           AND EXISTS (SELECT 1 FROM relay.deleted_events d
                        WHERE d.event_id = t.elem->>1 AND d.pubkey <> k.pubkey)
           AND NOT EXISTS (SELECT 1 FROM relay.events e
                            WHERE e.id = t.elem->>1 AND e.pubkey <> k.pubkey)
        ON CONFLICT (event_id, pubkey) DO NOTHING;

        -- An event its own author (or a moderator, recorded under the author)
        -- deleted is never stored; under the old key a swallowed deletion let
        -- it be published again. Remove those copies.
        DELETE FROM relay.events e
         USING relay.deleted_events d
         WHERE e.id = d.event_id
           AND e.pubkey = d.pubkey;
    END IF;
END $$;
