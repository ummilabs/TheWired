/** The zap dialog with the real payment code behind it; the wallet and the Lightning
 *  provider are made up. */
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { FakeWallet, type WalletRequest } from "@/__tests__/helpers/fakeWalletRelay";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import type { NostrEvent } from "@/types/nostr";

const secrets = vi.hoisted(() => new Map<string, string>());
vi.mock("@/lib/nostr/secretStore", () => ({
  nwcWalletsKey: (pubkey: string) => `nwc_wallets_${pubkey}`,
  getSecret: async (key: string) => secrets.get(key) ?? null,
  setSecret: async (key: string, value: string) => void secrets.set(key, value),
  deleteSecret: async (key: string) => void secrets.delete(key),
}));
vi.mock("@/features/profile/useProfile", () => ({
  useProfile: () => ({ profile: { name: "Bo", lud16: "bo@provider.example" } }),
}));

import { ZapModal } from "../ZapModal";
import { loadWalletsForAccount, resetWalletManager } from "../walletManager";
import { zapKey, zapWasNotPaid } from "../zapPayments";

const ALICE = "a".repeat(64);
const CAROL = "c".repeat(64);
const BO = "b".repeat(64);
// 10 micro-BTC = 1000 sats.
const INVOICE = "lnbc10u1p3unwfusp5t9r3yymhpfqculx78u027lxspgxcr2n2987";

type Answer = ReturnType<FakeWallet["answer"]>;

let wallet: FakeWallet;
/** What the wallet does when it is told to pay, and what it says about it later. */
let onPay: () => Answer;
let onLookup: () => Answer;
/** What the Lightning provider says about itself, and the invoice it hands out. */
let endpoint: Record<string, unknown>;
let invoice: string;
let target: { recipientPubkey: string; event: NostrEvent };
let serial = 0;
const closed = vi.fn();

const pass = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const toasts = () => store.getState().notifications.notifications.map((n) => `${n.title}: ${n.body}`);
const lookups = () => wallet.requests.filter((r) => r.method === "lookup_invoice");
const zapButton = () => screen.queryByRole("button", { name: /^Zap / });
const button = (name: string) => screen.queryByRole("button", { name });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

async function open() {
  const view = renderWithProviders(<ZapModal target={target} onClose={closed} />, { store });
  await pass();
  return view;
}
async function openAndZap() {
  const view = await open();
  click("1,000");
  fireEvent.change(screen.getByLabelText("Comment"), { target: { value: "gm" } });
  click("Zap 1,000 sats");
  await pass(1_000);
  return view;
}

const connect = async (pubkey: string, ...wallets: [string, FakeWallet][]) => {
  const saved = wallets.map(([id, w]) => ({ id, label: id, uri: w.uri }));
  secrets.set(`nwc_wallets_${pubkey}`, JSON.stringify({ wallets: saved, defaultWalletId: saved[0].id }));
  store.dispatch(login({ pubkey, signerType: "tauri_keystore" }));
  void loadWalletsForAccount(pubkey);
  await pass();
};
const answers = ({ method }: WalletRequest): Answer => {
  if (method === "get_balance") return { result: { balance: 5_000_000 } };
  return method === "pay_invoice" ? onPay() : onLookup();
};
const SILENCE = () => undefined;
const PAID = () => ({ result: { type: "outgoing", state: "settled", preimage: "aa" } });

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  store.dispatch(resetAll());
  closed.mockClear();
  wallet = new FakeWallet("wallet.test");
  wallet.answer = answers;
  onPay = PAID;
  onLookup = SILENCE;
  invoice = INVOICE;
  // No Nostr zaps: nothing to sign, and the rest is the same.
  endpoint = { allowsNostr: false, commentAllowed: 20 };
  vi.stubGlobal("fetch", async (url: string) =>
    new Response(JSON.stringify(
      url.includes(".well-known")
        ? { tag: "payRequest", callback: "https://provider.example/cb", ...endpoint }
        : { pr: invoice },
    )),
  );
  const id = (++serial).toString(16).padStart(64, "0");
  const event = { id, pubkey: BO, kind: 1, created_at: 1, tags: [], content: "", sig: "" };
  target = { recipientPubkey: BO, event };
  await connect(ALICE, ["Hub", wallet]);
});

afterEach(() => {
  resetWalletManager();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a zap that goes well", () => {
  it("is paid once, reported and closes the dialog", async () => {
    await openAndZap();
    expect(wallet.paid().map((r) => r.params)).toEqual([{ invoice: INVOICE, amount: 1_000_000 }]);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
    expect(toasts()).toEqual(["⚡ Zap sent: 1,000 sats to Bo"]);
    await pass(1_200);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("is paid once, however often the button is pressed", async () => {
    await open();
    click("1,000");
    const zap = screen.getByRole("button", { name: "Zap 1,000 sats" });
    // Both before the dialog has drawn anything new.
    act(() => {
      zap.click();
      zap.click();
    });
    await pass(5_000);
    expect(wallet.paid()).toHaveLength(1);
  });

  it("does not close a dialog that was opened after it", async () => {
    const { unmount } = await openAndZap();
    unmount();
    await pass(5_000);
    expect(closed).not.toHaveBeenCalled();
  });
});

describe("a zap that failed for certain", () => {
  it("can be sent again, with what was typed", async () => {
    onPay = () => ({ error: { code: "INSUFFICIENT_BALANCE", message: "not enough sats" } });
    await openAndZap();
    expect(screen.getByRole("alert")).toHaveTextContent("not enough sats");
    expect(screen.getByLabelText("Comment")).toHaveValue("gm");
    onPay = PAID;
    click("Zap 1,000 sats");
    await pass(1_000);
    expect(wallet.paid()).toHaveLength(2);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
  });

  it("counts as failed when the wallet answered with an error and has no record of it", async () => {
    onPay = () => ({ error: { code: "INTERNAL", message: "routing hiccup" } });
    onLookup = () => ({ error: { code: "NOT_FOUND" } });
    await openAndZap();
    expect(screen.getByRole("alert")).toHaveTextContent("routing hiccup");
    expect(zapButton()).toBeEnabled();
  });

  it("says why when the wallet could not be reached", async () => {
    await open();
    wallet.reachable = false;
    click("1,000");
    // The app has not noticed yet.
    vi.setSystemTime(Date.now() + 60_000);
    wallet.dead = true;
    click("Zap 1,000 sats");
    await pass(30_000);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't reach your wallet's relay.");
    expect(button("Try again")).toBeEnabled();
    expect(wallet.paid()).toHaveLength(0);
  });

  it("never reaches the wallet with an invoice for another amount", async () => {
    invoice = INVOICE.replace("lnbc10u", "lnbc90u");
    await openAndZap();
    expect(screen.getByRole("alert")).toHaveTextContent("Invoice amount mismatch");
    expect(wallet.paid()).toHaveLength(0);
  });
});

describe("a zap nobody can say was paid", () => {
  beforeEach(() => {
    onPay = SILENCE;
  });

  it("is not offered again", async () => {
    await openAndZap();
    await pass(3 * 60_000);
    expect(screen.getByRole("status")).toHaveTextContent("Hub has not confirmed this zap of 1,000 sats");
    expect(zapButton()).toBeNull();
    expect(wallet.paid()).toHaveLength(1);
    expect(closed).not.toHaveBeenCalled();
  });

  it("turns into a sent one when the wallet can say so", async () => {
    await openAndZap();
    await pass(3 * 60_000);
    onLookup = PAID;
    click("Check again");
    await pass(1_000);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
    expect(wallet.paid()).toHaveLength(1);
  });

  it("stays open when a check says nothing new", async () => {
    await openAndZap();
    await pass(3 * 60_000);
    onLookup = () => ({ error: { code: "NOT_FOUND" } });
    click("Check again");
    expect(button("It was not paid")).toBeDisabled();
    await pass(1_000);
    expect(screen.getByRole("status")).toHaveTextContent("Your wallet has no record of this payment.");
    expect(zapButton()).toBeNull();
  });

  it("can be sent again once the person says it was not paid", async () => {
    onLookup = () => ({ error: { code: "NOT_FOUND" } });
    await openAndZap();
    await pass(3 * 60_000);
    click("It was not paid");
    expect(screen.getByLabelText("Comment")).toHaveValue("gm");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(wallet.paid()).toHaveLength(1);
    click("Zap 1,000 sats");
    await pass(1_000);
    expect(wallet.paid()).toHaveLength(2);
  });

  // The connection broke right after the request went out. The wallet has it and may pay
  // for as long as the request is good: "not in my wallet" would come too early.
  it("does not take that word while the wallet may still pay", async () => {
    await openAndZap();
    wallet.reachable = false;
    wallet.drop();
    await pass(30_000);
    expect(screen.getByRole("status")).toHaveTextContent("has not confirmed");
    expect(button("It was not paid")).toBeNull();
    expect(screen.getByText(/Don't send it again yet/)).toBeInTheDocument();
    act(() => zapWasNotPaid(zapKey(ALICE, target)));
    expect(zapButton()).toBeNull();
    // A check that settles nothing does not change that.
    wallet.reachable = true;
    onLookup = () => ({ error: { code: "NOT_FOUND" } });
    click("Check again");
    await pass(1_000);
    expect(screen.getByRole("status")).toHaveTextContent("Your wallet has no record of this payment.");
    expect(button("It was not paid")).toBeNull();
    const { expiration } = Object.fromEntries(wallet.paid()[0].tags);
    await pass(Number(expiration) * 1000 - Date.now());
    expect(button("It was not paid")).toBeNull();
    await pass(10_000);
    expect(button("It was not paid")).toBeEnabled();
  });
});

describe("a dialog that is closed on the way", () => {
  it("shows the payment when it is opened again, not a form", async () => {
    onPay = SILENCE;
    (await openAndZap()).unmount();
    await open();
    expect(screen.getByRole("status")).toHaveTextContent("Zapping 1,000 sats…");
    expect(zapButton()).toBeNull();
    onLookup = PAID;
    await pass(3 * 60_000);
    expect(toasts()).toEqual(["⚡ Zap sent: 1,000 sats to Bo"]);
    expect(wallet.paid()).toHaveLength(1);
  });

  it("asks the wallet by itself when it is opened again on an open payment", async () => {
    onPay = SILENCE;
    (await openAndZap()).unmount();
    await pass(3 * 60_000);
    expect(toasts()).toEqual([
      "Zap not confirmed: 1,000 sats to Bo. Check your wallet before you send it again.",
    ]);
    const before = lookups().length;
    onLookup = PAID;
    await open();
    await pass(1_000);
    expect(lookups()).toHaveLength(before + 1);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
  });

  it("is told of a failure by a toast, and starts afresh", async () => {
    onPay = SILENCE;
    (await openAndZap()).unmount();
    onLookup = () => ({ result: { type: "outgoing", state: "failed" } });
    await pass(3 * 60_000);
    expect(toasts()).toEqual(["Zap failed: 1,000 sats to Bo: Your wallet says that this payment failed."]);
    await open();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(zapButton()).toHaveTextContent("Zap 100 sats");
  });

  it("keeps the payment to the account that made it", async () => {
    onPay = SILENCE;
    (await openAndZap()).unmount();
    const other = new FakeWallet("carol.test");
    other.answer = answers;
    act(() => void store.dispatch(resetAll()));
    await connect(CAROL, ["Carols", other]);
    await pass(3 * 60_000);
    expect(toasts()).toEqual([]);
    const { unmount } = await open();
    expect(zapButton()).toBeEnabled();
    unmount();

    act(() => void store.dispatch(resetAll()));
    await connect(ALICE, ["Hub", wallet]);
    await open();
    await pass(1_000);
    expect(screen.getByRole("status")).toHaveTextContent("has not confirmed");
    expect(wallet.paid()).toHaveLength(1);
  });
});

describe("the comment", () => {
  const type = (value: string) => fireEvent.change(screen.getByLabelText("Comment"), { target: { value } });

  it("cannot be longer than the recipient's provider takes", async () => {
    await open();
    type("twenty characters ok");
    expect(screen.getByText("20/20")).toBeInTheDocument();
    expect(zapButton()).toBeEnabled();
    type("twenty-one characters");
    expect(screen.getByText("Their wallet takes comments of up to 20 characters.")).toBeInTheDocument();
    expect(zapButton()).toBeDisabled();
  });

  it("is not asked for where there can be none", async () => {
    endpoint = { allowsNostr: false };
    await open();
    expect(screen.getByLabelText("Comment")).toBeDisabled();
    expect(zapButton()).toBeEnabled();
  });

  it("is no reason to wait for a provider that does not answer", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 500 }));
    await open();
    type("hello");
    expect(zapButton()).toBeEnabled();
  });
});

describe("the wallet", () => {
  it("is asked again on opening when it is offline, and the form comes with it", async () => {
    wallet.reachable = false;
    wallet.drop();
    await pass(10_000);
    const tries = wallet.sockets.length;
    await open();
    expect(screen.getByText("Your wallet is offline.")).toBeInTheDocument();
    expect(wallet.sockets.length).toBeGreaterThan(tries);
    wallet.reachable = true;
    await pass(60_000);
    expect(zapButton()).toBeEnabled();
  });

  // Its relay is there, so nothing dials again by itself.
  it("can be asked again when it is the wallet that is silent", async () => {
    wallet.answer = SILENCE;
    await connect(ALICE, ["Hub", wallet]);
    await open();
    expect(screen.getByText("Connecting to your wallet…")).toBeInTheDocument();
    await pass(60_000);
    expect(screen.getByText("Your wallet is offline.")).toBeInTheDocument();
    wallet.answer = answers;
    click("Try again");
    await pass(1_000);
    expect(zapButton()).toBeEnabled();
  });

  it("is something to be connected first when there is none", async () => {
    resetWalletManager();
    await open();
    expect(screen.getByText("Connect a Lightning wallet to send zaps.")).toBeInTheDocument();
    expect(button("Try again")).toBeNull();
  });

  it("that pays is the one that is shown", async () => {
    const second = new FakeWallet("second.test");
    second.answer = answers;
    await connect(ALICE, ["Hub", wallet], ["Second", second]);
    await open();
    const picker = screen.getByLabelText("Pay from");
    fireEvent.change(picker, { target: { value: "Second" } });
    expect(picker).toHaveValue("Second");
    second.reachable = false;
    act(() => second.drop());
    expect(picker).toHaveValue("Hub");
    expect(screen.getByRole("option", { name: "Second · offline" })).toBeDisabled();
    click("1,000");
    click("Zap 1,000 sats");
    await pass(1_000);
    expect(wallet.paid()).toHaveLength(1);
    expect(second.paid()).toHaveLength(0);
  });
});
