import { expect, it, vi } from "vitest";
import "fake-indexeddb/auto";

vi.mock("@/lib/nostr/groupSubscriptions", () => ({ leaveClientSpace: () => {}, closeBgChatSub: () => {} }));

import { store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { draftAt, draftKey, draftKeys, putDraft } from "@/features/drafts/messageDrafts";
import { cleanupSpaceState } from "../spaceCleanup";

const ME = "a".repeat(64);

it("forgets what was typed in a space that is gone, in every channel, and nothing else", () => {
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  const gone = ["chat:gone", "chat:gone:general", "chat:gone:dev"].map((c) => draftKey(ME, c));
  const kept = ["chat:gone-too:general", "dm:gone"].map((c) => draftKey(ME, c));
  // Another account on this computer may still be in it.
  kept.push(draftKey("b".repeat(64), "chat:gone:general"));
  for (const key of [...gone, ...kept]) putDraft(key, { ...draftAt(""), text: "half a" });

  cleanupSpaceState("gone", store.dispatch);
  expect(draftKeys()).toEqual(kept);
});
