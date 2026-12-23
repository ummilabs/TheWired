import { describe, it, expect, vi, beforeEach } from "vitest";

const api = vi.fn();
vi.mock("../client", () => {
  class ApiRequestError extends Error {
    constructor(
      public status: number,
      public code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return { api: (...args: unknown[]) => api(...args), ApiRequestError };
});

import { ApiRequestError } from "../client";
import { getNip05Domains, parseNip05Domains, resetNip05DomainsCache } from "../nip05";

beforeEach(() => {
  api.mockReset();
  resetNip05DomainsCache();
});

describe("parseNip05Domains", () => {
  it("reads the domain list, lowercased and without duplicates", () => {
    expect(parseNip05Domains({ domains: ["thewired.app", "Soot.Win", "soot.win"] })).toEqual([
      "thewired.app",
      "soot.win",
    ]);
  });

  it("is null for any other shape", () => {
    expect(parseNip05Domains(null)).toBeNull();
    expect(parseNip05Domains({})).toBeNull();
    expect(parseNip05Domains({ domains: "soot.win" })).toBeNull();
    expect(parseNip05Domains({ domains: [] })).toBeNull();
    expect(parseNip05Domains({ domains: [1, ""] })).toBeNull();
  });
});

describe("getNip05Domains", () => {
  it("asks without auth and returns the served domains in the server's order", async () => {
    api.mockResolvedValue({ data: { domains: ["thewired.app", "soot.win"] } });
    expect(await getNip05Domains()).toEqual(["thewired.app", "soot.win"]);
    expect(api).toHaveBeenCalledWith("/nip05/domains", { auth: false });
  });

  it("asks once and keeps the answer", async () => {
    api.mockResolvedValue({ data: { domains: ["thewired.app", "soot.win"] } });
    await getNip05Domains();
    await getNip05Domains();
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("a server without the endpoint serves thewired.app alone, and is not asked again", async () => {
    api.mockRejectedValue(new ApiRequestError(404, "UNKNOWN", "Not Found"));
    expect(await getNip05Domains()).toEqual(["thewired.app"]);
    expect(await getNip05Domains()).toEqual(["thewired.app"]);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("falls back on a network failure but asks again next time", async () => {
    api.mockRejectedValueOnce(new Error("offline"));
    expect(await getNip05Domains()).toEqual(["thewired.app"]);
    api.mockResolvedValue({ data: { domains: ["thewired.app", "soot.win"] } });
    expect(await getNip05Domains()).toEqual(["thewired.app", "soot.win"]);
  });
});
