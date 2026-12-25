-- What the relay remembers about a group besides its current state.
--
-- relay.retired_groups: ids of deleted groups. They are not given out again: an
-- id stands for one group and its history.
--
-- relay.group_member_changes: when each member of a group was last put in,
-- given a role or taken out, as the `created_at` of that event.
-- relay.groups.edited_at is the same for the group's name, picture and text.
-- An event older than that changes nothing. Only public keys are taken over
-- from the stored events.
--
-- The reads of relay.events go through its index on `kind`; the short locks
-- are on relay.groups.

CREATE TABLE IF NOT EXISTS relay.retired_groups (
    group_id   TEXT PRIMARY KEY,
    retired_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO relay.retired_groups (group_id)
SELECT DISTINCT e.h_tag
  FROM relay.events e
 WHERE e.kind = 9008
   AND e.h_tag IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM relay.groups g WHERE g.group_id = e.h_tag)
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS relay.group_member_changes (
    group_id   TEXT NOT NULL REFERENCES relay.groups(group_id) ON DELETE CASCADE,
    pubkey     TEXT NOT NULL,
    changed_at BIGINT NOT NULL,
    PRIMARY KEY (group_id, pubkey)
);

INSERT INTO relay.group_member_changes (group_id, pubkey, changed_at)
SELECT c.group_id, c.pubkey, LEAST(MAX(c.created_at), EXTRACT(EPOCH FROM NOW())::BIGINT)
  FROM (
        SELECT e.h_tag AS group_id, e.pubkey, e.created_at
          FROM relay.events e
         WHERE e.kind IN (9021, 9022)
        UNION ALL
        SELECT e.h_tag, t.elem->>1, e.created_at
          FROM relay.events e
         CROSS JOIN LATERAL jsonb_array_elements(e.tags) AS t(elem)
         WHERE e.kind IN (9000, 9001)
           AND t.elem->>0 = 'p'
           AND t.elem->>1 ~ '^[0-9a-f]{64}$'
       ) c
  JOIN relay.groups g ON g.group_id = c.group_id
 GROUP BY c.group_id, c.pubkey
ON CONFLICT DO NOTHING;

ALTER TABLE relay.groups ADD COLUMN IF NOT EXISTS edited_at BIGINT NOT NULL DEFAULT 0;

UPDATE relay.groups g
   SET edited_at = LEAST(e.at, EXTRACT(EPOCH FROM NOW())::BIGINT)
  FROM (SELECT h_tag, MAX(created_at) AS at FROM relay.events WHERE kind = 9002 GROUP BY h_tag) e
 WHERE e.h_tag = g.group_id;
