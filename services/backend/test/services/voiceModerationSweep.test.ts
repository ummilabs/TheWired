/**
 * The pass that keeps voice rooms in line with where people stand now
 * (services/voiceModeration.ts `sweep`). LiveKit checks a token at the door
 * and never again, and an old token still opens the room, so this is what
 * puts someone out who came back, and gives a voice back when a mute runs out.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";

const lk = vi.hoisted(() => ({
  listRooms: vi.fn(async () => [] as Array<{ name: string }>),
  listParticipants: vi.fn(async (_room: string) => [] as unknown[]),
  removeParticipant: vi.fn(async (_room: string, _who: string) => ({})),
  setPermission: vi.fn(async (_room: string, _who: string, _grants: { canPublish: boolean }) => ({})),
}));
vi.mock("../../src/services/livekitService.js", () => ({ livekitService: lk }));

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { bans, timedMutes } from "../../src/db/schema/moderation.js";
import { spaceChannels } from "../../src/db/schema/channels.js";
import { spaceMembers } from "../../src/db/schema/members.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { roleService } from "../../src/services/roleService.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { voiceModeration } from "../../src/services/voiceModeration.js";
import { resetRelayModeration } from "../helpers/relayEvents.js";
import { LUNA, MARCUS, SAGE, ZARA } from "../helpers/testUsers.js";

// A space id may hold a colon; a channel id never does.
const SPACE = "sweep:space";
const ROOM = `${SPACE}:lounge`;
const now = () => Math.floor(Date.now() / 1000);
interface Someone {
  pubkey: string;
  /** The device they are there with, for an app that names it. */
  device?: string;
  /** Silenced by a mute. */
  silent?: boolean;
  /** May not speak, by their role. */
  listener?: boolean;
}
const inRoom = (people: Record<string, Someone[]>) => {
  lk.listRooms.mockResolvedValue(Object.keys(people).map((name) => ({ name })));
  lk.listParticipants.mockImplementation(async (name: string) =>
    (people[name] ?? []).map((p) => ({
      identity: p.device ? `${p.pubkey}:${p.device}` : p.pubkey,
      permission: { canPublish: !p.silent && !p.listener, canPublishData: !p.silent },
    })),
  );
};
const removed = () => lk.removeParticipant.mock.calls.map(([room, who]) => [room, who]);
const changed = () => lk.setPermission.mock.calls.map(([, who, g]) => [who, g.canPublish]);

beforeEach(async () => {
  for (const fn of Object.values(lk)) fn.mockReset().mockResolvedValue({} as never);
  await resetRelayModeration();
  suspensionService.invalidate();
  await db.insert(spaces).values({ id: SPACE, name: "s", hostRelay: "wss://relay.test", creatorPubkey: LUNA.pubkey, createdAt: 1_700_000_000 });
  await db.insert(spaceChannels).values({ id: "lounge", spaceId: SPACE, type: "voice", label: "Lounge", position: 0 });
  await roleService.seedDefaultRoles(SPACE);
  const member = (await roleService.listRoles(SPACE)).find((r) => r.isDefault)!;
  for (const u of [LUNA, MARCUS, SAGE]) {
    // Seeding the roles already made the creator a member.
    await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: u.pubkey }).onConflictDoNothing();
    await roleService.assignRole(SPACE, u.pubkey, member.id);
  }
});
afterAll(async () => {
  await resetRelayModeration();
  suspensionService.invalidate();
});

describe("sweep", () => {
  it("leaves a room alone where everyone is as they should be", async () => {
    inRoom({ [ROOM]: [LUNA, MARCUS, SAGE] });
    expect(await voiceModeration.sweep()).toEqual({ rooms: 1, removed: 0, updated: 0 });
    expect(removed()).toEqual([]);
    expect(changed()).toEqual([]);
  });

  it("puts out whoever is banned, no longer a member, or suspended; a shadowed account stays", async () => {
    await db.insert(bans).values([
      { id: "b1", spaceId: SPACE, pubkey: MARCUS.pubkey, bannedBy: LUNA.pubkey, expiresAt: now() + 600 },
      { id: "b2", spaceId: SPACE, pubkey: SAGE.pubkey, bannedBy: LUNA.pubkey, expiresAt: now() - 1 }, // ran out
    ]);
    inRoom({ [ROOM]: [MARCUS, SAGE, ZARA], "dm:call": [MARCUS, LUNA] });
    expect(await voiceModeration.sweep()).toMatchObject({ removed: 2 });
    // ZARA never joined. A ban from a space says nothing about someone's calls.
    expect(removed()).toEqual([[ROOM, MARCUS.pubkey], [ROOM, ZARA.pubkey]]);

    lk.removeParticipant.mockClear();
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by, mode) VALUES (${LUNA.pubkey}, 'admin', 'suspended'), (${SAGE.pubkey}, 'admin', 'shadowed')`);
    suspensionService.invalidate();
    inRoom({ [ROOM]: [LUNA, SAGE], "dm:call": [LUNA, SAGE] });
    await voiceModeration.sweep();
    expect(removed()).toEqual([[ROOM, LUNA.pubkey], ["dm:call", LUNA.pubkey]]);
  });

  it("counts someone who is a member on the relay only", async () => {
    await db.execute(sql`INSERT INTO relay.groups (group_id) VALUES (${SPACE}) ON CONFLICT DO NOTHING`);
    await db.execute(sql`INSERT INTO relay.group_members (group_id, pubkey) VALUES (${SPACE}, ${ZARA.pubkey})`);
    try {
      inRoom({ [ROOM]: [ZARA] });
      await voiceModeration.sweep();
      expect(removed()).toEqual([]);
    } finally {
      await db.execute(sql`DELETE FROM relay.groups WHERE group_id = ${SPACE}`);
    }
  });

  it("silences whoever is muted, and gives the voice back when the mute ends", async () => {
    await db.insert(spaceChannels).values({ id: "stage", spaceId: SPACE, type: "voice", label: "Stage", position: 1 });
    const mute = (id: string, pubkey: string, expiresAt: number, channelId: string | null = null) => ({ id, spaceId: SPACE, pubkey, mutedBy: LUNA.pubkey, expiresAt, channelId });
    await db.insert(timedMutes).values([
      mute("m1", MARCUS.pubkey, now() + 600),
      mute("m2", SAGE.pubkey, now() + 600, "stage"),
    ]);
    inRoom({ [ROOM]: [MARCUS, SAGE] });
    expect(await voiceModeration.sweep()).toMatchObject({ removed: 0, updated: 1 });
    expect(changed()).toEqual([[MARCUS.pubkey, false]]); // SAGE is muted in another room

    lk.setPermission.mockClear();
    inRoom({ [ROOM]: [{ ...MARCUS, silent: true }] });
    await voiceModeration.sweep();
    expect(changed()).toEqual([]);

    await db.update(timedMutes).set({ expiresAt: now() - 1 });
    await voiceModeration.sweep();
    expect(changed()).toEqual([[MARCUS.pubkey, true]]);
  });

  it("silences someone who only listens too: what they send isn't only their voice", async () => {
    inRoom({ [ROOM]: [{ ...MARCUS, listener: true }] });
    await voiceModeration.sweep();
    expect(lk.setPermission).not.toHaveBeenCalled(); // not muted: their role is why they are quiet

    await db.insert(timedMutes).values({ id: "m1", spaceId: SPACE, pubkey: MARCUS.pubkey, mutedBy: LUNA.pubkey, expiresAt: now() + 600 });
    await voiceModeration.sweep();
    expect(lk.setPermission).toHaveBeenCalledWith(ROOM, MARCUS.pubkey, expect.objectContaining({ canPublish: false, canPublishData: false }));
  });

  it("knows a person by any of their devices: members stay, and whoever is out goes with all of them", async () => {
    const at = (u: { pubkey: string }, device: string) => ({ pubkey: u.pubkey, device });
    inRoom({ [ROOM]: [at(LUNA, "desktop"), at(MARCUS, "phone"), MARCUS, at(MARCUS, "web"), at(SAGE, "tablet")] });
    expect(await voiceModeration.sweep()).toEqual({ rooms: 1, removed: 0, updated: 0 });
    expect(removed()).toEqual([]);
    expect(changed()).toEqual([]);

    await db.insert(bans).values({ id: "b1", spaceId: SPACE, pubkey: MARCUS.pubkey, bannedBy: LUNA.pubkey });
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by, mode) VALUES (${SAGE.pubkey}, 'admin', 'suspended')`);
    suspensionService.invalidate();
    expect(await voiceModeration.sweep()).toEqual({ rooms: 1, removed: 2, updated: 0 });
    expect(removed()).toEqual([
      [ROOM, `${MARCUS.pubkey}:phone`],
      [ROOM, MARCUS.pubkey],
      [ROOM, `${MARCUS.pubkey}:web`],
      [ROOM, `${SAGE.pubkey}:tablet`],
    ]);
  });

  it("silences the device someone adds while they are muted, and gives every one its voice back", async () => {
    const phone = { ...MARCUS, device: "phone" };
    const web = { ...MARCUS, device: "web" };
    await db.insert(timedMutes).values({ id: "m1", spaceId: SPACE, pubkey: MARCUS.pubkey, mutedBy: LUNA.pubkey, expiresAt: now() + 600 });
    inRoom({ [ROOM]: [{ ...phone, silent: true }, web] });
    expect(await voiceModeration.sweep()).toMatchObject({ updated: 1 });
    expect(changed()).toEqual([[`${MARCUS.pubkey}:phone`, false], [`${MARCUS.pubkey}:web`, false]]);

    lk.setPermission.mockClear();
    inRoom({ [ROOM]: [{ ...phone, silent: true }, { ...web, silent: true }] });
    await voiceModeration.sweep();
    expect(changed()).toEqual([]);

    await db.update(timedMutes).set({ expiresAt: now() - 1 });
    inRoom({ [ROOM]: [phone, { ...web, silent: true }] }); // one of them has a voice already
    await voiceModeration.sweep();
    expect(changed()).toEqual([[`${MARCUS.pubkey}:phone`, true], [`${MARCUS.pubkey}:web`, true]]);
  });

  it("goes on when LiveKit fails for one person", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const second = `${SPACE}:stage`;
    await db.insert(spaceChannels).values({ id: "stage", spaceId: SPACE, type: "voice", label: "Stage", position: 1 });
    await db.insert(bans).values([MARCUS, SAGE].map((u, i) => ({ id: `b${i}`, spaceId: SPACE, pubkey: u.pubkey, bannedBy: LUNA.pubkey })));
    inRoom({ [ROOM]: [MARCUS, SAGE], [second]: [SAGE] });
    lk.removeParticipant.mockRejectedValueOnce(Object.assign(new Error("deadline exceeded"), { status: 503 }));
    expect(await voiceModeration.sweep()).toEqual({ rooms: 2, removed: 2, updated: 0 });
    expect(removed()).toEqual([[ROOM, MARCUS.pubkey], [ROOM, SAGE.pubkey], [second, SAGE.pubkey]]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("asks LiveKit once when nobody is anywhere, and one bad room doesn't stop the rest", async () => {
    inRoom({});
    expect(await voiceModeration.sweep()).toEqual({ rooms: 0, removed: 0, updated: 0 });
    expect(lk.listParticipants).not.toHaveBeenCalled();

    inRoom({ "dm:gone": [], [ROOM]: [ZARA] });
    lk.listParticipants.mockImplementation(async (name: string) => {
      if (name === "dm:gone") throw new Error("room does not exist");
      return [{ identity: ZARA.pubkey }];
    });
    lk.removeParticipant.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "not_found", status: 404 }));
    expect(await voiceModeration.sweep()).toEqual({ rooms: 1, removed: 0, updated: 0 });
  });

  it("starts with the backend", () => {
    // Nothing else notices when it doesn't: bans still take people out at once,
    // and only someone who comes back on an old token stays.
    const boot = readFileSync(resolve(process.cwd(), "src/index.ts"), "utf-8");
    expect(boot).toMatch(/startVoiceModerationSweep\(\)/);
  });
});
