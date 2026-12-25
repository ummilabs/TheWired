import { describe, it, expect } from "vitest";
import {
  NIP46_ADDED_KINDS,
  NIP46_PERMS,
  NIP46_PER_REQUEST_KINDS,
  NIP46_PREAPPROVED_KINDS,
  nip46ApprovalLabel,
  nip46NeedsApproval,
} from "../nip46Perms";

/**
 * What a NIP-46 bunker is asked to grant at connect. A bunker that approves
 * requested permissions up front signs these from then on without asking, so
 * nothing that rewrites or erases the account may be in the list.
 */
describe("NIP-46 connect permissions", () => {
  const perms = NIP46_PERMS.split(",");

  it("never asks for bare sign_event (every kind)", () => {
    expect(perms).not.toContain("sign_event");
    expect(perms.every((p) => p !== "sign_event" && !p.endsWith(":"))).toBe(true);
  });

  it.each([
    [0, "profile"],
    [3, "follow list"],
    [5, "deletions"],
    [10000, "mute list"],
    [10002, "relay list"],
    [10050, "DM relay list"],
  ])("leaves kind %i (%s) for the bunker to confirm per request", (kind) => {
    expect(perms).not.toContain(`sign_event:${kind}`);
    expect(NIP46_PER_REQUEST_KINDS).toContain(kind);
    expect(nip46NeedsApproval(kind)).toBe(true);
  });

  it.each([
    [22242, "relay auth"],
    [27235, "HTTP API auth"],
    [24242, "Blossom upload auth"],
    [7, "reactions"],
    [9, "chat"],
    [1, "notes"],
    [13, "DM seals"],
    [9734, "zap requests"],
    [30078, "app data"],
    [1068, "polls"],
    [1018, "poll votes"],
  ])("grants kind %i (%s), which the app signs in the background or on every tap", (kind) => {
    expect(perms).toContain(`sign_event:${kind}`);
    expect(nip46NeedsApproval(kind)).toBe(false);
  });

  it("asks for NIP-44 (DMs) and not NIP-04, which nothing uses through the bunker", () => {
    expect(perms).toContain("nip44_encrypt");
    expect(perms).toContain("nip44_decrypt");
    expect(perms.filter((p) => p.startsWith("nip04"))).toEqual([]);
  });

  it("asks for user statuses too, and still counts on a question: an older connection was never asked", () => {
    expect(perms).toContain("sign_event:30315");
    expect(nip46NeedsApproval(30315)).toBe(true);
    expect(nip46ApprovalLabel(30315)).toBe("a change to your status");
  });

  it("keeps the granted and per-request kinds apart", () => {
    const granted = [...NIP46_PREAPPROVED_KINDS, ...NIP46_ADDED_KINDS];
    expect(NIP46_PER_REQUEST_KINDS.filter((k) => granted.includes(k))).toEqual([]);
    // Every perm is either a granted kind or NIP-44.
    expect(perms).toEqual([...granted.map((k) => `sign_event:${k}`), "nip44_encrypt", "nip44_decrypt"]);
    expect(new Set(perms).size).toBe(perms.length);
  });

  it("treats kinds it never asked for as needing approval", () => {
    expect(nip46NeedsApproval(1984)).toBe(true);
    expect(nip46NeedsApproval(31234)).toBe(true);
  });

  it("names the request in the approval hint", () => {
    expect(nip46ApprovalLabel(0)).toBe("a profile update");
    expect(nip46ApprovalLabel(3)).toBe("a change to who you follow");
    expect(nip46ApprovalLabel(10002)).toBe("a change to your relay list");
    expect(nip46ApprovalLabel(1984)).toBe("a report");
    expect(nip46ApprovalLabel(31234)).toBe("a kind 31234 event");
  });
});
