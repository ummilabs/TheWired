import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { store } from "@/store";
import { FakeWallet } from "@/__tests__/helpers/fakeWalletRelay";
import { makeInvoice } from "@/__tests__/helpers/invoice";

/** The keychain. A read can be held back, as by a password prompt, or fail. */
const vault = vi.hoisted(() => ({
  secrets: new Map<string, string>(),
  gate: null as Promise<void> | null,
  broken: false,
}));
vi.mock("@/lib/nostr/secretStore", () => ({
  nwcWalletsKey: (pubkey: string) => `nwc_wallets_${pubkey}`,
  getSecret: async (key: string) => {
    const value = vault.secrets.get(key) ?? null;
    await vault.gate;
    // What a keystore command that fails rejects with is a string.
    if (vault.broken) throw "The keychain is locked.";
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
  type Told,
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
  vault.broken = false;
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

  it("does not have the saved wallets replaced by a new one when they can't be read", async () => {
    save(ALICE, { id: "saved", wallet });
    vault.broken = true;
    await loadWalletsForAccount(ALICE).catch(() => {});
    await expect(addWallet(other.uri, "added")).rejects.toThrow("Your saved wallets can't be read.");
    expect(savedIds(ALICE)).toEqual(["saved"]);
    expect(other.sockets).toHaveLength(0);

    vault.broken = false; // unlocked
    const adding = [addWallet(other.uri, "added"), addWallet(other.uri, "added too")];
    await pass(1_000);
    await Promise.all(adding);
    expect(savedIds(ALICE)).toEqual(["saved", "added", "added too"]);
    expect(wallet.sockets).toHaveLength(1);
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
  type Answer = { result?: object; error?: { code: string; message?: string } } | "silence";
  const record = (state: string): Answer => ({ result: { type: "outgoing", state } });
  const says = (code: string, message = "in its words"): Answer => ({ error: { code, message } });

  const { bolt11, preimage } = makeInvoice();
  const ZEROS = "0".repeat(64);
  const PAID: Answer = { result: { preimage } };
  const NO_RECORD = says("NOT_FOUND");
  const STILL_SENDING = "Your wallet is still sending this payment.";

  /** What the wallet does when it is told to pay, and what it says about it later. */
  function wallets(pay: Answer, lookup: Answer): void {
    wallet.answer = ({ method }) => {
      if (method === "get_balance") return { result: { balance: 1_000 } };
      const answer = method === "pay_invoice" ? pay : lookup;
      return answer === "silence" ? undefined : answer;
    };
  }

  /** What is known of an earlier try. */
  const before = (state: Told["state"], more?: Partial<Told>): Told => ({
    walletId: "w1",
    state,
    reason: "before",
    ...more,
  });
  const FAILED = { walletId: "w1", state: "failed", reason: "in its words", said: "failed" };
  const SENT = { state: "paid", reason: "" };

  async function pay(...told: Told[]) {
    const paying = payInvoice("w1", bolt11, 21_000, told);
    await pass(3 * 60_000);
    return paying;
  }
  const check = (last: Told) => checkPayment(last, bolt11);
  const lookups = () => wallet.requests.filter((r) => r.method === "lookup_invoice");
  /** What is known about whether the wallet is still sending. */
  const sending = (result: object) => (result as { sending?: boolean }).sending;

  beforeEach(async () => {
    save(ALICE, { id: "w1", wallet });
    await loadWalletsForAccount(ALICE);
    await pass();
  });

  it("the wallet proves it: paid, without a question", async () => {
    wallets(PAID, "silence");
    expect(await pay()).toEqual(SENT);
    expect(lookups()).toHaveLength(0);
  });

  it.each([
    "RATE_LIMITED",
    "NOT_IMPLEMENTED",
    "INSUFFICIENT_BALANCE",
    "QUOTA_EXCEEDED",
    "RESTRICTED",
    "UNAUTHORIZED",
    "UNSUPPORTED_ENCRYPTION",
  ])("the wallet will not do it (%s): refused, without a question", async (code) => {
    wallets(says(code), "silence");
    expect(await pay()).toEqual({ state: "refused", reason: "in its words" });
    expect(lookups()).toHaveLength(0);
    expect(entry("w1").status).toBe("connected");
  });

  it("the wallet cannot be reached: refused, and shown as offline", async () => {
    wallet.reachable = false;
    wallet.drop();
    const result = await payInvoice("w1", bolt11, 21_000);
    expect(result.state).toBe("refused");
    expect(entry("w1").status).toBe("error");
    expect(wallet.paid()).toHaveLength(0);
  });

  describe("a result that proves nothing", () => {
    const NOTHING: [string, object][] = [
      ["an empty preimage, as from Zeus while it is still sending", { preimage: "" }],
      ["zeros", { preimage: ZEROS }],
      ["that of another payment", { preimage: makeInvoice().preimage }],
    ];
    const CLAIMED: [string, object] = ["no preimage, as from cashu.me", {}];

    it.each([CLAIMED, ...NOTHING])("(%s) is looked up", async (_name, result) => {
      wallets({ result }, record("pending"));
      expect(await pay()).toMatchObject({ state: "unknown", reason: STILL_SENDING, sending: true });
      wallets({ result }, record("settled"));
      expect(await pay()).toEqual(SENT);
    });

    it.each(NOTHING)("(%s) says nothing: the records do", async (_name, result) => {
      wallets({ result }, NO_RECORD);
      expect(await pay()).toMatchObject({ state: "unknown", said: undefined, sending: false });
      wallets({ result }, record("failed"));
      expect(await pay()).toMatchObject({ state: "failed" });
    });

    it("settles nothing when the records contradict it", async () => {
      wallets({ result: {} }, record("failed"));
      expect(await pay()).toMatchObject({ state: "unknown", said: "paid" });
    });

    it.each([
      ["has no record of it", NO_RECORD],
      ["cannot look it up", says("NOT_IMPLEMENTED")],
      ["fails at looking it up", says("INTERNAL")],
      ["has a record that does not say", { result: { type: "outgoing", settled_at: 1 } } as Answer],
      ["has a record of another payment", { result: { type: "outgoing", invoice: makeInvoice().bolt11 } } as Answer],
    ])("stands when the wallet %s: paid", async (_name, lookup) => {
      wallets({ result: {} }, lookup);
      expect(await pay()).toEqual(SENT);
    });

    it.each([
      ["leaves it open", record("expired"), false],
      ["does not answer", "silence" as Answer, undefined],
    ])("does not stand when the wallet %s", async (_name, lookup, still) => {
      wallets({ result: {} }, lookup);
      const result = await pay();
      expect(result).toMatchObject({ state: "unknown", said: "paid" });
      expect(sending(result)).toBe(still);
    });
  });

  it.each([
    ["it is paid", record("settled"), SENT],
    ["it failed", record("failed"), FAILED],
    ["there is no record of it", NO_RECORD, FAILED],
    ["it is still on its way", record("pending"), { state: "unknown", reason: STILL_SENDING, sending: true }],
    [
      "neither",
      record("expired"),
      { state: "unknown", reason: "in its words", said: "failed", sending: false },
    ],
    [
      "nothing, for it cannot look it up",
      says("NOT_IMPLEMENTED"),
      { state: "unknown", reason: "in its words", said: "failed", sending: false },
    ],
    ["nothing at all", "silence" as Answer, { state: "unknown", reason: "in its words", said: "failed" }],
  ])("PAYMENT_FAILED, then the records say: %s", async (_name, lookup, expected) => {
    wallets(says("PAYMENT_FAILED"), lookup);
    expect(await pay()).toMatchObject(expected);
  });

  it.each(["timeout, payment still in progress", "payment is in transition", "still in flight", "HTLC pending"])(
    'PAYMENT_FAILED with "%s" is no failure: only the records can say so',
    async (message) => {
      wallets(says("PAYMENT_FAILED", message), NO_RECORD);
      expect(await pay()).toMatchObject({ state: "unknown", reason: message, said: undefined });
      wallets(says("PAYMENT_FAILED", message), record("failed"));
      expect(await pay()).toMatchObject({ state: "failed" });
    },
  );

  it.each([
    ["it is paid after all", record("settled"), SENT],
    ["it failed", record("failed"), FAILED],
    ["there is no record of it", NO_RECORD, { state: "unknown", reason: "in its words", sending: false }],
    ["it is still on its way", record("pending"), { state: "unknown", reason: STILL_SENDING, sending: true }],
    ["neither", record("expired"), { state: "unknown", reason: "in its words", sending: false }],
    ["nothing at all", "silence" as Answer, { state: "unknown", reason: "in its words" }],
  ])("an error that settles nothing, then the records say: %s", async (_name, lookup, expected) => {
    wallets(says("INTERNAL"), lookup);
    expect(await pay()).toMatchObject(expected);
  });

  it.each([
    ["it is paid", record("settled"), SENT],
    ["it failed", record("failed"), { state: "failed", reason: "Your wallet says that this payment failed." }],
    ["there is no record of it", NO_RECORD, { state: "unknown", sending: false }],
    ["it is still on its way", record("pending"), { state: "unknown", reason: STILL_SENDING, sending: true }],
    ["neither", record("expired"), { state: "unknown", sending: false }],
    ["nothing, for it cannot look it up", says("NOT_IMPLEMENTED"), { state: "unknown", sending: false }],
  ])("no answer, then the records say: %s", async (_name, lookup, expected) => {
    wallets("silence", lookup);
    expect(await pay()).toMatchObject(expected);
    expect(wallet.paid()).toHaveLength(1);
  });

  it("no answer to either question: open, and so is whether the wallet is still sending", async () => {
    wallets("silence", "silence");
    const result = await pay();
    expect(result).toMatchObject({ state: "unknown", reason: "Your wallet did not answer in time." });
    expect(sending(result)).toBeUndefined();
  });

  it("a wallet that cannot look payments up is not offline for that", async () => {
    wallet.methods = "pay_invoice get_balance";
    await loadWalletsForAccount(ALICE);
    await pass();
    wallets("silence", "silence");
    expect(await pay()).toMatchObject({
      state: "unknown",
      reason: "Your wallet can't say what became of this payment.",
    });
    expect(entry("w1").status).toBe("connected");
  });

  it.each([
    ["has no record", NO_RECORD],
    ["says that the invoice is not paid yet", { result: { state: "pending" } }],
  ])("tells until when a payment without an answer can still be carried out: it %s", async (_name, lookup) => {
    wallets("silence", lookup);
    const paying = payInvoice("w1", bolt11, 21_000);
    await pass(1_000);
    wallet.drop();
    await pass(1_000);
    const result = await paying;
    const { expiration } = Object.fromEntries(wallet.paid()[0].tags);
    expect(result).toMatchObject({ state: "unknown" });
    expect((result as { openUntil: number }).openUntil).toBeGreaterThan(Number(expiration) * 1000);
    expect((result as { openUntil: number }).openUntil).toBeLessThan(Date.now() + 2 * 60_000);

    // The wallet answered: it does not take the request up a second time.
    wallets(says("INTERNAL"), "silence");
    expect(await pay()).toMatchObject({ state: "unknown", openUntil: undefined });
  });

  it("the connection is lost on the way: asks on a new one", async () => {
    wallets("silence", record("settled"));
    const paying = payInvoice("w1", bolt11, 21_000);
    await pass(1_000);
    wallet.drop();
    await pass(1_000);
    expect(await paying).toEqual(SENT);
    expect(wallet.paid()).toHaveLength(1);
  });

  it("an invoice that was paid before it was tried was not paid by this", async () => {
    wallets(says("OTHER", "invoice is already paid"), NO_RECORD);
    expect(await pay()).toMatchObject({ state: "unknown", reason: "invoice is already paid" });
  });

  it("a first try without an answer has failed when the records say so", async () => {
    wallets("silence", record("failed"));
    const paying = payInvoice("w1", bolt11, 21_000);
    await pass(1_000);
    wallet.drop();
    await pass(1_000);
    expect(await paying).toMatchObject({ state: "failed" });
  });

  describe("the same invoice once more", () => {
    it.each([
      "this invoice has already been paid", // Alby Hub
      "invoice is already paid", // LND
      "Payment already paid.", // LNbits
      "Internal invoice already paid.",
      "ALREADY_PAID",
    ])('"%s" means that it is paid, unless the records say otherwise', async (message) => {
      for (const code of ["INTERNAL", "OTHER", "PAYMENT_FAILED", "RESTRICTED"]) {
        for (const lookup of [NO_RECORD, says("NOT_IMPLEMENTED")]) {
          wallets(says(code, message), lookup);
          expect(await pay(before("unknown"))).toEqual(SENT);
        }
        for (const lookup of [record("pending"), record("failed"), record("expired"), "silence"] as const) {
          wallets(says(code, message), lookup);
          expect(await pay(before("failed"))).toMatchObject({ state: "unknown" });
        }
      }
    });

    it.each([
      "there is already a payment pending for this invoice", // Alby Hub
      "payment is in transition", // LND
      "payment already exists",
      "invoice is already being paid",
      "this invoice has expired",
      "Invoice already paid or payment in progress", // Electrum
    ])('"%s" does not', async (message) => {
      wallets(says("INTERNAL", message), NO_RECORD);
      expect(await pay(before("failed"))).toMatchObject({ state: "unknown", reason: message });
      wallets(says("INTERNAL", message), record("pending"));
      expect(await pay(before("failed"))).toMatchObject({ state: "unknown", sending: true });
    });

    it("counts as such when it was another wallet that had it before", async () => {
      wallets(says("INTERNAL", "already paid"), NO_RECORD);
      expect(await pay(before("failed", { walletId: "w2" }))).toEqual(SENT);
    });

    it("a wallet that is out of money may be so because the first try went through", async () => {
      wallets(says("INSUFFICIENT_BALANCE"), record("settled"));
      expect(await pay(before("unknown"))).toEqual(SENT);
      wallets(says("INSUFFICIENT_BALANCE"), record("pending"));
      expect(await pay(before("unknown"))).toMatchObject({ state: "unknown", sending: true });
      wallets(says("INSUFFICIENT_BALANCE"), record("failed"));
      expect(await pay(before("unknown"))).toEqual(FAILED);
    });

    it.each([
      ["no record", NO_RECORD],
      ["neither", record("expired")],
      ["nothing", "silence" as Answer],
    ])("a refusal changes nothing about the first try when the records say: %s", async (_name, lookup) => {
      wallets(says("INSUFFICIENT_BALANCE"), lookup);
      for (const last of [before("unknown", { said: "paid" }), before("failed", { seen: true })]) {
        expect(await pay(last)).toEqual({ ...last, reason: "in its words" });
      }
    });

    it("nor does a request that never reached the wallet", async () => {
      const last = before("unknown", { sending: "perhaps" });
      wallet.refusal = "rate-limited";
      expect(await pay(last)).toMatchObject({ ...last, reason: expect.stringContaining("rate-limited") });
      await removeWallet("w1");
      expect(await pay(last)).toMatchObject({ ...last, reason: "Selected wallet isn't connected." });
    });

    it("a wallet that is told for the first time has a refusal of its own", async () => {
      wallets(says("INSUFFICIENT_BALANCE"), "silence");
      expect(await pay(before("failed", { walletId: "w2" }))).toEqual({ state: "refused", reason: "in its words" });
      expect(lookups()).toHaveLength(0);
    });

    it("PAYMENT_FAILED ends a try before it only when that had failed as well", async () => {
      wallets(says("PAYMENT_FAILED"), NO_RECORD);
      expect(await pay(before("failed"))).toEqual(FAILED);
      expect(await pay(before("unknown"))).toMatchObject({ state: "unknown", said: undefined });
      wallets(says("PAYMENT_FAILED"), record("failed"));
      expect(await pay(before("unknown"))).toEqual(FAILED);
    });

    it.each(["w1", "w2"])("without an answer, a record that says failed can be that of a try before it (%s)", async (walletId) => {
      wallets("silence", record("failed"));
      const paying = payInvoice("w1", bolt11, 21_000, [before("failed", { walletId })]);
      await pass(1_000);
      wallet.drop();
      await pass(1_000);
      const open = (await paying) as Told;
      expect(open).toMatchObject({ walletId: "w1", state: "unknown" });
      expect(await check(open)).toEqual(open);
      // Nor is it known which of them the wallet was sending in between.
      wallets("silence", record("pending"));
      const sending = (await check(open)) as Told;
      wallets("silence", record("failed"));
      expect(await check(sending)).toMatchObject({ state: "unknown", sending: false });
      // From here on the wallet does not take the request up any more.
      await pass(open.openUntil! - Date.now());
      expect(await check(open)).toMatchObject({ state: "failed" });
    });
  });

  describe("a later check", () => {
    it("goes by what the wallet said when it was told to pay", async () => {
      wallets("silence", NO_RECORD);
      expect(await check(before("unknown", { said: "failed" }))).toMatchObject({ state: "failed" });
      expect(await check(before("unknown", { said: "paid" }))).toEqual(SENT);
      // It said nothing: "no record" leaves it open. Some wallets keep none of payments.
      expect(await check(before("unknown"))).toMatchObject({ state: "unknown" });
    });

    it("no longer does once the wallet was seen sending after that", async () => {
      wallets(says("PAYMENT_FAILED"), record("pending"));
      const open = (await pay()) as Told;
      wallets("silence", NO_RECORD);
      expect(await check(open)).toMatchObject({ state: "unknown", said: undefined });
    });

    it("takes back a failure only when the records say more", async () => {
      const last = before("failed", { said: "failed" });
      for (const lookup of [NO_RECORD, record("failed"), record("expired"), says("NOT_IMPLEMENTED")]) {
        wallets("silence", lookup);
        expect(await check(last)).toBe(last);
      }
      wallets("silence", record("settled"));
      expect(await check(last)).toEqual(SENT);
      wallets("silence", record("pending"));
      expect(await check(last)).toMatchObject({ state: "unknown", sending: true });
    });

    it("holds the wallet's own failure for open when it can't be asked, and not the person's", async () => {
      wallet.reachable = false;
      wallet.drop();
      const theirs = before("failed", { seen: true });
      expect(await check(theirs)).toBe(theirs);
      const open = (await check(before("failed", { said: "failed" }))) as Told;
      expect(open).toMatchObject({ state: "unknown", reason: "Couldn't reach your wallet's relay." });
      // Its word stands again when it is back and knows nothing new.
      wallet.reachable = true;
      wallets("silence", NO_RECORD);
      expect(await check(open)).toMatchObject({ state: "failed" });
    });

    it.each([true, "perhaps"] as const)("keeps its last word on whether it is sending (%s) until it has another", async (sending) => {
      const last = before("unknown", { sending });
      wallet.reachable = false;
      wallet.drop();
      expect(await check(last)).toMatchObject({ state: "unknown", sending });
      wallet.reachable = true;
      wallets("silence", record("expired"));
      expect(await check(last)).toMatchObject({ state: "unknown", sending: false });
    });

    it("knows that a wallet which was removed is not sending any more", async () => {
      await removeWallet("w1");
      expect(await check(before("unknown", { sending: true }))).toMatchObject({ state: "unknown", sending: false });
      expect(await payInvoice("w1", bolt11, 1)).toMatchObject({ state: "refused" });
    });

    it("waits for the wallets that are still being read after a login", async () => {
      wallets("silence", record("settled"));
      let unlock = () => {};
      vault.gate = new Promise((resolve) => (unlock = resolve));
      void loadWalletsForAccount(ALICE);
      const checking = check(before("unknown"));
      await pass(1_000);
      unlock();
      await pass(1_000);
      expect(await checking).toEqual(SENT);
    });

    it("does not take a wallet for removed when the keychain could not be read", async () => {
      vault.broken = true;
      await loadWalletsForAccount(ALICE).catch(() => {});
      expect(await check(before("unknown", { sending: true }))).toMatchObject({ state: "unknown", sending: true });
    });
  });
});
