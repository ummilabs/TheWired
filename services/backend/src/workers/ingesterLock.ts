import { randomUUID } from "node:crypto";
import { config } from "../config.js";
import { getRedis } from "../lib/redis.js";
import { ingestLockHeld } from "../lib/metrics/index.js";
import { startRelayIngester } from "./relayConnectionManager.js";

/**
 * One ingester per platform relay, however many backends run.
 *
 * Every other worker takes a lock per tick (lib/workerLock.ts). The ingester
 * has no ticks: it holds sockets for as long as it lives, and two of them
 * would count every message twice and plan every push twice. So it holds a
 * lease: the process that has it ingests and keeps renewing it; the others
 * look every few seconds and take over when it lapses.
 *
 * A lease that cannot be renewed counts as lost BEFORE it lapses in Redis, so
 * ingestion here has stopped by the time another process can start. That
 * includes Redis being unreachable. (workerLock runs its jobs anyway in that
 * case; the ingester's cursors, dedupe and handlers all need Redis, and what
 * it misses is fetched from the cursor afterwards.) Losing the lease only
 * stops ingestion: the API keeps serving and this process stands by.
 */

export const INGESTER_LEASE_MS = 30_000;

/** Extend the lease if it is ours, or take it if it lapsed and nobody did (a
 *  long event-loop stall). 0 = another process has it. */
const RENEW_LUA = `
local holder = redis.call("get", KEYS[1])
if holder == ARGV[1] then
  redis.call("pexpire", KEYS[1], ARGV[2])
  return 1
end
if not holder then
  redis.call("set", KEYS[1], ARGV[1], "PX", ARGV[2])
  return 1
end
return 0
`;

const RELEASE_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

export interface SingleIngesterOptions {
  /** What to run while holding the lease. */
  start?: () => { stop: () => Promise<void> };
  leaseMs?: number;
  /** Scope of the lock; defaults to the platform relay's URL, so a second
   *  stack that shares this Redis but has a relay of its own is not blocked. */
  scope?: string;
}

export function ingesterLockKey(scope: string = config.relayUrl): string {
  return `ingester:lock:${Buffer.from(scope).toString("base64url")}`;
}

export function startSingleIngester(opts: SingleIngesterOptions = {}): { stop: () => Promise<void> } {
  const redis = getRedis();
  const start = opts.start ?? (() => startRelayIngester());
  const leaseMs = opts.leaseMs ?? INGESTER_LEASE_MS;
  const key = ingesterLockKey(opts.scope);
  const token = `${process.pid}-${randomUUID()}`;
  const tickMs = Math.floor(leaseMs / 6);
  /** Give up this long after the last renewal that worked. */
  const giveUpMs = Math.floor((leaseMs * 2) / 3);

  let running: { stop: () => Promise<void> } | null = null;
  let renewedAt = 0;
  let stopped = false;
  let standbyLogged = false;
  let redisDownLogged = false;
  let asking = false;
  // Starts and stops run one after another: a re-won lease must not start a
  // second ingester while the first is still closing.
  let chain: Promise<void> = Promise.resolve();
  let wanted = false;
  ingestLockHeld.set(0);

  function settle(): Promise<void> {
    chain = chain.then(async () => {
      try {
        if (wanted && !running) {
          running = start();
        } else if (!wanted && running) {
          const current = running;
          running = null;
          await current.stop();
        }
      } catch (err) {
        console.error("[ingester] failed to start or stop:", (err as Error).message);
        // The next renewal tries again.
        if (!running) {
          wanted = false;
          ingestLockHeld.set(0);
        }
      }
    });
    return chain;
  }

  function hold(): void {
    if (wanted) return;
    wanted = true;
    standbyLogged = false;
    ingestLockHeld.set(1);
    console.log("[ingester] holding the ingester lock");
    void settle();
  }

  function lose(why: string): void {
    if (!wanted) return;
    wanted = false;
    ingestLockHeld.set(0);
    console.error(`[ingester] lost the ingester lock (${why}): ingestion stopped, standing by`);
    void settle();
  }

  async function ask(): Promise<void> {
    asking = true;
    // From before the command is sent: Redis counts the lease from some
    // moment after this.
    const askedAt = Date.now();
    try {
      const mine = Number(await redis.eval(RENEW_LUA, 1, key, token, String(leaseMs))) === 1;
      redisDownLogged = false;
      if (stopped) return;
      if (!mine) {
        lose("another process has it");
        if (!standbyLogged) {
          standbyLogged = true;
          console.log("[ingester] another backend is ingesting; standing by");
        }
        return;
      }
      renewedAt = askedAt;
      // An answer so late that the lease is nearly over again is not a lease.
      if (Date.now() - renewedAt < giveUpMs) hold();
    } catch (err) {
      if (!redisDownLogged) {
        redisDownLogged = true;
        console.warn(`[ingester] cannot reach the ingester lock: ${(err as Error).message}`);
      }
    } finally {
      asking = false;
    }
  }

  function tick(): void {
    if (stopped) return;
    // Checked on the timer, not on the reply: with Redis away the client
    // queues commands and a renewal may not settle for minutes.
    if (wanted && Date.now() - renewedAt >= giveUpMs) lose("it could not be renewed in time");
    if (!asking) void ask();
  }

  tick();
  const timer = setInterval(tick, tickMs);

  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      wanted = false;
      ingestLockHeld.set(0);
      await settle();
      // After the sockets are closed, so the next holder overlaps with nothing.
      // Bounded: with Redis away the command would sit in the client's queue,
      // and the lease lapses by itself.
      await Promise.race([
        redis.eval(RELEASE_LUA, 1, key, token).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1_000).unref()),
      ]);
    },
  };
}
