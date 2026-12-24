import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeWallet } from "@/__tests__/helpers/fakeWalletRelay";
import { NwcClient, NwcError, type NwcClientOptions } from "../nwcClient";

/** The rejection of a request, for a look at what it says is known. */
async function failure(call: Promise<unknown>): Promise<NwcError> {
  const error = await call.then(
    () => {
      throw new Error("expected the request to fail");
    },
    (e) => e,
  );
  expect(error).toBeInstanceOf(NwcError);
  return error as NwcError;
}

let wallet: FakeWallet;
let clients: NwcClient[];

function connect(opts?: NwcClientOptions): NwcClient {
  const client = new NwcClient(wallet.parsed, opts);
  clients.push(client);
  return client;
}

/** Let microtasks run, and `ms` of timers. */
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  wallet = new FakeWallet("wallet.test");
  clients = [];
});

afterEach(() => {
  for (const client of clients) client.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("one connection per wallet", () => {
  it("opens a single socket for requests made at the same time", async () => {
    const client = connect();
    await Promise.all([client.getBalance(), client.getBalance(), client.getBalance()]);
    expect(wallet.sockets).toHaveLength(1);
    expect(wallet.requests).toHaveLength(3);
  });

  it("opens a single socket when requests meet a connection that dropped", async () => {
    const client = connect();
    await client.getBalance();
    wallet.drop();
    await Promise.all([client.getBalance(), client.getBalance()]);
    expect(wallet.sockets).toHaveLength(2);
    expect(wallet.openSockets).toHaveLength(1);
  });

  it("tries again after a failed connect instead of keeping the failure", async () => {
    const client = connect();
    wallet.reachable = false;
    expect(await failure(client.getBalance())).toMatchObject({ outcome: "not-sent" });
    wallet.reachable = true;
    await expect(client.getBalance()).resolves.toEqual({ balance: 1_000_000 });
  });

  it("closes a socket that opens after the client was closed", async () => {
    const client = connect();
    const pending = failure(client.getBalance());
    client.close();
    expect(await pending).toMatchObject({ outcome: "not-sent" });
    expect(wallet.sockets).toHaveLength(1);
    expect(wallet.openSockets).toHaveLength(0);
    expect(wallet.requests).toHaveLength(0);
  });

  it("does not connect again once it is closed", async () => {
    const client = connect();
    await client.startNotifications(() => {});
    client.close();
    expect(await failure(client.getBalance())).toMatchObject({ outcome: "not-sent" });
    await pass(10 * 60_000);
    expect(wallet.sockets).toHaveLength(1);
    expect(wallet.openSockets).toHaveLength(0);
  });
});

describe("notifications", () => {
  it("come back after the relay dropped the connection", async () => {
    const onClose = vi.fn();
    const onRestored = vi.fn();
    const onNotification = vi.fn();
    const client = connect({ onClose, onRestored });
    await client.startNotifications(onNotification);
    wallet.notify();
    await pass();
    expect(onNotification).toHaveBeenCalledTimes(1);

    wallet.drop();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(wallet.listeners).toBe(0);
    await pass(2_000);
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(wallet.listeners).toBe(1);

    wallet.notify();
    await pass();
    expect(onNotification).toHaveBeenCalledTimes(2);
  });

  it("are subscribed to once per connection, however it was opened", async () => {
    const client = connect();
    await client.startNotifications(() => {});
    await client.startNotifications(() => {});
    expect(wallet.listeners).toBe(1);
    wallet.drop();
    await client.getBalance(); // this request opens the next connection
    await pass(60_000);
    expect(wallet.sockets).toHaveLength(2);
    expect(wallet.listeners).toBe(1);
  });

  it("keep dialing a relay that stays away, ever more slowly, and tell the owner once", async () => {
    const onClose = vi.fn();
    const client = connect({ onClose });
    await client.startNotifications(() => {});
    wallet.reachable = false;
    wallet.drop();
    await pass(10 * 60_000);
    const dials = wallet.sockets.length - 1;
    // 1 s doubling to a minute: about six quick ones, then one a minute.
    expect(dials).toBeGreaterThan(10);
    expect(dials).toBeLessThan(25);
    expect(onClose).toHaveBeenCalledTimes(1);

    wallet.reachable = true;
    await pass(2 * 60_000);
    expect(wallet.listeners).toBe(1);
  });

  it("do not bring back a connection nobody asked to keep", async () => {
    const client = connect();
    await client.getBalance();
    wallet.drop();
    await pass(10 * 60_000);
    expect(wallet.sockets).toHaveLength(1);
  });

  it("are not asked for when the wallet sends none, and the connection is kept all the same", async () => {
    wallet.info = [["encryption", "nip44_v2"]];
    const client = connect();
    await client.startNotifications(() => {});
    expect(wallet.listeners).toBe(0);
    wallet.drop();
    await pass(2_000);
    expect(wallet.openSockets).toHaveLength(1);
  });
});

describe("a connection that went quiet", () => {
  it("is replaced before a payment is sent into it", async () => {
    const client = connect();
    await client.getBalance();
    // The computer slept: the socket still says it is open.
    wallet.dead = true;
    await pass(60_000);
    wallet.answer = () => ({ result: { preimage: "aa" } });
    const paying = client.payInvoice("lnbc1");
    await pass(4_000);
    wallet.dead = false; // a new connection gets through
    await pass(2_000);
    await expect(paying).resolves.toEqual({ preimage: "aa" });
    expect(wallet.sockets).toHaveLength(2);
    expect(wallet.openSockets).toHaveLength(1);
    expect(wallet.paid()).toHaveLength(1);
  });

  it("is kept when it answers", async () => {
    const client = connect();
    await client.getBalance();
    await pass(60_000);
    await client.getBalance();
    expect(wallet.sockets).toHaveLength(1);
  });

  it("says that nothing was sent when no new one can be had", async () => {
    const client = connect();
    await client.getBalance();
    wallet.dead = true;
    wallet.reachable = false;
    await pass(60_000);
    const paying = failure(client.payInvoice("lnbc1"));
    await pass(6_000);
    expect(await paying).toMatchObject({ outcome: "not-sent" });
    expect(wallet.paid()).toHaveLength(0);
  });
});

describe("what is known about a payment that brought no result", () => {
  it("the wallet never answers: unknown", async () => {
    const client = connect();
    wallet.answer = () => undefined;
    const paying = failure(client.payInvoice("lnbc1"));
    await pass(60_000);
    expect(wallet.paid()).toHaveLength(1);
    await pass(60_000);
    expect(await paying).toMatchObject({ outcome: "unknown", code: undefined });
  });

  it("the connection is lost while it is on its way: unknown, at once", async () => {
    const client = connect();
    wallet.answer = () => undefined;
    const paying = failure(client.payInvoice("lnbc1"));
    await pass(1_000);
    wallet.drop();
    expect(await paying).toMatchObject({ outcome: "unknown" });
  });

  it("the client is closed while it is on its way: unknown, at once", async () => {
    const client = connect();
    wallet.answer = () => undefined;
    const paying = failure(client.payInvoice("lnbc1"));
    await pass(1_000);
    client.close();
    expect(await paying).toMatchObject({ outcome: "unknown" });
  });

  it("the answer cannot be read, or says nothing: unknown", async () => {
    const client = connect();
    wallet.answer = () => ({ result: null });
    expect(await failure(client.payInvoice("lnbc1"))).toMatchObject({ outcome: "unknown" });
  });

  it("the relay does not confirm the request: still waiting for the wallet", async () => {
    const client = connect();
    await client.getBalance();
    // No OK comes back. The library alone would call the publish failed after 4.4 s.
    wallet.dead = true;
    let settled = false;
    const paying = failure(client.payInvoice("lnbc1")).finally(() => {
      settled = true;
    });
    await pass(20_000);
    expect(settled).toBe(false);
    await pass(80_000);
    expect(await paying).toMatchObject({ outcome: "unknown" });
  });

  it("the relay turns the request down: not sent", async () => {
    const client = connect();
    await client.getBalance();
    wallet.refusal = "rate-limited: slow down";
    const error = await failure(client.payInvoice("lnbc1"));
    expect(error).toMatchObject({ outcome: "not-sent" });
    expect(error.message).toContain("slow down");
  });

  it("the relay cannot be reached: not sent", async () => {
    wallet.reachable = false;
    expect(await failure(connect().payInvoice("lnbc1"))).toMatchObject({ outcome: "not-sent" });
  });

  it.each([
    "RATE_LIMITED",
    "NOT_IMPLEMENTED",
    "INSUFFICIENT_BALANCE",
    "QUOTA_EXCEEDED",
    "RESTRICTED",
    "UNAUTHORIZED",
    "UNSUPPORTED_ENCRYPTION",
    "PAYMENT_FAILED",
  ])("the wallet answers %s: refused", async (code) => {
    const client = connect();
    wallet.answer = () => ({ error: { code, message: "no" } });
    expect(await failure(client.payInvoice("lnbc1"))).toMatchObject({ outcome: "refused", code, message: "no" });
  });

  it.each(["INTERNAL", "OTHER", "SOMETHING_NEW", undefined])(
    "the wallet answers %s: unknown, because the payment can still be under way",
    async (code) => {
      const client = connect();
      wallet.answer = () => ({ error: { code, message: "hm" } });
      expect(await failure(client.payInvoice("lnbc1"))).toMatchObject({
        outcome: "unknown",
        code: code ?? "OTHER",
      });
    },
  );

  it("counts a result as paid even when the preimage is missing", async () => {
    const client = connect();
    wallet.answer = () => ({ result: {} });
    await expect(client.payInvoice("lnbc1")).resolves.toEqual({});
  });
});

describe("a payment request does not outlive the wait for its answer", () => {
  const expiration = () => Number(wallet.paid()[0].tags.find((t) => t[0] === "expiration")?.[1]);

  it("carries an expiration that is over by the time we stop waiting", async () => {
    const client = connect();
    wallet.answer = () => undefined;
    const sentAt = Date.now() / 1000;
    let gaveUpAt = 0;
    const paying = failure(client.payInvoice("lnbc1")).then(() => {
      gaveUpAt = Date.now() / 1000;
    });
    await pass(5 * 60_000);
    await paying;
    expect(expiration()).toBeGreaterThan(sentAt + 30);
    expect(gaveUpAt).toBeGreaterThanOrEqual(expiration());
  });

  it("goes by the wallet's clock when this computer's is behind", async () => {
    const client = connect();
    wallet.clockAhead = 600;
    await client.getBalance();
    wallet.answer = () => ({ result: { preimage: "aa" } });
    await client.payInvoice("lnbc1");
    expect(expiration() - (Date.now() / 1000 + 600)).toBeGreaterThan(30);
  });

  it("knows that a wallet with a slow clock takes it for longer", async () => {
    const client = connect();
    wallet.clockAhead = -120;
    await client.getBalance();
    wallet.answer = () => undefined;
    const paying = failure(client.payInvoice("lnbc1"));
    await pass(1_000);
    wallet.drop();
    const lost = await paying;
    expect(lost.outcome).toBe("unknown");
    // On the wallet's clock the request is over this much later.
    expect(lost.openUntil).toBeGreaterThan((expiration() + 120) * 1000);
  });

  it("puts none on requests that move no money", async () => {
    await connect().getBalance();
    expect(wallet.requests[0].tags.some((t) => t[0] === "expiration")).toBe(false);
  });
});

describe("lookupInvoice", () => {
  const lookup = async (result: unknown) => {
    wallet.answer = () => ({ result });
    return connect().lookupInvoice("lnbc1");
  };

  it.each([
    [{ type: "outgoing", state: "settled" }, "paid"],
    [{ type: "outgoing", settled_at: 1_700_000_000 }, "paid"],
    [{ type: "outgoing", preimage: "aa" }, "paid"],
    [{ type: "outgoing", state: "failed" }, "failed"],
    [{ type: "incoming", state: "expired" }, "failed"],
    [{ type: "outgoing", state: "pending" }, "pending"],
    [{ type: "outgoing", state: "accepted", preimage: "" }, "pending"],
    // Its own invoice, not paid yet: the wallet has known this preimage all along.
    [{ type: "incoming", preimage: "aa" }, "pending"],
    [{}, "pending"],
  ])("%j is %s", async (result, state) => {
    expect(await lookup(result)).toBe(state);
  });

  it("tells a wallet without a record of it from one that could not say", async () => {
    wallet.answer = () => ({ error: { code: "NOT_FOUND" } });
    await expect(connect().lookupInvoice("lnbc1")).resolves.toBe("not-found");
    wallet.answer = () => ({ error: { code: "INTERNAL" } });
    await expect(connect().lookupInvoice("lnbc1")).rejects.toBeInstanceOf(NwcError);
  });

  it("does not ask a wallet that says it cannot look invoices up", async () => {
    wallet.methods = "pay_invoice get_balance";
    await expect(connect().lookupInvoice("lnbc1")).rejects.toBeInstanceOf(NwcError);
    expect(wallet.requests).toHaveLength(0);
  });
});

it("logs nothing about the payment or the connection secret", async () => {
  const lines: unknown[] = [];
  for (const level of ["debug", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args));
  }
  const invoice = "lnbc21n1secretinvoice";
  const client = connect();
  await client.startNotifications(() => {});
  wallet.answer = () => ({ result: { preimage: "secretpreimage" } });
  await client.payInvoice(invoice);
  wallet.answer = () => ({ error: { code: "INTERNAL", message: `could not pay ${invoice}` } });
  await failure(client.payInvoice(invoice));
  wallet.answer = () => undefined;
  const lost = failure(client.payInvoice(invoice));
  await pass(1_000);
  wallet.drop();
  await lost;

  const logged = JSON.stringify(lines);
  expect(logged).not.toContain(invoice);
  expect(logged).not.toContain("secretpreimage");
  expect(logged).not.toContain(wallet.parsed.secretHex);
});
