import { and, eq, getTableColumns, inArray, lte, sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { config } from "../config.js";
import { nip05Checks, nip05Identities, type Nip05State } from "../db/schema/nip05.js";
import { parseNip05, type Nip05Handle, type Nip05Outcome } from "../lib/nip05Check.js";

/**
 * Whether the NIP-05 address in a profile is the person's own.
 *
 * An answer belongs to the pair (key, address): a changed address starts as
 * unknown. Addresses on our own domains are looked up in app.nip05_identities
 * when they are asked for. For every other one the domain is asked, by one
 * backend at a time (workers/nip05Checker.ts), and only when somebody looks at
 * the profile: `statesFor` answers with what is known and notes what should be
 * asked. A profile nobody looks at costs nothing, however many are cached.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** A confirmed address is asked about again after this long. */
const RECHECK_MS = DAY;
/** Every other answer waits five minutes, then three times as long each time. */
const FIRST_RETRY_MS = 5 * MINUTE;
const RETRY_FACTOR = 3;

/**
 * How long a confirmation counts when the domain cannot be asked again. A
 * server that is down for a weekend, or moved to another host, does not take
 * the address away from its people; one that stays silent for a week no longer
 * vouches for anybody. An answer that denies the address ends it at once.
 */
export const CONFIRMATION_LASTS_MS = 7 * DAY;

export type Nip05CheckRow = typeof nip05Checks.$inferSelect;

type Claim = { pubkey: string; nip05?: string | null };
type ForeignClaim = { pubkey: string; nip05: string; domain: string };

function currentState(row: Nip05CheckRow, now: number): Nip05State {
  if (row.state !== "confirmed") return row.state;
  return row.confirmedAt && row.confirmedAt.getTime() > now - CONFIRMATION_LASTS_MS ? "confirmed" : "unknown";
}

export const nip05CheckService = {
  /**
   * What is known about each profile's address, by pubkey; profiles without
   * one are not in the answer. Never throws: an address nothing is known about
   * is `unknown`, and that is also the answer when the database fails.
   */
  async statesFor(profiles: readonly Claim[]): Promise<Map<string, Nip05State>> {
    const states = new Map<string, Nip05State>();
    const own: (Nip05Handle & { pubkey: string })[] = [];
    const foreign: ForeignClaim[] = [];
    for (const { pubkey, nip05 } of profiles) {
      if (!nip05) continue;
      const handle = parseNip05(nip05);
      states.set(pubkey, handle ? "unknown" : "mismatch");
      if (!handle) continue;
      if (config.nip05Domains.includes(handle.domain)) own.push({ ...handle, pubkey });
      else foreign.push({ pubkey, nip05, domain: handle.domain });
    }
    try {
      await Promise.all([lookUpOwn(own, states), lookUpForeign(foreign, states)]);
    } catch (err) {
      console.warn("[nip05] lookup failed:", (err as Error).message);
    }
    return states;
  },

  /**
   * After a kind 0 was stored. The ingester sees the profiles of everybody
   * whose events pass through its relays; only people of this platform are
   * asked about before anyone looks at them.
   */
  async onProfileStored(pubkey: string, nip05: string): Promise<void> {
    try {
      const [row] = (await db.execute(
        sql`SELECT EXISTS (SELECT 1 FROM app.account_clients WHERE pubkey = ${pubkey})
                OR EXISTS (SELECT 1 FROM app.space_members WHERE pubkey = ${pubkey}) AS known`,
      )) as unknown as { known: boolean }[];
      if (row?.known) await this.statesFor([{ pubkey, nip05 }]);
    } catch (err) {
      console.warn("[nip05] could not note a new address:", (err as Error).message);
    }
  },

  /**
   * The addresses to ask about now. At most `perDomain` of one domain, so a
   * domain with many of them neither gets a burst nor holds up the others, and
   * the ones that failed before after the ones that did not.
   */
  async due(limit: number, perDomain: number): Promise<Nip05CheckRow[]> {
    const ranked = db.$with("ranked").as(
      db
        .select({
          ...getTableColumns(nip05Checks),
          nth: sql<number>`row_number() OVER (
            PARTITION BY ${nip05Checks.domain} ORDER BY ${nip05Checks.failures}, ${nip05Checks.dueAt})`.as("nth"),
        })
        .from(nip05Checks)
        .where(sql`${nip05Checks.wanted} AND ${nip05Checks.dueAt} <= now()`),
    );
    return db
      .with(ranked)
      .select()
      .from(ranked)
      .where(lte(ranked.nth, perDomain))
      .orderBy(ranked.failures, ranked.dueAt)
      .limit(limit);
  },

  /** Write down what a check found. Does nothing when the profile names
   *  another address by now. */
  async record(check: Nip05CheckRow, outcome: Nip05Outcome): Promise<void> {
    const now = Date.now();
    const found =
      outcome === "match"
        ? { state: "confirmed" as const, confirmedAt: new Date(now), failures: 0, dueAt: new Date(now + RECHECK_MS) }
        : {
            // No answer changes nothing: a confirmation ages (`currentState`),
            // a denial stands.
            ...(outcome === "denied" && { state: "mismatch" as const, confirmedAt: null }),
            failures: check.failures + 1,
            dueAt: new Date(now + Math.min(FIRST_RETRY_MS * RETRY_FACTOR ** check.failures, RECHECK_MS)),
          };
    await db
      .update(nip05Checks)
      .set({ ...found, wanted: false })
      .where(and(eq(nip05Checks.pubkey, check.pubkey), eq(nip05Checks.nip05, check.nip05)));
  },
};

/** Our own domains: whoever holds the name here, on each of them. */
async function lookUpOwn(claims: (Nip05Handle & { pubkey: string })[], states: Map<string, Nip05State>) {
  if (claims.length === 0) return;
  const held = await db
    .select({ pubkey: nip05Identities.pubkey, username: nip05Identities.username })
    .from(nip05Identities)
    .where(inArray(nip05Identities.pubkey, claims.map((c) => c.pubkey)));
  const nameOf = new Map(held.map((h) => [h.pubkey, h.username]));
  for (const { pubkey, local } of claims) states.set(pubkey, nameOf.get(pubkey) === local ? "confirmed" : "mismatch");
}

async function lookUpForeign(claims: ForeignClaim[], states: Map<string, Nip05State>) {
  if (claims.length === 0) return;
  const rows = await db.select().from(nip05Checks).where(inArray(nip05Checks.pubkey, claims.map((c) => c.pubkey)));
  const rowOf = new Map(rows.map((r) => [r.pubkey, r]));
  const now = Date.now();
  const never: ForeignClaim[] = [];
  const again: string[] = [];
  for (const claim of claims) {
    const row = rowOf.get(claim.pubkey);
    if (row?.nip05 !== claim.nip05) {
      never.push(claim);
      continue;
    }
    states.set(claim.pubkey, currentState(row, now));
    if (!row.wanted && row.dueAt.getTime() <= now) again.push(claim.pubkey);
  }
  if (never.length > 0) await askAbout(never);
  if (again.length > 0) await db.update(nip05Checks).set({ wanted: true }).where(inArray(nip05Checks.pubkey, again));
}

/** Note addresses nothing is known about. Only one the cached profile names
 *  right now is taken: a search document can be older than the profile. */
async function askAbout(claims: ForeignClaim[]) {
  const values = claims.map((c) => sql`(${c.pubkey}, ${c.nip05}, ${c.domain})`);
  await db.execute(
    sql`INSERT INTO app.nip05_checks (pubkey, nip05, domain)
        SELECT p.pubkey, p.nip05, v.domain
        FROM (VALUES ${sql.join(values, sql`, `)}) AS v (pubkey, nip05, domain)
        JOIN app.cached_profiles p ON p.pubkey = v.pubkey AND p.nip05 = v.nip05
        ORDER BY p.pubkey
        ON CONFLICT (pubkey) DO UPDATE
          SET nip05 = excluded.nip05, domain = excluded.domain, state = 'unknown', confirmed_at = NULL,
              failures = 0, due_at = now(), wanted = TRUE
          WHERE nip05_checks.nip05 <> excluded.nip05`,
  );
}
