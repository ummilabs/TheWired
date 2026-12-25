import { describe, it, expect } from "vitest";
import { SEARCHABLE_KINDS } from "../../src/lib/eventSearchDoc.js";
import { NOTIFYING_KINDS } from "../../src/workers/ingestHandlers.js";
import { OWN_RELAY_INGEST_KINDS } from "../../src/workers/relayConnectionManager.js";
import { planNotifications, REPOST_KINDS, RELEASE_KINDS, type PlanDeps } from "../../src/lib/notifications/planNotifications.js";
import type { IngestContext, NostrEvent } from "../../src/workers/ingestHandlers.js";

// The backend only sees what it asks its relay for. A kind the push planner
// handles but the subscription leaves out is a push that can never happen,
// and nothing fails: the planner's own tests hand it the event directly.
// (Reposts were exactly that.)

const KIND_GIFT_WRAP = 1059; // has its own gated subscription (ingester-wraps)

describe("the relay subscription covers what search answers with", () => {
  it("every searchable kind is asked for", () => {
    const asked = new Set(OWN_RELAY_INGEST_KINDS);
    expect([...SEARCHABLE_KINDS].filter((k) => !asked.has(k))).toEqual([]);
  });
});

describe("the relay subscription covers every kind that can push", () => {
  it("every notifying kind is asked for", () => {
    const asked = new Set(OWN_RELAY_INGEST_KINDS);
    const missing = [...NOTIFYING_KINDS].filter((k) => k !== KIND_GIFT_WRAP && !asked.has(k));
    expect(missing).toEqual([]);
  });

  it("reposts and releases are named kinds of it", () => {
    for (const kind of [...REPOST_KINDS, ...RELEASE_KINDS]) expect(OWN_RELAY_INGEST_KINDS).toContain(kind);
  });

  it("the list has no duplicates, and wraps stay on their own subscription", () => {
    expect(new Set(OWN_RELAY_INGEST_KINDS).size).toBe(OWN_RELAY_INGEST_KINDS.length);
    expect(OWN_RELAY_INGEST_KINDS).not.toContain(KIND_GIFT_WRAP);
  });

  // The other direction: a kind the planner answers for must be a notifying
  // kind, or the handler skips it before the planner is asked.
  it("every kind the planner plans a push for is a notifying kind", () => {
    const ME = "a".repeat(64);
    const NOTE = "e".repeat(64);
    const own: IngestContext = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };
    const deps: PlanDeps = {
      publicRelayUrl: "wss://relay.test",
      parentAuthorOf: (id) => (id === NOTE ? ME : undefined),
      notePreviewOf: () => "a note",
      displayName: () => "alice",
      spaceName: () => "neon",
      watchersOf: () => [ME],
    };
    const planned: number[] = [];
    for (const kind of [...OWN_RELAY_INGEST_KINDS, KIND_GIFT_WRAP]) {
      const event: NostrEvent = {
        id: "1".repeat(64),
        pubkey: "b".repeat(64),
        created_at: 1_700_000_000,
        kind,
        tags: [["e", NOTE], ["p", ME], ["d", "x"], ["title", "t"]],
        content: "+",
        sig: "sig",
      };
      if (planNotifications(event, own, deps).length > 0) planned.push(kind);
    }
    // The probe really does reach the planner: notes, likes, both reposts and wraps answer.
    expect(planned).toEqual(expect.arrayContaining([1, 6, 7, 16, KIND_GIFT_WRAP]));
    expect(planned.filter((k) => !NOTIFYING_KINDS.has(k))).toEqual([]);
  });
});
