/** The feed worker as the process it runs as: nothing here is mocked. */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/connection.js";
import { countOf } from "../nostrFeed/db.js";
import { until } from "../nostrFeed/fakeRelay.js";

const DEAD_RELAY = "ws://127.0.0.1:9";
let dir: string;
let running: { child: ChildProcess; ended: Promise<number | null> }[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "feed-worker-"));
  running = [];
});
afterEach(async () => {
  for (const { child } of running) child.kill("SIGKILL");
  await Promise.all(running.map((r) => r.ended));
  rmSync(dir, { recursive: true, force: true });
});

function start(env: Record<string, string>) {
  const aliveFile = join(dir, `alive-${running.length}`);
  const child = spawn(process.execPath, ["--import", "tsx", "src/feedWorker.ts"], {
    env: {
      ...process.env, NODE_ENV: "development", RELAY_URL: DEAD_RELAY, NOSTR_FEED_ALIVE_FILE: aliveFile,
      NOSTR_FEED_NOTE_RELAYS: DEAD_RELAY, NOSTR_FEED_ACT_RELAYS: DEAD_RELAY, NOSTR_FEED_GRAPH_RELAYS: DEAD_RELAY, ...env,
    },
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const ended = new Promise<number | null>((resolve) => child.on("exit", resolve));
  running.push({ child, ended });
  const says = async (text: string) => {
    const end = Date.now() + 25_000;
    while (!output.includes(text)) {
      if (Date.now() > end || child.exitCode !== null) throw new Error(`did not say "${text}", but:\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  return { child, ended, says, output: () => output, alive: () => statSync(aliveFile).mtimeMs };
}

describe("the feed worker's process", () => {
  it("only cleans up while it is off, stays alive, and stops when told", async () => {
    await db.execute(sql`INSERT INTO app.nostr_feed_posts (id, pubkey, created_at, content, tags, sig) VALUES ('old', 'x', 1, '', '[]', '')`);
    const cleaning = start({ NOSTR_FEED: "off" });
    await cleaning.says("is off");
    await until("the old note to go", async () => (await countOf("posts")) === 0, 15_000);
    expect(cleaning.output()).not.toContain("started");
    cleaning.child.kill("SIGTERM");
    expect(await cleaning.ended, cleaning.output()).toBe(0);
    // Off must not need a database.
    const worker = start({ NOSTR_FEED: "off", DATABASE_URL: "postgres://nobody@127.0.0.1:9/none" });
    await worker.says("is off");
    expect(Date.now() - worker.alive()).toBeLessThan(30_000);
    worker.child.kill("SIGTERM");
    expect(await worker.ended, worker.output()).toBe(0);
  });

  it("works alone: a second one waits, and takes over when the first is gone", async () => {
    const first = start({ NOSTR_FEED: "collect" });
    await first.says("started (collect)");
    const second = start({ NOSTR_FEED: "collect" });
    await second.says("standing by");
    expect(second.output()).not.toContain("started");
    // Killed, so that nothing can be handed over in order.
    first.child.kill("SIGKILL");
    await second.says("started (collect)");
    second.child.kill("SIGTERM");
    expect(await second.ended, second.output()).toBe(0);
  });

  it("waits for a database that is not there yet", async () => {
    const worker = start({ NOSTR_FEED: "collect", DATABASE_URL: "postgres://nobody@127.0.0.1:9/none" });
    await worker.says("waiting");
    expect(worker.child.exitCode).toBeNull();
    worker.child.kill("SIGTERM");
    expect(await worker.ended, worker.output()).toBe(0);
  });
});
