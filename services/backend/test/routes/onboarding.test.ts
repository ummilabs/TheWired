/**
 * Onboarding: what a member may tick off, and how much one space can hold.
 * The role and channel mappings are covered by test/security/roleEscalation.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { spaceMembers } from "../../src/db/schema/members.js";

let server: FastifyInstance;
const SPACE = "onboarding-space";
const OTHER_SPACE = "onboarding-other";

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await closeTestServer();
});

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
const call = (method: Method, path: string, pubkey: string, payload?: object) =>
  server.inject({ method, url: `/spaces/${path}`, headers: { "x-auth-pubkey": pubkey }, ...(payload ? { payload } : {}) });

async function createSpace(id: string) {
  const res = await server.inject({
    method: "POST",
    url: "/spaces",
    headers: { "x-auth-pubkey": LUNA.pubkey },
    payload: { id, name: id, hostRelay: "wss://relay.example.com" },
  });
  expect(res.statusCode).toBe(200);
}

async function createTodo(spaceId: string, title: string): Promise<string> {
  const res = await call("POST", `${spaceId}/onboarding/todos`, LUNA.pubkey, { title });
  expect(res.statusCode).toBe(200);
  return res.json().data.id;
}

const join = (pubkey: string) => db.insert(spaceMembers).values({ spaceId: SPACE, pubkey });
const tick = (pubkey: string, todoId: string) => call("POST", `${SPACE}/onboarding/me/todo/${todoId}`, pubkey);
const ticked = async (pubkey: string) => (await call("GET", `${SPACE}/onboarding/me`, pubkey)).json().data?.todoCompleted;

describe("ticking off a checklist item", () => {
  it("records the space's own items for a member", async () => {
    await createSpace(SPACE);
    const first = await createTodo(SPACE, "say hello");
    const second = await createTodo(SPACE, "read the rules");
    await join(MARCUS.pubkey);

    expect((await tick(MARCUS.pubkey, first)).statusCode).toBe(200);
    expect((await tick(MARCUS.pubkey, second)).statusCode).toBe(200);
    expect((await tick(MARCUS.pubkey, first)).statusCode).toBe(200);
    expect(await ticked(MARCUS.pubkey)).toEqual([first, second]);
  });

  it("keeps every one of several ticked at once", async () => {
    await createSpace(SPACE);
    const todos: string[] = [];
    for (let i = 0; i < 6; i++) todos.push(await createTodo(SPACE, `step ${i}`));
    await join(MARCUS.pubkey);

    // The first ones make the member's row, the others find it there.
    for (const some of [todos.slice(0, 3), todos.slice(3)]) {
      const answers = await Promise.all(some.map((id) => tick(MARCUS.pubkey, id)));
      expect(answers.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    }
    expect((await ticked(MARCUS.pubkey)).sort()).toEqual([...todos].sort());
  });

  it("404s an item the space does not have", async () => {
    await createSpace(SPACE);
    await createSpace(OTHER_SPACE);
    const elsewhere = await createTodo(OTHER_SPACE, "another space's item");
    await join(MARCUS.pubkey);

    for (const id of ["nope", elsewhere]) {
      const res = await tick(MARCUS.pubkey, id);
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe("NOT_FOUND");
    }
    expect(await ticked(MARCUS.pubkey)).toBeUndefined();
  });

  it("is for members", async () => {
    await createSpace(SPACE);
    const todo = await createTodo(SPACE, "say hello");
    const res = await tick(MARCUS.pubkey, todo);
    expect(res.statusCode).toBe(403);
    expect(await ticked(MARCUS.pubkey)).toBeUndefined();
  });

  it("is not for someone banned whose member row was left behind", async () => {
    await createSpace(SPACE);
    const todo = await createTodo(SPACE, "say hello");
    expect((await call("POST", `${SPACE}/moderation/bans`, LUNA.pubkey, { pubkey: MARCUS.pubkey })).statusCode).toBe(200);
    await join(MARCUS.pubkey); // a join that was under way
    expect((await tick(MARCUS.pubkey, todo)).statusCode).toBe(403);
    expect((await call("POST", `${SPACE}/onboarding/submit`, MARCUS.pubkey, { answers: [] })).statusCode).toBe(403);
    expect(await ticked(MARCUS.pubkey)).toBeUndefined();
  });
});
