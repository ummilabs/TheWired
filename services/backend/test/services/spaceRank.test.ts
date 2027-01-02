/**
 * The SQL rank condition (services/spaceRank.ts) answers exactly like
 * permissionService.checkHierarchy, for everyone against everyone: it decides
 * who sees a report, the other who may act on the person.
 */
import { describe, it, expect } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { memberRoles } from "../../src/db/schema/members.js";
import { spaceRoles } from "../../src/db/schema/permissions.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { permissionService } from "../../src/services/permissionService.js";
import { outranks, outranksHeld, rankHeld } from "../../src/services/spaceRank.js";

const SPACE = "rank-space";
const OTHER = "rank-other";
const pk = (n: number) => n.toString(16).padStart(64, "0");

/** Who holds which roles in SPACE. The lower the position, the higher the rank. */
const PEOPLE: Record<string, string[]> = {
  creator: [],
  headAdmin: ["head"],
  admin: ["admin"],
  topMod: ["top"],
  mod: ["mod"],
  otherMod: ["mod", "member"],
  // A regular member who also holds an admin role placed below the moderators.
  lowAdmin: ["member", "low-admin"],
  member: ["member"],
  nobody: [],
  /** Runs the other space, and holds nothing here. */
  stranger: [],
};
const names = Object.keys(PEOPLE);
const pubkey = (name: string) => pk(names.indexOf(name) + 1);

async function seed() {
  for (const id of [SPACE, OTHER]) {
    await db.insert(spaces).values({ id, name: id, hostRelay: "wss://relay.test", creatorPubkey: id === SPACE ? pubkey("creator") : pubkey("stranger"), createdAt: 1 });
  }
  const role = (id: string, position: number, isAdmin = false, spaceId = SPACE) => ({ id, spaceId, name: id, position, isAdmin });
  await db.insert(spaceRoles).values([
    role("head", 0, true), role("admin", 1, true), role("top", 2), role("mod", 3), role("low-admin", 4, true), role("member", 5),
    role("foreign", 0, true, OTHER),
  ]);
  const held = names.flatMap((n) => PEOPLE[n].map((roleId) => ({ spaceId: SPACE, pubkey: pubkey(n), roleId })));
  await db.insert(memberRoles).values([...held, { spaceId: OTHER, pubkey: pubkey("stranger"), roleId: "foreign" }]);
}

const bySql = async (space: string, actor: string, target: string) =>
  ((await db.execute(sql`SELECT ${outranks(space, actor, target)} AS yes`)) as unknown as Array<{ yes: boolean }>)[0].yes;

describe("outranks", () => {
  it("agrees with checkHierarchy for every pair", async () => {
    await seed();
    let allowed = 0;
    for (const actor of names) {
      for (const target of names) {
        const expected = (await permissionService.checkHierarchy(SPACE, pubkey(actor), pubkey(target))).allowed;
        expect(await bySql(SPACE, pubkey(actor), pubkey(target)), `${actor} over ${target}`).toBe(expected);
        if (expected) allowed++;
      }
    }
    // Not vacuous: some of these pairs do outrank each other.
    expect(allowed).toBeGreaterThan(20);
    expect(await bySql(SPACE, pubkey("lowAdmin"), pubkey("mod"))).toBe(false);
    expect(await bySql(SPACE, pubkey("mod"), pubkey("lowAdmin"))).toBe(false);
    expect(await bySql(SPACE, pubkey("stranger"), pubkey("member"))).toBe(false);
  });

  it("takes columns, and says nobody but the creator outranks anyone in a space without roles", async () => {
    await seed();
    await db.execute(sql`DELETE FROM app.member_roles WHERE space_id = ${SPACE}`);
    const rows = (await db.execute(
      sql`SELECT a.pk AS actor, t.pk AS target FROM UNNEST(ARRAY[${sql.join(names.map((n) => sql`${pubkey(n)}`), sql`, `)}]::text[]) a(pk),
            UNNEST(ARRAY[${sql.join(names.map((n) => sql`${pubkey(n)}`), sql`, `)}]::text[]) t(pk)
          WHERE ${outranks(SPACE, sql`a.pk`, sql`t.pk`)}`,
    )) as unknown as Array<{ actor: string; target: string }>;
    expect(rows).toHaveLength(names.length - 1);
    expect(new Set(rows.map((r) => r.actor))).toEqual(new Set([pubkey("creator")]));
  });
});

describe("outranksHeld", () => {
  const results: Array<[string, string, boolean]> = [];
  const overHeld = async (actor: string, rank: unknown) =>
    ((await db.execute(sql`SELECT ${outranksHeld(SPACE, actor, sql`${JSON.stringify(rank)}::jsonb`)} AS yes`)) as unknown as Array<{
      yes: boolean;
    }>)[0].yes;

  it("answers for a rank that was kept as outranks does for whoever holds it", async () => {
    await seed();
    let allowed = 0;
    for (const target of names.filter((n) => n !== "creator")) {
      const kept = await rankHeld(db, SPACE, pubkey(target));
      // Kept, their roles gone: as after a ban.
      await db.execute(sql`DELETE FROM app.member_roles WHERE space_id = ${SPACE} AND pubkey = ${pubkey(target)}`);
      for (const actor of names.filter((n) => n !== target)) {
        const then = await overHeld(pubkey(actor), kept);
        results.push([actor, target, then]);
        if (then) allowed++;
      }
      const back = PEOPLE[target].map((roleId) => ({ spaceId: SPACE, pubkey: pubkey(target), roleId }));
      if (back.length > 0) await db.insert(memberRoles).values(back);
    }
    for (const [actor, target, then] of results) {
      expect(then, `${actor} over ${target}`).toBe(await bySql(SPACE, pubkey(actor), pubkey(target)));
    }
    expect(allowed).toBeGreaterThan(20);
  });

  it("says no, except to the creator, where nothing was kept or the role is gone", async () => {
    await seed();
    for (const rank of [null, "mod", {}, { role: "no-such-role", admin: false }, { role: "foreign", admin: false }, { role: "member" }]) {
      expect(await overHeld(pubkey("headAdmin"), rank), JSON.stringify(rank)).toBe(false);
      expect(await overHeld(pubkey("creator"), rank), JSON.stringify(rank)).toBe(true);
    }
    const none = ((await db.execute(sql`SELECT ${outranksHeld(SPACE, pubkey("headAdmin"), sql`NULL::jsonb`)} AS yes`)) as unknown as Array<{ yes: boolean }>)[0];
    expect(none.yes).toBe(false);
    // An admin's rank is above everyone who isn't one, wherever their own role stands.
    expect(await overHeld(pubkey("topMod"), { role: "low-admin", admin: true })).toBe(false);
    expect(await overHeld(pubkey("admin"), { role: "low-admin", admin: true })).toBe(true);
  });
});

