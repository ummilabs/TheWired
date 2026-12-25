/**
 * The zaps of a space and what they do to its place. Who counts and what a
 * receipt has to prove is in engagement.test.ts, the formula in
 * test/lib/ranking/spaces.test.ts.
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { bans } from "../../src/db/schema/moderation.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { TRENDING } from "../../src/lib/ranking/params.js";
import { discoveryService } from "../../src/services/discoveryService.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { act, people, stranger, zap, zapRequest, type Person } from "../helpers/people.js";
import { resetRelayModeration } from "../helpers/relayEvents.js";

const NOW = Math.floor(Date.now() / 1000);

async function seedSpace(id: string, opts: { listed?: boolean; members?: number } = {}) {
  await db.insert(spaces).values({
    id,
    hostRelay: "wss://relay.test.com",
    name: `Space ${id}`,
    listed: opts.listed ?? true,
    memberCount: opts.members ?? 0,
    createdAt: Date.now() - 900 * 86_400_000,
  });
}
const post = async (who: Person, ...spaceIds: string[]) =>
  (await act(who, 1, spaceIds.map((id) => ["h", id]), `post ${Math.random()}`)).id;

async function readSpace(id: string) {
  const [row] = await db.select().from(spaces).where(eq(spaces.id, id));
  return row;
}
/** [people, sats] after a fresh rollup. */
async function zapsOf(id: string): Promise<[number, number]> {
  await discoveryService.rollupSpaceZaps();
  const row = await readSpace(id);
  return [row.zapCount24h, row.zapSats24h];
}

const clean = async () => {
  await db.execute(sql`DELETE FROM relay.events`);
  await resetRelayModeration();
  suspensionService.invalidate();
};
beforeEach(clean);
afterAll(clean);

describe("the zaps of a space", () => {
  it("are the people who zapped something in it, and what they paid", async () => {
    await seedSpace("a");
    await seedSpace("b");
    const [author, x, y] = await people(3);
    const first = await post(author, "a");
    const second = await post(author, "a");
    const elsewhere = await post(author, "b");
    await zap(x, first, { sats: 100 });
    await zap(x, second, { sats: 50 });
    await zap(y, first, { sats: 200 });
    await zap(x, elsewhere, { sats: 21 });
    expect(await zapsOf("a")).toEqual([2, 350]);
    expect(await zapsOf("b")).toEqual([1, 21]);
  });

  it("count for every space a post is shared into, and for none when it is in none", async () => {
    for (const id of ["a", "b", "c"]) await seedSpace(id);
    const [author, fan] = await people(2);
    await zap(fan, await post(author, "a", "b"), { sats: 100 });
    await zap(fan, await post(author), { sats: 999 });
    expect(await zapsOf("a")).toEqual([1, 100]);
    expect(await zapsOf("b")).toEqual([1, 100]);
    expect(await zapsOf("c")).toEqual([0, 0]);
  });

  it("follow a track in a space to its current version", async () => {
    await seedSpace("a");
    const [author, fan] = await people(2);
    const tags = [["d", "song"], ["h", "a"]];
    const old = await act(author, 31683, tags, "", NOW - 500);
    await act(author, 31683, tags, "remastered", NOW - 100);
    await zap(fan, old.id, { target: [["e", old.id], ["a", `31683:${author.pubkey}:song`]], sats: 70 });
    expect(await zapsOf("a")).toEqual([1, 70]);
  });

  it("go back to nothing a day later", async () => {
    await seedSpace("a");
    const [author, fan] = await people(2);
    const id = await post(author, "a");
    await zap(fan, id, { at: NOW - 2 * 86_400, receivedAt: NOW - 2 * 86_400 });
    await db.update(spaces).set({ zapCount24h: 7, zapSats24h: 700 }).where(eq(spaces.id, "a"));
    expect(await zapsOf("a")).toEqual([0, 0]);
  });

  it("are not those of new keys, of the author, or of a receipt that comes again", async () => {
    await seedSpace("a");
    const [author, fan] = await people(2);
    const id = await post(author, "a");
    for (let i = 0; i < 10; i++) await zap(stranger(), id, { sats: 1000 });
    await zap(author, id, { sats: 1000 });
    expect(await zapsOf("a")).toEqual([0, 0]);

    const request = zapRequest(fan, id);
    for (let i = 0; i < 3; i++) await zap(fan, id, { request });
    expect(await zapsOf("a")).toEqual([1, 100]);
  });

  it("are added up in full, however much one person paid", async () => {
    await seedSpace("a");
    const [author, whale] = await people(2);
    const much = 10 * TRENDING.sats.perPerson;
    await zap(whale, await post(author, "a"), { sats: much });
    await zap(whale, await post(author, "a"), { sats: much });
    expect(await zapsOf("a")).toEqual([1, 2 * much]);
    // Thirty bitcoin: more than a 32-bit number holds.
    await zap(whale, await post(author, "a"), { sats: 3_000_000_000 });
    expect(await zapsOf("a")).toEqual([1, 2 * much + 3_000_000_000]);
  });

  it("count once for a post that names the space twice", async () => {
    await seedSpace("a");
    const [author, fan] = await people(2);
    await zap(fan, await post(author, "a", "a"), { sats: 100 });
    expect(await zapsOf("a")).toEqual([1, 100]);
  });

  it("leave out who is banned from the space, as payer and as author, while the ban lasts", async () => {
    await seedSpace("a");
    await seedSpace("b");
    const [author, banned, wasBanned, bannedAuthor] = await people(4);
    const good = await post(author, "a", "b");
    await zap(banned, good, { sats: 100 });
    await zap(wasBanned, good, { sats: 10 });
    await zap(author, await post(bannedAuthor, "a"), { sats: 500 });
    await db.insert(bans).values([
      { id: "1", spaceId: "a", pubkey: banned.pubkey, expiresAt: null, bannedBy: author.pubkey },
      { id: "2", spaceId: "a", pubkey: bannedAuthor.pubkey, expiresAt: NOW + 3600, bannedBy: author.pubkey },
      { id: "3", spaceId: "a", pubkey: wasBanned.pubkey, expiresAt: NOW - 3600, bannedBy: author.pubkey },
    ] as (typeof bans.$inferInsert)[]);
    expect(await zapsOf("a")).toEqual([1, 10]);
    expect(await zapsOf("b")).toEqual([2, 110]);
  });

  it("leave out suspended accounts, as payer and as author", async () => {
    await seedSpace("a");
    const [author, fan, payer, writer] = await people(4);
    await zap(fan, await post(author, "a"), { sats: 10 });
    await zap(payer, await post(author, "a"), { sats: 100 });
    await zap(fan, await post(writer, "a"), { sats: 1000 });
    for (const who of [payer, writer]) {
      await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${who.pubkey}, 'test')`);
    }
    suspensionService.invalidate();
    expect(await zapsOf("a")).toEqual([1, 10]);
  });
});

describe("the scores of the listed spaces", () => {
  it("lift a space people zapped, and leave unlisted ones alone", async () => {
    await seedSpace("zapped", { members: 10 });
    await seedSpace("quiet", { members: 10 });
    await seedSpace("hidden", { listed: false, members: 500 });
    const [author, fan] = await people(2);
    await zap(fan, await post(author, "zapped"));
    await discoveryService.rollupSpaceZaps();
    await discoveryService.computeDiscoveryScores();
    const [zapped, quiet, hidden] = await Promise.all(["zapped", "quiet", "hidden"].map(readSpace));
    expect(quiet.discoveryScore).toBeGreaterThan(0);
    expect(zapped.discoveryScore).toBeGreaterThan(quiet.discoveryScore);
    expect(hidden.discoveryScore).toBe(0);
  });

  it("do not fail when there is nothing to score", async () => {
    await discoveryService.rollupSpaceZaps();
    await discoveryService.computeDiscoveryScores();
  });
});
