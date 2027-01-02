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
import { forgetHiddenContent } from "../../src/services/hiddenContent.js";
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
const hidden = async () => (await get("/moderation/hidden")).json().data;

describe("GET /moderation/hidden", () => {
  it("is empty, and open to everyone, when nothing is hidden", async () => {
    const res = await get("/moderation/hidden");
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=30");
    expect(res.json().data).toEqual({ version: expect.any(String), accounts: [], posts: [], addresses: [] });
  });

  it("lists suspended and shadowed accounts together, as hashes and not as accounts", async () => {
    await suspendPubkey(MARCUS.pubkey, ctx);
    await suspendPubkey(SAGE.pubkey, ctx, "shadowed");
    const res = await get("/moderation/hidden");
    expect(res.json().data.accounts).toEqual([hash(`account:${MARCUS.pubkey}`), hash(`account:${SAGE.pubkey}`)].sort());
    expect(res.body).not.toContain(MARCUS.pubkey);
    expect(res.body).not.toMatch(/shadow|suspend/);

    await liftSuspension(MARCUS.pubkey, ctx.actor);
    expect((await hidden()).accounts).toEqual([hash(`account:${SAGE.pubkey}`)]);
  });

  it("lists a post that was taken down until it is put back", async () => {
    const note = finalizeEvent({ kind: 1, created_at: 1_700_000_000, tags: [], content: "x" }, MARCUS.secretKey);
    await insertRelayEvent(note);
    await removeEvent({ eventId: note.id }, ctx);
    expect(await hidden()).toMatchObject({ posts: [hash(`post:${note.id}`)], addresses: [], accounts: [] });

    // The relay is out of reach here, so the removal stays in force…
    expect((await restoreEvent(note.id, ctx.actor)).ok).toBe(false);
    expect((await hidden()).posts).toHaveLength(1);
    // …and once the relay has it again it is hidden no more.
    await db.execute("UPDATE relay.tombstones SET restored_at = NOW()");
    forgetHiddenContent();
    expect((await hidden()).posts).toEqual([]);
  });

  it("gives an addressable post's address with the date up to which it is hidden", async () => {
    const article = finalizeEvent(
      { kind: 30023, created_at: 1_700_000_000, tags: [["d", "essay"]], content: "x" },
      MARCUS.secretKey,
    );
    await insertRelayEvent(article);
    await removeEvent({ eventId: article.id }, ctx);
    expect((await hidden()).addresses).toEqual([[hash(`address:30023:${MARCUS.pubkey}:essay`), 1_700_000_000]]);
  });

  it("answers 'unchanged' to whoever has it already, and not once it changed", async () => {
    await suspendPubkey(MARCUS.pubkey, ctx);
    const { version } = await hidden();
    expect((await get(`/moderation/hidden?have=${version}`)).json().data).toEqual({ version, unchanged: true });
    await suspendPubkey(SAGE.pubkey, ctx);
    expect((await get(`/moderation/hidden?have=${version}`)).json().data.accounts).toHaveLength(2);
    expect((await get("/moderation/hidden?have=NOT-A-VERSION")).statusCode).toBe(400);
  });

  it("is an error, not an empty list, when it can't be read", async () => {
    vi.spyOn(db, "execute").mockRejectedValue(new Error("down"));
    expect((await get("/moderation/hidden")).statusCode).toBe(500);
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
