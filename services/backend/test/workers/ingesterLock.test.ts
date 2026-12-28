/**
 * One ingester per platform relay: the lease, its loss and the takeover.
 * ioredis-mock runs the Lua. Time is faked, so a slow machine cannot let a
 * lease lapse; vi.waitFor moves it on between its checks.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ingesterLockKey, startSingleIngester } from "../../src/workers/ingesterLock.js";
import { getRedis } from "../../src/lib/redis.js";
import { ingestLockHeld } from "../../src/lib/metrics/index.js";

const LEASE = 6000;
const redis = getRedis();
const handles: { stop: () => Promise<void> }[] = [];
/** Everything running at once, over all fake backends. */
let running = 0;
let peak = 0;

function backend(over: { stopMs?: number; scope?: string; start?: () => { stop: () => Promise<void> } } = {}) {
  const state = { starts: 0, stops: 0, active: false };
  const handle = startSingleIngester({
    leaseMs: LEASE,
    scope: over.scope ?? "wss://own",
    start:
      over.start ??
      (() => {
        state.starts++;
        state.active = true;
        peak = Math.max(peak, ++running);
        return {
          stop: async () => {
            await new Promise((r) => setTimeout(r, over.stopMs ?? 0));
            running--;
            state.stops++;
            state.active = false;
          },
        };
      }),
  });
  handles.push(handle);
  return Object.assign(state, { stop: handle.stop });
}
const until = (check: () => void, timeout = LEASE * 3) => vi.waitFor(check, { timeout, interval: 50 });
const sleep = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  await redis.flushall();
  running = peak = 0;
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  const stopping = Promise.all(handles.splice(0).map((h) => h.stop()));
  await vi.advanceTimersByTimeAsync(LEASE * 2);
  await stopping;
  vi.useRealTimers();
});

describe("startSingleIngester", () => {
  it("lets one backend ingest, past the length of the lease, and the other takes over when it stops", async () => {
    const a = backend({ stopMs: 500 });
    await until(() => expect(a.active).toBe(true));
    const b = backend();
    await sleep(LEASE * 1.5);
    expect([a.active, b.starts]).toEqual([true, 0]);

    const stopping = a.stop();
    await sleep(500);
    await stopping;
    await until(() => expect(b.active).toBe(true), LEASE / 2);
    expect(peak).toBe(1); // a had closed its sockets before b opened any
  });

  it("stops ingesting when another process has the lock, stands by, and comes back", async () => {
    const a = backend();
    await until(() => expect(a.active).toBe(true));
    expect(ingestLockHeld.get()).toBe(1);
    await redis.set(ingesterLockKey("wss://own"), "someone else");
    await until(() => expect(a.active).toBe(false));
    expect(ingestLockHeld.get()).toBe(0);

    // Its stop() must not take the other's lock away.
    const c = backend();
    await sleep(500);
    await c.stop();
    expect(await redis.get(ingesterLockKey("wss://own"))).toBe("someone else");

    await redis.del(ingesterLockKey("wss://own"));
    await until(() => expect(a.active).toBe(true));
    expect(a.starts).toBe(2);
  });

  it.each([
    ["errors", () => Promise.reject(new Error("redis away"))],
    ["does not answer", () => new Promise(() => {})],
  ])("stops before the lease can lapse when Redis %s", async (_what, answer) => {
    const a = backend();
    await until(() => expect(a.active).toBe(true));
    const spy = vi.spyOn(redis, "eval").mockImplementation(answer as never);
    const since = Date.now();
    await until(() => expect(a.active).toBe(false));
    expect(Date.now() - since).toBeLessThan(LEASE);
    // The lease itself is still there: nobody can have started meanwhile.
    expect(await redis.get(ingesterLockKey("wss://own"))).not.toBeNull();
    spy.mockRestore();
  });

  it("resumes when Redis is back", async () => {
    const a = backend();
    await until(() => expect(a.active).toBe(true));
    const spy = vi.spyOn(redis, "eval").mockRejectedValue(new Error("redis away") as never);
    await until(() => expect(a.active).toBe(false));
    spy.mockRestore();
    await until(() => expect(a.active).toBe(true));
  });

  it("does not start a second ingester while the first is still closing", async () => {
    const a = backend({ stopMs: LEASE });
    await until(() => expect(a.active).toBe(true));
    await redis.set(ingesterLockKey("wss://own"), "someone else");
    await until(() => expect(ingestLockHeld.get()).toBe(0));
    await redis.del(ingesterLockKey("wss://own"));
    await until(() => expect(a.starts).toBe(2));
    expect(peak).toBe(1);
  });

  it("tries again when starting failed", async () => {
    let tries = 0;
    backend({
      start: () => {
        if (++tries < 3) throw new Error("no");
        return { stop: async () => {} };
      },
    });
    await until(() => expect(tries).toBe(3));
    await until(() => expect(ingestLockHeld.get()).toBe(1));
  });

  it("does not block a stack that has a relay of its own", async () => {
    const a = backend();
    const b = backend({ scope: "wss://other" });
    await until(() => expect([a.active, b.active]).toEqual([true, true]));
  });
});
