import { expect, it, vi } from "vitest";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";

const published: NostrEvent[] = [];
vi.mock("@/lib/nostr/loginFlow", () => ({
  getSignerTimeoutMs: () => 5_000,
  getSigner: () => ({
    getPublicKey: async () => "a".repeat(64),
    signEvent: async (unsigned: UnsignedEvent) => ({ ...unsigned, id: "signed", sig: "" }),
  }),
}));
vi.mock("@/lib/nostr/publishOutbox", () => ({ publishOutbox: { record: vi.fn() } }));
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: new Proxy({ publish: (event: NostrEvent) => published.push(event) }, {
    get: (target, name) => (name in target ? target[name as "publish"] : () => []),
  }),
}));
vi.mock("@/lib/db/eventStore", async (original) => ({
  ...(await original<typeof import("@/lib/db/eventStore")>()),
  putEvent: async () => { throw new DOMException("", "QuotaExceededError"); },
}));

import { store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { signAndPublish } from "@/lib/nostr/publish";

// The caller of a failed send offers the text again, and it would go out twice.
it("an event that went out is not reported as failed because the disk is full", async () => {
  store.dispatch(login({ pubkey: "a".repeat(64), signerType: "nip07" }));
  const event = { pubkey: "a".repeat(64), created_at: 1, kind: 9, tags: [["h", "space"]], content: "hello" };
  await expect(signAndPublish(event, ["wss://relay.test"])).resolves.toMatchObject({ id: "signed" });
  expect(published.map((e) => e.id)).toEqual(["signed"]);
});
