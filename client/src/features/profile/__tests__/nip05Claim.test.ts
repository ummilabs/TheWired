import { describe, it, expect, vi, beforeEach } from "vitest";

const registerNip05 = vi.fn();
const getMyNip05 = vi.fn();
vi.mock("@/lib/api/nip05", () => ({
  registerNip05: (...args: unknown[]) => registerNip05(...args),
  getMyNip05: (...args: unknown[]) => getMyNip05(...args),
  getNip05Domains: vi.fn(),
}));

import { claimNip05ForSave } from "../nip05Claim";

const BOTH = ["thewired.app", "soot.win"];
const apiError = (code: string, message = code) => Object.assign(new Error(message), { code });

beforeEach(() => {
  registerNip05.mockReset();
  getMyNip05.mockReset();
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

  it("leaves other domains, and soot.win on a server that does not serve it, alone", async () => {
    expect(await claimNip05ForSave("luna@example.com", BOTH)).toBeNull();
    expect(await claimNip05ForSave("luna@soot.win", ["thewired.app"])).toBeNull();
    expect(await claimNip05ForSave("", BOTH)).toBeNull();
    expect(registerNip05).not.toHaveBeenCalled();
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

  it("goes on, as before, when the held name cannot be read", async () => {
    registerNip05.mockRejectedValue(apiError("ALREADY_REGISTERED"));
    getMyNip05.mockRejectedValue(new Error("offline"));
    expect(await claimNip05ForSave("luna@thewired.app", BOTH)).toBeNull();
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
