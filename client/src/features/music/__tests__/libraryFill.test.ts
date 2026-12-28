/** The fill step's REQs close themselves: it runs after every sync merge, so
 *  a sub left open per call would pile up on the profile relays. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  open: new Set<string>(),
  calls: [] as Array<{ id: string; relayUrls?: string[]; onEOSE?: (info: { reason: string }) => void }>,
  reason: "all-eose",
}));

vi.mock("@/store", async () => {
  const { createTestStore } = await import("@/__tests__/helpers/createTestStore");
  return { store: createTestStore() };
});
vi.mock("@/lib/nostr/subscriptionManager", () => ({
  subscriptionManager: {
    subscribe: (opts: { onEOSE?: (info: { reason: string }) => void }) => {
      const id = `sub-${h.calls.length}`;
      h.open.add(id);
      h.calls.push({ id, onEOSE: opts.onEOSE });
      return id;
    },
    close: (id: string) => h.open.delete(id),
    subscribeOnce: ({ relayUrls }: { relayUrls?: string[] }) => {
      // Auto-closes on every path (see subscriptionManager.subscribeOnce).
      h.calls.push({ id: `once-${h.calls.length}`, relayUrls });
      return Promise.resolve({ reason: h.reason });
    },
  },
}));

import { APP_RELAY } from "@/lib/nostr/constants";
import { fetchMissingLibraryItems, resetLibraryFill } from "../libraryFill";

beforeEach(() => {
  h.open.clear();
  h.calls = [];
  h.reason = "all-eose";
  resetLibraryFill();
});

describe("library fill", () => {
  it("asks once per address and leaves no REQ open after EOSE", () => {
    const a = `31683:${"c".repeat(64)}:one`;
    fetchMissingLibraryItems([a]);
    fetchMissingLibraryItems([a]);
    expect(h.calls).toHaveLength(1);
    for (const c of h.calls) c.onEOSE?.({ reason: "all-eose" });
    expect(h.open.size).toBe(0);
  });

  it("asks only the app relay: a missing release may be a private one", () => {
    fetchMissingLibraryItems([`31683:${"c".repeat(64)}:one`]);
    expect(h.calls.map((c) => c.relayUrls)).toEqual([[APP_RELAY]]);
  });

  it("asks again when the relay did not answer", async () => {
    const a = `31683:${"c".repeat(64)}:one`;
    h.reason = "timeout";
    fetchMissingLibraryItems([a]);
    await Promise.resolve();
    fetchMissingLibraryItems([a]);
    expect(h.calls).toHaveLength(2);
  });
});
