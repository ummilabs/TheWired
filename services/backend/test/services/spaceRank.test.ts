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
import { outranks } from "../../src/services/spaceRank.js";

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
