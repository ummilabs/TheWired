import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { store } from "@/store";
import { FakeWallet } from "@/__tests__/helpers/fakeWalletRelay";

/** The keychain. A read can be held back, as by a password prompt. */
const vault = vi.hoisted(() => ({
  secrets: new Map<string, string>(),
  gate: null as Promise<void> | null,
}));
vi.mock("@/lib/nostr/secretStore", () => ({
  nwcWalletsKey: (pubkey: string) => `nwc_wallets_${pubkey}`,
  getSecret: async (key: string) => {
    const value = vault.secrets.get(key) ?? null;
    await vault.gate;
    return value;
  },
  setSecret: async (key: string, value: string) => void vault.secrets.set(key, value),
  deleteSecret: async (key: string) => void vault.secrets.delete(key),
}));

import {
  addWallet,
  checkPayment,
  loadWalletsForAccount,
  payInvoice,
  reconnectWallet,
  removeWallet,
  resetWalletManager,
} from "../walletManager";

const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);

const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const entries = () => store.getState().wallet.wallets;
const entry = (id: string) => entries()[id];

function save(pubkey: string, ...wallets: { id: string; wallet: FakeWallet }[]): void {
  vault.secrets.set(
    `nwc_wallets_${pubkey}`,
    JSON.stringify({
      wallets: wallets.map(({ id, wallet }) => ({ id, label: id, uri: wallet.uri })),
      defaultWalletId: wallets[0].id,
    }),
  );
}
const savedIds = (pubkey: string): string[] =>
  JSON.parse(vault.secrets.get(`nwc_wallets_${pubkey}`) ?? '{"wallets":[]}').wallets.map(
    (w: { label: string }) => w.label,
  );

let wallet: FakeWallet;
let other: FakeWallet;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vault.secrets.clear();
  vault.gate = null;
  wallet = new FakeWallet("wallet.test");
  other = new FakeWallet("other.test");
});

afterEach(() => {
  resetWalletManager();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("connections", () => {
  it("connects the saved wallets of the account", async () => {
    save(ALICE, { id: "w1", wallet }, { id: "w2", wallet: other });
    await loadWalletsForAccount(ALICE);
    await pass();
    expect(entry("w1")).toMatchObject({ status: "connected", balanceMsat: 1_000_000 });
    expect(entry("w2")).toMatchObject({ status: "connected" });
    expect(store.getState().wallet.defaultWalletId).toBe("w1");
  });

  it("closes them all on reset, and none comes back", async () => {
    save(ALICE, { id: "w1", wallet }, { id: "w2", wallet: other });
    await loadWalletsForAccount(ALICE);
    await pass();
    resetWalletManager();
    await pass(10 * 60_000);
    expect(wallet.openSockets).toHaveLength(0);
    expect(other.openSockets).toHaveLength(0);
    expect(wallet.sockets).toHaveLength(1);
    expect(entries()).toEqual({});
  });

  it("closes one that is still connecting", async () => {
    save(ALICE, { id: "w1", wallet });
    await loadWalletsForAccount(ALICE);
    expect(wallet.sockets).toHaveLength(1);
    resetWalletManager();
    await pass(60_000);
    expect(wallet.openSockets).toHaveLength(0);
  });

  it("leaves one socket after reconnecting twice in a row", async () => {
    save(ALICE, { id: "w1", wallet });
    await loadWalletsForAccount(ALICE);
    const first = reconnectWallet("w1").catch(() => {});
    const second = reconnectWallet("w1");
    await pass(1_000);
    await Promise.all([first, second]);
    expect(wallet.openSockets).toHaveLength(1);
    expect(entry("w1")).toMatchObject({ status: "connected", lastError: null });
  });

  it("closes the socket of a wallet that is removed while it connects", async () => {
    save(ALICE, { id: "w1", wallet });
    await loadWalletsForAccount(ALICE);
    await removeWallet("w1");
    await pass(60_000);
    expect(wallet.openSockets).toHaveLength(0);
    expect(entries()).toEqual({});
    expect(vault.secrets.size).toBe(0);
  });

  it("shows a wallet as offline while its relay is gone, and as online when it is back", async () => {
    save(ALICE, { id: "w1", wallet });
    await loadWalletsForAccount(ALICE);
    await pass();
    wallet.drop();
    expect(entry("w1").status).toBe("error");
    wallet.answer = () => ({ result: { balance: 5_000 } });
    await pass(3_000);
    expect(entry("w1")).toMatchObject({ status: "connected", balanceMsat: 5_000, lastError: null });
  });

  it("brings a wallet online that could not be reached at login", async () => {
    save(ALICE, { id: "w1", wallet });
    wallet.reachable = false;
    await loadWalletsForAccount(ALICE);
    await pass(10_000);
    expect(entry("w1").status).toBe("error");
    wallet.reachable = true;
    await pass(60_000);
    expect(entry("w1").status).toBe("connected");
    expect(wallet.openSockets).toHaveLength(1);
  });
});

describe("accounts", () => {
  it("never gives one account the wallets of another", async () => {
    save(ALICE, { id: "alices", wallet });
    save(BOB, { id: "bobs", wallet: other });
    let unlock = () => {};
    vault.gate = new Promise((resolve) => (unlock = resolve));
    const slow = loadWalletsForAccount(ALICE);
    vault.gate = null;
    await loadWalletsForAccount(BOB);
    unlock();
    await slow;
    await pass();
    expect(Object.keys(entries())).toEqual(["bobs"]);
    expect(wallet.sockets).toHaveLength(0);
  });

  it("saves nothing for an account that was switched to while a wallet was being added", async () => {
    save(BOB, { id: "bobs", wallet: other });
    await loadWalletsForAccount(ALICE);
    const adding = addWallet(wallet.uri, "alices").catch((e: Error) => e);
    await loadWalletsForAccount(BOB);
    await pass(1_000);
    expect(await adding).toBeInstanceOf(Error);
    expect(savedIds(BOB)).toEqual(["bobs"]);
    expect(savedIds(ALICE)).toEqual([]);
    expect(Object.keys(entries())).toEqual(["bobs"]);
    expect(wallet.openSockets).toHaveLength(0);
  });

  it("keeps the saved wallets when one is added before they were read", async () => {
    save(ALICE, { id: "saved", wallet: other });
    let unlock = () => {};
    vault.gate = new Promise((resolve) => (unlock = resolve));
    void loadWalletsForAccount(ALICE);
    const adding = addWallet(wallet.uri, "added");
    await pass(1_000);
    vault.gate = null;
    unlock();
    await pass(1_000);
    await adding;
    expect(savedIds(ALICE).sort()).toEqual(["added", "saved"]);
  });

  it("keeps nothing of a wallet that could not be connected", async () => {
    await loadWalletsForAccount(ALICE);
    wallet.answer = () => ({ error: { code: "UNAUTHORIZED", message: "revoked" } });
    await expect(addWallet(wallet.uri)).rejects.toThrow("revoked");
    await pass(60_000);
    expect(entries()).toEqual({});
    expect(vault.secrets.size).toBe(0);
    expect(wallet.openSockets).toHaveLength(0);
  });

  it("puts no connection secret into the store", async () => {
    await loadWalletsForAccount(ALICE);
    await addWallet(wallet.uri, "mine");
    const state = JSON.stringify(store.getState().wallet);
    expect(state).toContain("mine");
    expect(state).not.toContain(wallet.parsed.secretHex);
    expect(state).not.toContain("walletconnect");
  });
});

describe("payments", () => {
  /** What the wallet does when it is told to pay, and what it says about it later. */
  function wallets(pay: "silence" | object, lookup: "silence" | object): void {
    wallet.answer = ({ method }) => {
      if (method === "get_balance") return { result: { balance: 1_000 } };
      const answer = method === "pay_invoice" ? pay : lookup;
      return answer === "silence" ? undefined : answer;
    };
  }

  async function pay() {
    const paying = payInvoice("w1", "lnbc1", 21_000);
    await pass(3 * 60_000);
    return paying;
  }

  beforeEach(async () => {
    save(ALICE, { id: "w1", wallet });
    await loadWalletsForAccount(ALICE);
    await pass();
  });

  it("the wallet confirms: paid, without a question", async () => {
    wallets({ result: { preimage: "aa" } }, "silence");
    expect(await pay()).toEqual({ state: "paid" });
    expect(wallet.requests.some((r) => r.method === "lookup_invoice")).toBe(false);
  });

  it("the wallet refuses: failed, with its reason", async () => {
    wallets({ error: { code: "INSUFFICIENT_BALANCE", message: "not enough sats" } }, "silence");
    expect(await pay()).toEqual({ state: "failed", reason: "not enough sats" });
    expect(entry("w1").status).toBe("connected");
  });

  it("the wallet cannot be reached: failed, and shown as offline", async () => {
    wallet.reachable = false;
    wallet.drop();
    const result = await payInvoice("w1", "lnbc1", 21_000);
    expect(result.state).toBe("failed");
    expect(entry("w1").status).toBe("error");
    expect(wallet.paid()).toHaveLength(0);
  });

  it("no answer, but the wallet's records say it is paid: paid", async () => {
    wallets("silence", { result: { type: "outgoing", state: "settled" } });
    expect(await pay()).toEqual({ state: "paid" });
    expect(wallet.paid()).toHaveLength(1);
  });

  it("no answer, and the wallet's records say it failed: failed", async () => {
    wallets("silence", { result: { type: "outgoing", state: "failed" } });
    expect(await pay()).toMatchObject({ state: "failed" });
  });

  it.each([
    ["no record of it", { error: { code: "NOT_FOUND" } }],
    ["still on its way", { result: { type: "outgoing", state: "pending" } }],
    ["no way to look it up", { error: { code: "NOT_IMPLEMENTED" } }],
    ["no answer either", "silence" as const],
  ])("no answer, then %s: unknown", async (_name, lookup) => {
    wallets("silence", lookup);
    expect(await pay()).toMatchObject({ state: "unknown", refusal: undefined });
  });

  it("a wallet that cannot look payments up is not offline for that", async () => {
    wallet.methods = "pay_invoice get_balance";
    await loadWalletsForAccount(ALICE);
    await pass();
    wallets("silence", "silence");
    expect(await pay()).toMatchObject({ state: "unknown", reason: "Your wallet can't look up payments." });
    expect(entry("w1").status).toBe("connected");
  });

  it("tells until when a payment without an answer can still be carried out", async () => {
    wallets("silence", { error: { code: "NOT_FOUND" } });
    const paying = payInvoice("w1", "lnbc1", 21_000);
    await pass(1_000);
    wallet.drop();
    await pass(1_000);
    const result = await paying;
    const { expiration } = Object.fromEntries(wallet.paid()[0].tags);
    expect(result).toMatchObject({ state: "unknown" });
    expect((result as { openUntil: number }).openUntil).toBeGreaterThan(Number(expiration) * 1000);
    expect((result as { openUntil: number }).openUntil).toBeLessThan(Date.now() + 2 * 60_000);

    // The wallet answered: it has carried out what it will.
    wallets({ error: { code: "INTERNAL", message: "routing hiccup" } }, "silence");
    expect(await pay()).toMatchObject({ state: "unknown", openUntil: undefined });
  });

  it("the connection is lost on the way: asks on a new one", async () => {
    wallets("silence", { result: { type: "outgoing", state: "settled" } });
    const paying = payInvoice("w1", "lnbc1", 21_000);
    await pass(1_000);
    wallet.drop();
    await pass(1_000);
    expect(await paying).toEqual({ state: "paid" });
    expect(wallet.paid()).toHaveLength(1);
  });

  it.each([
    ["it is paid after all", { result: { type: "outgoing", state: "settled" } }, { state: "paid" }],
    ["it has no record of it", { error: { code: "NOT_FOUND" } }, { state: "failed", reason: "routing hiccup" }],
    ["it failed", { result: { type: "outgoing", state: "failed" } }, { state: "failed", reason: "routing hiccup" }],
    [
      "it is still on its way",
      { result: { type: "outgoing", state: "pending" } },
      { state: "unknown", reason: "Your wallet is still sending this payment.", refusal: "routing hiccup" },
    ],
    ["nothing", "silence" as const, { state: "unknown", reason: "routing hiccup", refusal: "routing hiccup" }],
  ])("an error that settles nothing, then the records say: %s", async (_name, lookup, expected) => {
    wallets({ error: { code: "INTERNAL", message: "routing hiccup" } }, lookup);
    expect(await pay()).toEqual(expected);
  });

  it("a later check settles what the first one could not", async () => {
    wallets({ error: { code: "INTERNAL", message: "routing hiccup" } }, "silence");
    const first = await pay();
    expect(first).toMatchObject({ state: "unknown", refusal: "routing hiccup" });
    wallets("silence", { error: { code: "NOT_FOUND" } });
    await expect(checkPayment("w1", "lnbc1", "routing hiccup")).resolves.toEqual({
      state: "failed",
      reason: "routing hiccup",
    });
    // Without an answer to the payment itself, "no record" leaves it open.
    await expect(checkPayment("w1", "lnbc1")).resolves.toMatchObject({ state: "unknown" });
  });

  it("a wallet that is gone cannot be asked: unknown", async () => {
    await removeWallet("w1");
    await expect(checkPayment("w1", "lnbc1")).resolves.toMatchObject({ state: "unknown" });
    await expect(payInvoice("w1", "lnbc1", 1)).resolves.toMatchObject({ state: "failed" });
  });
});
