/**
 * What the apps leave out wherever they read it from (GET /moderation/hidden),
 * and what a suspended account is told about itself (GET /account/standing).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { finalizeEvent } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, DECKARD, SAGE } from "../helpers/testUsers.js";
import { deleteRelayEventsByPubkey, insertRelayEvent, resetRelayModeration } from "../helpers/relayEvents.js";
import { db } from "../../src/db/connection.js";
import { config } from "../../src/config.js";
import { reportService } from "../../src/services/reportService.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { forgetHiddenContent, slotBits, slotOf } from "../../src/services/hiddenContent.js";
import { liftSuspension, removeEvent, restoreEvent, suspendPubkey } from "../../src/services/platformModeration.js";

let server: FastifyInstance;
const mutable = config as unknown as { adminPubkeys: string[]; relayUrl: string };
const saved = { admins: [...config.adminPubkeys], relayUrl: config.relayUrl };
const ctx = { actor: DECKARD.pubkey };

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await deleteRelayEventsByPubkey([MARCUS.pubkey]);
  await resetRelayModeration();
  await closeTestServer();
});
beforeEach(async () => {
  mutable.adminPubkeys = [DECKARD.pubkey];
  mutable.relayUrl = "ws://127.0.0.1:9";
  await resetRelayModeration();
  await deleteRelayEventsByPubkey([MARCUS.pubkey]);
  suspensionService.invalidate();
  forgetHiddenContent();
});
afterEach(() => {
  mutable.adminPubkeys = saved.admins;
  mutable.relayUrl = saved.relayUrl;
  vi.restoreAllMocks();
});

/** As an app computes it: this is the contract. */
const hash = (what: string) => createHash("sha256").update(`moderation/1/${what}`).digest("hex").slice(0, 16);
const get = (url: string, pubkey?: string) =>
  server.inject({ method: "GET", url, headers: pubkey ? { "x-auth-pubkey": pubkey } : {} });
const table = async () => (await get("/moderation/hidden")).json().data as { version: string; bits: number; slots: number[] };
/** As an app finds the slot of a hash. */
const slot = (h: string, bits: number) => Number(BigInt(`0x${h}`) >> BigInt(64 - bits));
const check = (hashes: unknown, headers = {}) =>
  server.inject({ method: "POST", url: "/moderation/hidden/check", payload: { hashes }, headers });
const among = async (...hashes: string[]) => (await check(hashes)).json().data.hidden;
/** Hidden, and an app that holds it would know to ask. */
const isHidden = async (what: string) => {
  const { bits, slots } = await table();
  const answer = await among(hash(what));
  expect(slots.includes(slot(hash(what), bits))).toBe(answer.length === 1);
  return answer.length === 1;
};

describe("GET /moderation/hidden", () => {
  it("is empty, and open to everyone, when nothing is hidden", async () => {
    const res = await get("/moderation/hidden");
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=30");
    expect(res.json().data).toEqual({ version: expect.any(String), bits: 12, slots: [] });
  });

  it("says which slots have something in them, and nothing else about it", async () => {
    await suspendPubkey(MARCUS.pubkey, ctx);
    await suspendPubkey(SAGE.pubkey, ctx, "shadowed");
    const hashes = [MARCUS, SAGE].map((u) => hash(`account:${u.pubkey}`));
    const res = await get("/moderation/hidden");
    const { bits, slots } = res.json().data;
    expect(Object.keys(res.json().data).sort()).toEqual(["bits", "slots", "version"]);
    expect(slots).toEqual(hashes.map((h) => slot(h, bits)).sort((a, b) => a - b));
    for (const h of hashes) expect(res.body).not.toContain(h);
  });

  it("has a version that can't be worked out from a guess at the entries", async () => {
    await suspendPubkey(MARCUS.pubkey, ctx);
    const guess = JSON.stringify([[hash(`account:${MARCUS.pubkey}`), null]]);
    expect((await table()).version).not.toBe(createHash("sha256").update(guess).digest("hex").slice(0, 16));
  });

  it("answers 'unchanged' to whoever has it already, and not once it changed", async () => {
    await suspendPubkey(MARCUS.pubkey, ctx);
    const { version } = await table();
    expect((await get(`/moderation/hidden?have=${version}`)).json().data).toEqual({ version, unchanged: true });
    await suspendPubkey(SAGE.pubkey, ctx);
    expect((await get(`/moderation/hidden?have=${version}`)).json().data.slots).toHaveLength(2);
    expect((await get("/moderation/hidden?have=NOT-A-VERSION")).statusCode).toBe(400);
  });

  it("is an error, not an empty table, when it can't be read", async () => {
    vi.spyOn(db, "execute").mockRejectedValue(new Error("down"));
    expect((await get("/moderation/hidden")).statusCode).toBe(500);
    expect((await check([hash("post:x")])).statusCode).toBe(500);
  });

  it("keeps 64 slots to an entry as the list grows", () => {
    expect([0, 1, 36, 64, 65, 20_000].map(slotBits)).toEqual([12, 12, 12, 12, 13, 21]);
    expect(slotBits(10_000_000)).toBe(24);
    for (const bits of [12, 17, 24]) expect(slotOf("abcdef0123456789", bits)).toBe(slot("abcdef0123456789", bits));
  });
});

describe("POST /moderation/hidden/check", () => {
  it("answers about what was asked, suspended and shadowed alike, without a sign-in", async () => {
    await suspendPubkey(MARCUS.pubkey, ctx);
    await suspendPubkey(SAGE.pubkey, ctx, "shadowed");
    const [marcus, sage, luna] = [MARCUS, SAGE, LUNA].map((u) => hash(`account:${u.pubkey}`));
    const res = await check([luna, sage, sage]);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json().data).toEqual({ version: (await table()).version, hidden: [[sage, null]] });
    expect(await among(marcus, sage)).toEqual([[marcus, null], [sage, null]]);

    await liftSuspension(MARCUS.pubkey, ctx.actor);
    expect(await isHidden(`account:${MARCUS.pubkey}`)).toBe(false);
    expect(await isHidden(`account:${SAGE.pubkey}`)).toBe(true);
  });

  it("knows a post that was taken down until it is put back", async () => {
    const note = finalizeEvent({ kind: 1, created_at: 1_700_000_000, tags: [], content: "x" }, MARCUS.secretKey);
    await insertRelayEvent(note);
    await removeEvent({ eventId: note.id }, ctx);
    expect(await isHidden(`post:${note.id}`)).toBe(true);
    expect(await isHidden(`account:${MARCUS.pubkey}`)).toBe(false);

    // The relay is out of reach here, so the removal stays in force…
    expect((await restoreEvent(note.id, ctx.actor)).ok).toBe(false);
    expect(await isHidden(`post:${note.id}`)).toBe(true);
    // …and once the relay has it again it is hidden no more.
    await db.execute("UPDATE relay.tombstones SET restored_at = NOW()");
    forgetHiddenContent();
    expect(await isHidden(`post:${note.id}`)).toBe(false);
  });

  it("gives an addressable post's address with the date up to which it is hidden", async () => {
    const article = finalizeEvent(
      { kind: 30023, created_at: 1_700_000_000, tags: [["d", "essay"]], content: "x" },
      MARCUS.secretKey,
    );
    await insertRelayEvent(article);
    await removeEvent({ eventId: article.id }, ctx);
    const address = hash(`address:30023:${MARCUS.pubkey}:essay`);
    expect(await among(address)).toEqual([[address, 1_700_000_000]]);
  });

  it("takes whole hashes only, and twenty at most", async () => {
    const h = hash("post:x");
    for (const bad of [[], ["abc"], [h.slice(0, 8)], [`${h}0`], Array(21).fill(h), h, null]) {
      expect((await check(bad)).statusCode).toBe(400);
    }
    expect((await check(Array(20).fill(h))).statusCode).toBe(200);
  });

  it("is a read: a suspended account that is signed in may ask", async () => {
    await suspendPubkey(MARCUS.pubkey, ctx);
    expect((await check([hash("post:x")], { "x-auth-pubkey": MARCUS.pubkey })).statusCode).toBe(200);
  });
});

describe("GET /account/standing", () => {
  const standing = async (pubkey: string) => (await get("/account/standing", pubkey)).json().data;
  const reported = async (category: "spam" | "child_safety" | "illegal") => {
    const { report, notified } = await reportService.file({
      source: "nostr",
      reporterPubkey: LUNA.pubkey,
      reporterIpHash: null,
      targetType: "user",
      targetEventId: null,
      targetCoordinate: null,
      targetPubkey: MARCUS.pubkey,
      targetKind: null,
      targetContext: null,
      category,
      note: "the reporter's words",
      reportEventId: null,
    });
    await notified;
    return report!.id;
  };

  it("needs a sign-in, and has nothing to say about an account in good standing", async () => {
    expect((await get("/account/standing")).statusCode).toBe(401);
    expect(await standing(MARCUS.pubkey)).toEqual({ suspended: null });
  });

  it("says since when and over what, never who decided, who reported or what they wrote", async () => {
    await suspendPubkey(MARCUS.pubkey, { ...ctx, reportId: await reported("spam"), note: "sockpuppet of someone" });
    const res = await get("/account/standing", MARCUS.pubkey);
    expect(res.json().data).toEqual({ suspended: { since: expect.stringMatching(/^\d{4}-.*Z$/), reason: "spam" } });
    for (const secret of ["sockpuppet", "the reporter's words", DECKARD.pubkey, LUNA.pubkey]) {
      expect(res.body).not.toContain(secret);
    }
    await liftSuspension(MARCUS.pubkey, ctx.actor);
    expect(await standing(MARCUS.pubkey)).toEqual({ suspended: null });
  });

  it("doesn't say the reason where that could warn someone", async () => {
    for (const category of ["child_safety", "illegal"] as const) {
      await suspendPubkey(MARCUS.pubkey, { ...ctx, reportId: await reported(category) });
      expect(await standing(MARCUS.pubkey)).toEqual({ suspended: { since: expect.any(String) } });
      await liftSuspension(MARCUS.pubkey, ctx.actor);
    }
  });

  it("gives a shadowed account the answer everybody gets", async () => {
    await suspendPubkey(MARCUS.pubkey, ctx, "shadowed");
    const theirs = await get("/account/standing", MARCUS.pubkey);
    const anyone = await get("/account/standing", LUNA.pubkey);
    expect(theirs.body).toBe(anyone.body);
  });
});
