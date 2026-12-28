/**
 * What a kind 5 does to the data stored next to a release or a proposal: a
 * deleted track's plays, old versions and saved versions go with it, an old
 * deletion that arrives again leaves a republished track alone, and a deleted
 * proposal leaves the owner's list.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { eq, sql } from "drizzle-orm";
import { processEvent, type IngestContext, type NostrEvent } from "../../src/workers/ingestHandlers.js";
import { db } from "../../src/db/connection.js";
import { musicPlayDaily, musicPlayListeners } from "../../src/db/schema/musicPlays.js";
import { musicProposals } from "../../src/db/schema/proposals.js";
import { musicRevisions } from "../../src/db/schema/revisions.js";
import { savedAlbumVersions } from "../../src/db/schema/savedVersions.js";
import { proposalService } from "../../src/services/proposalService.js";
import { getRedis } from "../../src/lib/redis.js";
import { deleteRelayEventsByPubkey, ensureRelayEventsTable, insertRelayEvent } from "../helpers/relayEvents.js";

const own: IngestContext = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };
const FAN = "f".repeat(64);
const now = () => Math.floor(Date.now() / 1000);

/** Authors with relay.events rows to remove (that table is not truncated). */
const relayAuthors: string[] = [];

function newAuthor() {
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  relayAuthors.push(pubkey);
  const sign = (kind: number, tags: string[][], createdAt = now(), content = "") =>
    finalizeEvent({ kind, created_at: createdAt, tags, content }, sk) as NostrEvent;
  return { pubkey, sign };
}

/** Publish the way the relay and the ingester see it: one row per address. */
async function publish(event: NostrEvent) {
  const d = event.tags.find((t) => t[0] === "d")?.[1] ?? "";
  await db.execute(
    sql`DELETE FROM relay.events WHERE kind = ${event.kind} AND pubkey = ${event.pubkey} AND d_tag = ${d}`,
  );
  await insertRelayEvent(event);
  await processEvent(event, own);
}

async function seedPlays(address: string) {
  await db.insert(musicPlayDaily).values({ addressableId: address, date: "2026-12-01", playCount: 7 });
  await db.insert(musicPlayListeners).values({ addressableId: address, pubkey: FAN, playCount: 7 });
  await getRedis().set(`play_count:${address}`, "7");
}

async function stored(address: string) {
  const [versions, saved, daily, listeners, count] = await Promise.all([
    db.select({ eventId: musicRevisions.eventId }).from(musicRevisions).where(eq(musicRevisions.addressableId, address)),
    db.select().from(savedAlbumVersions).where(eq(savedAlbumVersions.addressableId, address)),
    db.select().from(musicPlayDaily).where(eq(musicPlayDaily.addressableId, address)),
    db.select().from(musicPlayListeners).where(eq(musicPlayListeners.addressableId, address)),
    getRedis().get(`play_count:${address}`),
  ]);
  return {
    versions: versions.map((v) => v.eventId),
    saved: saved.length,
    daily: daily.length,
    listeners: listeners.length,
    plays: count,
  };
}

beforeAll(ensureRelayEventsTable);

beforeEach(async () => {
  await getRedis().flushall();
});

afterAll(async () => {
  await deleteRelayEventsByPubkey(relayAuthors);
});

describe("a deleted release", () => {
  it.each([
    ["track", 31683],
    ["project", 33123],
  ])("takes a %s's plays, versions and saved versions with it", async (_noun, kind) => {
    const { pubkey, sign } = newAuthor();
    const address = `${kind}:${pubkey}:gone`;
    const release = sign(kind, [["d", "gone"], ["title", "Gone"]], now() - 60);
    await publish(release);
    await seedPlays(address);
    await db.insert(savedAlbumVersions).values({
      pubkey: FAN, addressableId: address, savedEventId: release.id, savedCreatedAt: release.created_at,
    });
    expect(await stored(address)).toEqual({ versions: [release.id], saved: 1, daily: 1, listeners: 1, plays: "7" });

    await processEvent(sign(5, [["a", address], ["e", release.id]]), own);
    expect(await stored(address)).toEqual({ versions: [], saved: 0, daily: 0, listeners: 0, plays: null });
  });

  it("published again since keeps what it has, whatever old deletion arrives", async () => {
    const { pubkey, sign } = newAuthor();
    const address = `31683:${pubkey}:again`;
    const t = now() - 1000;
    const first = sign(31683, [["d", "again"], ["title", "First"]], t);
    const second = sign(31683, [["d", "again"], ["title", "Second"]], t + 300);
    await publish(first);
    await db.insert(savedAlbumVersions).values([
      { pubkey: FAN, addressableId: address, savedEventId: first.id, savedCreatedAt: t },
    ]);
    await publish(second);
    await seedPlays(address);
    // Saved before the deletion, and no newer version ever reached this row.
    await db.insert(savedAlbumVersions).values({
      pubkey: "e".repeat(64), addressableId: address, savedEventId: first.id, savedCreatedAt: t,
    });

    await processEvent(sign(5, [["a", address]], t + 200), own);
    expect(await stored(address)).toEqual({ versions: [second.id], saved: 1, daily: 1, listeners: 1, plays: "7" });
    const [kept] = await db.select().from(savedAlbumVersions).where(eq(savedAlbumVersions.addressableId, address));
    expect(kept).toMatchObject({ pubkey: FAN, latestEventId: second.id });
  });

  it("takes the open requests to hear it, and nothing else that was sent for it", async () => {
    const artist = newAuthor();
    const [waiting, declined, helper] = [newAuthor(), newAuthor(), newAuthor()];
    const address = `33123:${artist.pubkey}:asked-for`;
    await insertRelayEvent(artist.sign(33123, [["d", "asked-for"], ["visibility", "private"]], now() - 60));
    const send = (from: typeof artist, change: object) =>
      processEvent(
        from.sign(31685, [["d", "p"], ["a", address], ["p", artist.pubkey]], now(), JSON.stringify({ changes: [change] })),
        own,
      );
    const inbox = async () => proposalService.getIncomingProposals(artist.pubkey);

    await send(declined, { type: "grant_access" });
    const [request] = await inbox();
    await proposalService.resolveProposal(request.id, "rejected", artist.pubkey);
    await send(waiting, { type: "grant_access" });
    await send(helper, { type: "add_track", trackRef: "31683:x:y" });
    expect(await inbox()).toHaveLength(2);

    await processEvent(artist.sign(5, [["a", address]]), own);
    expect((await inbox()).map((p) => p.proposerPubkey)).toEqual([helper.pubkey]);
    // The decline is what makes its sender wait, also when the address is used again.
    expect(await proposalService.getOutgoingProposals(declined.pubkey)).toMatchObject([{ status: "rejected" }]);
  });

  it("is not touched by somebody else's deletion", async () => {
    const { pubkey, sign } = newAuthor();
    const address = `31683:${pubkey}:mine`;
    const track = sign(31683, [["d", "mine"], ["title", "Mine"]]);
    await publish(track);
    await seedPlays(address);
    await processEvent(newAuthor().sign(5, [["a", address], ["e", track.id]]), own);
    expect(await stored(address)).toMatchObject({ versions: [track.id], daily: 1, plays: "7" });
  });
});

describe("a deleted proposal", () => {
  const owner = "d".repeat(64);
  const project = `33123:${owner}:shared-project`;
  const changes = JSON.stringify({ title: "add mine", changes: [{ type: "add_track", trackRef: "31683:x:y" }] });
  const inbox = async () => (await proposalService.getIncomingProposals(owner)).map((p) => p.proposerPubkey);

  it.each([
    ["its address", (p: NostrEvent) => ["a", `31685:${p.pubkey}:prop`]],
    ["its event id", (p: NostrEvent) => ["e", p.id]],
  ])("leaves the owner's list when named by %s", async (_label, tagFor) => {
    const { pubkey, sign } = newAuthor();
    const other = newAuthor();
    const tags = [["d", "prop"], ["a", project], ["p", owner]];
    const proposal = sign(31685, tags, now() - 60, changes);
    await processEvent(proposal, own);
    await processEvent(other.sign(31685, tags, now() - 60, changes), own);
    expect((await inbox()).sort()).toEqual([pubkey, other.pubkey].sort());

    // Only the proposer can take it back.
    await processEvent(other.sign(5, [tagFor(proposal)]), own);
    expect(await inbox()).toHaveLength(2);
    await processEvent(sign(5, [tagFor(proposal)]), own);
    expect(await inbox()).toEqual([other.pubkey]);
  });

  it("stays when it was sent again after the deletion", async () => {
    const { pubkey, sign } = newAuthor();
    const tags = [["d", "prop"], ["a", project], ["p", owner]];
    await processEvent(sign(31685, tags, now(), changes), own);
    await processEvent(sign(5, [["a", `31685:${pubkey}:prop`]], now() - 600), own);
    expect(await db.select().from(musicProposals).where(eq(musicProposals.proposerPubkey, pubkey))).toHaveLength(1);
  });
});
