import { and, eq, inArray, lte, sql, type SQL } from "drizzle-orm";
import { db } from "../db/connection.js";
import { config } from "../config.js";
import { nip05Checks, nip05Identities, type Nip05State } from "../db/schema/nip05.js";
import { parseNip05, type Nip05Handle, type Nip05Outcome } from "../lib/nip05Check.js";
import { noteStopgap } from "../lib/stopgap.js";

/**
 * Whether the NIP-05 address in a profile is the person's own.
 *
 * An answer belongs to the pair (key, address): a changed address starts as
 * unknown. Addresses on our own domains are looked up in app.nip05_identities
 * when they are read. For every other one the domain is asked, by one backend
 * at a time (workers/nip05Checker.ts).
 *
 * Reading (`statesFor`) never has a domain asked: anybody can read, about any
 * number of people. A check takes somebody signed in with the address on their
 * screen (`askAbout`), each time one is due. The worker sees to the people of
 * this platform itself (`askAboutPlatform`).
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

type Nip05CheckRow = typeof nip05Checks.$inferSelect;
type Claim = { pubkey: string; nip05?: string | null };

export interface Nip05Known {
  state: Nip05State;
  /** A check is due, and nobody has asked for it. */
  due: boolean;
}

/** A check to make now. */
export type DueCheck = Pick<Nip05CheckRow, "pubkey" | "nip05" | "domain" | "failures">;

/** The places of one pass, kept for each of the three lines that wait. */
export interface Places {
  /** People of this platform. */
  platform: number;
  /** Confirmed addresses, which are asked about again. */
  confirmed: number;
  /** Everybody else. This line is as long as anybody likes to make it. */
  others: number;
}

const isOurs = (handle: Nip05Handle) => config.nip05Domains.includes(handle.domain);

/** What the limit per domain goes by. The owner of a domain has as many hosts
 *  below it as they like. */
const siteOf = (handle: Nip05Handle) => handle.domain.split(".").slice(-2).join(".");

/** Somebody who has used one of our apps, or is in a space. */
const isOfPlatform = (pubkey: SQL) =>
  sql`(EXISTS (SELECT 1 FROM app.account_clients a WHERE a.pubkey = ${pubkey})
    OR EXISTS (SELECT 1 FROM app.space_members m WHERE m.pubkey = ${pubkey}))`;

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
  async statesFor(profiles: readonly Claim[]): Promise<Map<string, Nip05Known>> {
    const known = new Map<string, Nip05Known>();
    const own: (Nip05Handle & { pubkey: string })[] = [];
    const foreign: { pubkey: string; nip05: string }[] = [];
    for (const { pubkey, nip05 } of profiles) {
      if (!nip05) continue;
      const handle = parseNip05(nip05);
      known.set(pubkey, { state: handle ? "unknown" : "mismatch", due: false });
      if (!handle) continue;
      if (isOurs(handle)) own.push({ ...handle, pubkey });
      else foreign.push({ pubkey, nip05 });
    }
    try {
      await Promise.all([lookUpOwn(own, known), lookUpForeign(foreign, known)]);
    } catch (err) {
      console.warn("[nip05] lookup failed:", (err as Error).message);
      noteStopgap();
    }
    return known;
  },

  /**
   * Have the addresses of these profiles checked, where that is due. Only one
   * the cached profile names right now is taken. Never throws.
   */
  async askAbout(profiles: readonly Claim[]): Promise<void> {
    const pubkeys: string[] = [];
    const values: SQL[] = [];
    for (const { pubkey, nip05 } of profiles) {
      const handle = nip05 ? parseNip05(nip05) : null;
      if (!handle || isOurs(handle)) continue;
      pubkeys.push(pubkey);
      values.push(sql`(${pubkey}, ${nip05}, ${siteOf(handle)})`);
    }
    if (values.length === 0) return;
    try {
      // A new address goes behind the ones that wait already: changing it
      // again and again gets nobody to the front.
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
      await db
        .update(nip05Checks)
        .set({ wanted: true })
        .where(and(inArray(nip05Checks.pubkey, pubkeys), eq(nip05Checks.wanted, false), lte(nip05Checks.dueAt, sql`now()`)));
    } catch (err) {
      console.warn("[nip05] could not note an address:", (err as Error).message);
    }
  },

  /**
   * The same for everybody of this platform, whether anyone looks at them or
   * not. The profile cache holds many more people: whoever's events pass
   * through the relays that are read.
   */
  async askAboutPlatform(): Promise<void> {
    const people = (await db.execute(
      sql`SELECT p.pubkey, p.nip05
          FROM app.cached_profiles p
          LEFT JOIN app.nip05_checks c ON c.pubkey = p.pubkey AND c.nip05 = p.nip05
          WHERE p.nip05 <> '' AND ${isOfPlatform(sql`p.pubkey`)}
            AND (c.pubkey IS NULL OR (NOT c.wanted AND c.due_at <= now()))`,
    )) as unknown as Claim[];
    for (let i = 0; i < people.length; i += 500) await this.askAbout(people.slice(i, i + 500));
  },

  /**
   * The checks of one pass. Each line has its places, and what one leaves free
   * goes to the others in the order of `Places`: however many addresses
   * somebody has put into the last line, the first two get their turn. Within a
   * line every domain gets one before any gets a second, at most `perDomain` in
   * all, and whoever waits longest is first.
   */
  async due(places: Places, perDomain: number): Promise<DueCheck[]> {
    const { platform, confirmed, others } = places;
    const rows = await db.execute(
      sql`WITH waiting AS (
            SELECT c.pubkey, c.nip05, c.domain, c.failures, c.due_at,
                   CASE WHEN ${isOfPlatform(sql`c.pubkey`)} THEN 1 WHEN c.state = 'confirmed' THEN 2 ELSE 3 END AS line
            FROM app.nip05_checks c
            WHERE c.wanted AND c.due_at <= now()
          ), by_domain AS (
            SELECT *, row_number() OVER (PARTITION BY domain ORDER BY line, due_at) AS nth FROM waiting
          ), in_line AS (
            SELECT *, row_number() OVER (PARTITION BY line ORDER BY nth, due_at) AS place
            FROM by_domain WHERE nth <= ${perDomain}
          )
          SELECT pubkey, nip05, domain, failures FROM in_line
          ORDER BY place > CASE line WHEN 1 THEN ${platform}::int WHEN 2 THEN ${confirmed}::int ELSE ${others}::int END,
                   line, place
          LIMIT ${platform + confirmed + others}`,
    );
    return rows as unknown as DueCheck[];
  },

  /** Write down what a check found. Does nothing when the profile names
   *  another address by now. */
  async record(check: DueCheck, outcome: Nip05Outcome): Promise<void> {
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
async function lookUpOwn(claims: (Nip05Handle & { pubkey: string })[], known: Map<string, Nip05Known>) {
  if (claims.length === 0) return;
  const held = await db
    .select({ pubkey: nip05Identities.pubkey, username: nip05Identities.username })
    .from(nip05Identities)
    .where(inArray(nip05Identities.pubkey, claims.map((c) => c.pubkey)));
  const nameOf = new Map(held.map((h) => [h.pubkey, h.username]));
  for (const { pubkey, local } of claims) {
    known.set(pubkey, { state: nameOf.get(pubkey) === local ? "confirmed" : "mismatch", due: false });
  }
}

async function lookUpForeign(claims: { pubkey: string; nip05: string }[], known: Map<string, Nip05Known>) {
  if (claims.length === 0) return;
  const rows = await db.select().from(nip05Checks).where(inArray(nip05Checks.pubkey, claims.map((c) => c.pubkey)));
  const rowOf = new Map(rows.map((r) => [r.pubkey, r]));
  const now = Date.now();
  for (const { pubkey, nip05 } of claims) {
    const row = rowOf.get(pubkey);
    known.set(
      pubkey,
      row?.nip05 === nip05
        ? { state: currentState(row, now), due: !row.wanted && row.dueAt.getTime() <= now }
        : { state: "unknown", due: true },
    );
  }
}
