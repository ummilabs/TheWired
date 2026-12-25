/**
 * The relay-owned tables the backend writes, as one SQL script for the global
 * test setup (test/setup.ts runs it on its own postgres client, so it works in
 * files that mock src/db/connection). Pure — no db import.
 *
 *  - relay.events with the tag columns the backend queries (mirrors
 *    relayEvents.ensureRelayEventsTable);
 *  - the NIP-29 membership mirror (relay migration 001's group tables, minimal)
 *    and the group history (014), verbatim;
 *  - operator moderation (relay migration 006) applied VERBATIM, so the admin
 *    actions are tested against the relay's real DDL;
 *  - the deletion ledger (relay migration 007), verbatim, which the public
 *    share-page gate reads (services/publicEvents.ts);
 *  - the requests to vanish the relay has honoured (relay migration 012), verbatim.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export function relayTestSchemaSql(): string {
  const moderation = readFileSync(resolve(process.cwd(), "../relay/migrations/006_moderation.sql"), "utf-8");
  const shadow = readFileSync(resolve(process.cwd(), "../relay/migrations/008_shadow_mode.sql"), "utf-8");
  const deletions = readFileSync(resolve(process.cwd(), "../relay/migrations/007_deletions.sql"), "utf-8");
  const vanished = readFileSync(resolve(process.cwd(), "../relay/migrations/012_vanished.sql"), "utf-8");
  const groupHistory = readFileSync(resolve(process.cwd(), "../relay/migrations/014_group_history.sql"), "utf-8");
  return `
    CREATE SCHEMA IF NOT EXISTS relay;
    CREATE TABLE IF NOT EXISTS relay.events (
      id TEXT PRIMARY KEY, pubkey TEXT NOT NULL, created_at BIGINT NOT NULL,
      kind INTEGER NOT NULL, tags JSONB NOT NULL DEFAULT '[]', content TEXT NOT NULL DEFAULT '',
      sig TEXT NOT NULL, d_tag TEXT, h_tag TEXT, h_tags TEXT[], visibility TEXT
    );
    ALTER TABLE relay.events ADD COLUMN IF NOT EXISTS first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW();
    ALTER TABLE relay.events ADD COLUMN IF NOT EXISTS visibility TEXT;
    ALTER TABLE relay.events ADD COLUMN IF NOT EXISTS h_tag TEXT;
    ALTER TABLE relay.events ADD COLUMN IF NOT EXISTS h_tags TEXT[];
    ALTER TABLE relay.events ADD COLUMN IF NOT EXISTS d_tag TEXT;
    ALTER TABLE relay.events ADD COLUMN IF NOT EXISTS expires_at BIGINT;
    ALTER TABLE relay.events ADD COLUMN IF NOT EXISTS self_published BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE relay.events ADD COLUMN IF NOT EXISTS p_tags TEXT[];
    ALTER TABLE relay.events ADD COLUMN IF NOT EXISTS e_tags TEXT[];
    ALTER TABLE relay.events ADD COLUMN IF NOT EXISTS first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW();
    CREATE TABLE IF NOT EXISTS relay.groups (
      group_id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS relay.group_members (
      group_id TEXT NOT NULL REFERENCES relay.groups(group_id) ON DELETE CASCADE,
      pubkey TEXT NOT NULL, joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (group_id, pubkey)
    );
    CREATE TABLE IF NOT EXISTS relay.group_roles (
      group_id TEXT NOT NULL REFERENCES relay.groups(group_id) ON DELETE CASCADE,
      pubkey TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member',
      assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (group_id, pubkey, role)
    );
    ${moderation}
    ${deletions}
    ${shadow}
    ${vanished}
    ${groupHistory}
  `;
}
