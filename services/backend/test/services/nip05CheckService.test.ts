/**
 * What is known about the NIP-05 address of a profile, how long it is known
 * for, and which addresses are asked about: only ones somebody looked at, and
 * never more often than the waits say.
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
import { CONFIRMATION_LASTS_MS, nip05CheckService as service } from "../../src/services/nip05CheckService.js";
import { profileCacheService } from "../../src/services/profileCacheService.js";
import { LUNA, MARCUS } from "../helpers/testUsers.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const [OWN] = config.nip05Domains;
const pk = (n: number) => n.toString(16).padStart(64, "0");

afterEach(() => vi.restoreAllMocks());

async function cache(pubkey: string, nip05: string | null) {
  const row = { pubkey, nip05, fetchedAt: Date.now() };
  await db.insert(cachedProfiles).values(row).onConflictDoUpdate({ target: cachedProfiles.pubkey, set: row });
}

async function look(pubkey: string, nip05: string | null) {
  return (await service.statesFor([{ pubkey, nip05 }])).get(pubkey);
}

async function row(pubkey: string) {
  const [found] = await db.select().from(nip05Checks).where(eq(nip05Checks.pubkey, pubkey));
  return found;
}

const due = async (limit = 100, perDomain = 100) => (await service.due(limit, perDomain)).map((r) => r.pubkey);

/** Everything happened this much longer ago. */
async function pass(ms: number) {
  await db.update(nip05Checks).set({
    dueAt: sql`${nip05Checks.dueAt} - ${ms / 1000} * interval '1 second'`,
    confirmedAt: sql`${nip05Checks.confirmedAt} - ${ms / 1000} * interval '1 second'`,
  });
}

/** Look at a profile, and check it with this outcome. */
async function checked(pubkey: string, nip05: string, outcome: Nip05Outcome) {
  await look(pubkey, nip05);
  const [check] = await service.due(100, 100);
  expect(check?.pubkey).toBe(pubkey);
  await service.record(check, outcome);
  return look(pubkey, nip05);
}

describe("a claim nobody has checked", () => {
  it("is unknown, and is noted to be asked about", async () => {
    await cache(LUNA.pubkey, "luna@example.com");
    expect(await due()).toEqual([]);
    expect(await look(LUNA.pubkey, "luna@example.com")).toBe("unknown");
    expect(await due()).toEqual([LUNA.pubkey]);
  });

  it("is not noted when the profile names another address: a search document can be old", async () => {
    await cache(LUNA.pubkey, "luna@example.com");
    expect(await look(LUNA.pubkey, "old@example.com")).toBe("unknown");
    expect(await look(MARCUS.pubkey, "marcus@example.com")).toBe("unknown"); // not cached at all
    expect(await due()).toEqual([]);
  });

  it("is not asked about when no domain could confirm it", async () => {
    for (const claim of ["luna", "luna@localhost", "luna@10.0.0.1", "luna@example.com:8443"]) {
      await cache(LUNA.pubkey, claim);
      expect(await look(LUNA.pubkey, claim), claim).toBe("mismatch");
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
      expect(await look(LUNA.pubkey, `Luna@${domain}`)).toBe("confirmed");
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
    expect(await look(LUNA.pubkey, "luna@example.org")).toBe("unknown");
    expect(await row(LUNA.pubkey)).toMatchObject({ nip05: "luna@example.org", domain: "example.org", confirmedAt: null });
    expect(await due()).toEqual([LUNA.pubkey]);
  });

  it("is dropped when the address changed while the domain was asked", async () => {
    await cache(LUNA.pubkey, CLAIM);
    await look(LUNA.pubkey, CLAIM);
    const [check] = await service.due(1, 1);
    await cache(LUNA.pubkey, "ceo@example.org");
    await look(LUNA.pubkey, "ceo@example.org");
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

  it("does not outlast its week when nobody looked in the meantime", async () => {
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

  it("is not asked about before that, and only when somebody looks", async () => {
    await cache(LUNA.pubkey, CLAIM);
    await checked(LUNA.pubkey, CLAIM, "match");
    expect(await due()).toEqual([]);
    await pass(DAY + MINUTE);
    expect(await due()).toEqual([]);
    expect(await look(LUNA.pubkey, CLAIM)).toBe("confirmed");
    expect(await due()).toEqual([LUNA.pubkey]);
  });
});

describe("the ones to ask about", () => {
  it("are a few of each domain, those that failed before last", async () => {
    const claims = Array.from({ length: 12 }, (_, i) => ({ pubkey: pk(i + 1), nip05: `n${i}@${i < 9 ? "big" : "small"}.example` }));
    for (const c of claims) await cache(c.pubkey, c.nip05);
    await service.statesFor(claims);
    await db.update(nip05Checks).set({ failures: 2 }).where(eq(nip05Checks.pubkey, pk(10)));

    const rows = await service.due(100, 3);
    expect(rows.filter((r) => r.domain === "big.example")).toHaveLength(3);
    expect(rows.filter((r) => r.domain === "small.example")).toHaveLength(3);
    expect(rows.at(-1)?.pubkey).toBe(pk(10));
    expect(await service.due(4, 3)).toHaveLength(4);
  });
});

describe("a profile that was just stored", () => {
  const store = (pubkey: string, nip05: string, createdAt = 1) =>
    profileCacheService.upsert({ pubkey, createdAt, content: JSON.stringify({ name: "x", nip05 }) });

  it("is asked about before anyone looks when the person uses the platform", async () => {
    await db.insert(accountClients).values({ pubkey: LUNA.pubkey, client: "desktop", version: "1" });
    await db.insert(spaces).values({ id: "s", name: "s", hostRelay: "wss://r.example", createdAt: 1 });
    await db.insert(spaceMembers).values({ spaceId: "s", pubkey: MARCUS.pubkey });
    await store(LUNA.pubkey, "luna@example.com");
    await store(MARCUS.pubkey, "marcus@example.com");
    expect((await due()).sort()).toEqual([LUNA.pubkey, MARCUS.pubkey].sort());
  });

  it("is left alone when it is a stranger's: the ingester sees everybody's", async () => {
    await store(LUNA.pubkey, "luna@example.com");
    expect(await due()).toEqual([]);
  });

  it("starts over with a new address, and only then", async () => {
    await db.insert(accountClients).values({ pubkey: LUNA.pubkey, client: "desktop", version: "1" });
    await store(LUNA.pubkey, "luna@example.com", 1);
    await service.record((await service.due(1, 1))[0], "match");
    await store(LUNA.pubkey, "luna@example.com", 2);
    expect(await due()).toEqual([]);
    await store(LUNA.pubkey, "luna@example.org", 3);
    expect(await due()).toEqual([LUNA.pubkey]);
    // An older version of the profile that arrives late is not stored.
    await service.record((await service.due(1, 1))[0], "match");
    await store(LUNA.pubkey, "luna@example.com", 1);
    expect(await look(LUNA.pubkey, "luna@example.org")).toBe("confirmed");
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
