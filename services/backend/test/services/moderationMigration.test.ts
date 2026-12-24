/**
 * Migration 0046 against data written before it: people banned twice, roles
 * added under the default one, two roles in one place, roles left behind by a
 * kick. The file is applied to the live schema again, so it also has to be safe
 * to repeat.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect, beforeEach } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { bans } from "../../src/db/schema/moderation.js";
import { memberRoles, spaceMembers } from "../../src/db/schema/members.js";
import { spaceRoles } from "../../src/db/schema/permissions.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { LUNA, MARCUS, ZARA } from "../helpers/testUsers.js";

const file = readFileSync(resolve(process.cwd(), "src/db/migrations/0046_space_moderation.sql"), "utf-8");
const apply = () => db.execute(sql.raw(file));

beforeEach(async () => {
  await db.insert(spaces).values(
    ["one", "two"].map((id) => ({ id, name: id, hostRelay: "wss://relay.example.com", creatorPubkey: LUNA.pubkey, createdAt: 1_700_000_000 })),
  );
});

describe("0046_space_moderation.sql", () => {
  it("keeps the strictest of someone's bans, per space", async () => {
    await db.execute(sql`DROP INDEX app.bans_space_pubkey_key`);
    const row = (id: string, spaceId: string, pubkey: string, expiresAt: number | null) => ({ id, spaceId, pubkey, bannedBy: LUNA.pubkey, expiresAt });
    await db.insert(bans).values([
      row("timed", "one", ZARA.pubkey, 2_000_000_000),
      row("forever", "one", ZARA.pubkey, null),
      row("short", "one", MARCUS.pubkey, 1_900_000_000),
      row("long", "one", MARCUS.pubkey, 2_100_000_000),
      row("elsewhere", "two", ZARA.pubkey, 1_900_000_000),
    ]);
    await apply();
    await apply();
    expect((await db.select().from(bans)).map((b) => b.id).sort()).toEqual(["elsewhere", "forever", "long"]);
    await expect(db.insert(bans).values(row("again", "one", ZARA.pubkey, null))).rejects.toThrow();
  });

  it("puts the default role last and gives each role its own place, in the order they had", async () => {
    const role = (id: string, spaceId: string, position: number, extra: object = {}) => ({ id, spaceId, name: id, position, ...extra });
    await db.insert(spaceRoles).values([
      role("admin", "one", 0, { isAdmin: true }),
      role("member", "one", 1, { isDefault: true }),
      role("mod", "one", 2),
      role("dj-old", "one", 3, { createdAt: new Date(1_700_000_000_000) }),
      role("dj-new", "one", 3, { createdAt: new Date(1_800_000_000_000) }),
      role("two-admin", "two", 0, { isAdmin: true }),
      role("two-member", "two", 1, { isDefault: true }),
    ]);
    await apply();
    await apply();
    const order = async (id: string) =>
      (await db.select().from(spaceRoles).where(eq(spaceRoles.spaceId, id)).orderBy(asc(spaceRoles.position))).map((r) => [r.id, r.position]);
    expect(await order("one")).toEqual([["admin", 0], ["mod", 1], ["dj-old", 2], ["dj-new", 3], ["member", 4]]);
    expect(await order("two")).toEqual([["two-admin", 0], ["two-member", 1]]);
  });

  it("clears the roles of people who were kicked, not a member's nor the creator's", async () => {
    await db.insert(spaceRoles).values({ id: "mod", spaceId: "one", name: "mod", position: 0 });
    await db.insert(spaceMembers).values({ spaceId: "one", pubkey: MARCUS.pubkey });
    // LUNA made the space and has no membership row; ZARA was kicked.
    await db.insert(memberRoles).values([LUNA, MARCUS, ZARA].map((p) => ({ spaceId: "one", pubkey: p.pubkey, roleId: "mod" })));
    await apply();
    const left = (await db.select().from(memberRoles)).map((r) => r.pubkey).sort();
    expect(left).toEqual([LUNA.pubkey, MARCUS.pubkey].sort());
  });
});
