/**
 * Someone joins a space at the moment they are banned from it. Whichever gets
 * its turn first, they are out, and still out once the ban is over. Each test
 * stops one side in the middle of its transaction and lets the other go as far
 * as it can.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { sql, type SQL } from "drizzle-orm";
import { finalizeEvent } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { moderationService } from "../../src/services/moderationService.js";
import { roleService } from "../../src/services/roleService.js";
import { processEvent } from "../../src/workers/ingestHandlers.js";

const SPACE = "join-during-ban";
const CODE = "joinban1";
let server: FastifyInstance;

beforeAll(async () => {
  server = await buildTestServer();
});

afterAll(closeTestServer);

beforeEach(async () => {
  await db.execute(
    sql`INSERT INTO app.spaces (id, host_relay, name, creator_pubkey, listed, member_count, created_at)
        VALUES (${SPACE}, 'wss://relay.test', 'a space', ${MARCUS.pubkey}, true, 1, 0)`,
  );
  await db.execute(sql`INSERT INTO app.space_members (space_id, pubkey) VALUES (${SPACE}, ${MARCUS.pubkey})`);
  await roleService.seedDefaultRoles(SPACE, MARCUS.pubkey);
  await db.execute(
    sql`INSERT INTO app.invites (code, space_id, created_by, use_count, created_at) VALUES (${CODE}, ${SPACE}, ${MARCUS.pubkey}, 0, now())`,
  );
});

const rows = async (query: SQL) => ((await db.execute(query)) as unknown as unknown[]).length;
/** What the space still has of LUNA. */
const left = async () => ({
  member: await rows(sql`SELECT 1 FROM app.space_members WHERE space_id = ${SPACE} AND pubkey = ${LUNA.pubkey}`),
  roles: await rows(sql`SELECT 1 FROM app.member_roles WHERE space_id = ${SPACE} AND pubkey = ${LUNA.pubkey}`),
  uses: await rows(sql`SELECT 1 FROM app.invites WHERE code = ${CODE} AND use_count > 0`),
});
const GONE = { member: 0, roles: 0, uses: 0 };

const ban = () => moderationService.banMember(SPACE, { pubkey: LUNA.pubkey, bannedBy: MARCUS.pubkey });
const post = (url: string) => server.inject({ method: "POST", url, headers: { "x-auth-pubkey": LUNA.pubkey }, payload: {} });
const WAYS = [
  ["from the listing", () => post(`/spaces/${SPACE}/members/me`)],
  ["with an invite", () => post(`/invites/${CODE}/redeem`)],
] as const;

/** Until `n` transactions in this database wait for a lock, for 5 s at most. */
async function waiting(n: number): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const now = await rows(
      sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (now >= n) return;
    await sleep(10);
  }
}

/** Hold a lock that stops one side half-way, until `letGo`. */
async function hold(lock: SQL) {
  let held!: () => void;
  let letGo!: () => void;
  const isHeld = new Promise<void>((resolve) => (held = resolve));
  const over = new Promise<void>((resolve) => (letGo = resolve));
  const done = db.transaction(async (tx) => {
    await tx.execute(lock);
    held();
    await over;
  });
  await isHeld;
  return { letGo: () => (letGo(), done) };
}

describe.each(WAYS)("joining %s at the moment of a ban", (_, join) => {
  it("is refused when the ban was first", async () => {
    // The ban is written and waits to be entered in the log.
    const log = await hold(sql`LOCK TABLE app.moderation_audit_log IN SHARE MODE`);
    const banning = ban();
    await waiting(1);
    const joining = join();
    await Promise.race([joining, waiting(2)]);
    await log.letGo();
    await banning;

    const res = await joining;
    expect([res.statusCode, res.json().code]).toEqual([403, "BANNED"]);
    expect(await left()).toEqual(GONE);
  });

  it("is undone when the join was first", async () => {
    // The join has written its row and waits to update the space's member count.
    const count = await hold(sql`SELECT 1 FROM app.spaces WHERE id = ${SPACE} FOR NO KEY UPDATE`);
    const joining = join();
    await waiting(1);
    const banning = ban();
    await Promise.race([banning, waiting(2)]);
    await count.letGo();

    expect((await joining).statusCode).toBe(200);
    await banning;
    expect(await left()).toMatchObject({ member: 0, roles: 0 });
  });
});

it("a member who joins again at the moment of a ban isn't back when it is lifted", async () => {
  await post(`/spaces/${SPACE}/members/me`);
  const log = await hold(sql`LOCK TABLE app.moderation_audit_log IN SHARE MODE`);
  const banning = ban();
  await waiting(1);
  const again = post(`/spaces/${SPACE}/members/me`);
  await Promise.race([again, waiting(2)]);
  await log.letGo();
  await banning;
  await again;

  expect(await moderationService.unbanMember(SPACE, LUNA.pubkey, MARCUS.pubkey)).toBe(true);
  expect(await left()).toEqual(GONE);
});

it("a join the relay took from someone who is banned is not entered here", async () => {
  await db.execute(sql`UPDATE app.spaces SET space_mode = 'nip29' WHERE id = ${SPACE}`);
  await db.execute(sql`INSERT INTO relay.groups (group_id) VALUES (${SPACE}) ON CONFLICT DO NOTHING`);
  const request = finalizeEvent(
    { kind: 9021, created_at: Math.floor(Date.now() / 1000), tags: [["h", SPACE]], content: "" },
    LUNA.secretKey,
  );
  const relayHasThem = () =>
    db.execute(sql`INSERT INTO relay.group_members (group_id, pubkey) VALUES (${SPACE}, ${LUNA.pubkey}) ON CONFLICT DO NOTHING`);
  const enter = () => processEvent(request, { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null });
  try {
    await ban();
    await relayHasThem();
    await enter();
    expect(await left()).toEqual(GONE);

    await moderationService.unbanMember(SPACE, LUNA.pubkey, MARCUS.pubkey);
    await enter();
    expect(await left()).toMatchObject({ member: 1 });
  } finally {
    await db.execute(sql`DELETE FROM relay.groups WHERE group_id = ${SPACE}`);
    await db.execute(sql`DELETE FROM relay.group_members WHERE group_id = ${SPACE}`);
  }
});
