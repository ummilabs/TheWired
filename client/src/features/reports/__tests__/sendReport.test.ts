/**
 * A report names the person who reports and the one they report, so where it
 * goes matters as much as what it says: the app's own relay, or that relay's
 * API, and nowhere else.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";

const h = vi.hoisted(() => ({
  published: [] as { event: { kind: number }; targets?: string[] }[],
  accepted: true,
  connected: true,
  signs: true,
  signsAs: null as null | string,
  /** Runs while the signer is asked, and while the relay is. */
  whileSigning: null as null | (() => void),
  whileSending: null as null | (() => void),
  api: vi.fn(async (_path: string, _opts?: unknown) => ({ data: {} })),
}));

// Only what a report may use: a call to anything else (publish, the outbox,
// the event store) throws and fails the test.
vi.mock("@/lib/nostr/publish", () => ({
  signWithAccount: async (event: UnsignedEvent) => {
    if (!h.signs) throw new Error("declined");
    h.whileSigning?.();
    return { ...event, pubkey: h.signsAs ?? event.pubkey, id: "1".repeat(64), sig: "2".repeat(128) };
  },
}));
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: {
    onReconnect: () => () => {}, // the store asks for it while it loads
    publishWithConfirmation: async (event: { kind: number }, targets?: string[]) => {
      h.published.push({ event, targets });
      h.whileSending?.();
      return h.connected ? (targets ?? []).map((relayUrl) => ({ relayUrl, success: h.accepted, message: "" })) : [];
    },
  },
}));
vi.mock("@/lib/api/client", () => ({ api: h.api }));

import { APP_RELAY } from "@/lib/nostr/constants";
import { store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { buildReportEvent, sendReport } from "../sendReport";

const ME = "a".repeat(64);
const THEM = "b".repeat(64);
const SPACE = "x7k2m9qp";
const SEALED_SPACE = `e2e1-${"0123456789abcdef".repeat(2)}`;

const event = (over: Partial<NostrEvent> = {}): NostrEvent => ({
  id: "c".repeat(64),
  pubkey: THEM,
  created_at: 1,
  kind: 1,
  tags: [],
  content: "the reported text",
  sig: "d".repeat(128),
  ...over,
});

beforeEach(() => {
  h.published = [];
  h.accepted = h.connected = h.signs = true;
  h.signsAs = h.whileSigning = h.whileSending = null;
  store.dispatch(login({ pubkey: ME, signerType: "nip46" }));
  h.api.mockReset();
  h.api.mockResolvedValue({ data: {} });
});

describe("what a report says", () => {
  it("names an account", () => {
    expect(buildReportEvent(ME, { pubkey: THEM }, "impersonation", "")).toEqual({
      pubkey: ME,
      created_at: expect.any(Number),
      kind: 1984,
      content: "",
      tags: [
        ["p", THEM, "impersonation"],
        ["L", "app.soot.report"],
        ["l", "impersonation", "app.soot.report"],
        ["L", "app.soot.report.target"],
        ["l", "user", "app.soot.report.target"],
      ],
    });
  });

  it("names a note by its id, never by its text", () => {
    const report = buildReportEvent(ME, event(), "spam", " it is the tenth one today ");
    expect(report.tags).toEqual([
      ["p", THEM, "spam"],
      ["e", "c".repeat(64), "spam"],
      ["k", "1"],
      ["L", "app.soot.report"],
      ["l", "spam", "app.soot.report"],
      ["L", "app.soot.report.target"],
      ["l", "event", "app.soot.report.target"],
    ]);
    expect(report.content).toBe("it is the tenth one today");
    expect(JSON.stringify(report)).not.toContain("the reported text");
  });

  it("names the space of a message without posting into it", () => {
    const { tags } = buildReportEvent(ME, event({ kind: 9, tags: [["h", SPACE]] }), "spam", "");
    expect(tags).toContainEqual(["space", SPACE]);
    expect(tags.some((t) => t[0] === "h")).toBe(false);
  });

  it("gives a message of an encrypted space the kind its relay holds", () => {
    const { tags } = buildReportEvent(ME, event({ kind: 9, tags: [["h", SEALED_SPACE]] }), "spam", "");
    expect(tags).toContainEqual(["k", "4290"]);
  });

  it("gives an addressable event its address, unless the server would refuse it", () => {
    const track = (d: string) => buildReportEvent(ME, event({ kind: 31683, tags: [["d", d]] }), "copyright", "").tags;
    expect(track("song")).toContainEqual(["a", `31683:${THEM}:song`, "other"]);
    expect(track("x".repeat(257)).some((t) => t[0] === "a")).toBe(false);
  });

  // NIP-56 has no type for either, and "profanity" is not harassment.
  it.each(["harassment", "copyright"] as const)("sends %s as the type other, and says which in the label", (category) => {
    const { tags } = buildReportEvent(ME, { pubkey: THEM }, category, "");
    expect(tags).toContainEqual(["p", THEM, "other"]);
    expect(tags).toContainEqual(["l", category, "app.soot.report"]);
  });

  it("cuts a long note", () => {
    expect(buildReportEvent(ME, { pubkey: THEM }, "other", "n".repeat(900)).content).toHaveLength(500);
  });
});

describe("where a report goes", () => {
  it("goes to the app relay and to no other", async () => {
    await sendReport(ME, event(), "spam", "");
    expect(h.published).toHaveLength(1);
    expect(h.published[0].event.kind).toBe(1984);
    expect(h.published[0].targets).toEqual([APP_RELAY]);
    expect(h.api).not.toHaveBeenCalled();
  });

  it.each([
    ["refuses it", { accepted: false }],
    ["is not connected", { connected: false }],
  ])("goes to the app's API when the relay %s", async (_why, state) => {
    Object.assign(h, state);
    await sendReport(ME, event({ kind: 9, tags: [["h", SPACE]] }), "harassment", " again ");
    expect(h.published.map((p) => p.targets)).toEqual([[APP_RELAY]]);
    expect(h.api).toHaveBeenCalledTimes(1);
    expect(h.api).toHaveBeenCalledWith("/reports", {
      method: "POST",
      body: {
        target: "event",
        pubkey: THEM,
        eventId: "c".repeat(64),
        eventKind: 9,
        coordinate: undefined,
        category: "harassment",
        note: "again",
      },
    });
  });

  it("says so when neither took it", async () => {
    h.connected = false;
    h.api.mockRejectedValue(new Error("fetch failed"));
    await expect(sendReport(ME, { pubkey: THEM }, "spam", "")).rejects.toThrow("The Wired could not be reached");
  });

  describe("once another account is signed in", () => {
    const OTHER = "e".repeat(64);
    const switchAccount = () => void store.dispatch(login({ pubkey: OTHER, signerType: "nip46" }));
    const report = () => sendReport(ME, { pubkey: THEM }, "spam", "");

    it("goes nowhere if the signer took that long", async () => {
      h.whileSigning = switchAccount;
      await expect(report()).rejects.toThrow("You switched accounts in the meantime.");
      expect(h.published).toEqual([]);
      expect(h.api).not.toHaveBeenCalled();
    });

    // The API takes it from whoever signs the request.
    it("does not go to the API as a report of that one", async () => {
      h.accepted = false;
      h.whileSending = switchAccount;
      await expect(report()).rejects.toThrow("You switched accounts in the meantime.");
      expect(h.api).not.toHaveBeenCalled();
    });

    it("is not sent with that one's signature", async () => {
      h.signsAs = OTHER;
      await expect(report()).rejects.toThrow("You switched accounts in the meantime.");
      expect(h.published).toEqual([]);
    });
  });

  it("sends nothing when the signer declines", async () => {
    h.signs = false;
    await expect(sendReport(ME, { pubkey: THEM }, "spam", "")).rejects.toThrow("Your signer did not sign the report.");
    expect(h.published).toEqual([]);
    expect(h.api).not.toHaveBeenCalled();
  });
});
