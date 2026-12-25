/** What a production boot refuses and what it only warns about. */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  assertProductionConfig,
  checkProductionConfig,
  PUBLIC_SECRETS,
  REQUIRED_IN_PRODUCTION,
} from "../../src/configCheck.js";

const root = resolve(__dirname, "../../../..");
/** Everything set, nothing of it a development value. */
const good = (): Record<string, string | undefined> => ({
  NODE_ENV: "production",
  ...Object.fromEntries(REQUIRED_IN_PRODUCTION.map((k) => [k, `value-of-${k}`])),
  ALLOWED_ORIGINS: "https://app.example",
  INGEST_SECRET_KEY: "ingest",
  GATEWAY_AUTH_MODE: "enforce",
  GATEWAY_SHARED_SECRET: "shared",
});

describe("production config", () => {
  it("accepts a complete one without a word", () => {
    expect(checkProductionConfig(good())).toEqual({ refuse: [], warn: [] });
  });

  it.each([...REQUIRED_IN_PRODUCTION, "ALLOWED_ORIGINS"])("refuses to start without %s", (key) => {
    for (const value of [undefined, "", "  "]) {
      const { refuse } = checkProductionConfig({ ...good(), [key]: value });
      expect(refuse).toEqual([expect.stringContaining(key)]);
    }
  });

  it("refuses an origin list of only separators, which allows every origin", () => {
    expect(checkProductionConfig({ ...good(), ALLOWED_ORIGINS: " , " }).refuse).toHaveLength(1);
  });

  it("refuses a secret that is public in the repository, without printing it", () => {
    for (const [key, values] of Object.entries(PUBLIC_SECRETS)) {
      for (const value of values) {
        const { refuse } = checkProductionConfig({ ...good(), [key]: value });
        expect(refuse).toEqual([expect.stringContaining(key)]);
        expect(refuse[0]).not.toContain(`"${value}"`);
      }
    }
  });

  it("knows the development secrets the source really falls back to", () => {
    const source = ["config.ts", "lib/mediaToken.ts"]
      .map((f) => readFileSync(resolve(root, "services/backend/src", f), "utf-8"))
      .join();
    for (const values of Object.values(PUBLIC_SECRETS)) {
      for (const value of values) expect(source).toContain(`"${value}"`);
    }
  });

  it.each([
    ["INGEST_SECRET_KEY", ""],
    ["GATEWAY_AUTH_MODE", "off"],
    ["GATEWAY_SHARED_SECRET", ""],
    ["LIVEKIT_API_KEY", "devkey"],
    ["TRUST_PROXY", "true"],
  ])("only warns about %s", (key, value) => {
    const { refuse, warn } = checkProductionConfig({ ...good(), [key]: value });
    expect(refuse).toEqual([]);
    expect(warn).toEqual([expect.stringContaining(key)]);
  });

  it("reports every problem at once, and never a value", () => {
    const env = { ...good(), DATABASE_URL: "", LIVEKIT_API_SECRET: "secret", TRUST_PROXY: "true", MEDIA_TOKEN_SECRET: "" };
    const report = vi.fn();
    let message = "";
    try {
      assertProductionConfig(env, report);
    } catch (err) {
      message = (err as Error).message;
    }
    for (const key of ["DATABASE_URL", "LIVEKIT_API_SECRET", "MEDIA_TOKEN_SECRET"]) expect(message).toContain(key);
    expect(report).toHaveBeenCalledOnce();
    expect(message + report.mock.calls.join()).not.toContain("value-of-");
  });

  it("does nothing outside production", () => {
    const report = vi.fn();
    expect(() => assertProductionConfig({ NODE_ENV: "development" }, report)).not.toThrow();
    expect(() => assertProductionConfig({}, report)).not.toThrow();
    expect(report).not.toHaveBeenCalled();
  });

  it("refuses only on variables docker-compose.prod.yml hands to the backend", () => {
    const lines = readFileSync(resolve(root, "docker-compose.prod.yml"), "utf-8").split("\n");
    // There is a network of the same name.
    const start = lines.indexOf("  backend:", lines.indexOf("services:"));
    expect(start).toBeGreaterThan(-1);
    const length = lines.slice(start + 1).findIndex((l) => /^ {0,2}[^\s#]/.test(l));
    const block = lines.slice(start + 1, length === -1 ? undefined : start + 1 + length);
    const envAt = block.indexOf("    environment:");
    const envEnd = block.slice(envAt + 1).findIndex((l) => /^ {4}[^\s#]/.test(l));
    const forwarded = block
      .slice(envAt + 1, envEnd === -1 ? undefined : envAt + 1 + envEnd)
      .map((l) => l.match(/^\s+(?:- )?([A-Z][A-Z0-9_]*)\s*[:=]/)?.[1])
      .filter(Boolean);
    expect(forwarded).toContain("NODE_ENV");
    expect(forwarded).not.toContain("TRUSTED_PROXIES"); // the gateway's: the parser stays inside the backend
    for (const key of [...REQUIRED_IN_PRODUCTION, ...Object.keys(PUBLIC_SECRETS), "ALLOWED_ORIGINS"]) {
      expect(forwarded).toContain(key);
    }
  });
});
