import { describe, it, expect, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { fetchRelayList, parseRelayList, normalizeRelayUrl } from "../nip65";
import { relayManager } from "../relayManager";
import type { NostrEvent } from "@/types/nostr";

function makeRelayListEvent(tags: string[][]): NostrEvent {
  return {
    id: "test-id",
    pubkey: "test-pubkey",
    created_at: 1000000,
    kind: 10002,
    tags,
    content: "",
    sig: "test-sig",
  };
}

// ─── normalizeRelayUrl ───────────────────────────────────

describe("normalizeRelayUrl", () => {
  it("normalizes a valid wss:// URL", () => {
    expect(normalizeRelayUrl("wss://relay.damus.io")).toBe(
      "wss://relay.damus.io",
    );
  });

  it("normalizes a valid ws:// URL", () => {
    expect(normalizeRelayUrl("ws://localhost:7777")).toBe(
      "ws://localhost:7777",
    );
  });

  it("strips trailing slash", () => {
    expect(normalizeRelayUrl("wss://relay.damus.io/")).toBe(
      "wss://relay.damus.io",
    );
  });

  it("rejects non-websocket protocols", () => {
    expect(normalizeRelayUrl("https://relay.damus.io")).toBeNull();
    expect(normalizeRelayUrl("http://relay.com")).toBeNull();
    expect(normalizeRelayUrl("ftp://relay.com")).toBeNull();
  });

  it("rejects invalid URLs", () => {
    expect(normalizeRelayUrl("not a url")).toBeNull();
    expect(normalizeRelayUrl("")).toBeNull();
  });
});

// ─── parseRelayList ──────────────────────────────────────

describe("parseRelayList", () => {
  it("is quick with a list of very many relays: anybody can publish one", () => {
    const tags = Array.from({ length: 20_000 }, (_, i) => ["r", `wss://relay${i}.example`]);
    const from = performance.now();
    expect(parseRelayList(makeRelayListEvent([...tags, ...tags]))).toHaveLength(20_000);
    expect(performance.now() - from).toBeLessThan(2_000);
  });

  it("parses r-tags with read+write default mode", () => {
    const event = makeRelayListEvent([["r", "wss://relay1.com"]]);
    const entries = parseRelayList(event);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      url: "wss://relay1.com",
      mode: "read+write",
    });
  });

  it("parses read-only entries", () => {
    const event = makeRelayListEvent([["r", "wss://relay1.com", "read"]]);
    const entries = parseRelayList(event);
    expect(entries[0].mode).toBe("read");
  });

  it("parses write-only entries", () => {
    const event = makeRelayListEvent([["r", "wss://relay1.com", "write"]]);
    const entries = parseRelayList(event);
    expect(entries[0].mode).toBe("write");
  });

  it("parses multiple relay entries", () => {
    const event = makeRelayListEvent([
      ["r", "wss://relay1.com"],
      ["r", "wss://relay2.com", "read"],
      ["r", "wss://relay3.com", "write"],
    ]);
    const entries = parseRelayList(event);
    expect(entries).toHaveLength(3);
    expect(entries.map((e) => e.mode)).toEqual(["read+write", "read", "write"]);
  });

  it("skips invalid URLs", () => {
    const event = makeRelayListEvent([
      ["r", "wss://good.com"],
      ["r", "https://bad.com"],
      ["r", "not a url"],
    ]);
    const entries = parseRelayList(event);
    expect(entries).toHaveLength(1);
    expect(entries[0].url).toBe("wss://good.com");
  });

  it("skips non-r tags", () => {
    const event = makeRelayListEvent([
      ["r", "wss://relay.com"],
      ["p", "some-pubkey"],
      ["e", "some-event"],
    ]);
    const entries = parseRelayList(event);
    expect(entries).toHaveLength(1);
  });

  it("takes a relay with a tag for reading and one for writing as one entry", () => {
    const event = makeRelayListEvent([
      ["r", "wss://relay1.com", "read"],
      ["r", "wss://relay2.com", "write"],
      ["r", "wss://relay1.com/", "write"],
      ["r", "wss://relay2.com", "write"],
    ]);
    expect(parseRelayList(event)).toEqual([
      { url: "wss://relay1.com", mode: "read+write" },
      { url: "wss://relay2.com", mode: "write" },
    ]);
  });

  it("skips r-tags without a URL", () => {
    const event = makeRelayListEvent([["r"]]);
    const entries = parseRelayList(event);
    expect(entries).toHaveLength(0);
  });

  it("returns empty for non-kind:10002 events", () => {
    const event = {
      ...makeRelayListEvent([["r", "wss://relay.com"]]),
      kind: 1,
    };
    const entries = parseRelayList(event);
    expect(entries).toHaveLength(0);
  });

  it("normalizes relay URLs (strips trailing slash)", () => {
    const event = makeRelayListEvent([["r", "wss://relay.com/"]]);
    const entries = parseRelayList(event);
    expect(entries[0].url).toBe("wss://relay.com");
  });
});

describe("fetchRelayList — another person's list", () => {
  const author = generateSecretKey();
  const list = (urls: string[], signer = author) =>
    finalizeEvent({ created_at: 1, kind: 10002, content: "", tags: urls.map((u) => ["r", u]) }, signer);

  it("hands on only what that person has signed", () => {
    const subscribe = vi.spyOn(relayManager, "subscribe").mockReturnValue("s");
    const onResult = vi.fn();
    fetchRelayList(getPublicKey(author), onResult);
    const { onEvent } = subscribe.mock.calls[0][0];
    const theirs = list(["wss://good.example"]);
    onEvent(list(["wss://bad.example"], generateSecretKey()), "wss://x");
    onEvent({ ...theirs, tags: [["r", "wss://bad.example"]] }, "wss://x");
    expect(onResult).not.toHaveBeenCalled();
    onEvent(theirs, "wss://x");
    expect(onResult).toHaveBeenCalledExactlyOnceWith([{ url: "wss://good.example", mode: "read+write" }]);
    subscribe.mockRestore();
  });

  it("never hands on an address inside the user's own network", () => {
    const subscribe = vi.spyOn(relayManager, "subscribe").mockReturnValue("s");
    const onResult = vi.fn();
    fetchRelayList(getPublicKey(author), onResult);
    const { onEvent } = subscribe.mock.calls[0][0];
    onEvent(list(["ws://127.0.0.1:7787", "ws://192.168.1.10", "wss://good.example", "wss://router.local"]), "wss://x");
    expect(onResult.mock.calls[0][0].map((e: { url: string }) => e.url)).toEqual(["wss://good.example"]);
    onEvent(list(["ws://10.0.0.1"]), "wss://x");
    expect(onResult).toHaveBeenCalledTimes(1);
    subscribe.mockRestore();
  });
});
