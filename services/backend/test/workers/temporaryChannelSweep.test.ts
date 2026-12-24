/**
 * Temporary voice and video channels go away by themselves once nobody has
 * been in them for a while (workers/temporaryChannelSweep.ts). Everything here
 * runs against the real database; only LiveKit and the clock are made up.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const lk = vi.hoisted(() => ({
  listRooms: vi.fn(async () => [] as Array<{ name: string; numParticipants: number }>),
}));
vi.mock("../../src/services/livekitService.js", () => ({ livekitService: lk }));

const nudges = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/spaceSignalService.js", async (original) => ({
  ...(await original<typeof import("../../src/services/spaceSignalService.js")>()),
  notifySpaceChanged: nudges,
}));

import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { spaceChannels } from "../../src/db/schema/channels.js";
import { channelService } from "../../src/services/channelService.js";
import { createTemporaryChannelSweep } from "../../src/workers/temporaryChannelSweep.js";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA } from "../helpers/testUsers.js";

const SPACE = "pop-ups";
const MINUTE = 60_000;
const START = 1_900_000_000_000;

let server: FastifyInstance;
let sweep: (now?: number) => Promise<number>;

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await closeTestServer();
});

beforeEach(async () => {
  lk.listRooms.mockReset().mockResolvedValue([]);
  nudges.mockReset();
  sweep = createTemporaryChannelSweep();
  const res = await server.inject({
    method: "POST",
    url: "/spaces",
    headers: { "x-auth-pubkey": LUNA.pubkey },
    payload: { id: SPACE, name: "Pop-ups", hostRelay: "wss://relay.test" },
  });
  expect(res.statusCode).toBe(200);
  nudges.mockClear();
});

/** Through the route, as an app does: the flag has to survive it. */
async function createChannel(label: string, extra: Record<string, unknown> = { temporary: true }): Promise<string> {
  const res = await server.inject({
    method: "POST",
    url: `/spaces/${SPACE}/channels`,
    headers: { "x-auth-pubkey": LUNA.pubkey },
    payload: { type: "voice", label, ...extra },
  });
  expect(res.statusCode).toBe(200);
  nudges.mockClear();
  return res.json().data.id;
}

/** What LiveKit lists. Its people count lags by seconds, so it says 0 here for
 *  every room: the sweep must not go by it. */
const roomsOf = (...channelIds: string[]) =>
  lk.listRooms.mockResolvedValue(channelIds.map((id) => ({ name: `${SPACE}:${id}`, numParticipants: 0 })));

const exists = async (id: string) =>
  (await db.select({ id: spaceChannels.id }).from(spaceChannels).where(eq(spaceChannels.id, id))).length === 1;

/** Look once a minute, `from` to `to` (minutes after the start, both included). */
async function lookEveryMinute(from: number, to: number): Promise<number> {
  let removed = 0;
  for (let m = from; m <= to; m++) removed += await sweep(START + m * MINUTE);
  return removed;
}

describe("temporary channels", () => {
  it("a channel stays while LiveKit has a room for it, however long and whatever its count says", async () => {
    const busy = await createChannel("#busy");
    roomsOf(busy);
    expect(await lookEveryMinute(0, 60)).toBe(0);
    expect(await exists(busy)).toBe(true);
  });

  it("a new channel nobody has joined yet gets ten minutes", async () => {
    const fresh = await createChannel("#fresh");
    expect(await lookEveryMinute(0, 9)).toBe(0);
    expect(await exists(fresh)).toBe(true);

    expect(await lookEveryMinute(10, 10)).toBe(1);
    expect(await exists(fresh)).toBe(false);
  });

  it("counts from when the room was last there, not from when the channel was made", async () => {
    const id = await createChannel("#stand-up");
    await lookEveryMinute(0, 8);
    roomsOf(id); // people arrive with two minutes to go
    await lookEveryMinute(9, 30);
    roomsOf(); // and leave
    expect(await lookEveryMinute(31, 40)).toBe(0);
    expect(await exists(id)).toBe(true);
    expect(await lookEveryMinute(41, 41)).toBe(1);
    expect(await exists(id)).toBe(false);
  });

  it("removes one like a person would: the others stay, in order, and members are told to refetch", async () => {
    const empty = await createChannel("#empty");
    const busy = await createChannel("#busy");
    const lasting = await createChannel("#lasting", {});
    roomsOf(busy);
    expect(await lookEveryMinute(0, 15)).toBe(1);

    expect(await exists(empty)).toBe(false);
    expect(await exists(busy)).toBe(true);
    expect(await exists(lasting)).toBe(true);
    expect(nudges.mock.calls).toEqual([[SPACE, "channels"]]);

    const layout = await server.inject({
      method: "GET",
      url: `/spaces/${SPACE}/channels/layout`,
      headers: { "x-auth-pubkey": LUNA.pubkey },
    });
    const { channels, revision } = layout.json().data;
    expect(channels.map((c: { label: string }) => c.label)).not.toContain("#empty");
    expect(revision).toBeGreaterThan(0);
  });

  it("removes two empty channels of one space in the same look", async () => {
    const one = await createChannel("#one");
    const two = await createChannel("#two", { type: "video", temporary: true });
    expect(await lookEveryMinute(0, 10)).toBe(2);
    expect(await exists(one)).toBe(false);
    expect(await exists(two)).toBe(false);
  });

  it("another space's room of the same name keeps nothing alive", async () => {
    const id = await createChannel("#mine");
    lk.listRooms.mockResolvedValue([{ name: `other:${id}`, numParticipants: 4 }]);
    expect(await lookEveryMinute(0, 10)).toBe(1);
    expect(await exists(id)).toBe(false);
  });

  it("does nothing when LiveKit can't be asked, and starts counting again after an outage", async () => {
    const id = await createChannel("#outage");
    await lookEveryMinute(0, 9);

    lk.listRooms.mockRejectedValue(new Error("connect ECONNREFUSED"));
    for (const m of [10, 11, 12, 13, 30]) {
      await expect(sweep(START + m * MINUTE)).rejects.toThrow("ECONNREFUSED");
    }
    expect(await exists(id)).toBe(true);

    // LiveKit is back without a single room: everyone is still reconnecting.
    lk.listRooms.mockReset().mockResolvedValue([]);
    expect(await lookEveryMinute(31, 40)).toBe(0);
    expect(await exists(id)).toBe(true);
    expect(await lookEveryMinute(41, 41)).toBe(1);
  });

  it("one missed look is not an outage", async () => {
    const id = await createChannel("#blip");
    await lookEveryMinute(0, 4);
    lk.listRooms.mockRejectedValueOnce(new Error("timeout"));
    await expect(sweep(START + 5 * MINUTE)).rejects.toThrow("timeout");
    expect(await lookEveryMinute(6, 10)).toBe(1);
    expect(await exists(id)).toBe(false);
  });

  it("a channel that can't be removed doesn't hold up the next one, and is tried again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stuck = await createChannel("#stuck");
    const next = await createChannel("#next");
    const remove = vi.spyOn(channelService, "deleteChannel");
    remove.mockImplementationOnce(async () => {
      throw new Error("deadlock detected");
    });
    expect(await lookEveryMinute(0, 10)).toBe(1);
    expect([await exists(stuck), await exists(next)].filter(Boolean)).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);

    expect(await lookEveryMinute(11, 11)).toBe(1);
    expect(await exists(stuck)).toBe(false);
    expect(await exists(next)).toBe(false);
    remove.mockRestore();
    warn.mockRestore();
  });

  it("asks LiveKit nothing while there is no temporary channel", async () => {
    await createChannel("#lasting", {});
    expect(await lookEveryMinute(0, 3)).toBe(0);
    expect(lk.listRooms).not.toHaveBeenCalled();
  });

  it("runs with the backend, and nobody has to ask for it", async () => {
    // Nothing else would notice: the channels would just stay.
    const boot = readFileSync(resolve(process.cwd(), "src/index.ts"), "utf-8");
    expect(boot).toMatch(/startTemporaryChannelSweep\(\)/);

    const res = await server.inject({
      method: "POST",
      url: "/voice/cleanup-temporary",
      headers: { "x-auth-pubkey": LUNA.pubkey },
    });
    expect(res.statusCode).toBe(404);
  });
});
