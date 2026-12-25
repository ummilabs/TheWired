import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { config } from "../config.js";
import { onnotice } from "./pgNotice.js";

/**
 * The pool every query goes through. Postgres allows 100 connections by
 * default and the relay's pool takes up to 20, so 20 here leaves room for a
 * second backend during a deploy, the migration connection and psql.
 */
export const POOL_OPTIONS = {
  onnotice,
  max: config.dbPoolMax,
  /** Seconds. An unreachable database fails the query, it does not hang it. */
  connect_timeout: 10,
  /** Seconds an unused connection is kept. */
  idle_timeout: 60,
  /** Seconds before a connection is replaced. */
  max_lifetime: 30 * 60,
  connection: {
    application_name: "thewired-backend",
    /** Milliseconds. Far above any real query: it only stops one that would
     *  never end from holding its connection for good. */
    statement_timeout: config.dbStatementTimeoutMs,
    /** Milliseconds a transaction may sit idle, holding its locks. */
    idle_in_transaction_session_timeout: 60_000,
  },
} as const;

const client = postgres(config.databaseUrl, POOL_OPTIONS);
export const db = drizzle(client);

/** Close the pool: running queries get up to `timeoutSec` to finish. */
export async function closeDb(timeoutSec = 3): Promise<void> {
  await client.end({ timeout: timeoutSec });
}
