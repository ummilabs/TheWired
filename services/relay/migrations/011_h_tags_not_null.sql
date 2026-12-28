-- relay.events.h_tags: NOT NULL, and the `h_tag` mirror made a constraint.
--
-- "Is this event public?" is answered from `h_tag IS NULL`, so a row whose
-- `h_tag` disagrees with its `h` tags is a space message anyone can read. The
-- store writes both columns on every insert; the rows repaired here were
-- written before that (first `h` tag without a value) or by hand (columns left
-- out).
--
-- Every repair moves towards "scoped to a space": a row only ever gains an
-- `h_tag`, none loses one.
--
-- The updates touch only rows that are wrong, normally none. The ALTER at the
-- end reads the table once under an exclusive lock.

UPDATE relay.events SET
    h_tags = COALESCE((
        SELECT array_agg(elem->>1 ORDER BY ord)
        FROM jsonb_array_elements(tags) WITH ORDINALITY AS t(elem, ord)
        WHERE elem->>0 = 'h' AND elem->>1 IS NOT NULL
    ), '{}')
WHERE h_tags IS NULL OR (h_tags = '{}' AND tags @> '[["h"]]');

UPDATE relay.events SET h_tag = h_tags[1]
WHERE h_tags <> '{}' AND h_tag IS DISTINCT FROM h_tags[1];

UPDATE relay.events SET h_tags = ARRAY[h_tag]
WHERE h_tags = '{}' AND h_tag IS NOT NULL;

-- Migration 003 filled these for rows written without them, at every start.
-- Migrations now run once, so this is the last pass over such rows.
UPDATE relay.events SET
    p_tags = COALESCE((
        SELECT array_agg(elem->>1)
        FROM jsonb_array_elements(tags) elem
        WHERE elem->>0 = 'p' AND elem->>1 IS NOT NULL
    ), '{}'),
    e_tags = COALESCE((
        SELECT array_agg(elem->>1)
        FROM jsonb_array_elements(tags) elem
        WHERE elem->>0 = 'e' AND elem->>1 IS NOT NULL
    ), '{}')
WHERE p_tags IS NULL OR e_tags IS NULL;

-- `h_tags` holds no NULL element, so this one check is both halves of the
-- invariant: h_tag = h_tags[1], and h_tag IS NULL exactly when h_tags = '{}'.
ALTER TABLE relay.events
    ALTER COLUMN h_tags SET DEFAULT '{}',
    ALTER COLUMN h_tags SET NOT NULL,
    ADD CONSTRAINT events_h_tag_mirror CHECK (h_tag IS NOT DISTINCT FROM h_tags[1]);
