import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { cloudflareTunnelService } from "../../src/services/cloudflareTunnelService.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db/connection.js";
import { relayTunnels } from "../../src/db/schema/relays.js";

/**
 * Pure-guard tests for named-tunnel provisioning (Decentralized Spaces, M7).
 * These cover the paths that short-circuit before any Cloudflare API call or DB
 * write, so they need neither network nor Postgres.
 */
describe("cloudflareTunnelService", () => {
  function validSecret(): string {
    return Buffer.alloc(32, 7).toString("base64");
  }

  it("derives a stable, distinct subdomain per pubkey", () => {
    const a = cloudflareTunnelService.deriveSubdomain("a".repeat(64));
    const b = cloudflareTunnelService.deriveSubdomain("b".repeat(64));
    expect(a).toMatch(/^[0-9a-f]{20}$/);
    expect(a).not.toBe(b);
    // Deterministic: same input → same label across calls.
    expect(cloudflareTunnelService.deriveSubdomain("a".repeat(64))).toBe(a);
  });

  it("reports not-configured when Cloudflare env is unset (test env)", () => {
    expect(cloudflareTunnelService.configured()).toBe(false);
  });

  it("returns TUNNEL_NOT_CONFIGURED without touching network/DB when unconfigured", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await cloudflareTunnelService.provision("a".repeat(64), validSecret());
    expect(res).toMatchObject({ ok: false, code: "TUNNEL_NOT_CONFIGURED", status: 503 });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("rejects a malformed connector secret with 400 (no provisioning)", async () => {
    const configuredSpy = vi.spyOn(cloudflareTunnelService, "configured").mockReturnValue(true);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await cloudflareTunnelService.provision("a".repeat(64), "not-base64-32-bytes!!");
    expect(res).toMatchObject({ ok: false, code: "INVALID_TUNNEL_SECRET", status: 400 });
    expect(fetchSpy).not.toHaveBeenCalled();
    configuredSpy.mockRestore();
    fetchSpy.mockRestore();
  });

  it("accepts a base64 32-byte secret as valid (passes the secret guard)", async () => {
    // configured() true + valid secret → it proceeds past the guards to the CF
    // call, which we stub to fail fast so no real network happens.
    const configuredSpy = vi.spyOn(cloudflareTunnelService, "configured").mockReturnValue(true);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("network disabled in test"));
    const res = await cloudflareTunnelService.provision("a".repeat(64), validSecret());
    // The valid secret got past validation; failure is the stubbed CF error.
    expect(res).toMatchObject({ ok: false, code: "CLOUDFLARE_ERROR", status: 502 });
    expect(fetchSpy).toHaveBeenCalled();
    configuredSpy.mockRestore();
    fetchSpy.mockRestore();
  });
});

describe("cloudflareTunnelService.deprovision (account deletion)", () => {
  it("skips a tunnel already gone on Cloudflare instead of failing the deletion", async () => {
    const owner = "c".repeat(64);
    await db.insert(relayTunnels).values({ ownerPubkey: owner, tunnelId: "gone", hostname: "x.relay.test" });
    const configuredSpy = vi.spyOn(cloudflareTunnelService, "configured").mockReturnValue(true);
    const calls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`);
      // Every lookup finds nothing: no live tunnel, no CNAME.
      return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
    });
    expect(await cloudflareTunnelService.deprovision(owner)).toBe(1);
    expect(calls.some((c) => c.startsWith("DELETE"))).toBe(false);
    expect(await db.select().from(relayTunnels)).toHaveLength(0);
    fetchSpy.mockRestore();
    configuredSpy.mockRestore();
  });
});

describe("cloudflareTunnelService.provision (how many tunnels there may be)", () => {
  const SECRET = Buffer.alloc(32, 7).toString("base64");
  const owner = (n: number) => String(n).padStart(64, "0");
  const rows = () => db.select().from(relayTunnels);
  const limits = config as { maxRelayTunnels: number };
  const usualLimit = limits.maxRelayTunnels;

  /** Cloudflare's API as far as provisioning uses it. `refuse` names the calls
   *  it turns down, as "METHOD last-part-of-the-path". */
  let tunnels: Map<string, string>;
  let refuse: string[];
  let calls: string[];

  beforeEach(() => {
    tunnels = new Map();
    refuse = [];
    calls = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(cloudflareTunnelService, "configured").mockReturnValue(true);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const call = `${init?.method ?? "GET"} ${url.pathname.split("/").pop()}`;
      calls.push(call);
      const answer = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
      if (refuse.includes(call)) {
        return answer({ success: false, errors: [{ code: 1, message: "record quota of zone 1234 exceeded" }] }, 400);
      }
      if (call === "POST cfd_tunnel") {
        const { name } = JSON.parse(String(init?.body));
        tunnels.set(name, `tunnel-${tunnels.size + 1}`);
        return answer({ success: true, result: { id: tunnels.get(name) } });
      }
      if (call === "GET cfd_tunnel") {
        const id = tunnels.get(url.searchParams.get("name") ?? "");
        return answer({ success: true, result: id ? [{ id }] : [] });
      }
      return answer({ success: true, result: [] });
    });
  });
  afterEach(() => {
    limits.maxRelayTunnels = usualLimit;
    vi.restoreAllMocks();
  });

  const provision = (n: number) => cloudflareTunnelService.provision(owner(n), SECRET);

  it("refuses a new owner past the limit, and keeps serving those who have one", async () => {
    limits.maxRelayTunnels = 1;
    expect(await provision(1)).toMatchObject({ ok: true, tunnelId: "tunnel-1" });
    calls = [];
    expect(await provision(2)).toMatchObject({ ok: false, code: "TUNNEL_LIMIT", status: 503 });
    expect(calls).toEqual([]);
    expect(await provision(1)).toMatchObject({ ok: true, tunnelId: "tunnel-1" });
    expect(tunnels.size).toBe(1);
  });

  it("says in the log that every place is taken, once until one is given out again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    limits.maxRelayTunnels = 1;
    await provision(1);
    expect(warn).not.toHaveBeenCalled();
    await provision(2);
    await provision(1); // has one, which says nothing about the room there is
    await provision(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/all 1 relay addresses .*MAX_RELAY_TUNNELS/);

    await cloudflareTunnelService.deprovision(owner(1));
    await provision(2);
    await provision(3);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("holds for requests that arrive together", async () => {
    limits.maxRelayTunnels = 2;
    const results = await Promise.all([1, 2, 3, 4, 5, 6].map(provision));
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(tunnels.size).toBe(2);
    expect(await rows()).toHaveLength(2);
  });

  it("gives the place back when no tunnel was made, and answers in its own words", async () => {
    refuse = ["POST cfd_tunnel"];
    const result = await provision(1);
    expect(result).toMatchObject({ ok: false, code: "CLOUDFLARE_ERROR", status: 502 });
    expect(JSON.stringify(result)).not.toContain("zone 1234");
    expect(await rows()).toHaveLength(0);
  });

  it("keeps the owner of a tunnel whose name could not be set, who can finish or remove it", async () => {
    refuse = ["POST dns_records"];
    expect(await provision(1)).toMatchObject({ ok: false, code: "CLOUDFLARE_ERROR" });
    expect(await rows()).toMatchObject([{ ownerPubkey: owner(1), tunnelId: "tunnel-1" }]);

    refuse = [];
    expect(await provision(1)).toMatchObject({ ok: true, tunnelId: "tunnel-1" });
    expect(tunnels.size).toBe(1);

    calls = [];
    expect(await cloudflareTunnelService.deprovision(owner(1))).toBe(1);
    expect(calls).toContain("DELETE tunnel-1");
  });
});
