/** GET /search: public posts, all of them or one type. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";

vi.mock("../../src/lib/meilisearch.js", async () =>
  (await import("../helpers/fakeSearchEngine.js")).meilisearchMock);

import { processEvent, type NostrEvent } from "../../src/workers/ingestHandlers.js";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { deleteRelayEventsByPubkey, insertRelayEvent } from "../helpers/relayEvents.js";
import { searchEngine } from "../helpers/fakeSearchEngine.js";

const sk = generateSecretKey();
let server: FastifyInstance;

async function post(kind: number, d?: string): Promise<string> {
  const event = finalizeEvent(
    { kind, created_at: 1_700_000_000, tags: [...(d ? [["d", d]] : []), ["title", "Harbour"]], content: "harbour lights" },
    sk,
  ) as NostrEvent;
  await insertRelayEvent(event);
  await processEvent(event, { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null });
  return event.id;
}

const get = (query: string) => server.inject({ method: "GET", url: `/search?${query}` });
const idsOf = async (query: string) => {
  const res = await get(query);
  expect(res.statusCode).toBe(200);
  return (res.json().data as { id: string }[]).map((e) => e.id).sort();
};

beforeAll(async () => {
  server = await buildTestServer();
});
beforeEach(() => searchEngine.reset());
afterAll(async () => {
  await deleteRelayEventsByPubkey([getPublicKey(sk)]);
  await closeTestServer();
});

describe("GET /search", () => {
  it("answers with one type of post, or with every type", async () => {
    const note = await post(1);
    const article = await post(30023, "harbour");
    const media = [await post(20), await post(21), await post(22), await post(34235, "wide"), await post(34236, "tall")];

    expect(await idsOf("q=harbour&type=note")).toEqual([note]);
    expect(await idsOf("q=harbour&type=article")).toEqual([article]);
    expect(await idsOf("q=harbour&type=media")).toEqual([...media].sort());
    expect(await idsOf("q=harbour")).toEqual([note, article, ...media].sort());
    expect(await idsOf("q=harbour&kind=22")).toEqual([media[2]]);
  });

  it("refuses a type or a kind there is none of", async () => {
    for (const query of ["q=x&type=people", "q=x&kind=-1", "q=x&kind=70000", "q=x&kind=1.5", "q=%20", "type=note"]) {
      expect((await get(query)).statusCode, query).toBe(400);
    }
  });

  it("finds nothing for signs alone, which the engine answers with everything", async () => {
    await post(1);
    for (const signs of ["%25", "%22", "-%20!"]) expect(await idsOf(`q=${signs}`), signs).toEqual([]);
  });

  it("does not hand the engine a page of text", async () => {
    await get(`q=${"harbour%20".repeat(300)}`);
    expect(searchEngine.index("events").searches[0].q).toHaveLength(200);
  });
});

it.each([
  ["/search", ["events"]],
  ["/search/people", ["profiles"]],
  ["/search/music", ["tracks", "albums"]],
])("%s takes a text that is cut off inside an emoji", async (path, indexes) => {
  const res = await server.inject({ url: `${path}?q=${encodeURIComponent("a".repeat(199) + "🎧 and more")}` });
  expect(res.statusCode).toBe(200);
  for (const name of indexes) expect(searchEngine.index(name).searches[0].q).toMatch(/^a{199}.?$/u);
});
