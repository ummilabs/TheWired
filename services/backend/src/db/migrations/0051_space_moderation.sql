-- One ban per person and space. Banning someone twice used to keep both rows,
-- so a ban could never be shortened or changed. The strictest row stays:
-- a permanent one, else the one that ends last.
DELETE FROM app.bans b
USING (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY space_id, pubkey
           ORDER BY (expires_at IS NULL) DESC, expires_at DESC, created_at DESC, id
         ) AS rn
  FROM app.bans
) ranked
WHERE b.id = ranked.id AND ranked.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS bans_space_pubkey_key ON app.bans (space_id, pubkey);

-- The relay looks a mute up on every space event it accepts.
CREATE INDEX IF NOT EXISTS timed_mutes_space_pubkey_idx ON app.timed_mutes (space_id, pubkey, expires_at);

ALTER TABLE app.timed_mutes ADD COLUMN IF NOT EXISTS reason TEXT;

-- The default role ranks last. A new role used to be added after it, so its
-- holders did not outrank an ordinary member and could moderate nobody, and
-- creating one after a deletion could give two roles the same place. Every
-- other role keeps its order.
UPDATE app.space_roles r
SET position = ranked.place
FROM (
  SELECT id,
         ROW_NUMBER() OVER (PARTITION BY space_id ORDER BY is_default, position, created_at, id) - 1 AS place
  FROM app.space_roles
) ranked
WHERE r.id = ranked.id AND r.position <> ranked.place;

-- Roles of people who were kicked before a kick took them away: whoever came
-- back would have been the moderator they were removed as. Roles count only for
-- members, so nobody loses anything they can use now. The creator is left alone.
DELETE FROM app.member_roles mr
WHERE NOT EXISTS (
        SELECT 1 FROM app.space_members m WHERE m.space_id = mr.space_id AND m.pubkey = mr.pubkey)
  AND NOT EXISTS (
        SELECT 1 FROM app.spaces s WHERE s.id = mr.space_id AND s.creator_pubkey = mr.pubkey);
