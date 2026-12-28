-- The id of a deleted space is not given out again: it stands for that space
-- and its history. POST /spaces checks this table, and so does the relay before
-- it creates a group (services/relay/src/db/group_store.rs, group_id_used).
--
-- A trigger, because a space can go in more than one way: DELETE /spaces/:id,
-- the deletion of its creator's account, a statement run by hand.

CREATE TABLE IF NOT EXISTS app.retired_space_ids (
  space_id   TEXT PRIMARY KEY,
  retired_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION app.retire_space_id() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO app.retired_space_ids (space_id) VALUES (OLD.id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS trg_retire_space_id ON app.spaces;
CREATE TRIGGER trg_retire_space_id
  AFTER DELETE ON app.spaces
  FOR EACH ROW EXECUTE FUNCTION app.retire_space_id();
