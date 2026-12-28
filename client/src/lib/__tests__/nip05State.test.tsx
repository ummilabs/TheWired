/**
 * What the app shows of a person's address depends on what the server says
 * about it. These tests cover the asking: one request for a screen of people,
 * none that repeats itself, and nothing confirmed that the server did not
 * confirm for that very address.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { Nip05State } from "../api/profiles";

const { getNip05States, requestNip05Checks } = vi.hoisted(() => ({ getNip05States: vi.fn(), requestNip05Checks: vi.fn() }));
vi.mock("../api/nip05", () => ({
  getNip05States,
  // A promise of its own: the mock would hide a refusal that nobody catches.
  requestNip05Checks: async (pubkeys: string[]) => await requestNip05Checks(pubkeys),
}));

import { knownNip05Handle, noteNip05States, resetNip05States, useNip05Handle } from "../nip05State";

const pk = (n: number) => n.toString(16).padStart(64, "0");
const MINUTE = 60_000;

/** The server's answer, by pubkey. */
let server: Record<string, { nip05: string | null; nip05State?: Nip05State | null; nip05Due?: boolean }> = {};

beforeEach(() => {
  vi.useFakeTimers();
  resetNip05States();
  server = {};
  getNip05States.mockReset();
  getNip05States.mockImplementation(async (pubkeys: string[]) => ({
    data: pubkeys.filter((p) => server[p]).map((pubkey) => ({ pubkey, ...server[pubkey] })),
  }));
  requestNip05Checks.mockReset();
  requestNip05Checks.mockResolvedValue({ data: [] });
});
afterEach(() => vi.useRealTimers());

const settle = (ms = 100) => act(() => vi.advanceTimersByTimeAsync(ms));
const askedFor = () => getNip05States.mock.calls.map(([pubkeys]) => pubkeys as string[]);

/** Show an address, as a row that is on screen does. */
function show(pubkey: string, nip05: string | null) {
  const { result, unmount, rerender } = renderHook(({ claim }) => useNip05Handle(pubkey, claim), {
    initialProps: { claim: nip05 },
  });
  return { get: () => result.current, unmount, change: (claim: string | null) => rerender({ claim }) };
}

describe("useNip05Handle", () => {
  it("shows a claim at once, unconfirmed, and confirms it when the server does", async () => {
    server[pk(1)] = { nip05: "luna@example.com", nip05State: "confirmed" };
    const row = show(pk(1), "luna@example.com");
    expect(row.get()).toEqual({ address: "luna@example.com", shown: "luna@example.com", confirmed: false });
    await settle();
    expect(row.get()?.confirmed).toBe(true);
  });

  it("shows nothing of an address that belongs to somebody else", async () => {
    server[pk(1)] = { nip05: "support@some-bank.com", nip05State: "mismatch" };
    const row = show(pk(1), "support@some-bank.com");
    await settle();
    expect(row.get()).toBeNull();
  });

  it("asks nobody about what is no address", async () => {
    for (const claim of [null, "", "luna", "luna@10.0.0.1"]) expect(show(pk(1), claim).get()).toBeNull();
    await settle();
    expect(getNip05States).not.toHaveBeenCalled();
  });

  it("does not take an answer about another address", async () => {
    // The server has an older or a newer version of the profile.
    server[pk(1)] = { nip05: "luna@example.com", nip05State: "confirmed" };
    const row = show(pk(1), "luna@some-bank.com");
    await settle();
    expect(row.get()?.confirmed).toBe(false);
    row.change("luna@example.com");
    expect(row.get()?.confirmed).toBe(false);
    await settle();
    expect(row.get()?.confirmed).toBe(true);
  });

  it("does not take an answer about another person", async () => {
    server[pk(1)] = { nip05: "luna@example.com", nip05State: "confirmed" };
    const [luna, other] = [show(pk(1), "luna@example.com"), show(pk(2), "luna@example.com")];
    await settle();
    expect(luna.get()?.confirmed).toBe(true);
    expect(other.get()?.confirmed).toBe(false);
  });

  it("is unconfirmed with a server that says nothing about addresses", async () => {
    server[pk(1)] = { nip05: "luna@example.com" };
    const row = show(pk(1), "luna@example.com");
    await settle();
    expect(row.get()).toMatchObject({ shown: "luna@example.com", confirmed: false });
  });
});

describe("knownNip05Handle", () => {
  it("says what is known, and asks nobody", async () => {
    const address = (nip05: string | null) => knownNip05Handle(pk(1), nip05);
    expect(address("Luna@example.com")).toMatchObject({ address: "luna@example.com", confirmed: false });
    for (const none of [null, "", "luna"]) expect(address(none)).toBeNull();
    noteNip05States([
      { pubkey: pk(1), nip05: "Luna@example.com", state: "confirmed" },
      { pubkey: pk(1), nip05: "support@some-bank.com", state: "mismatch" },
    ]);
    expect(address("Luna@example.com")?.confirmed).toBe(true);
    expect(address("support@some-bank.com")).toBeNull();
    await settle();
    expect(getNip05States).not.toHaveBeenCalled();
  });
});

describe("the check of an address on screen", () => {
  it("is asked for when one is due, in one request for all of them", async () => {
    server[pk(1)] = { nip05: "luna@example.com", nip05State: "unknown", nip05Due: true };
    server[pk(2)] = { nip05: "marcus@example.com", nip05State: "confirmed", nip05Due: true };
    server[pk(3)] = { nip05: "sage@example.com", nip05State: "confirmed", nip05Due: false };
    server[pk(4)] = { nip05: "zara@example.com", nip05State: "unknown" }; // an older server
    // The server has a newer version of this profile than the screen.
    server[pk(5)] = { nip05: "new@example.com", nip05State: "unknown", nip05Due: true };
    show(pk(1), "luna@example.com");
    const marcus = show(pk(2), "marcus@example.com");
    show(pk(3), "sage@example.com");
    show(pk(4), "zara@example.com");
    show(pk(5), "old@example.com");
    await settle();
    expect(requestNip05Checks.mock.calls).toEqual([[[pk(1), pk(2)]]]);
    expect(marcus.get()?.confirmed).toBe(true);
  });

  it("is not asked for when none is due", async () => {
    server[pk(1)] = { nip05: "luna@example.com", nip05State: "confirmed", nip05Due: false };
    show(pk(1), "luna@example.com");
    show(pk(2), "nobody@example.com");
    await settle();
    expect(getNip05States).toHaveBeenCalledTimes(1);
    expect(requestNip05Checks).not.toHaveBeenCalled();
  });

  it("changes nothing on screen when it fails, or while the signer takes its time", async () => {
    server[pk(1)] = { nip05: "luna@example.com", nip05State: "confirmed", nip05Due: true };
    server[pk(2)] = { nip05: "marcus@example.com", nip05State: "confirmed", nip05Due: true };
    requestNip05Checks.mockReturnValueOnce(new Promise(() => {})).mockRejectedValueOnce(new Error("no signer"));
    for (const [n, name] of [[1, "luna"], [2, "marcus"]] as const) {
      const row = show(pk(n), `${name}@example.com`);
      await settle();
      expect(row.get()?.confirmed).toBe(true);
    }
    expect(requestNip05Checks).toHaveBeenCalledTimes(2);

    // The signer still has not answered. The state is asked for as ever.
    await settle(10 * MINUTE);
    server[pk(1)].nip05State = "mismatch";
    const luna = show(pk(1), "luna@example.com");
    await settle();
    expect(luna.get()).toBeNull();
  });
});

describe("the requests", () => {
  it("are shared by a screen of people, fifty in each", async () => {
    for (let n = 1; n <= 120; n++) show(pk(n), `n${n}@example.com`);
    show(pk(1), "n1@example.com"); // the same person twice
    await settle();
    expect(askedFor().map((p) => p.length)).toEqual([50, 50, 20]);
    expect(new Set(askedFor().flat()).size).toBe(120);
  });

  it("are not repeated for a row that comes back, until the answer is old", async () => {
    server[pk(1)] = { nip05: "luna@example.com", nip05State: "confirmed" };
    show(pk(1), "luna@example.com").unmount();
    await settle();
    show(pk(1), "luna@example.com").unmount();
    await settle(9 * MINUTE);
    show(pk(1), "luna@example.com").unmount();
    await settle();
    expect(getNip05States).toHaveBeenCalledTimes(1);

    await settle(MINUTE);
    server[pk(1)].nip05State = "mismatch";
    const row = show(pk(1), "luna@example.com");
    // The old answer stands while the new one is on its way.
    expect(row.get()?.confirmed).toBe(true);
    await settle();
    expect(getNip05States).toHaveBeenCalledTimes(2);
    expect(row.get()).toBeNull();
  });

  it("come again after a minute when there was no answer yet", async () => {
    server[pk(1)] = { nip05: "luna@example.com", nip05State: "unknown" };
    show(pk(1), "luna@example.com").unmount();
    await settle();
    show(pk(1), "luna@example.com").unmount();
    await settle(MINUTE);
    expect(getNip05States).toHaveBeenCalledTimes(1);
    server[pk(1)].nip05State = "confirmed";
    const row = show(pk(1), "luna@example.com");
    await settle();
    expect(row.get()?.confirmed).toBe(true);
  });

  it("do not pile up while the server is down, and what was known stays", async () => {
    server[pk(1)] = { nip05: "luna@example.com", nip05State: "confirmed" };
    show(pk(1), "luna@example.com").unmount();
    await settle(11 * MINUTE);
    getNip05States.mockRejectedValue(new Error("down"));
    const [known, fresh] = [show(pk(1), "luna@example.com"), show(pk(2), "marcus@example.com")];
    await settle();
    expect(known.get()?.confirmed).toBe(true);
    expect(fresh.get()).toMatchObject({ shown: "marcus@example.com", confirmed: false });
    for (let i = 0; i < 5; i++) show(pk(2), "marcus@example.com").unmount();
    await settle();
    expect(getNip05States).toHaveBeenCalledTimes(2);
  });

  it("are not made for people a search answered for", async () => {
    noteNip05States([{ pubkey: pk(1), nip05: "luna@example.com", state: "confirmed" }]);
    const row = show(pk(1), "luna@example.com");
    expect(row.get()?.confirmed).toBe(true);
    await settle();
    expect(getNip05States).not.toHaveBeenCalled();
    // A later search says otherwise, and the row is still on screen.
    act(() => noteNip05States([{ pubkey: pk(1), nip05: "luna@example.com", state: "mismatch" }]));
    expect(row.get()).toBeNull();
  });
});
