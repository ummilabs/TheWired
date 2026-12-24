/**
 * The same bytes are stored once, whoever uploads them. When the last person
 * who has a file deletes it at the moment somebody else uploads it, the upload
 * must not answer with the address of a file that is gone. Each test stops one
 * side in the middle and lets the other go as far as it can.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { finalizeEvent } from "nostr-tools";

/** Stops the next removal of a matching file until the test lets it go on. */
const removal = vi.hoisted(() => {
  let matches: ((path: string) => boolean) | null = null;
  let arrived = () => {};
  let held = Promise.resolve();
  return {
    hold(match: (path: string) => boolean) {
      matches = match;
      const reached = new Promise<void>((resolve) => (arrived = resolve));
      let letGo = () => {};
      held = new Promise<void>((resolve) => (letGo = resolve));
      return { reached, letGo };
    },
    async before(path: string) {
      if (!matches?.(path)) return;
      matches = null;
      arrived();
      await held;
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const unlink: typeof fs.unlink = async (path) => {
    await removal.before(String(path));
    return fs.unlink(path);
  };
  return { ...fs, unlink };
});

import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, type TestUser } from "../helpers/testUsers.js";
import { wavBytes } from "../helpers/audio.js";
import { blossomAuth, ownerRows, png, sha256Hex, upload } from "../helpers/media.js";
import { deleteRelayEventsByPubkey, ensureRelayEventsTable } from "../helpers/relayEvents.js";
import { config } from "../../src/config.js";

const BLOB_DIR = join(process.cwd(), config.blobDir);
const uploaded = new Set<string>();
let server: FastifyInstance;

async function sendForm(user: TestUser, url: string, name: string, type: string, bytes: Buffer) {
  const boundary = "----race";
  return await server.inject({
    method: "POST",
    url,
    headers: { "x-auth-pubkey": user.pubkey, "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  });
}

type Send = (user: TestUser, bytes: Buffer) => Promise<{ statusCode: number }>;
const ways: Array<[string, (seed: string) => Promise<Buffer>, Send]> = [
  ["a file", async (seed) => Buffer.from(`race ${seed}`), async (user, bytes) => await upload(server, user, bytes)],
  ["a track", async (seed) => wavBytes(`race-${seed}`), (user, bytes) => sendForm(user, "/music/upload", "a.wav", "audio/wav", bytes)],
  [
    "a cover",
    (seed) => png(`#${sha256Hex(seed).slice(0, 6)}`, 9),
    (user, bytes) => sendForm(user, "/music/upload/cover", "c.png", "image/png", bytes),
  ],
];

async function deleteFile(user: TestUser, sha256: string) {
  const headers = { authorization: blossomAuth(user, "delete", { sha256 }) };
  return await server.inject({ method: "DELETE", url: `/${sha256}`, headers });
}

async function deleteAccount(user: TestUser) {
  const vanishEvent = finalizeEvent(
    { kind: 62, created_at: Math.floor(Date.now() / 1000), tags: [["relay", "ALL_RELAYS"]], content: "" },
    user.secretKey,
  );
  return await server.inject({
    method: "DELETE",
    url: "/account",
    headers: { "x-auth-pubkey": user.pubkey },
    payload: { confirm: "delete-account", vanishEvent },
  });
}

/** Give `other` the time to finish, or to get to where it has to wait. */
const asFarAsItCan = (other: Promise<unknown>) => Promise.race([other, sleep(500)]);

async function expectOnlyOwnedBy(user: TestUser, sha256: string) {
  expect(existsSync(join(BLOB_DIR, sha256))).toBe(true);
  expect((await ownerRows(sha256)).map((r) => r.pubkey)).toEqual([user.pubkey]);
}

beforeAll(async () => {
  server = await buildTestServer();
  await ensureRelayEventsTable();
});

afterEach(async () => {
  for (const sha of uploaded) await rm(join(BLOB_DIR, sha), { force: true });
  uploaded.clear();
});

afterAll(async () => {
  await deleteRelayEventsByPubkey([LUNA.pubkey]);
  await closeTestServer();
});

describe.each(ways)("%s that somebody uploads while its last owner deletes it", (name, make, send) => {
  async function stored(seed: string) {
    const bytes = await make(`${name}-${seed}`);
    const sha256 = sha256Hex(bytes);
    uploaded.add(sha256);
    expect((await send(LUNA, bytes)).statusCode).toBeLessThan(300);
    return { bytes, sha256 };
  }

  it.each<[string, (sha256: string) => Promise<{ statusCode: number }>]>([
    ["the file", (sha256) => deleteFile(LUNA, sha256)],
    ["the account", () => deleteAccount(LUNA)],
  ])("is there afterwards when the deletion of %s came first", async (what, remove) => {
    const { bytes, sha256 } = await stored(`first-${what}`);
    const { reached, letGo } = removal.hold((path) => path === join(BLOB_DIR, sha256));
    const deletion = remove(sha256);
    await reached;
    const again = send(MARCUS, bytes);
    await asFarAsItCan(again);
    letGo();
    expect((await deletion).statusCode).toBeLessThan(300);
    expect((await again).statusCode).toBeLessThan(300);
    await expectOnlyOwnedBy(MARCUS, sha256);
  });

  it("is there afterwards when the upload came first", async () => {
    const { bytes, sha256 } = await stored("second");
    // It has found the file in place, and drops its own copy.
    const { reached, letGo } = removal.hold((path) => path.includes("/.tmp_"));
    const again = send(MARCUS, bytes);
    await reached;
    const deletion = deleteFile(LUNA, sha256);
    await asFarAsItCan(deletion);
    letGo();
    expect((await deletion).statusCode).toBe(204);
    expect((await again).statusCode).toBeLessThan(300);
    await expectOnlyOwnedBy(MARCUS, sha256);
  });
});
