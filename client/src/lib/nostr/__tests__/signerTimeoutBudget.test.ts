import { describe, it, expect, afterEach } from "vitest";
import { store } from "@/store";
import { login, logout } from "@/store/slices/identitySlice";
import { getSignerTimeoutMs } from "@/lib/nostr/loginFlow";

// nip46Perms.ts NIP46_APPROVAL_TIMEOUT_MS / NIP46_REQUEST_TIMEOUT_MS, as
// literals so this file also runs against older code.
const NIP46_APPROVAL_TIMEOUT_MS = 180_000;
const NIP46_REQUEST_TIMEOUT_MS = 90_000;

const PK = "a".repeat(64);

describe("signing budget per signer and kind", () => {
  afterEach(() => {
    store.dispatch(logout());
  });

  it("gives a NIP-46 request the bunker asks the user about the longest budget", () => {
    store.dispatch(login({ pubkey: PK, signerType: "nip46" }));
    for (const kind of [0, 3, 5, 10000, 10002, 10050]) {
      expect(getSignerTimeoutMs(kind)).toBe(NIP46_APPROVAL_TIMEOUT_MS);
    }
    expect(getSignerTimeoutMs(22242)).toBe(NIP46_REQUEST_TIMEOUT_MS);
    expect(getSignerTimeoutMs()).toBe(NIP46_REQUEST_TIMEOUT_MS);
    expect(NIP46_APPROVAL_TIMEOUT_MS).toBeGreaterThan(NIP46_REQUEST_TIMEOUT_MS);
  });

  it("keeps the local-signer budget for the desktop keystore", () => {
    store.dispatch(login({ pubkey: PK, signerType: "tauri_keystore" }));
    expect(getSignerTimeoutMs(0)).toBe(12_000);
    expect(getSignerTimeoutMs(22242)).toBe(12_000);
  });
});
