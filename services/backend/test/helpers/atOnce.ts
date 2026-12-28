/**
 * For two things that happen at the same moment: stop one of them half-way and
 * let the other go as far as it can.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { sql, type SQL } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import type { Executor } from "../../src/services/membershipService.js";

type Step = SQL | ((tx: Executor) => Promise<unknown>);
const run = (tx: Executor, step: Step) => (typeof step === "function" ? step(tx) : tx.execute(step));

/** A transaction that has done `first` and stands still. `letGo` does `last` and commits. */
export async function hold(first: Step, last?: Step): Promise<{ letGo: () => Promise<void> }> {
  let held!: () => void;
  let goOn!: () => void;
  const isHeld = new Promise<void>((resolve) => (held = resolve));
  const mayGoOn = new Promise<void>((resolve) => (goOn = resolve));
  const done = db.transaction(async (tx) => {
    await run(tx, first);
    held();
    await mayGoOn;
    if (last) await run(tx, last);
  });
  await Promise.race([isHeld, done]);
  return { letGo: () => (goOn(), done) };
}

/** Until `n` transactions in this database wait for a lock, for 5 s at most. */
export async function waiting(n = 1): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const now = (await db.execute(
      sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    )) as unknown as unknown[];
    if (now.length >= n) return;
    await sleep(10);
  }
}
