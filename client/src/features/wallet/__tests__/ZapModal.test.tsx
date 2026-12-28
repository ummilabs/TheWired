/** The zap dialog with the real payment code behind it; the wallet and the Lightning
 *  provider are made up. */
import { act, fireEvent, screen } from "@testing-library/react";
import { useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { store, resetAll } from "@/store";
import { login, setSwitchingAccount } from "@/store/slices/identitySlice";
import { restoreNotificationState, setPreferences } from "@/store/slices/notificationSlice";
import { NotificationPanel } from "@/features/notifications/NotificationPanel";
import { NotificationToastStack } from "@/features/notifications/NotificationToast";
import { FakeWallet, type WalletRequest } from "@/__tests__/helpers/fakeWalletRelay";
import { makeInvoice, type TestInvoice } from "@/__tests__/helpers/invoice";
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
import { retryZap, startZap, zapKey, zapWasNotPaid } from "../zapPayments";

const ALICE = "a".repeat(64);
const CAROL = "c".repeat(64);
const BO = "b".repeat(64);

type Answer = ReturnType<FakeWallet["answer"]>;

let wallet: FakeWallet;
/** What the wallet does when it is told to pay, and what it says about it later. */
let onPay: (invoice: string) => Answer;
let onLookup: () => Answer;
/** What the Lightning provider says about itself. */
let endpoint: Record<string, unknown>;
/** The invoices it handed out: a new one for every request, for what was asked. */
let invoices: TestInvoice[];
/** For how many seconds one of them is good. */
let lifetime: number;
let target: { recipientPubkey: string; event: NostrEvent };
let serial = 0;
const closed = vi.fn();

const pass = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const toasts = () => store.getState().notifications.notifications.map((n) => `${n.title}: ${n.body}`);
const lookups = () => wallet.requests.filter((r) => r.method === "lookup_invoice");
/** Which of the provider's invoices a wallet was told to pay, in order. */
const told = (w = wallet) => w.paid().map((r) => invoices.findIndex((i) => i.bolt11 === r.params.invoice));
/** The button that has a new invoice paid. */
const zapButton = () => screen.queryByRole("button", { name: /^Zap / });
/** The one that has the last invoice paid once more. */
const again = () => screen.queryByRole("button", { name: "Try again: 1,000 sats" });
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

/** What the Zap button does, for whoever finds a way to it. */
const start = () =>
  act(() =>
    startZap(
      zapKey(ALICE, target),
      { account: ALICE, walletId: "Hub", recipient: "Bo", amountSats: 1000 },
      { recipientPubkey: BO, lud16: "bo@provider.example" },
    ),
  );

const connect = async (pubkey: string, ...wallets: [string, FakeWallet][]) => {
  const saved = wallets.map(([id, w]) => ({ id, label: id, uri: w.uri }));
  secrets.set(`nwc_wallets_${pubkey}`, JSON.stringify({ wallets: saved, defaultWalletId: saved[0].id }));
  store.dispatch(login({ pubkey, signerType: "tauri_keystore" }));
  void loadWalletsForAccount(pubkey);
  await pass();
};
const answers = ({ method, params }: WalletRequest): Answer => {
  if (method === "get_balance") return { result: { balance: 5_000_000 } };
  return method === "pay_invoice" ? onPay(params.invoice as string) : onLookup();
};
/** One more wallet, with a mind of its own: its answers can be changed on the way. */
function another(host = "second.test") {
  const wallet = new FakeWallet(host);
  const it = { wallet, onPay: PAID as (invoice: string) => Answer, onLookup: NO_RECORD as () => Answer };
  wallet.answer = ({ method, params }) => {
    if (method === "get_balance") return { result: { balance: 5_000_000 } };
    return method === "pay_invoice" ? it.onPay(params.invoice as string) : it.onLookup();
  };
  return it;
}
const SILENCE = () => undefined;
const PAID = (invoice: string) => ({
  result: { preimage: invoices.find((i) => i.bolt11 === invoice)?.preimage },
});
const says = (code: string, message = "") => () => ({ error: { code, message } });
const record = (state: string) => () => ({ result: { type: "outgoing", state } });
const NO_RECORD = says("NOT_FOUND");
/** It turns a zap down without trying. */
const TOO_POOR = says("INSUFFICIENT_BALANCE", "not enough sats");
/** It tried. Its records tell whether that is the end of it. */
const FAILED = says("PAYMENT_FAILED", "timeout");
/** The wallet has the request, and that is the last that is heard of it. */
const CUT_OFF = (from = wallet) => () => {
  from.reachable = false;
  from.drop();
  return undefined;
};
const back = async (which = wallet) => {
  which.reachable = true;
  await pass(60_000);
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  store.dispatch(resetAll());
  closed.mockClear();
  wallet = new FakeWallet("wallet.test");
  wallet.answer = answers;
  onPay = PAID;
  onLookup = SILENCE;
  invoices = [];
  lifetime = 600;
  // No Nostr zaps: nothing to sign, and the rest is the same.
  endpoint = { allowsNostr: false, commentAllowed: 20 };
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes(".well-known")) {
      return Response.json({ tag: "payRequest", callback: "https://provider.example/cb", ...endpoint });
    }
    const msat = Number(new URL(url).searchParams.get("amount"));
    const made = makeInvoice({ amount: `${msat * 10}p`, lifetime });
    invoices.push(made);
    return Response.json({ pr: made.bolt11 });
  });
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
    expect(wallet.paid().map((r) => r.params)).toEqual([{ invoice: invoices[0].bolt11, amount: 1_000_000 }]);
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

describe("a zap that the wallet turned down", () => {
  beforeEach(() => {
    onPay = TOO_POOR;
  });

  it("can be changed at once, and is paid with a new invoice", async () => {
    await openAndZap();
    expect(screen.getByRole("alert")).toHaveTextContent("not enough sats");
    expect(screen.getByLabelText("Comment")).toHaveValue("gm");
    onPay = PAID;
    click("100");
    click("Zap 100 sats");
    await pass(1_000);
    expect(told()).toEqual([0, 1]);
    // Nobody else had the first one, so there was nobody to ask about it.
    expect(lookups()).toHaveLength(0);
    expect(toasts()).toEqual(["⚡ Zap sent: 100 sats to Bo"]);
  });

  it("can be sent from another wallet at once", async () => {
    const second = another();
    await connect(ALICE, ["Hub", wallet], ["Second", second.wallet]);
    await openAndZap();
    fireEvent.change(screen.getByLabelText("Pay from"), { target: { value: "Second" } });
    click("Zap 1,000 sats");
    await pass(1_000);
    expect(told()).toEqual([0]);
    expect(told(second.wallet)).toEqual([1]);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
  });

  it("is forgotten with its dialog", async () => {
    (await openAndZap()).unmount();
    await open();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(zapButton()).toHaveTextContent("Zap 100 sats");
  });

  it("binds nobody either when the wallet never got the request", async () => {
    wallet.refusal = "rate-limited";
    await openAndZap();
    expect(screen.getByRole("alert")).toHaveTextContent("Your wallet's relay refused the request: rate-limited");
    wallet.refusal = null;
    click("Reconnect");
    await pass(1_000);
    expect(zapButton()).toBeEnabled();
  });
});

describe("a zap that failed", () => {
  beforeEach(() => {
    onPay = FAILED;
    onLookup = record("failed");
  });

  it("is sent again with the same invoice, not with a new one", async () => {
    await openAndZap();
    expect(screen.getByRole("alert")).toHaveTextContent("timeout");
    expect(zapButton()).toBeNull();
    onPay = PAID;
    fireEvent.click(again()!);
    await pass(1_000);
    expect(told()).toEqual([0, 0]);
    expect(invoices).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
  });

  it("is not paid with a new invoice, whoever asks for it", async () => {
    await openAndZap();
    onPay = PAID;
    await start();
    expect(invoices).toHaveLength(1);
    expect(told()).toEqual([0]);
  });

  it("stays what it was for as long as its invoice can be paid", async () => {
    await openAndZap();
    expect(screen.getByLabelText("Amount in sats")).toHaveValue(1000);
    expect(screen.getByLabelText("Amount in sats")).toBeDisabled();
    expect(screen.getByLabelText("Comment")).toHaveValue("gm");
    expect(screen.getByLabelText("Comment")).toBeDisabled();
    expect(button("5,000")).toBeDisabled();
    expect(screen.getByText(/can't be paid twice/)).toBeInTheDocument();
  });

  // That it is out of money can be because the first try went through after all.
  it("is not free to be changed because the wallet turns down the second try", async () => {
    await openAndZap();
    onPay = TOO_POOR;
    onLookup = NO_RECORD;
    fireEvent.click(again()!);
    await pass(1_000);
    expect(screen.getByRole("alert")).toHaveTextContent("not enough sats");
    expect(again()).toBeEnabled();
    expect(zapButton()).toBeNull();
  });

  it("is not free to be changed because the wallet never got the second try", async () => {
    await openAndZap();
    wallet.refusal = "rate-limited";
    fireEvent.click(again()!);
    await pass(1_000);
    expect(screen.getByRole("alert")).toHaveTextContent("Your wallet's relay refused the request: rate-limited");
    wallet.refusal = null;
    click("Reconnect");
    await pass(1_000);
    expect(again()).toBeEnabled();
    expect(zapButton()).toBeNull();
  });

  it("can be changed when the invoice has run out", async () => {
    await openAndZap();
    await pass(590_000);
    expect(again()).toBeEnabled();
    await pass(10_000);
    expect(again()).toBeNull();
    expect(screen.getByLabelText("Comment")).toHaveValue("gm");
    onPay = PAID;
    onLookup = NO_RECORD;
    click("500");
    click("Zap 500 sats");
    await pass(1_000);
    expect(told()).toEqual([0, 1]);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
  });

  it("is not followed by another one when the wallet by then knows that it was paid", async () => {
    await openAndZap();
    await pass(600_000);
    onLookup = record("settled");
    click("500");
    click("Zap 500 sats");
    await pass(1_000);
    expect(invoices).toHaveLength(1);
    expect(told()).toEqual([0]);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
    expect(toasts()).toEqual(["⚡ Zap sent: 1,000 sats to Bo"]);
  });

  it("is not followed by another one when the wallet by then is sending it after all", async () => {
    await openAndZap();
    await pass(600_000);
    onLookup = record("pending");
    click("Zap 1,000 sats");
    await pass(1_000);
    expect(invoices).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent("Your wallet is still sending this payment.");
  });

  it("was paid after all when the wallet says so to the second try and has no record", async () => {
    onLookup = NO_RECORD;
    await openAndZap();
    onPay = says("INTERNAL", "this invoice has already been paid");
    fireEvent.click(again()!);
    await pass(1_000);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
    expect(told()).toEqual([0, 0]);
  });

  // Electrum says the same words of an invoice that it paid and of one that it is paying.
  it.each([
    ["is still at it", record("pending"), "has not confirmed"],
    ["does not say", () => ({ result: { type: "outgoing" } }), "Invoice already paid or payment in progress"],
    ["has no record", NO_RECORD, "Invoice already paid or payment in progress"],
    ["made the payment", record("settled"), "Sent!"],
  ])("goes by the records when the words can mean both: the wallet %s", async (_name, records, shown) => {
    await openAndZap();
    onPay = says("PAYMENT_FAILED", "Invoice already paid or payment in progress");
    onLookup = records;
    fireEvent.click(again()!);
    await pass(1_000);
    expect(screen.getByRole("status")).toHaveTextContent(shown);
    expect(zapButton()).toBeNull();
  });

  it("is not taken for paid by words that the wallet's records contradict", async () => {
    await openAndZap();
    onPay = says("OTHER", "invoice already paid");
    onLookup = record("pending");
    fireEvent.click(again()!);
    await pass(1_000);
    expect(screen.getByRole("status")).toHaveTextContent("Your wallet is still sending this payment.");
  });

  // The wallet has the second request and may take it up yet. What its records say
  // meanwhile is about the first one.
  it("is open again when the second try gets no answer, whatever the records say", async () => {
    await openAndZap();
    onPay = () => void wallet.drop();
    fireEvent.click(again()!);
    await pass(5_000);
    expect(told()).toEqual([0, 0]);
    for (const wait of [0, 60_000]) {
      await pass(wait);
      expect(screen.getByRole("status")).toHaveTextContent("has not confirmed");
      expect(again()).toBeNull();
      expect(button("It was not paid")).toBeNull();
      click("Check again");
      await pass(1_000);
    }
    expect(screen.getByRole("status")).toHaveTextContent("has not confirmed");
    await pass(60_000);
    click("Check again");
    await pass(1_000);
    expect(screen.getByRole("alert")).toHaveTextContent("Your wallet says that this payment failed.");
    expect(again()).toBeEnabled();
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
    expect(button("Reconnect")).toBeEnabled();
    expect(wallet.paid()).toHaveLength(0);
  });

  it.each([
    ["more", 10],
    ["less", 0.1],
  ])("never reaches the wallet with an invoice for %s than was asked", async (_name, factor) => {
    const { bolt11 } = makeInvoice({ amount: `${1_000_000 * factor * 10}p` });
    const honest = fetch;
    vi.stubGlobal("fetch", async (url: string) =>
      url.includes(".well-known") ? honest(url) : Response.json({ pr: bolt11 }),
    );
    await openAndZap();
    expect(screen.getByRole("alert")).toHaveTextContent("Invoice amount mismatch");
    expect(wallet.paid()).toHaveLength(0);
    // No wallet has seen it, so it binds nobody.
    expect(zapButton()).toBeEnabled();
  });
});

describe("a zap that more than one wallet was told to pay", () => {
  let second: ReturnType<typeof another>;
  const paySecond = async () => {
    fireEvent.change(screen.getByLabelText("Pay from"), { target: { value: "Second" } });
    fireEvent.click(again()!);
    await pass(1_000);
  };
  const newZap = async () => {
    click("Zap 1,000 sats");
    await pass(60_000);
  };

  beforeEach(async () => {
    second = another();
    await connect(ALICE, ["Hub", wallet], ["Second", second.wallet]);
    onPay = FAILED;
    onLookup = record("failed");
    second.onPay = TOO_POOR;
  });

  it("is paid from the second one with the same invoice", async () => {
    second.onPay = PAID;
    await openAndZap();
    await paySecond();
    expect(told()).toEqual([0]);
    expect(told(second.wallet)).toEqual([0]);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
  });

  describe("the first of which was cut off after it paid", () => {
    beforeEach(async () => {
      onPay = CUT_OFF();
      await openAndZap();
      await pass(2 * 60_000);
      click("It was not paid");
      await paySecond();
      expect(screen.getByRole("alert")).toHaveTextContent("not enough sats");
      // Second did nothing, but Hub may still have the invoice.
      expect(again()).toBeEnabled();
      await pass(600_000);
    });

    it("is not paid once more when that one is back", async () => {
      onLookup = record("settled");
      await back();
      await newZap();
      expect(invoices).toHaveLength(1);
      expect(told(second.wallet)).toEqual([0]);
      expect(toasts()).toEqual(["⚡ Zap sent: 1,000 sats to Bo"]);
    });

    it("is followed by a new one while it is away: the person has looked there", async () => {
      second.onPay = PAID;
      await newZap();
      expect(told(second.wallet)).toEqual([0, 1]);
      expect(told()).toEqual([0]);
    });
  });

  it("is still being sent when one of them says so, whatever became of the other", async () => {
    second.onPay = FAILED;
    await openAndZap();
    await paySecond();
    await pass(600_000);
    act(() => void CUT_OFF(second.wallet)());
    onLookup = record("pending");
    await newZap();
    expect(screen.getByRole("status")).toHaveTextContent("Hub has not confirmed this zap of 1,000 sats");
    expect(screen.getByRole("status")).toHaveTextContent("Your wallet is still sending this payment.");
    expect(button("It was not paid")).toBeNull();
    expect(invoices).toHaveLength(1);
  });

  // "Failed" was the wallet's word, and some say it too early. Nobody has looked there.
  it("needs the person's word on each one that can't be asked any more", async () => {
    const third = another("third.test");
    await connect(ALICE, ["Hub", wallet], ["Second", second.wallet], ["Third", third.wallet]);
    second.onPay = FAILED;
    await openAndZap();
    await paySecond();
    await pass(600_000);
    act(() => {
      CUT_OFF()();
      CUT_OFF(second.wallet)();
    });
    await newZap();
    for (const name of ["Second", "Hub"]) {
      expect(screen.getByRole("status")).toHaveTextContent(`${name} has not confirmed this zap`);
      click("It was not paid");
    }
    expect(invoices).toHaveLength(1);
    await newZap();
    expect(told(third.wallet)).toEqual([1]);
  });

  it("does not forget the invoice when there is no new one to be had", async () => {
    await openAndZap();
    await pass(600_000);
    const provider = fetch;
    vi.stubGlobal("fetch", async () => new Response("", { status: 500 }));
    click("500");
    click("Zap 500 sats");
    await pass(1_000);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    vi.stubGlobal("fetch", provider);
    onLookup = record("settled");
    click("Zap 500 sats");
    await pass(1_000);
    expect(told()).toEqual([0]);
    expect(invoices).toHaveLength(1);
    expect(toasts()).toEqual(["⚡ Zap sent: 1,000 sats to Bo"]);
  });

  it("is not the one that is said to have failed when there is no new invoice", async () => {
    const view = await openAndZap();
    await pass(600_000);
    vi.stubGlobal("fetch", async () => new Response("", { status: 500 }));
    click("500");
    click("Zap 500 sats");
    view.unmount();
    await pass(1_000);
    expect(toasts()).toEqual([expect.stringMatching(/^Zap failed: 500 sats to Bo: /)]);
  });
});

describe("a zap nobody can say was paid", () => {
  beforeEach(() => {
    onPay = SILENCE;
  });

  it("is not offered as a new one", async () => {
    await openAndZap();
    await pass(3 * 60_000);
    expect(screen.getByRole("status")).toHaveTextContent("Hub has not confirmed this zap of 1,000 sats");
    expect(zapButton()).toBeNull();
    expect(wallet.paid()).toHaveLength(1);
    expect(closed).not.toHaveBeenCalled();
  });

  it("is not paid with a new invoice, whoever asks for it", async () => {
    await openAndZap();
    await pass(3 * 60_000);
    onPay = PAID;
    await start();
    expect(invoices).toHaveLength(1);
    await pass(600_000); // the invoice has run out, and nobody said that it was not paid
    await start();
    expect(invoices).toHaveLength(1);
    expect(told()).toEqual([0]);
  });

  it("turns into a sent one when the wallet can say so", async () => {
    await openAndZap();
    await pass(3 * 60_000);
    onLookup = record("settled");
    click("Check again");
    await pass(1_000);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
    expect(wallet.paid()).toHaveLength(1);
  });

  it("stays open when a check says nothing new", async () => {
    await openAndZap();
    await pass(3 * 60_000);
    onLookup = NO_RECORD;
    click("Check again");
    expect(button("Try again")).toBeDisabled();
    expect(button("It was not paid")).toBeDisabled();
    await pass(1_000);
    expect(screen.getByRole("status")).toHaveTextContent("Your wallet has no record of this payment.");
    expect(zapButton()).toBeNull();
  });

  it("can be tried again: that pays the same invoice", async () => {
    await openAndZap();
    await pass(3 * 60_000);
    onPay = says("OTHER", "this invoice has already been paid");
    onLookup = NO_RECORD;
    click("Try again");
    await pass(1_000);
    expect(told()).toEqual([0, 0]);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
  });

  it("is tried again from the wallet that was told to pay it, and from no other", async () => {
    const second = new FakeWallet("second.test");
    second.answer = answers;
    await connect(ALICE, ["Hub", wallet], ["Second", second]);
    await openAndZap();
    await pass(3 * 60_000);
    onPay = PAID;
    void retryZap(zapKey(ALICE, target), "Second");
    await pass(1_000);
    expect(told()).toEqual([0, 0]);
    expect(told(second)).toEqual([]);
  });

  it("stays open when the wallet refuses the second try", async () => {
    await openAndZap();
    await pass(3 * 60_000);
    onPay = says("INSUFFICIENT_BALANCE", "not enough sats");
    onLookup = NO_RECORD;
    click("Try again");
    await pass(1_000);
    expect(screen.getByRole("status")).toHaveTextContent("has not confirmed");
    expect(screen.getByRole("status")).toHaveTextContent("not enough sats");
    expect(zapButton()).toBeNull();
  });

  it("stays open when the wallet has the second try fail: nobody has answered for the first", async () => {
    onLookup = NO_RECORD;
    await openAndZap();
    await pass(3 * 60_000);
    onPay = FAILED;
    click("Try again");
    await pass(1_000);
    expect(told()).toEqual([0, 0]);
    expect(screen.getByRole("status")).toHaveTextContent("has not confirmed");
    expect(screen.getByRole("status")).toHaveTextContent("timeout");
    expect(again()).toBeNull();
    await pass(600_000);
    expect(zapButton()).toBeNull();
    expect(button("It was not paid")).toBeEnabled();
  });

  it("is not paid by the person's word: the same invoice first", async () => {
    onLookup = NO_RECORD;
    await openAndZap();
    await pass(3 * 60_000);
    click("It was not paid");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(zapButton()).toBeNull();
    onPay = PAID;
    click("Try again: 1,000 sats");
    await pass(1_000);
    expect(told()).toEqual([0, 0]);
    expect(invoices).toHaveLength(1);
  });

  it("is followed by a new one when the invoice has run out and the person says it was not paid", async () => {
    onLookup = NO_RECORD;
    await openAndZap();
    await pass(600_000);
    expect(button("Try again")).toBeNull();
    expect(screen.getByText(/Look in your wallet before you say so/)).toBeInTheDocument();
    click("It was not paid");
    expect(screen.getByLabelText("Comment")).toHaveValue("gm");
    onPay = PAID;
    click("Zap 1,000 sats");
    await pass(1_000);
    expect(told()).toEqual([0, 1]);
  });

  // The connection broke right after the request went out. The wallet has it and may pay
  // for as long as the request is good: "not in my wallet" would come too early.
  it("does not take that word while the wallet may still take it up", async () => {
    await openAndZap();
    wallet.reachable = false;
    wallet.drop();
    await pass(30_000);
    expect(screen.getByRole("status")).toHaveTextContent("has not confirmed");
    expect(button("It was not paid")).toBeNull();
    expect(button("Try again")).toBeNull();
    expect(screen.getByText(/Don't send it again yet/)).toBeInTheDocument();
    act(() => zapWasNotPaid(zapKey(ALICE, target)));
    expect(screen.getByRole("status")).toHaveTextContent("has not confirmed");
    // A check that settles nothing does not change that.
    wallet.reachable = true;
    onLookup = NO_RECORD;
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

  it("takes it in the end when the clock was set back meanwhile", async () => {
    await openAndZap();
    wallet.reachable = false;
    wallet.drop();
    await pass(30_000);
    vi.setSystemTime(Date.now() - 2_000);
    await pass(3 * 60_000);
    expect(button("It was not paid")).toBeEnabled();
  });
});

describe("a result without proof", () => {
  it("means paid when the wallet gives no preimage at all and has no record", async () => {
    onPay = () => ({ result: {} });
    onLookup = NO_RECORD;
    await openAndZap();
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
  });

  // Zeus answers like this while it is still sending.
  it.each([
    ["an empty preimage", ""],
    ["zeros", "0".repeat(64)],
    ["none that is one", null],
  ])("means nothing with %s", async (_name, preimage) => {
    onPay = () => ({ result: { preimage } });
    onLookup = NO_RECORD;
    await openAndZap();
    expect(screen.getByRole("status")).toHaveTextContent("Your wallet has no record of this payment.");
    expect(toasts()).toEqual([]);
  });
});

// Electrum says so of an invoice that it never saw.
describe("a wallet that says of the invoice only that it is not paid yet", () => {
  beforeEach(async () => {
    onPay = SILENCE;
    onLookup = () => ({ result: { state: "pending" } });
    await openAndZap();
    await pass(2 * 60_000);
  });

  it("can be told again: that pays the same invoice", async () => {
    expect(screen.getByRole("status")).toHaveTextContent("Your wallet says that this invoice is not paid yet.");
    onPay = PAID;
    click("Try again");
    await pass(1_000);
    expect(told()).toEqual([0, 0]);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
  });

  it("may be paying it, so the person's word does not count", async () => {
    expect(button("It was not paid")).toBeNull();
    act(() => zapWasNotPaid(zapKey(ALICE, target)));
    expect(screen.getByRole("status")).toHaveTextContent("has not confirmed");
  });

  it("leaves it to the person once it calls the invoice expired", async () => {
    await pass(600_000);
    expect(button("Try again")).toBeNull();
    expect(button("It was not paid")).toBeNull();
    expect(screen.getByText(/Don't send it again yet/)).toBeInTheDocument();
    onLookup = () => ({ result: { state: "expired" } });
    click("Check again");
    await pass(1_000);
    expect(button("It was not paid")).toBeEnabled();
  });
});

describe("a wallet that says it is still sending", () => {
  const word = () => zapWasNotPaid(zapKey(ALICE, target));

  it.each([
    ["no answer", SILENCE],
    ["an error", says("INTERNAL", "hm")],
    ["PAYMENT_FAILED", says("PAYMENT_FAILED", "timeout")],
    ["an empty result", () => ({ result: { preimage: "" } })],
  ])("after %s: there is nothing to do but ask again, even when the invoice has run out", async (_name, answer) => {
    onPay = answer;
    onLookup = record("pending");
    await openAndZap();
    await pass(2 * 60_000);
    for (const wait of [0, 600_000]) {
      await pass(wait);
      expect(screen.getByRole("status")).toHaveTextContent("Your wallet is still sending this payment.");
      expect(button("Check again")).toBeEnabled();
      expect(button("Try again")).toBeNull();
      expect(button("It was not paid")).toBeNull();
      expect(zapButton()).toBeNull();
      act(word);
      expect(screen.getByRole("status")).toHaveTextContent("has not confirmed");
    }
    expect(told()).toEqual([0]);
  });

  it("is still taken at its word when it cannot be reached any more", async () => {
    onPay = SILENCE;
    onLookup = record("pending");
    await openAndZap();
    await pass(2 * 60_000);
    wallet.reachable = false;
    wallet.drop();
    click("Check again");
    await pass(30_000);
    expect(screen.getByRole("status")).toHaveTextContent("Couldn't reach your wallet's relay.");
    expect(button("It was not paid")).toBeNull();
    act(word);
    expect(screen.getByRole("status")).toHaveTextContent("has not confirmed");
  });

  it("has said something new when it calls the payment failed later", async () => {
    onPay = SILENCE;
    onLookup = record("pending");
    await openAndZap();
    await pass(2 * 60_000);
    onLookup = record("failed");
    click("Check again");
    await pass(1_000);
    expect(screen.getByRole("alert")).toHaveTextContent("Your wallet says that this payment failed.");
    expect(button("Try again: 1,000 sats")).toBeEnabled();
  });
});

describe("a dialog that is closed on the way", () => {
  it("shows the payment when it is opened again, not a form", async () => {
    onPay = SILENCE;
    (await openAndZap()).unmount();
    await open();
    expect(screen.getByRole("status")).toHaveTextContent("Zapping 1,000 sats…");
    expect(zapButton()).toBeNull();
    onLookup = record("settled");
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
    onLookup = record("settled");
    await open();
    await pass(1_000);
    expect(lookups()).toHaveLength(before + 1);
    expect(screen.getByRole("status")).toHaveTextContent("Sent!");
  });

  it("is told of a failure by a toast, and goes on with it when it is opened again", async () => {
    onPay = SILENCE;
    (await openAndZap()).unmount();
    onLookup = record("failed");
    await pass(3 * 60_000);
    expect(toasts()).toEqual(["Zap failed: 1,000 sats to Bo: Your wallet says that this payment failed."]);
    await open();
    expect(screen.getByRole("alert")).toHaveTextContent("Your wallet says that this payment failed.");
    onPay = PAID;
    click("Try again: 1,000 sats");
    await pass(1_000);
    expect(told()).toEqual([0, 0]);
  });

  it("starts afresh after a failure that came before any wallet had an invoice", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 500 }));
    const { unmount } = await openAndZap();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    unmount();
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

  it("is told of the end when the account is back, if another one was there by then", async () => {
    onPay = SILENCE;
    (await openAndZap()).unmount();
    const other = new FakeWallet("carol.test");
    other.answer = answers;
    act(() => void store.dispatch(resetAll()));
    await connect(CAROL, ["Carols", other]);
    await pass(3 * 60_000);
    expect(toasts()).toEqual([]);

    // The way back, as the account switch goes it: the saved list comes at the end.
    act(() => void store.dispatch(setSwitchingAccount(true)));
    act(() => void store.dispatch(resetAll()));
    await connect(ALICE, ["Hub", wallet]);
    const saved = { id: "old", type: "dm" as const, title: "Dan", body: "hi", timestamp: 1 };
    act(() => void store.dispatch(restoreNotificationState({ notifications: [saved] })));
    act(() => void store.dispatch(setSwitchingAccount(false)));
    const said = "Zap not confirmed: 1,000 sats to Bo. Check your wallet before you send it again.";
    expect(toasts()).toEqual(["Dan: hi", said]);
    await pass(60_000);
    expect(toasts()).toHaveLength(2);
  });

  describe("while Do Not Disturb keeps toasts away", () => {
    const Path = () => <p data-testid="path">{useLocation().pathname}</p>;
    /** Zap, close the dialog, and have the payment end with this answer. */
    const endWith = async (lookup: () => Answer, dnd = true) => {
      act(() => void store.dispatch(setPreferences({ dnd })));
      const shell = <><NotificationToastStack /><NotificationPanel onClose={() => {}} /><Path /></>;
      renderWithProviders(shell, { store });
      onPay = SILENCE;
      (await openAndZap()).unmount();
      onLookup = lookup;
      await pass(3 * 60_000);
    };

    it.each([
      ["Zap not confirmed", SILENCE, "1,000 sats to Bo. Check your wallet before you send it again."],
      ["Zap failed", record("failed"), "1,000 sats to Bo: Your wallet says that this payment failed."],
    ])("%s waits in the bell, and leads to the note", async (title, lookup, body) => {
      await endWith(lookup);
      expect(screen.getByText(body)).toBeInTheDocument();
      fireEvent.click(screen.getByText(title));
      expect(screen.getByTestId("path")).toHaveTextContent(`/note/${target.event.id}`);
    });

    it("a zap that was sent leaves nothing there", async () => {
      await endWith(record("settled"));
      expect(screen.getByText("All clear")).toBeInTheDocument();
    });

    it("nor does one that failed when nothing keeps its toast away", async () => {
      await endWith(record("failed"), false);
      expect(screen.getByText("All clear")).toBeInTheDocument();
    });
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
    click("Reconnect");
    await pass(1_000);
    expect(zapButton()).toBeEnabled();
  });

  it("can drop out for a moment without what was filled in getting lost", async () => {
    const second = new FakeWallet("second.test");
    second.answer = answers;
    await connect(ALICE, ["Hub", wallet], ["Second", second]);
    await open();
    click("5,000");
    fireEvent.change(screen.getByLabelText("Comment"), { target: { value: "for the song" } });
    fireEvent.change(screen.getByLabelText("Pay from"), { target: { value: "Second" } });
    act(() => {
      wallet.drop();
      second.drop();
    });
    expect(zapButton()).toBeNull();
    await pass(5_000);
    expect(zapButton()).toHaveTextContent("Zap 5,000 sats");
    expect(screen.getByLabelText("Comment")).toHaveValue("for the song");
    expect(screen.getByLabelText("Pay from")).toHaveValue("Second");
  });

  it("is something to be connected first when there is none", async () => {
    resetWalletManager();
    await open();
    expect(screen.getByText("Connect a Lightning wallet to send zaps.")).toBeInTheDocument();
    expect(button("Reconnect")).toBeNull();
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
