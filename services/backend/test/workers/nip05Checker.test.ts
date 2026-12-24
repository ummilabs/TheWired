/**
 * One pass over the NIP-05 addresses that wait: how many checks it makes, how
 * many of them run at once, and that what they find is kept.
 */
import { describe, it, expect } from "vitest";
import { db } from "../../src/db/connection.js";
import { accountClients } from "../../src/db/schema/accountClients.js";
import { cachedProfiles } from "../../src/db/schema/profiles.js";
import { nip05Checks } from "../../src/db/schema/nip05.js";
import type { checkNip05 } from "../../src/lib/nip05Check.js";
import { nip05CheckService } from "../../src/services/nip05CheckService.js";
import {
  CHECKS_PER_DOMAIN,
  PARALLEL_DOMAINS,
  PASSES_PER_ROUND,
  PLACES,
  runNip05Checks,
} from "../../src/workers/nip05Checker.js";

const pk = (n: number) => n.toString(16).padStart(64, "0");
const CHECKS_PER_PASS = PLACES.platform + PLACES.confirmed + PLACES.others;
/** A pass that does not go through the people of this platform. */
const PASS = 1;

async function askedFor(claims: string[]) {
  const profiles = claims.map((nip05, i) => ({ pubkey: pk(i + 1), nip05, fetchedAt: 1 }));
  await db.insert(cachedProfiles).values(profiles);
  await nip05CheckService.askAbout(profiles);
  return profiles;
}

describe("a pass", () => {
  it("writes down what each check found", async () => {
    const profiles = await askedFor(["Yes@a.example", "no@b.example", "down@c.example"]);
    const asked: string[] = [];
    await runNip05Checks(PASS, async ({ local, domain }, pubkey) => {
      asked.push(`${local}@${domain} ${pubkey}`);
      return local === "yes" ? "match" : local === "no" ? "denied" : "unreachable";
    });
    expect(asked.sort()).toEqual([`down@c.example ${pk(3)}`, `no@b.example ${pk(2)}`, `yes@a.example ${pk(1)}`]);
    const known = [...(await nip05CheckService.statesFor(profiles)).values()];
    expect(known.map((k) => k.state)).toEqual(["confirmed", "mismatch", "unknown"]);
  });

  it("asks a few domains at once, each one question at a time, and leaves the rest for the next", async () => {
    const many = Array.from({ length: 30 }, (_, i) => `n${i}@big.example`);
    const wide = Array.from({ length: 60 }, (_, i) => `n@d${i}.example`);
    await askedFor([...many, ...wide]);

    const open = new Map<string, number>();
    let checks = 0;
    let atOnce = 0;
    const perDomain = new Map<string, number>();
    const check: typeof checkNip05 = async ({ domain }) => {
      checks += 1;
      perDomain.set(domain, (perDomain.get(domain) ?? 0) + 1);
      open.set(domain, (open.get(domain) ?? 0) + 1);
      expect(open.get(domain)).toBe(1);
      atOnce = Math.max(atOnce, open.size);
      await new Promise((r) => setTimeout(r, 5));
      open.delete(domain);
      return "match";
    };
    await runNip05Checks(PASS, check);
    expect(checks).toBe(CHECKS_PER_PASS);
    expect(atOnce).toBe(PARALLEL_DOMAINS);

    // Nothing is asked twice, and everything gets its turn.
    let most = 0;
    for (let i = 0; i < 8; i++) {
      const before = perDomain.get("big.example") ?? 0;
      await runNip05Checks(PASS, check);
      most = Math.max(most, perDomain.get("big.example")! - before);
    }
    expect(most).toBe(CHECKS_PER_DOMAIN);
    expect(checks).toBe(many.length + wide.length);
  });

  it("asks nobody when nothing is due", async () => {
    await runNip05Checks(0, async () => {
      throw new Error("asked");
    });
  });

  it("goes through the people of this platform now and then, starting with the first", async () => {
    await db.insert(cachedProfiles).values({ pubkey: pk(1), nip05: "here@a.example", fetchedAt: 1 });
    await db.insert(accountClients).values({ pubkey: pk(1), client: "desktop", version: "1" });
    const asked: number[] = [];
    for (let pass = 0; pass <= PASSES_PER_ROUND; pass++) {
      await runNip05Checks(pass, async () => {
        asked.push(pass);
        return "match";
      });
      // It is due again at once.
      await db.update(nip05Checks).set({ dueAt: new Date(0) });
    }
    expect(asked).toEqual([0, PASSES_PER_ROUND]);
  });
});
