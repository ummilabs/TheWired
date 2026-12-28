/** Searching for people: what the search relay answers counts only when its author signed it. */
import { act, renderHook, waitFor } from "@testing-library/react";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { profileCache } from "@/lib/nostr/profileCache";
import { relayManager } from "@/lib/nostr/relayManager";
import type { NostrEvent } from "@/types/nostr";
import { useUserSearch } from "../useUserSearch";

vi.mock("@/lib/nostr/verifyWorkerBridge", async () => {
  const { verifyEventSync } = await import("@/lib/nostr/verifyEvent");
  return { verifyBridge: { verify: async (event: NostrEvent) => verifyEventSync(event) } };
});

const key = generateSecretKey();
const other = generateSecretKey();
const profile = (secret: Uint8Array, name: string): NostrEvent => ({
  ...finalizeEvent({ kind: 0, created_at: 100, tags: [], content: JSON.stringify({ name }) }, secret),
});
const subscribe = vi.spyOn(relayManager, "subscribe");

beforeEach(() => {
  profileCache.clear();
  vi.spyOn(relayManager, "connect").mockImplementation((url) => ({ url }) as ReturnType<typeof relayManager.connect>);
  vi.spyOn(relayManager, "waitForConnection").mockResolvedValue(true);
  vi.spyOn(relayManager, "closeSubscription").mockImplementation(() => undefined);
  subscribe.mockReset().mockReturnValue("sub");
});
afterEach(() => profileCache.clear());

it("shows signed profiles, and none that was made up", async () => {
  const { result, unmount } = renderHook(() => useUserSearch());
  act(() => result.current.setQuery("ali"));
  await waitFor(() => expect(subscribe).toHaveBeenCalled(), { timeout: 5_000 });
  const { onEvent } = subscribe.mock.calls[0][0];
  act(() => {
    onEvent({ ...profile(other, "Alice"), sig: "0".repeat(128) }, "wss://search.example");
    onEvent(profile(key, "Alina"), "wss://search.example");
  });
  await waitFor(() => expect(result.current.results.map((r) => r.profile.name)).toEqual(["Alina"]));
  expect(profileCache.getCached(getPublicKey(other))).toBeNull();
  unmount();
});

it("an answer checked after the words were changed does not come back into the list", async () => {
  const { result, unmount } = renderHook(() => useUserSearch());
  act(() => result.current.setQuery("ali"));
  await waitFor(() => expect(subscribe).toHaveBeenCalled(), { timeout: 5_000 });
  const { onEvent } = subscribe.mock.calls[0][0];
  await act(async () => {
    onEvent(profile(key, "Alina"), "wss://search.example");
    result.current.setQuery("");
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(result.current.results).toEqual([]);
  unmount();
});
