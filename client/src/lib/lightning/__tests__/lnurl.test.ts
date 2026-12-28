import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  commentLimit,
  encodeLnurl,
  decodeLnurl,
  lud16ToUrl,
  resolveZapEndpoint,
  requestZapInvoice,
  requestPlainInvoice,
} from "../lnurl";
import type { NostrEvent } from "../../../types/nostr";

describe("lnurl bech32 encoding", () => {
  it("round-trips a URL through the lnurl bech32 codec", () => {
    const url = "https://walletofsatoshi.com/.well-known/lnurlp/alice";
    const encoded = encodeLnurl(url);
    expect(encoded.toLowerCase().startsWith("lnurl1")).toBe(true);
    // uppercase per LNURL convention
    expect(encoded).toBe(encoded.toUpperCase());
    expect(decodeLnurl(encoded)).toBe(url);
  });

  it("decodes the NIP-57 example lnurl to an https URL", () => {
    const lnurl =
      "lnurl1dp68gurn8ghj7um5v93kketj9ehx2amn9uh8wetvdskkkmn0wahz7mrww4excup0dajx2mrv92x9xp";
    expect(decodeLnurl(lnurl).startsWith("https://")).toBe(true);
  });

  it("reads and writes the example of the LNURL specification", () => {
    const url = "https://service.com/api?q=3fc3645b439ce8e7f2553a69e5267081d96dcd340693afabe04be7b0ccd178df";
    const code =
      "LNURL1DP68GURN8GHJ7UM9WFMXJCM99E3K7MF0V9CXJ0M385EKVCENXC6R2C35XVUKXEFCV5MKVV34X5EKZD3EV56NYD3HXQURZEPEXEJXXEPNXSCRVWFNV9NXZCN9XQ6XYEFHVGCXXCMYXYMNSERXFQ5FNS";
    expect(decodeLnurl(code)).toBe(url);
    expect(encodeLnurl(url)).toBe(code);
  });

  it.each([
    ["one character changed", (c: string) => c.replace("dp68", "dp69")],
    ["two characters swapped", (c: string) => c.replace("dp68", "d6p8")],
    ["a character that bech32 has not", (c: string) => c.replace("dp68", "dpb8")],
    ["the end cut off", (c: string) => c.slice(0, -3)],
    ["another prefix", (c: string) => c.replace("lnurl1", "lnurx1")],
    ["nothing in it", () => "lnurl1"],
  ])("refuses a code with %s, in words for the person who zaps", (_name, damage) => {
    const code = encodeLnurl("https://wallet.example/.well-known/lnurlp/alice").toLowerCase();
    expect(damage(code)).not.toBe(code);
    expect(() => decodeLnurl(damage(code))).toThrow("This user's Lightning address can't be read.");
  });
});

describe("lud16ToUrl", () => {
  it.each([
    ["alice@example.com", "https://example.com/.well-known/lnurlp/alice"],
    ["  Alice@Example.COM ", "https://example.com/.well-known/lnurlp/alice"],
    ["a.li-ce_01+music@pay.my-shop.example", "https://pay.my-shop.example/.well-known/lnurlp/a.li-ce_01+music"],
    ["..a@example.com", "https://example.com/.well-known/lnurlp/..a"],
    ["bo@xn--bcher-kva.example", "https://xn--bcher-kva.example/.well-known/lnurlp/bo"],
    // Tor has no TLS.
    ["a@hidden.onion", "http://hidden.onion/.well-known/lnurlp/a"],
  ])("maps %s to its URL", (lud16, url) => {
    expect(lud16ToUrl(lud16)).toBe(url);
    expect(new URL(url).toString()).toBe(url);
  });

  it.each([
    "noatsign",
    "@example.com",
    "alice@",
    "",
    // The domain brings more than a host.
    "alice@example.com/track?reader=",
    "alice@example.com?x=",
    "alice@example.com#",
    "alice@example.com\\@other.example",
    "alice@example.com:8443",
    "alice@example.com:8443/admin#",
    "alice@user:pw@example.com",
    "alice@bob@example.com",
    "alice@[2606:4700::1111]",
    "alice@example..com",
    "alice@.example.com",
    "alice@example.com.",
    "alice@router",
    "alice@exa mple.com",
    "alice@exa\tmple.com",
    "alice@bücher.example",
    // The name does.
    "../../admin@example.com",
    "..@example.com",
    ".@example.com",
    "a/b@example.com",
    "a?b@example.com",
    "a#b@example.com",
    "a%2fb@example.com",
    "al ice@example.com",
    "https://example.com/a@b.com",
  ])("takes no address from %j", (lud16) => {
    expect(lud16ToUrl(lud16)).toBeNull();
  });

  it("is done at once with an address that is made to take long", () => {
    const start = performance.now();
    for (const lud16 of ["a".repeat(100_000), `a@${"a.".repeat(50_000)}`, `${".".repeat(100_000)}@`]) {
      expect(lud16ToUrl(lud16)).toBeNull();
    }
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("resolveZapEndpoint + invoice requests", () => {
  const mockFetch = vi.fn();
  const okJson = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));

  beforeEach(() => {
    mockFetch.mockReset();
    vi.stubGlobal("fetch", mockFetch);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("parses a zap-capable endpoint and computes the lnurl tag", async () => {
    mockFetch.mockReturnValueOnce(
      okJson({
        tag: "payRequest",
        callback: "https://example.com/cb",
        minSendable: 1000,
        maxSendable: 100_000_000,
        allowsNostr: true,
        nostrPubkey: "a".repeat(64),
      }),
    );
    const ep = await resolveZapEndpoint({ lud16: "alice@example.com" });
    expect(ep.callback).toBe("https://example.com/cb");
    expect(ep.allowsNostr).toBe(true);
    expect(ep.nostrPubkey).toBe("a".repeat(64));
    expect(ep.lnurlBech32.toLowerCase().startsWith("lnurl1")).toBe(true);
  });

  it("marks allowsNostr false when nostrPubkey is missing", async () => {
    mockFetch.mockReturnValueOnce(
      okJson({
        tag: "payRequest",
        callback: "https://x.example/cb",
        minSendable: 1,
        maxSendable: 2,
        allowsNostr: true,
      }),
    );
    const ep = await resolveZapEndpoint({ lud16: "a@b.com" });
    expect(ep.allowsNostr).toBe(false);
  });

  it("throws on a non-payRequest response", async () => {
    mockFetch.mockReturnValueOnce(okJson({ tag: "withdrawRequest" }));
    await expect(resolveZapEndpoint({ lud16: "a@b.com" })).rejects.toThrow();
  });

  it("asks nobody for an address that is more than one, and does not say there is none", async () => {
    await expect(resolveZapEndpoint({ lud16: "alice@example.com/track?x=" })).rejects.toThrow("can't be read");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("throws when the recipient has no lightning address", async () => {
    await expect(resolveZapEndpoint({})).rejects.toThrow(/Lightning address/);
  });

  it("requestZapInvoice attaches amount, nostr and lnurl params", async () => {
    mockFetch.mockReturnValueOnce(okJson({ pr: "lnbc10u1xxx" }));
    const zr: NostrEvent = {
      id: "id",
      pubkey: "pk",
      created_at: 1,
      kind: 9734,
      tags: [],
      content: "",
      sig: "s",
    };
    const inv = await requestZapInvoice({
      callback: "https://x.example/cb",
      amountMsat: 1_000_000,
      zapRequest: zr,
      lnurlBech32: "LNURL1ABC",
    });
    expect(inv).toBe("lnbc10u1xxx");
    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain("amount=1000000");
    expect(calledUrl).toContain("nostr=");
    expect(calledUrl).toContain("lnurl=LNURL1ABC");
  });

  it("requestPlainInvoice throws on an LNURL error status", async () => {
    mockFetch.mockReturnValueOnce(okJson({ status: "ERROR", reason: "nope" }));
    await expect(requestPlainInvoice("https://x.example/cb", 1000)).rejects.toThrow("nope");
  });

  it("requestPlainInvoice sends the comment along, encoded", async () => {
    mockFetch.mockReturnValueOnce(okJson({ pr: "lnbc10u1xxx" }));
    await requestPlainInvoice("https://x.example/cb?k=v", 1000, "thanks & see you");
    expect(mockFetch.mock.calls[0][0]).toBe(
      "https://x.example/cb?k=v&amount=1000&comment=thanks%20%26%20see%20you",
    );
  });

  it.each([
    [255, 255],
    [undefined, 0],
    [-5, 0],
    ["many", 0],
  ])("reads commentAllowed %s as %i", async (commentAllowed, expected) => {
    mockFetch.mockReturnValueOnce(
      okJson({ tag: "payRequest", callback: "https://x.example/cb", commentAllowed }),
    );
    await expect(resolveZapEndpoint({ lud16: "a@b.com" })).resolves.toMatchObject({
      commentAllowed: expected,
    });
  });

  it.each(["", "<html>", "null", "42"])("throws on an answer that is no object: %j", async (body) => {
    mockFetch.mockResolvedValueOnce(new Response(body));
    await expect(resolveZapEndpoint({ lud16: "a@b.com" })).rejects.toThrow(/Invalid LNURL/);
  });

  it("stops reading an answer that does not end", async () => {
    const cancelled = vi.fn();
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 64 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024).fill(32));
      },
      cancel: cancelled,
    });
    mockFetch.mockResolvedValueOnce(new Response(endless));
    await expect(resolveZapEndpoint({ lud16: "a@b.com" })).rejects.toThrow(/Invalid LNURL/);
    expect(cancelled).toHaveBeenCalled();
    expect(sent).toBeLessThan(2 * 1024 * 1024);
  });

  it("gives up on a provider that does not answer, and says so", async () => {
    const timeout = new AbortController();
    const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    mockFetch.mockImplementationOnce(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason));
        }),
    );
    const resolving = resolveZapEndpoint({ lud16: "a@b.com" });
    timeout.abort();
    await expect(resolving).rejects.toThrow(/did not answer in time/);
    expect(spy.mock.calls[0][0]).toBeLessThanOrEqual(30_000);
    spy.mockRestore();
  });

  it("logs the provider's host, never the request it was sent", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFetch.mockResolvedValueOnce(new Response("", { status: 500 }));
    await expect(requestPlainInvoice("https://x.example/cb", 1000, "a private word")).rejects.toThrow();
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("x.example");
    expect(logged).not.toContain("private");
    expect(logged).not.toContain("amount=");
    warn.mockRestore();
  });
});

describe("commentLimit", () => {
  it("is what the provider names", () => {
    expect(commentLimit({ allowsNostr: true, commentAllowed: 144 })).toBe(144);
    expect(commentLimit({ allowsNostr: false, commentAllowed: 2000 })).toBe(2000);
  });

  it("leaves room for a zap's comment where the provider names none", () => {
    expect(commentLimit({ allowsNostr: true, commentAllowed: 0 })).toBeGreaterThan(100);
  });

  it("is nothing for a plain address that takes no comments", () => {
    expect(commentLimit({ allowsNostr: false, commentAllowed: 0 })).toBe(0);
  });
});
