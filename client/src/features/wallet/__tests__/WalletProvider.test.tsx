import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { FakeWallet } from "@/__tests__/helpers/fakeWalletRelay";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";

const secrets = vi.hoisted(() => new Map<string, string>());
vi.mock("@/lib/nostr/secretStore", () => ({
  nwcWalletsKey: (pubkey: string) => `nwc_wallets_${pubkey}`,
  getSecret: async (key: string) => secrets.get(key) ?? null,
  setSecret: async (key: string, value: string) => void secrets.set(key, value),
  deleteSecret: async (key: string) => void secrets.delete(key),
}));

import { WalletProvider } from "../WalletProvider";
import { reconnectWallet } from "../walletManager";

const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);

let alices: FakeWallet;
let bobs: FakeWallet;

function save(pubkey: string, wallet: FakeWallet, id: string): void {
  const wallets = [{ id, label: id, uri: wallet.uri }];
  secrets.set(`nwc_wallets_${pubkey}`, JSON.stringify({ wallets, defaultWalletId: id }));
}
const signIn = (pubkey: string) => store.dispatch(login({ pubkey, signerType: "tauri_keystore" }));
const pass = (ms = 0) =>
  act(async () => {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(ms);
  });
const statuses = () => Object.values(store.getState().wallet.wallets).map((w) => `${w.label}: ${w.status}`);

beforeEach(() => {
  vi.useFakeTimers();
  store.dispatch(resetAll());
  secrets.clear();
  alices = new FakeWallet("alice.test");
  bobs = new FakeWallet("bob.test");
  save(ALICE, alices, "alices");
  save(BOB, bobs, "bobs");
});
afterEach(() => {
  vi.useRealTimers();
});

const mount = (reactStrictMode = false) =>
  renderWithProviders(<WalletProvider>app</WalletProvider>, { store, reactStrictMode });

describe("WalletProvider", () => {
  it("connects the account's wallets", async () => {
    signIn(ALICE);
    mount();
    await pass();
    expect(statuses()).toEqual(["alices: connected"]);
  });

  // The shell is taken down on logout and on an account switch, before the account
  // itself is cleared. The connection secret stayed in memory and its socket open.
  it("closes the connections and forgets their secrets when the shell goes", async () => {
    signIn(ALICE);
    const { unmount } = mount();
    await pass();
    unmount();
    await pass(10 * 60_000);
    expect(alices.openSockets).toHaveLength(0);
    expect(alices.sockets).toHaveLength(1);
    expect(statuses()).toEqual([]);
    await expect(reconnectWallet("alices")).rejects.toThrow("not found");
  });

  it("does so while the wallet code itself is still loading", async () => {
    signIn(ALICE);
    const { unmount } = mount();
    unmount();
    await pass(60_000);
    expect(alices.openSockets).toHaveLength(0);
    expect(statuses()).toEqual([]);
  });

  it("changes the wallets with the account", async () => {
    signIn(ALICE);
    mount();
    await pass();
    act(() => void signIn(BOB));
    await pass(1_000);
    expect(statuses()).toEqual(["bobs: connected"]);
    expect(alices.openSockets).toHaveLength(0);
    act(() => void store.dispatch(resetAll()));
    await pass(1_000);
    expect(bobs.openSockets).toHaveLength(0);
  });

  it("leaves one connection when its effects run twice", async () => {
    signIn(ALICE);
    const { unmount } = mount(true);
    await pass(1_000);
    expect(alices.openSockets).toHaveLength(1);
    expect(alices.sockets).toHaveLength(1);
    unmount();
    await pass(60_000);
    expect(alices.openSockets).toHaveLength(0);
  });

  it("connects nothing while nobody is signed in", async () => {
    mount();
    await pass(60_000);
    expect(alices.sockets).toHaveLength(0);
  });
});
