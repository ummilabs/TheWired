/** GET /feeds/nostr, GET /admin/nostr-feed, and taking a borrowed note down. */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { verifyEvent } from "nostr-tools/pure";
import { config } from "../../src/config.js";
import { db } from "../../src/db/connection.js";
import { buildLists } from "../../src/services/nostrFeed/build.js";
import { forgetNostrFeed } from "../../src/services/nostrFeed/read.js";
import { removeEvent, restoreEvent } from "../../src/services/platformModeration.js";
import { reportService } from "../../src/services/reportService.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { resetRelayModeration } from "../helpers/relayEvents.js";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS } from "../helpers/testUsers.js";
import { actRow, postRow, save, trust } from "../nostrFeed/db.js";
import { note, NOW, somebody } from "../nostrFeed/people.js";

const settings = config as { nostrFeed: string; adminPubkeys: string[] };
const fans = Array.from({ length: 30 }, (_, i) => somebody(`reader ${i}`).pubkey);
const posts = Array.from({ length: 25 }, (_, i) => note(somebody(`writer ${i}`), `note number ${i}`, i === 3 ? [["content-warning", "x"]] : []));

/** The first has the most likes. */
async function lists(): Promise<void> {
  await trust(...fans, ...posts.map((p) => p.pubkey));
  await save({ posts: posts.map((p) => postRow(p)), acts: posts.flatMap((p, i) => fans.slice(i).map((f) => actRow(p.id, f))) });
  await buildLists(NOW);
  forgetNostrFeed();
}
const get = async (query = "", headers: Record<string, string> = {}) => {
  const res = await (await buildTestServer()).inject({ method: "GET", url: `/feeds/nostr${query}`, headers });
  return { status: res.statusCode, body: res.json() };
};
const idsOf = (body: { data: { items: { event: { id: string } }[] } }) => body.data.items.map((i) => i.event.id);

beforeEach(async () => {
  settings.nostrFeed = "serve";
  settings.adminPubkeys = [LUNA.pubkey];
  forgetNostrFeed();
  await resetRelayModeration();
  suspensionService.invalidate();
});
afterAll(async () => {
  settings.nostrFeed = "off";
  settings.adminPubkeys = [];
  await resetRelayModeration();
  await closeTestServer();
});

describe("GET /feeds/nostr", () => {
  it("is not there unless it is switched on, and says so", async () => {
    await lists();
    for (const mode of ["off", "collect"]) {
      settings.nostrFeed = mode;
      expect(await get()).toMatchObject({ status: 503, body: { code: "FEED_UNAVAILABLE" } });
    }
  });

  it("is not there before the first list", async () => {
    expect((await get()).status).toBe(503);
  });

  it("gives signed events, best first, the same to everybody", async () => {
    await lists();
    const { status, body } = await get("?limit=100");
    expect(status).toBe(200);
    expect(idsOf(body)).toEqual(posts.map((p) => p.id));
    expect(body.data.items.every((i: { event: Parameters<typeof verifyEvent>[0] }) => verifyEvent({ ...i.event }))).toBe(true);
    expect(body.data.items[3].sensitive).toBe(true);
    expect(body.data).toMatchObject({ stale: false, next: null });
    expect((await get("?limit=100", { "x-auth-pubkey": MARCUS.pubkey })).body).toEqual(body);
  });

  it("pages through one list, also when a new one is made meanwhile", async () => {
    await lists();
    const first = (await get("?order=top&window=24h&limit=10")).body;
    await db.execute(sql`DELETE FROM app.nostr_feed_acts WHERE post_id = ${posts[0].id}`);
    await buildLists(NOW);
    forgetNostrFeed();
    const second = (await get(`?order=top&window=24h&limit=10&cursor=${first.data.next}`)).body;
    const third = (await get(`?order=top&window=24h&limit=10&cursor=${second.data.next}`)).body;
    expect([first, second, third].flatMap(idsOf)).toEqual(posts.map((p) => p.id));
    expect(third.data.next).toBeNull();
  });

  it("leaves out what was deleted, removed or suspended since the list was made", async () => {
    await lists();
    await save({ deleted: [{ event_id: posts[0].id, pubkey: posts[0].pubkey }] });
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${posts[1].pubkey}, 'x')`);
    await db.execute(sql`INSERT INTO relay.tombstones (event_id, pubkey, kind, removed_by) VALUES (${posts[2].id}, ${posts[2].pubkey}, 1, 'x')`);
    await db.execute(sql`UPDATE app.nostr_feed_posts SET expires_at = ${NOW - 1} WHERE id = ${posts[4].id}`);
    suspensionService.invalidate();
    const { body } = await get("?limit=5");
    // A full page, although places are empty.
    expect(idsOf(body)).toEqual([3, 5, 6, 7, 8].map((i) => posts[i].id));
  });

  it("says when a list is old, and gives none that is very old", async () => {
    await lists();
    const age = async (hours: number) => {
      await db.execute(sql`UPDATE app.nostr_feed_lists SET built_at = NOW() - ${hours} * INTERVAL '1 hour'`);
      forgetNostrFeed();
      return get();
    };
    expect((await age(1)).body.data.stale).toBe(true);
    expect((await age(7)).status).toBe(503);
  });

  it.each([
    "?order=best", "?window=1h", "?limit=0", "?limit=101", "?cursor=x", "?cursor=abcdefgh.99999", "?cursor=' OR 1=1 --.1",
    "?cursor=abcdefgh.-1", "?order=top&order=algorithm",
  ])("refuses %s", async (query) => {
    await lists();
    expect((await get(encodeURI(query))).status).toBe(400);
  });

  it("says that a list has ended, and a place past its end is the end", async () => {
    await lists();
    expect(await get("?cursor=abcdefgh1234.10")).toMatchObject({ status: 410, body: { code: "FEED_ENDED" } });
    const next = (await get("?limit=5")).body.data.next as string;
    const past = await get(`?cursor=${next.split(".")[0]}.9000`);
    expect(past.body.data).toMatchObject({ items: [], next: null });
  });

  it("asks the database once for many readers", async () => {
    await lists();
    const spy = vi.spyOn(db, "execute");
    const all = await Promise.all(Array.from({ length: 40 }, () => get("?limit=10")));
    expect(all.every((r) => r.status === 200)).toBe(true);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(4);
    spy.mockRestore();
  });
});

describe("taking down a note of another relay", () => {
  it("takes it out of the lists at once, and puts it back", async () => {
    await lists();
    const target = posts[0];
    await get();
    const result = await removeEvent({ eventId: target.id, author: target.pubkey }, { actor: LUNA.pubkey });
    expect(result).toMatchObject({ ok: true, removed: [target.id] });
    expect(idsOf((await get()).body)).not.toContain(target.id);
    await buildLists(NOW);
    forgetNostrFeed();
    expect(idsOf((await get()).body)).not.toContain(target.id);

    expect(await restoreEvent(target.id, LUNA.pubkey)).toEqual({ ok: true });
    expect(idsOf((await get()).body)).not.toContain(target.id);
    await buildLists(NOW);
    forgetNostrFeed();
    expect(idsOf((await get()).body)[0]).toBe(target.id);
    // It is somebody else's relay's, and never went to ours.
    expect(await db.execute(sql`SELECT 1 FROM relay.events WHERE id = ${target.id}`)).toHaveLength(0);
  });

  it("goes from a reader's report to the note being gone, and to its author and nobody the reporter names", async () => {
    await lists();
    const [target, other, third] = posts;
    const report = async (id: string) => {
      const { report: filed, notified } = await reportService.file({
        source: "http", reporterPubkey: MARCUS.pubkey, reporterIpHash: null, targetType: "event", targetEventId: id,
        // A rival, and not whose note it is.
        targetCoordinate: null, targetPubkey: third.pubkey, targetKind: 1, targetContext: null, category: "spam", note: null, reportEventId: null,
      });
      await notified;
      return filed!;
    };
    const server = await buildTestServer();
    const headers = { "x-auth-pubkey": LUNA.pubkey };
    const act = (id: string, action: string) =>
      server.inject({ method: "POST", url: `/admin/reports/${id}/resolve`, headers, payload: { action } });

    const first = await report(target.id);
    const seen = (await server.inject({ method: "GET", url: `/admin/reports/${first.id}`, headers })).json().data;
    expect(seen.target).toMatchObject({ presence: "here", event: { id: target.id, content: target.content } });
    expect((await act(first.id, "remove_event")).statusCode).toBe(200);
    expect(idsOf((await get()).body)).not.toContain(target.id);

    const [second, again] = [await report(other.id), await report(other.id)];
    expect((await act(second.id, "suspend_pubkey")).statusCode).toBe(200);
    expect(await suspensionService.modeOf(other.pubkey)).toBe("suspended");
    expect(await suspensionService.modeOf(third.pubkey)).toBeNull();
    expect((await reportService.get(again.id))?.status).toBe("actioned");
  });

  it("keeps the copy of our own relay's event when it is taken down twice", async () => {
    await lists();
    const target = posts[0];
    await db.execute(sql`INSERT INTO relay.events (id, pubkey, created_at, kind, tags, content, sig)
      VALUES (${target.id}, ${target.pubkey}, ${target.created_at}, 1, '[]', ${target.content}, ${target.sig})`);
    const remove = () => removeEvent({ eventId: target.id, author: target.pubkey }, { actor: LUNA.pubkey });
    expect(await remove()).toMatchObject({ ok: true, removed: [target.id] });
    // The feed still has its row, and that is not the note being here.
    expect(await remove()).toMatchObject({ ok: true, removed: [] });
    const [kept] = (await db.execute(sql`SELECT event FROM relay.tombstones WHERE event_id = ${target.id}`)) as unknown as { event: object }[];
    expect(kept.event).toMatchObject({ id: target.id });
    // With that mark, a restore would not publish it.
    expect(kept.event).not.toHaveProperty("borrowed");
  });

  it("can be taken down twice and put back", async () => {
    await lists();
    const target = posts[0];
    const remove = () => removeEvent({ eventId: target.id, author: target.pubkey }, { actor: LUNA.pubkey });
    await remove();
    expect(await remove()).toMatchObject({ ok: true, removed: [] });
    expect(await restoreEvent(target.id, LUNA.pubkey)).toEqual({ ok: true });
    forgetNostrFeed();
    expect(idsOf((await get()).body)[0]).toBe(target.id);
  });

  it("is out at once, also while an older answer is still being read", async () => {
    await lists();
    const target = posts[0];
    const real = db.execute.bind(db);
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    const spy = vi.spyOn(db, "execute").mockImplementation(((query: Parameters<typeof real>[0]) => {
      const result = real(query);
      if (held || !JSON.stringify((query as { queryChunks?: unknown }).queryChunks ?? "").includes("UNNEST")) return result;
      held = true;
      return result.then(async (rows) => (await gate, rows));
    }) as typeof db.execute);
    try {
      const early = get();
      await vi.waitFor(() => expect(held).toBe(true));
      await removeEvent({ eventId: target.id, author: target.pubkey }, { actor: LUNA.pubkey });
      expect(idsOf((await get()).body)).not.toContain(target.id);
      release();
      await early;
      expect(idsOf((await get()).body)).not.toContain(target.id);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it("removes only the note of the account that was reported", async () => {
    await lists();
    expect(await removeEvent({ eventId: posts[0].id, author: posts[1].pubkey }, { actor: LUNA.pubkey })).toMatchObject({ ok: false });
  });
});

describe("GET /admin/nostr-feed", () => {
  const status = async (pubkey?: string) => (await buildTestServer()).inject({
    method: "GET", url: "/admin/nostr-feed", headers: pubkey ? { "x-auth-pubkey": pubkey } : {},
  });
  it("is for admins", async () => {
    expect((await status()).statusCode).toBeGreaterThanOrEqual(401);
    expect((await status(MARCUS.pubkey)).statusCode).toBe(403);
  });
  it("tells how it is doing, also when it never ran", async () => {
    expect((await status(LUNA.pubkey)).json().data).toEqual({ mode: "serve", reportedAt: null, worker: null, lists: [], modelToday: null });
    await lists();
    expect((await status(LUNA.pubkey)).json().data.lists).toHaveLength(4);
  });
});
