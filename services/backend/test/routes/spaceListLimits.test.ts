/**
 * How much one space keeps, and how long the fields in it may be. A list that
 * is put in order names every one of its items, so it holds no more of them
 * than an order takes.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { spaceChannels } from "../../src/db/schema/channels.js";
import { spaceRoles } from "../../src/db/schema/permissions.js";
import { onboardingAnswers, onboardingQuestions, onboardingTodoItems } from "../../src/db/schema/onboarding.js";
import { eq, sql } from "drizzle-orm";
import { MAX_ORDERED_ITEMS } from "../../src/lib/validation.js";
import { MAX_CHANNELS } from "../../src/services/channelLayoutService.js";

const SPACE = "limits-space";
let server: FastifyInstance;

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await closeTestServer();
});

type Method = "GET" | "POST" | "PATCH" | "PUT";
const call = (method: Method, path: string, payload?: object) =>
  server.inject({ method, url: `/spaces/${SPACE}/${path}`, headers: { "x-auth-pubkey": LUNA.pubkey }, payload });

/** Items 0 … count-1 of a list, for a direct insert. */
const fill = <T>(count: number, item: (i: number) => T): T[] => Array.from({ length: count }, (_, i) => item(i));

beforeEach(async () => {
  const res = await server.inject({
    method: "POST",
    url: "/spaces",
    headers: { "x-auth-pubkey": LUNA.pubkey },
    payload: { id: SPACE, name: "Limits", hostRelay: "wss://relay.example.com" },
  });
  expect(res.statusCode).toBe(200);
});

describe("a space's lists end where an order ends", () => {
  it("roles", async () => {
    const [{ count }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(spaceRoles)
      .where(eq(spaceRoles.spaceId, SPACE));
    await db.insert(spaceRoles).values(
      fill(MAX_ORDERED_ITEMS - 1 - count, (i) => ({ id: `r${i}`, spaceId: SPACE, name: `r${i}`, position: count + i })),
    );
    const add = () => call("POST", "roles", { name: "one more", permissions: [] });
    expect((await add()).statusCode).toBe(200);
    const refused = await add();
    expect([refused.statusCode, refused.json().code]).toEqual([400, "ROLE_LIMIT"]);

    const ids = (await call("GET", "roles")).json().data.map((r: { id: string }) => r.id);
    expect(ids).toHaveLength(MAX_ORDERED_ITEMS);
    expect((await call("POST", "roles/reorder", { orderedIds: ids })).statusCode).toBe(200);
  });

  it("onboarding questions, and the answers to one", async () => {
    await db.insert(onboardingQuestions).values(
      fill(MAX_ORDERED_ITEMS - 1, (i) => ({ id: `q${i}`, spaceId: SPACE, title: `q${i}`, position: i })),
    );
    const ask = () => call("POST", "onboarding/questions", { title: "One more?" });
    const last = await ask();
    expect(last.statusCode).toBe(200);
    expect((await ask()).statusCode).toBe(400);

    const questionId = last.json().data.id;
    await db.insert(onboardingAnswers).values(
      fill(MAX_ORDERED_ITEMS - 1, (i) => ({ id: `a${i}`, questionId, label: `a${i}`, position: i })),
    );
    const answer = () => call("POST", `onboarding/questions/${questionId}/answers`, { label: "Yes" });
    expect((await answer()).statusCode).toBe(200);
    expect((await answer()).statusCode).toBe(400);
  });

  it("to-dos", async () => {
    await db.insert(onboardingTodoItems).values(
      fill(MAX_ORDERED_ITEMS - 1, (i) => ({ id: `t${i}`, spaceId: SPACE, title: `t${i}`, position: i })),
    );
    const add = () => call("POST", "onboarding/todos", { title: "One more" });
    expect((await add()).statusCode).toBe(200);
    expect((await add()).statusCode).toBe(400);
  });

  it("channels", async () => {
    const [{ count }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(spaceChannels)
      .where(eq(spaceChannels.spaceId, SPACE));
    await db.insert(spaceChannels).values(
      fill(MAX_CHANNELS - 1 - count, (i) => ({ id: `c${i}`, spaceId: SPACE, type: "chat", label: `c${i}`, position: count + i })),
    );
    expect((await call("POST", "channels", { type: "chat", label: "last" })).statusCode).toBe(200);
    const refused = await call("POST", "channels", { type: "chat", label: "one more" });
    expect([refused.statusCode, refused.json().code]).toEqual([400, "CHANNEL_LIMIT"]);
  });
});

describe("the fields of onboarding", () => {
  it("are bounded when an item is made and when it is changed", async () => {
    const question = (await call("POST", "onboarding/questions", { title: "t".repeat(300), description: "d".repeat(2000) })).json().data;
    const answer = (await call("POST", `onboarding/questions/${question.id}/answers`, { label: "l".repeat(300), emoji: "🎸" })).json().data;
    const todo = (await call("POST", "onboarding/todos", { title: "t".repeat(300) })).json().data;

    const tooLong: Array<[Method, string, object]> = [
      ["POST", "onboarding/questions", { title: "t".repeat(301) }],
      ["POST", "onboarding/questions", { title: "t", description: "d".repeat(2001) }],
      ["PATCH", `onboarding/questions/${question.id}`, { title: "t".repeat(301) }],
      ["PATCH", `onboarding/questions/${question.id}`, { description: "d".repeat(2001) }],
      ["POST", `onboarding/questions/${question.id}/answers`, { label: "l".repeat(301) }],
      ["PATCH", `onboarding/answers/${answer.id}`, { label: "l".repeat(301) }],
      ["PATCH", `onboarding/answers/${answer.id}`, { emoji: "e".repeat(65) }],
      ["PUT", `onboarding/answers/${answer.id}/mappings`, { mappings: fill(201, () => ({ roleId: null })) }],
      ["POST", "onboarding/todos", { title: "t".repeat(301) }],
      ["PATCH", `onboarding/todos/${todo.id}`, { linkChannelId: "c".repeat(129) }],
      ["POST", "onboarding/submit", { answers: fill(201, () => ({ questionId: question.id, answerIds: [] })) }],
      ["POST", "onboarding/submit", { answers: [{ questionId: question.id, answerIds: fill(201, () => answer.id) }] }],
    ];
    for (const [method, path, body] of tooLong) {
      expect([path, (await call(method, path, body)).statusCode]).toEqual([path, 400]);
    }
  });

  it("may be emptied while the owner types", async () => {
    const question = (await call("POST", "onboarding/questions", { title: "Genre?" })).json().data;
    const res = await call("PATCH", `onboarding/questions/${question.id}`, { title: "", description: null });
    expect([res.statusCode, res.json().data.title]).toEqual([200, ""]);
  });
});

describe("other fields", () => {
  const get = (url: string) => server.inject({ method: "GET", url, headers: { "x-auth-pubkey": LUNA.pubkey } });

  it("feeds: page, kind and genre", async () => {
    expect((await get("/feeds/personalized?page=1000")).statusCode).toBe(200);
    expect((await get("/feeds/personalized?page=1001")).statusCode).toBe(400);
    expect((await get("/feeds/trending?kind=65535")).statusCode).toBe(200);
    expect((await get("/feeds/trending?kind=9007199254740991")).statusCode).toBe(400);
    expect((await get(`/feeds/trending?genre=${"g".repeat(64)}`)).statusCode).toBe(200);
    expect((await get(`/feeds/trending?genre=${"g".repeat(65)}`)).statusCode).toBe(400);
  });

  it("scheduled messages: text, time and kind", async () => {
    const channelId = (await call("GET", "channels")).json().data[0].id;
    const schedule = (over: object) =>
      server.inject({
        method: "POST",
        url: `/content/spaces/${SPACE}/schedule`,
        headers: { "x-auth-pubkey": LUNA.pubkey },
        payload: { content: "later", channelId, scheduledAt: 1_900_000_000, ...over },
      });
    expect((await schedule({ content: "x".repeat(10_000), kind: 9 })).statusCode).toBe(200);
    expect((await schedule({ content: "x".repeat(10_001) })).statusCode).toBe(400);
    expect((await schedule({ scheduledAt: 1.5 })).statusCode).toBe(400);
    expect((await schedule({ kind: 70_000 })).statusCode).toBe(400);
  });

  it("a version of a release", async () => {
    const version = (n: number) => get(`/music/revisions/31683/${LUNA.pubkey}/none/${n}`);
    expect((await version(2_147_483_647)).statusCode).toBe(404);
    expect((await version(2_147_483_648)).statusCode).toBe(400);
  });
});
