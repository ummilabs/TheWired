/**
 * whoMuted: the public tags of a recipient's kind-10000 list against what a
 * push is about. Needs Postgres; relay.events is not truncated by the harness,
 * so every list seeded here is removed by its author.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { whoMuted } from "../../src/services/muteListService.js";
import { deleteRelayEventsByPubkey, ensureRelayEventsTable, insertRelayEvent } from "../helpers/relayEvents.js";

const pk = (name: string) => createHash("sha256").update(`mute-list:${name}`).digest("hex");
const ANA = pk("ana");
const BEN = pk("ben");
const TROLL = pk("troll");
const THREAD = pk("thread");

beforeAll(() => ensureRelayEventsTable());
afterEach(() => deleteRelayEventsByPubkey([ANA, BEN]));

const list = (pubkey: string, tags: unknown[], createdAt = 1000) =>
  insertRelayEvent({
    id: createHash("sha256").update(randomUUID()).digest("hex"),
    pubkey, kind: 10000, created_at: createdAt, tags: tags as string[][], content: "", sig: "0".repeat(128),
  });
const muted = async (subject: Partial<Parameters<typeof whoMuted>[1]>) =>
  [...(await whoMuted([ANA, BEN], { actor: pk("nobody"), ...subject }))];

describe("whoMuted", () => {
  it("a muted person, for the one who muted them only", async () => {
    await list(ANA, [["p", pk("other")], ["p", TROLL, "wss://hint"]]);
    await list(BEN, [["p", pk("other")]]);
    expect(await muted({ actor: TROLL })).toEqual([ANA]);
    expect(await muted({ actor: TROLL.toUpperCase() })).toEqual([ANA]);
    expect(await muted({ actor: ANA })).toEqual([]);
  });

  it("a muted thread, hashtag, and word in any case", async () => {
    await list(ANA, [["e", THREAD], ["t", "Spoilers"], ["word", "Free Mint"]]);
    expect(await muted({ threadIds: [pk("x"), THREAD] })).toEqual([ANA]);
    expect(await muted({ hashtags: ["spoilers"] })).toEqual([ANA]);
    expect(await muted({ text: "get your FREE MINT now" })).toEqual([ANA]);
    expect(await muted({ threadIds: [pk("x")], hashtags: ["music"], text: "free the mint" })).toEqual([]);
  });

  it("one kind of entry never matches another's value, and an empty word matches nothing", async () => {
    await list(ANA, [["word", TROLL], ["word", ""], ["word", "  "], ["word"], ["p"], ["e", TROLL]]);
    expect(await muted({ actor: TROLL, text: "anything at all" })).toEqual([]);
  });

  it("only the newest list counts", async () => {
    await list(ANA, [["p", TROLL]], 1000);
    await list(ANA, [["p", pk("other")]], 2000);
    expect(await muted({ actor: TROLL })).toEqual([]);
  });

  it("tags of any shape are survived", async () => {
    await list(ANA, []);
    const odd = [[], ["p", null], [["p"]], "p", 7, null, { p: TROLL }, ["p", TROLL]];
    const store = (tags: unknown) =>
      db.execute(sql`UPDATE relay.events SET tags = ${JSON.stringify(tags)}::jsonb WHERE pubkey = ${ANA}`);
    await store(odd);
    expect(await muted({ actor: TROLL })).toEqual([ANA]);
    await store({ p: TROLL });
    expect(await muted({ actor: TROLL })).toEqual([]);
  });

  it("a long text is looked through only so far, and every recipient of a large ping is asked about", async () => {
    await list(ANA, [["word", "airdrop"]]);
    expect(await muted({ text: `airdrop ${"x".repeat(50_000)}` })).toEqual([ANA]);
    expect(await muted({ text: `${"x".repeat(50_000)} airdrop` })).toEqual([]);
    const crowd = Array.from({ length: 450 }, (_, i) => pk(`member-${i}`));
    expect([...(await whoMuted([...crowd, ANA], { actor: TROLL, text: "airdrop" }))]).toEqual([ANA]);
  });

  it("nobody to ask about is no query; a failed one mutes nobody", async () => {
    const execute = vi.spyOn(db, "execute");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await whoMuted([], { actor: TROLL })).size).toBe(0);
      expect(execute).not.toHaveBeenCalled();
      execute.mockRejectedValueOnce(new Error("relay schema gone"));
      expect(await muted({ actor: TROLL })).toEqual([]);
      expect(error).toHaveBeenCalled();
    } finally {
      execute.mockRestore();
      error.mockRestore();
    }
  });
});
