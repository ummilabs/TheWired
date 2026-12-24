/**
 * One pass over the NIP-05 addresses somebody looked at: how many checks it
 * makes, how many of them run at once, and that what they find is kept.
 */
import { describe, it, expect } from "vitest";
import { db } from "../../src/db/connection.js";
import { cachedProfiles } from "../../src/db/schema/profiles.js";
import type { checkNip05 } from "../../src/lib/nip05Check.js";
import { nip05CheckService } from "../../src/services/nip05CheckService.js";
import {
  CHECKS_PER_DOMAIN,
  CHECKS_PER_PASS,
  PARALLEL_DOMAINS,
  runNip05Checks,
} from "../../src/workers/nip05Checker.js";

const pk = (n: number) => n.toString(16).padStart(64, "0");

async function lookedAt(claims: string[]) {
  const profiles = claims.map((nip05, i) => ({ pubkey: pk(i + 1), nip05, fetchedAt: 1 }));
  await db.insert(cachedProfiles).values(profiles);
  await nip05CheckService.statesFor(profiles);
  return profiles;
}

describe("a pass", () => {
  it("writes down what each check found", async () => {
    const profiles = await lookedAt(["Yes@a.example", "no@b.example", "down@c.example"]);
    const asked: string[] = [];
    await runNip05Checks(async ({ local, domain }, pubkey) => {
      asked.push(`${local}@${domain} ${pubkey}`);
      return local === "yes" ? "match" : local === "no" ? "denied" : "unreachable";
    });
    expect(asked.sort()).toEqual([`down@c.example ${pk(3)}`, `no@b.example ${pk(2)}`, `yes@a.example ${pk(1)}`]);
    expect([...(await nip05CheckService.statesFor(profiles)).values()]).toEqual(["confirmed", "mismatch", "unknown"]);
  });

  it("asks a few domains at once, each one question at a time, and leaves the rest for the next", async () => {
    const many = Array.from({ length: 30 }, (_, i) => `n${i}@big.example`);
    const wide = Array.from({ length: 60 }, (_, i) => `n@d${i}.example`);
    await lookedAt([...many, ...wide]);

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
    await runNip05Checks(check);
    expect(checks).toBe(CHECKS_PER_PASS);
    expect(perDomain.get("big.example")).toBe(CHECKS_PER_DOMAIN);
    expect(atOnce).toBe(PARALLEL_DOMAINS);

    // Nothing is asked twice, and everything gets its turn.
    for (let i = 0; i < 6; i++) await runNip05Checks(check);
    expect(checks).toBe(many.length + wide.length);
  });

  it("asks nobody when nothing is due", async () => {
    await runNip05Checks(async () => {
      throw new Error("asked");
    });
  });
});
