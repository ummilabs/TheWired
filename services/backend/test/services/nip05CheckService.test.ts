/**
 * What is known about the NIP-05 address of a profile, how long it is known
 * for, and which addresses are checked: those of this platform's people and
 * those somebody asked for, never more often than the waits say, and nobody
 * can keep the others from their turn.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { config } from "../../src/config.js";
import { accountClients } from "../../src/db/schema/accountClients.js";
import { spaceMembers } from "../../src/db/schema/members.js";
import { nip05Checks, nip05Identities } from "../../src/db/schema/nip05.js";
import { cachedProfiles } from "../../src/db/schema/profiles.js";
import { spaces } from "../../src/db/schema/spaces.js";
import type { Nip05Outcome } from "../../src/lib/nip05Check.js";
import { CONFIRMATION_LASTS_MS, nip05CheckService as service, type Places } from "../../src/services/nip05CheckService.js";
import { LUNA, MARCUS, SAGE, ZARA } from "../helpers/testUsers.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const [OWN] = config.nip05Domains;
const pk = (n: number) => n.toString(16).padStart(64, "0");

afterEach(() => vi.restoreAllMocks());

async function cache(pubkey: string, nip05: string | null) {
  const row = { pubkey, nip05, fetchedAt: Date.now() };
  await db.insert(cachedProfiles).values(row).onConflictDoUpdate({ target: cachedProfiles.pubkey, set: row });
}

const read = async (pubkey: string, nip05: string | null) => (await service.statesFor([{ pubkey, nip05 }])).get(pubkey);
const look = async (pubkey: string, nip05: string | null) => (await read(pubkey, nip05))?.state;
const ask = (pubkey: string, nip05: string) => service.askAbout([{ pubkey, nip05 }]);

async function row(pubkey: string) {
  const [found] = await db.select().from(nip05Checks).where(eq(nip05Checks.pubkey, pubkey));
  return found;
}

const ALL: Places = { platform: 100, confirmed: 100, others: 100 };
const due = async (places = ALL, perDomain = 100) => (await service.due(places, perDomain)).map((r) => r.pubkey);

/** Make somebody a person of this platform, in one of the two ways. */
const signIn = (pubkey: string) => db.insert(accountClients).values({ pubkey, client: "desktop", version: "1" });
async function join(pubkey: string) {
  await db.insert(spaces).values({ id: "s", name: "s", hostRelay: "wss://r.example", createdAt: 1 }).onConflictDoNothing();
  await db.insert(spaceMembers).values({ spaceId: "s", pubkey });
}

/** Everything happened this much longer ago, and a second more: the database
 *  may run on a clock of its own, a little behind the one of this process. */
async function pass(ms: number) {
  const seconds = ms / 1000 + 1;
  await db.update(nip05Checks).set({
    dueAt: sql`${nip05Checks.dueAt} - ${seconds} * interval '1 second'`,
    confirmedAt: sql`${nip05Checks.confirmedAt} - ${seconds} * interval '1 second'`,
  });
}

/** Ask about a profile, and check it with this outcome. */
async function checked(pubkey: string, nip05: string, outcome: Nip05Outcome) {
  await ask(pubkey, nip05);
  const [check] = await service.due(ALL, 100);
  expect(check?.pubkey).toBe(pubkey);
  await service.record(check, outcome);
  return look(pubkey, nip05);
}

describe("a claim nobody has checked", () => {
  it("is unknown, and is not checked because somebody read that", async () => {
    await cache(LUNA.pubkey, "luna@example.com");
    for (let i = 0; i < 2; i++) expect(await read(LUNA.pubkey, "luna@example.com")).toEqual({ state: "unknown", due: true });
    expect(await due()).toEqual([]);
    expect(await row(LUNA.pubkey)).toBeUndefined();
  });

  it("is checked once somebody asks for it", async () => {
    await cache(LUNA.pubkey, "luna@example.com");
    await ask(LUNA.pubkey, "luna@example.com");
    expect(await read(LUNA.pubkey, "luna@example.com")).toEqual({ state: "unknown", due: false });
    expect(await due()).toEqual([LUNA.pubkey]);
  });

  it("is left alone when the profile names another address by now", async () => {
    await cache(LUNA.pubkey, "luna@example.com");
    await ask(LUNA.pubkey, "old@example.com");
    await ask(MARCUS.pubkey, "marcus@example.com"); // not cached at all
    expect(await due()).toEqual([]);
  });

  it("does not match, without a check, when no domain could confirm it", async () => {
    for (const claim of ["luna", "luna@localhost", "luna@10.0.0.1", "luna@example.com:8443"]) {
      await cache(LUNA.pubkey, claim);
      await ask(LUNA.pubkey, claim);
      expect(await read(LUNA.pubkey, claim), claim).toEqual({ state: "mismatch", due: false });
    }
    expect(await due()).toEqual([]);
  });

  it("has no state without an address", async () => {
    expect(await look(LUNA.pubkey, null)).toBeUndefined();
    expect(await look(LUNA.pubkey, "")).toBeUndefined();
  });
});

describe("our own domains", () => {
  it("are answered from the names we gave out, without asking anybody", async () => {
    await db.insert(nip05Identities).values({ username: "luna", pubkey: LUNA.pubkey });
    for (const domain of config.nip05Domains) {
      await cache(LUNA.pubkey, `Luna@${domain}`);
      await ask(LUNA.pubkey, `Luna@${domain}`);
      expect(await read(LUNA.pubkey, `Luna@${domain}`)).toEqual({ state: "confirmed", due: false });
    }
    await cache(MARCUS.pubkey, `luna@${OWN}`);
    expect(await look(MARCUS.pubkey, `luna@${OWN}`)).toBe("mismatch");
    expect(await look(LUNA.pubkey, `support@${OWN}`)).toBe("mismatch");
    expect(await due()).toEqual([]);
  });

  it("follow a name that was given up at once", async () => {
    await db.insert(nip05Identities).values({ username: "luna", pubkey: LUNA.pubkey });
    expect(await look(LUNA.pubkey, `luna@${OWN}`)).toBe("confirmed");
    await db.delete(nip05Identities);
    expect(await look(LUNA.pubkey, `luna@${OWN}`)).toBe("mismatch");
  });
});

describe("what a check found", () => {
  const CLAIM = "luna@example.com";

  it("belongs to that address: a changed one starts as unknown", async () => {
    await cache(LUNA.pubkey, CLAIM);
    expect(await checked(LUNA.pubkey, CLAIM, "match")).toBe("confirmed");
    await cache(LUNA.pubkey, "luna@example.org");
    expect(await read(LUNA.pubkey, "luna@example.org")).toEqual({ state: "unknown", due: true });
    await ask(LUNA.pubkey, "luna@example.org");
    expect(await row(LUNA.pubkey)).toMatchObject({ nip05: "luna@example.org", domain: "example.org", confirmedAt: null });
    expect(await due()).toEqual([LUNA.pubkey]);
  });

  it("is dropped when the address changed while the domain was asked", async () => {
    await cache(LUNA.pubkey, CLAIM);
    await ask(LUNA.pubkey, CLAIM);
    const [check] = await service.due(ALL, 1);
    await cache(LUNA.pubkey, "ceo@example.org");
    await ask(LUNA.pubkey, "ceo@example.org");
    await service.record(check, "match");
    expect(await look(LUNA.pubkey, "ceo@example.org")).toBe("unknown");
    expect(await due()).toEqual([LUNA.pubkey]);
  });

  it("denies at once, an address that was confirmed too", async () => {
    await cache(LUNA.pubkey, CLAIM);
    expect(await checked(LUNA.pubkey, CLAIM, "denied")).toBe("mismatch");
    await pass(DAY);
    expect(await checked(LUNA.pubkey, CLAIM, "match")).toBe("confirmed");
    await pass(DAY);
    expect(await checked(LUNA.pubkey, CLAIM, "denied")).toBe("mismatch");
  });

  it("keeps a confirmation for seven days when the server does not answer, and never denies for that", async () => {
    await cache(LUNA.pubkey, CLAIM);
    await checked(LUNA.pubkey, CLAIM, "match");
    for (let day = 1; day <= 6; day++) {
      await pass(DAY);
      expect(await checked(LUNA.pubkey, CLAIM, "unreachable"), `day ${day}`).toBe("confirmed");
    }
    await pass(DAY);
    expect(await checked(LUNA.pubkey, CLAIM, "unreachable")).toBe("unknown");
    await pass(DAY);
    expect(await checked(LUNA.pubkey, CLAIM, "match")).toBe("confirmed");
  });

  it("does not outlast its week when nobody asked in the meantime", async () => {
    await cache(LUNA.pubkey, CLAIM);
    await checked(LUNA.pubkey, CLAIM, "match");
    await pass(CONFIRMATION_LASTS_MS - MINUTE);
    expect(await look(LUNA.pubkey, CLAIM)).toBe("confirmed");
    await pass(2 * MINUTE);
    expect(await look(LUNA.pubkey, CLAIM)).toBe("unknown");
  });

  it("leaves a denial standing when the server stops answering", async () => {
    await cache(LUNA.pubkey, CLAIM);
    await checked(LUNA.pubkey, CLAIM, "denied");
    await pass(DAY);
    expect(await checked(LUNA.pubkey, CLAIM, "unreachable")).toBe("mismatch");
  });

  it("goes away with the cached profile", async () => {
    await cache(LUNA.pubkey, CLAIM);
    await checked(LUNA.pubkey, CLAIM, "match");
    await db.delete(cachedProfiles).where(eq(cachedProfiles.pubkey, LUNA.pubkey));
    expect(await row(LUNA.pubkey)).toBeUndefined();
  });
});

describe("when an address is asked about again", () => {
  const CLAIM = "luna@example.com";
  const waitOf = async () => Math.round(((await row(LUNA.pubkey)).dueAt.getTime() - Date.now()) / MINUTE);

  it("waits a day after a confirmation, and longer each time after anything else", async () => {
    await cache(LUNA.pubkey, CLAIM);
    for (const outcome of ["unreachable", "denied"] as const) {
      await checked(LUNA.pubkey, CLAIM, "match");
      expect(await waitOf()).toBe(DAY / MINUTE);
      const waits: number[] = [];
      for (let i = 0; i < 8; i++) {
        await pass(DAY);
        await checked(LUNA.pubkey, CLAIM, outcome);
        waits.push(await waitOf());
      }
      expect(waits).toEqual([5, 15, 45, 135, 405, 1215, 1440, 1440]);
      await pass(DAY);
    }
  });

  it("is not checked before that, and only when somebody asks for it", async () => {
    await cache(LUNA.pubkey, CLAIM);
    await checked(LUNA.pubkey, CLAIM, "match");
    await ask(LUNA.pubkey, CLAIM);
    expect(await read(LUNA.pubkey, CLAIM)).toEqual({ state: "confirmed", due: false });
    await pass(DAY + MINUTE);
    expect(await read(LUNA.pubkey, CLAIM)).toEqual({ state: "confirmed", due: true });
    expect(await due()).toEqual([]);
    await ask(LUNA.pubkey, CLAIM);
    expect(await read(LUNA.pubkey, CLAIM)).toEqual({ state: "confirmed", due: false });
    expect(await due()).toEqual([LUNA.pubkey]);
  });
});

describe("a person of this platform", () => {
  it("is checked without anybody asking, and again when that is due", async () => {
    await cache(LUNA.pubkey, "luna@example.com");
    await cache(MARCUS.pubkey, "marcus@example.com");
    await cache(SAGE.pubkey, "sage@example.com"); // a stranger
    await cache(ZARA.pubkey, `zara@${OWN}`);
    for (const { pubkey } of [LUNA, ZARA]) await signIn(pubkey);
    await join(MARCUS.pubkey);

    await service.askAboutPlatform();
    expect((await due()).sort()).toEqual([LUNA.pubkey, MARCUS.pubkey].sort());

    for (const check of await service.due(ALL, 100)) await service.record(check, "match");
    await service.askAboutPlatform();
    expect(await due()).toEqual([]);
    await pass(DAY + MINUTE);
    await cache(MARCUS.pubkey, "marcus@example.org");
    await service.askAboutPlatform();
    expect((await due()).sort()).toEqual([LUNA.pubkey, MARCUS.pubkey].sort());
    expect(await look(LUNA.pubkey, "luna@example.com")).toBe("confirmed");
    expect(await look(MARCUS.pubkey, "marcus@example.org")).toBe("unknown");
  });
});

describe("the checks of one pass", () => {
  /** Addresses that wait, the first one longest. */
  async function waiting(claims: { nip05: string; confirmed?: boolean; here?: boolean }[], from = 1) {
    for (const [i, { nip05, confirmed, here }] of claims.entries()) {
      const pubkey = pk(from + i);
      await cache(pubkey, nip05);
      if (here) await signIn(pubkey);
      await ask(pubkey, nip05);
      await db
        .update(nip05Checks)
        .set({
          dueAt: new Date(Date.now() - (1000 - from - i) * 1000),
          ...(confirmed && { state: "confirmed", confirmedAt: new Date() }),
        })
        .where(eq(nip05Checks.pubkey, pubkey));
    }
  }
  const names = async (places: Places, perDomain = 100) =>
    (await service.due(places, perDomain)).map((r) => r.nip05.split("@")[0]);
  const some = (n: number, name: string, more = {}) =>
    Array.from({ length: n }, (_, i) => ({ nip05: `${name}${i}@${name}${i}.example`, ...more }));

  it("keep places for people of this platform and for confirmed addresses, however many wait before them", async () => {
    await waiting([...some(30, "x"), ...some(6, "c", { confirmed: true }), ...some(6, "p", { here: true })]);
    const pass = await names({ platform: 4, confirmed: 2, others: 2 });
    expect(pass).toEqual(["p0", "p1", "p2", "p3", "c0", "c1", "x0", "x1"]);
    // And for the others, however many of the first two wait.
    await waiting([...some(30, "q", { here: true }), ...some(30, "d", { confirmed: true })], 100);
    expect((await names({ platform: 4, confirmed: 2, others: 2 })).slice(-2)).toEqual(["x0", "x1"]);
  });

  it("use the places another line leaves free", async () => {
    await waiting([...some(30, "x"), ...some(1, "c", { confirmed: true }), ...some(1, "p", { here: true })]);
    expect(await names({ platform: 4, confirmed: 2, others: 2 })).toEqual(["p0", "c0", "x0", "x1", "x2", "x3", "x4", "x5"]);
  });

  it("are a few of each domain, whatever stands before its last two labels", async () => {
    await waiting([
      ...Array.from({ length: 9 }, (_, i) => ({ nip05: `big${i}@h${i}.a${i}.big.example` })),
      ...some(3, "p", { here: true }).map((c, i) => ({ ...c, nip05: `p${i}@big.example` })),
      ...some(2, "x"),
    ]);
    // Its people of this platform come first.
    expect((await names(ALL, 4)).sort()).toEqual(["big0", "p0", "p1", "p2", "x0", "x1"]);
  });

  it("ask every domain once before any of them twice", async () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ nip05: `big${i}@big.example` }));
    await waiting([...many, ...some(3, "x")]);
    expect(await names({ platform: 0, confirmed: 0, others: 5 })).toEqual(["big0", "x0", "x1", "x2", "big1"]);
  });

  it("take an address that changed after the ones that wait, those that failed too", async () => {
    await waiting([{ nip05: "changes@a.example" }, { nip05: "failed@b.example" }, { nip05: "new@c.example" }]);
    await db.update(nip05Checks).set({ failures: 3 }).where(eq(nip05Checks.pubkey, pk(2)));
    expect(await names(ALL)).toEqual(["changes", "failed", "new"]);
    await cache(pk(1), "changed@a.example");
    await ask(pk(1), "changed@a.example");
    expect(await names(ALL)).toEqual(["failed", "new", "changed"]);
  });
});

it("answers unknown when the database fails", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(db, "select").mockImplementation(() => {
    throw new Error("down");
  });
  expect(await look(LUNA.pubkey, "luna@example.com")).toBe("unknown");
  expect(await look(LUNA.pubkey, `luna@${OWN}`)).toBe("unknown");
});
