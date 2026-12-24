/**
 * What happens to an event before any handler sees it (shape, wanted, then
 * signature), and what a kind 39000 may change on a space.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { eq } from "drizzle-orm";

const verify = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/nostr/eventVerifier.js", async (original) => {
  const real = await original<typeof import("../../src/lib/nostr/eventVerifier.js")>();
  verify.mockImplementation(real.verifyEvent);
  return { ...real, verifyEvent: verify };
});

import { processEvent, type IngestContext, type NostrEvent } from "../../src/workers/ingestHandlers.js";
import { ingestEventsRejected } from "../../src/lib/metrics/index.js";
import { db } from "../../src/db/connection.js";
import { spaces } from "../../src/db/schema/spaces.js";

const relayKey = generateSecretKey();
const own: IngestContext = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };
const external: IngestContext = {
  relayUrl: "wss://ext",
  isOwnRelay: false,
  allowedSpaceIds: new Set(["s1"]),
  relayPubkey: getPublicKey(relayKey),
};
const event = (kind: number, tags: string[][], content = "", key = relayKey): NostrEvent =>
  finalizeEvent({ kind, tags, content, created_at: Math.floor(Date.now() / 1000) }, key) as unknown as NostrEvent;
const forged = (e: NostrEvent): NostrEvent => ({ ...e, sig: "0".repeat(128) });
const rejected = (reason: "malformed" | "unwanted" | "invalid_signature") => ingestEventsRejected.get({ reason });
const space = async () => (await db.select().from(spaces).where(eq(spaces.id, "s1")))[0];

beforeEach(async () => {
  verify.mockClear();
  await db.insert(spaces).values({
    id: "s1", hostRelay: "wss://ext", name: "Kept name", picture: "https://x/p.png", about: "Kept about", createdAt: Date.now(),
  });
});

describe("before the signature check", () => {
  it.each([
    ["a kind an external relay has no say in", external, () => event(1, [["h", "s1"]])],
    ["a space it does not host", external, () => event(9, [["h", "elsewhere"]])],
    ["metadata not signed by the relay", external, () => event(39000, [["d", "s1"]], "", generateSecretKey())],
    ["a kind nobody handles", own, () => event(12345, [])],
  ])("spends no signature check on %s", async (_what, ctx, make) => {
    const before = rejected("unwanted");
    await processEvent(make(), ctx);
    expect(verify).not.toHaveBeenCalled();
    expect(rejected("unwanted")).toBe(before + 1);
  });

  it("still refuses a wanted event with a bad signature", async () => {
    const before = rejected("invalid_signature");
    await processEvent(forged(event(39000, [["d", "s1"], ["name", "Forged"]])), external);
    expect(verify).toHaveBeenCalledOnce();
    expect(rejected("invalid_signature")).toBe(before + 1);
    expect((await space()).name).toBe("Kept name");
  });

  it("refuses what is not an event, without throwing", async () => {
    const good = event(9, [["h", "s1"]]);
    const bad: unknown[] = [
      null, 5, "x", [], {},
      { ...good, tags: null }, { ...good, tags: ["h"] }, { ...good, tags: [["h", 1]] },
      { ...good, content: undefined }, { ...good, kind: "9" }, { ...good, created_at: 1.5 }, { ...good, sig: undefined },
    ];
    const before = rejected("malformed");
    for (const e of bad) await processEvent(e as NostrEvent, external);
    expect(rejected("malformed")).toBe(before + bad.length);
    expect(verify).not.toHaveBeenCalled();
  });
});

describe("kind 39000", () => {
  it("changes only what it states", async () => {
    await processEvent(event(39000, [["d", "s1"], ["name", "New name"]]), external);
    expect(await space()).toMatchObject({ name: "New name", picture: "https://x/p.png", about: "Kept about" });
    await processEvent(event(39000, [["d", "s1"], ["about", "New about"]]), external);
    expect(await space()).toMatchObject({ name: "New name", picture: "https://x/p.png", about: "New about" });
  });

  it("clears a picture or about that is stated empty, never the name", async () => {
    await processEvent(event(39000, [["d", "s1"], ["name", ""], ["picture", ""], ["about", ""]]), external);
    expect(await space()).toMatchObject({ name: "Kept name", picture: null, about: null });
  });

  it("changes nothing when it states nothing", async () => {
    await processEvent(event(39000, [["d", "s1"], ["public"]]), external);
    expect(await space()).toMatchObject({ name: "Kept name", picture: "https://x/p.png", about: "Kept about" });
  });

  it("reads a JSON content for fields without a tag, and only strings", async () => {
    const content = JSON.stringify({ name: "From content", about: { not: "text" } });
    await processEvent(event(39000, [["d", "s1"], ["picture", "https://x/new.png"]], content), external);
    expect(await space()).toMatchObject({ name: "From content", picture: "https://x/new.png", about: "Kept about" });
    await processEvent(event(39000, [["d", "s1"]], "null"), external);
    expect((await space()).name).toBe("From content");
  });
});
