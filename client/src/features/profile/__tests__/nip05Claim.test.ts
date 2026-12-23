import { describe, it, expect, vi, beforeEach } from "vitest";

const registerNip05 = vi.fn();
const getMyNip05 = vi.fn();
const getNip05Domains = vi.fn();
vi.mock("@/lib/api/nip05", () => ({
  registerNip05: (...args: unknown[]) => registerNip05(...args),
  getMyNip05: (...args: unknown[]) => getMyNip05(...args),
  getNip05Domains: (...args: unknown[]) => getNip05Domains(...args),
}));

import { claimNip05ForSave } from "../nip05Claim";

const BOTH = ["thewired.app", "soot.win"];
const apiError = (code: string, message = code) => Object.assign(new Error(message), { code });

beforeEach(() => {
  registerNip05.mockReset();
  getMyNip05.mockReset();
  getNip05Domains.mockReset();
  getNip05Domains.mockResolvedValue(BOTH);
});

describe("claimNip05ForSave", () => {
  it("registers the name behind a thewired.app address", async () => {
    registerNip05.mockResolvedValue({ data: { username: "luna", nip05: "luna@thewired.app" } });
    expect(await claimNip05ForSave("luna@thewired.app", BOTH)).toBeNull();
    expect(registerNip05).toHaveBeenCalledWith("luna");
  });

  it("registers the same name for a soot.win address", async () => {
    registerNip05.mockResolvedValue({ data: { username: "luna", nip05: "luna@thewired.app" } });
    expect(await claimNip05ForSave("Luna@soot.win", BOTH)).toBeNull();
    expect(registerNip05).toHaveBeenCalledWith("luna");
  });

  it("leaves other domains alone, without asking the server anything", async () => {
    expect(await claimNip05ForSave("luna@example.com", BOTH)).toBeNull();
    expect(await claimNip05ForSave("", BOTH)).toBeNull();
    expect(registerNip05).not.toHaveBeenCalled();
    expect(getNip05Domains).not.toHaveBeenCalled();
  });

  it("asks for the domains again when an own-domain address is saved before they loaded", async () => {
    registerNip05.mockResolvedValue({ data: { username: "luna", nip05: "luna@thewired.app" } });
    expect(await claimNip05ForSave("luna@soot.win", ["thewired.app"])).toBeNull();
    expect(registerNip05).toHaveBeenCalledExactlyOnceWith("luna");
  });

  it("stops instead of publishing an unclaimed name when the server does not serve that domain", async () => {
    getNip05Domains.mockResolvedValue(["thewired.app"]);
    const message = await claimNip05ForSave("luna@soot.win", ["thewired.app"]);
    expect(message).toContain("luna@thewired.app");
    expect(registerNip05).not.toHaveBeenCalled();
  });

  it("never stops a save that leaves the address as it was", async () => {
    getMyNip05.mockResolvedValue({ data: { username: "moon", nip05: "moon@thewired.app" } });
    for (const failure of [apiError("ALREADY_REGISTERED"), apiError("USERNAME_TAKEN"), new Error("offline")]) {
      registerNip05.mockRejectedValue(failure);
      expect(await claimNip05ForSave("luna@soot.win", BOTH, "Luna@Soot.win")).toBeNull();
      // The same failure still stops a change of address.
      expect(await claimNip05ForSave("luna@soot.win", BOTH, "luna@thewired.app")).not.toBeNull();
    }
    getNip05Domains.mockResolvedValue(["thewired.app"]);
    expect(await claimNip05ForSave("luna@soot.win", ["thewired.app"], "luna@soot.win")).toBeNull();
  });

  it("goes on when the account already holds this very name", async () => {
    registerNip05.mockRejectedValue(apiError("ALREADY_REGISTERED"));
    getMyNip05.mockResolvedValue({ data: { username: "luna", nip05: "luna@thewired.app" } });
    expect(await claimNip05ForSave("luna@soot.win", BOTH)).toBeNull();
  });

  it("stops when the account holds a different name, and says which", async () => {
    registerNip05.mockRejectedValue(apiError("ALREADY_REGISTERED"));
    getMyNip05.mockResolvedValue({ data: { username: "luna", nip05: "luna@thewired.app" } });
    const message = await claimNip05ForSave("moon@soot.win", BOTH);
    expect(message).toContain('"luna"');
    expect(message).toContain("luna@thewired.app or luna@soot.win");
  });

  it("stops when the held name cannot be read: it may be a different one", async () => {
    registerNip05.mockRejectedValue(apiError("ALREADY_REGISTERED"));
    getMyNip05.mockRejectedValue(new Error("offline"));
    expect(await claimNip05ForSave("luna@thewired.app", BOTH)).toContain("Try again");
  });

  it("stops on a taken name and on any other failure", async () => {
    registerNip05.mockRejectedValue(apiError("USERNAME_TAKEN"));
    expect(await claimNip05ForSave("luna@soot.win", BOTH)).toBe(
      "That username is already taken. Choose a different one.",
    );
    registerNip05.mockRejectedValue(apiError("RESERVED_USERNAME", "This username is reserved."));
    expect(await claimNip05ForSave("soot@soot.win", BOTH)).toBe(
      "NIP-05 registration failed: This username is reserved.",
    );
  });
});
