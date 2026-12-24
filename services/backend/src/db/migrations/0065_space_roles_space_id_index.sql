-- Every message, reaction and file sent into a space makes the relay ask which
-- role is the space's default one (app.space_roles WHERE space_id = $1). The
-- primary key is the role's id, so that lookup was a sequential scan.
--
-- Single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a
-- transaction block, and a multi-statement migration file is sent as one
-- implicit transaction by the runner.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_space_roles_space_id ON app.space_roles (space_id);
