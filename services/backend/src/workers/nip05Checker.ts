import { checkNip05, parseNip05 } from "../lib/nip05Check.js";
import { startLockedInterval } from "../lib/workerLock.js";
import { nip05CheckService, type DueCheck, type Places } from "../services/nip05CheckService.js";

/** The checks one pass makes, and the most of them that go to one domain. */
export const PLACES: Places = { platform: 20, confirmed: 10, others: 10 };
export const CHECKS_PER_DOMAIN = 5;
/** Domains asked at the same time; one domain gets one request at a time. */
export const PARALLEL_DOMAINS = 4;

const INTERVAL_MS = 30_000;
/** One pass in this many goes through the people of this platform first, to see
 *  whose address is new or old: every ten minutes. */
export const PASSES_PER_ROUND = 20;

/** One pass over the addresses that wait (nip05CheckService.due). */
export async function runNip05Checks(pass: number, check: typeof checkNip05 = checkNip05): Promise<void> {
  if (pass % PASSES_PER_ROUND === 0) await nip05CheckService.askAboutPlatform();
  const byDomain = new Map<string, DueCheck[]>();
  for (const row of await nip05CheckService.due(PLACES, CHECKS_PER_DOMAIN)) {
    byDomain.set(row.domain, [...(byDomain.get(row.domain) ?? []), row]);
  }
  const waiting = [...byDomain.values()];
  const askInTurn = async () => {
    for (let rows = waiting.shift(); rows; rows = waiting.shift()) {
      for (const row of rows) {
        const handle = parseNip05(row.nip05);
        await nip05CheckService.record(row, handle ? await check(handle, row.pubkey) : "denied");
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_DOMAINS }, askInTurn));
}

/** Ask domains about the NIP-05 addresses of profiles, on one backend at a time. */
export function startNip05Checker(): { stop: () => void } {
  let pass = 0;
  return startLockedInterval({
    name: "nip05Checker",
    intervalMs: INTERVAL_MS,
    initialDelayMs: INTERVAL_MS,
    task: () => runNip05Checks(pass++),
  });
}
