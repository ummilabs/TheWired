import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHECK_EVERY_MS,
  FIRST_CHECK_MS,
  HIDE_CRITICAL_MS,
  NOTICE_STORAGE_KEY,
  RETRY_MS,
  STALE_MS,
  TICK_MS,
} from "../noticeStore";
import { DAY, HOUR, T0, configFor, harness, newKey, notice, signedDocument } from "./noticeTestKit";

const project = newKey();
const stranger = newKey();
const config = configFor({ signing: [project.pubkey], recovery: null });

function shown(store: { getSnapshot: () => { notices: readonly { id: string }[] } }): string[] {
  return store.getSnapshot().notices.map((n) => n.id);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("with no key pinned", () => {
  it("does nothing at all: no request, no timer, no storage read", async () => {
    vi.useFakeTimers();
    const h = harness(configFor({ signing: [], recovery: null }, ["https://mirror.test/notices.json"]));
    const getItem = vi.spyOn(h.storage, "getItem");
    const store = h.open();
    const stop = store.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS * 3);
    await store.check();
    expect(h.relay.calls).toEqual([]);
    expect(h.mirror.calls).toEqual([]);
    expect(getItem).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(shown(store)).toEqual([]);
    stop();
  });
});

describe("the first check", () => {
  it("shows a notice signed by the pinned key, and only after the check has settled", async () => {
    vi.useFakeTimers();
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a")])] };
    const store = h.open();
    const seen: string[][] = [];
    const stop = store.subscribe(() => seen.push(shown(store)));

    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS - 1);
    expect(h.relay.calls).toEqual([]);
    expect(shown(store)).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(h.relay.calls).toEqual([{ url: "ws://relay.test", authors: [project.pubkey] }]);
    expect(shown(store)).toEqual(["a"]);
    expect(seen).toEqual([["a"]]);
    stop();
  });

  it("does not show the kept copy before the relay has been asked (a withdrawn notice never flashes)", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a")])] };
    await h.open().check();

    // Next start: the notice has been withdrawn meanwhile.
    h.relay.answer = { answered: true, events: [signedDocument(project, [], T0 + 60)] };
    const store = h.open();
    const stop = store.subscribe(() => {});
    expect(shown(store)).toEqual([]);
    await store.check();
    expect(shown(store)).toEqual([]);
    stop();
  });
});

describe("who signed it", () => {
  it("ignores a document signed by another key", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(stranger, [notice("a")])] };
    const store = h.open();
    await store.check();
    expect(shown(store)).toEqual([]);
    expect(store.describe().refused).toEqual(["unknown-key"]);
    expect(h.storage.items.has(NOTICE_STORAGE_KEY)).toBe(false);
  });

  it("ignores a document whose content was changed after signing", async () => {
    const h = harness(config);
    const real = signedDocument(project, [notice("a", { text: "All good." })]);
    const forged = { ...real, content: real.content.replace("All good.", "Send your key.") };
    h.relay.answer = { answered: true, events: [forged] };
    const store = h.open();
    await store.check();
    expect(shown(store)).toEqual([]);
    expect(store.describe().refused).toEqual(["bad-signature"]);
  });

  it("takes the pinned key's document out of an answer that also holds others", async () => {
    const h = harness(config);
    h.relay.answer = {
      answered: true,
      events: [signedDocument(stranger, [notice("fake")]), "junk", null, signedDocument(project, [notice("a")])],
    };
    const store = h.open();
    await store.check();
    expect(shown(store)).toEqual(["a"]);
  });

  it("stops showing a signing key's document once the recovery key has revoked it, for good", async () => {
    const recovery = newKey();
    const h = harness(configFor({ signing: [project.pubkey], recovery: recovery.pubkey }));
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("leaked")])] };
    const store = h.open();
    await store.check();
    expect(shown(store)).toEqual(["leaked"]);

    h.relay.answer = {
      answered: true,
      events: [
        signedDocument(project, [notice("leaked")], T0 + 120),
        signedDocument(recovery, [notice("official")], T0 + 60, [project.pubkey]),
      ],
    };
    await store.check();
    expect(shown(store)).toEqual(["official"]);

    // Later the relay serves only the revoked key's document, newer than everything.
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("again")], T0 + 600)] };
    const next = h.open();
    await next.check();
    expect(shown(next)).toEqual(["official"]);
    // And the revoked key is no longer asked for.
    expect(h.relay.calls[h.relay.calls.length - 1]?.authors).toEqual([recovery.pubkey]);
  });
});

describe("replacing, withdrawing and replaying", () => {
  it("a newer document replaces the one shown", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a")])] };
    const store = h.open();
    await store.check();
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("b")], T0 + 60)] };
    await store.check();
    expect(shown(store)).toEqual(["b"]);
  });

  it("a withdrawn notice goes, and an older signed copy cannot bring it back", async () => {
    const h = harness(config);
    const first = signedDocument(project, [notice("a")]);
    const withdrawn = signedDocument(project, [], T0 + 60);
    h.relay.answer = { answered: true, events: [first] };
    const store = h.open();
    await store.check();
    expect(shown(store)).toEqual(["a"]);

    h.relay.answer = { answered: true, events: [withdrawn] };
    await store.check();
    expect(shown(store)).toEqual([]);

    // A relay (or whoever answers in its place) serves the old document again.
    h.relay.answer = { answered: true, events: [first] };
    await store.check();
    expect(shown(store)).toEqual([]);

    // The same after a restart: the kept copy is what refuses it.
    const next = h.open();
    await next.check();
    expect(shown(next)).toEqual([]);
  });

  it("a relay that answers with nothing does not withdraw anything", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a")])] };
    const store = h.open();
    await store.check();
    h.relay.answer = { answered: true, events: [] };
    await store.check();
    expect(shown(store)).toEqual(["a"]);
  });

  it("refuses a document dated ahead of the clock, and keeps what it had", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a")])] };
    const store = h.open();
    await store.check();
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("poison")], T0 + DAY)] };
    await store.check();
    expect(shown(store)).toEqual(["a"]);
    expect(store.describe().refused).toContain("from-the-future");
  });
});

describe("a clock that was set back", () => {
  it("does not let an older copy take the place of the one kept", async () => {
    const h = harness(config);
    const old = signedDocument(project, [notice("withdrawn")], T0 - 2 * DAY);
    h.relay.answer = { answered: true, events: [signedDocument(project, [])] };
    await h.open().check();

    // A day back, the kept document is ahead of the clock, and a stale copy is served.
    h.clock.now -= DAY * 1000;
    h.relay.answer = { answered: true, events: [old] };
    const store = h.open();
    await store.check();
    expect(shown(store)).toEqual([]);

    // The clock is right again, and nothing can be reached.
    h.clock.now += DAY * 1000;
    h.relay.answer = { answered: false };
    const next = h.open();
    await next.check();
    expect(shown(next)).toEqual([]);
  });

  it("still lets a revocation through", async () => {
    const recovery = newKey();
    const h = harness(configFor({ signing: [project.pubkey], recovery: recovery.pubkey }));
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("leaked")])] };
    await h.open().check();

    h.clock.now -= DAY * 1000;
    h.relay.answer = { answered: true, events: [signedDocument(recovery, [notice("official")], T0 - DAY, [project.pubkey])] };
    const store = h.open();
    await store.check();
    expect(shown(store)).toEqual(["official"]);
  });
});

/** What a browser does in every other tab when one of them writes. */
function tellOtherTabs() {
  window.dispatchEvent(new StorageEvent("storage", { key: NOTICE_STORAGE_KEY }));
}

describe("two tabs of the web app", () => {
  it("a tab that has not checked since does not undo a revocation", async () => {
    const recovery = newKey();
    const h = harness(configFor({ signing: [project.pubkey], recovery: recovery.pubkey }));
    const leaked = signedDocument(project, [notice("leaked"), notice("other")]);
    h.relay.answer = { answered: true, events: [leaked] };
    const second = h.open();
    await second.check();

    const first = h.open();
    h.relay.answer = { answered: true, events: [leaked, signedDocument(recovery, [], T0 + 60, [project.pubkey])] };
    await first.check();
    expect(shown(first)).toEqual([]);

    // The second tab saves something of its own.
    second.dismiss("other");
    expect(shown(second)).toEqual([]);
    h.relay.answer = { answered: false };
    const next = h.open();
    await next.check();
    expect(next.describe().revoked).toEqual([project.pubkey]);
    expect(shown(next)).toEqual([]);
  });

  it("each keeps what the other dismissed", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("x"), notice("y"), notice("z")])] };
    const first = h.open();
    const second = h.open();
    await first.check();
    await second.check();
    first.dismiss("x");
    second.dismiss("y");
    expect(shown(second)).toEqual(["z"]);

    const next = h.open();
    await next.check();
    expect(shown(next)).toEqual(["z"]);
  });

  it("does not put an older document back over a newer one", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a"), notice("b")])] };
    const second = h.open();
    await second.check();
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("b")], T0 + 60)] };
    await h.open().check();

    second.dismiss("b");
    h.relay.answer = { answered: false };
    const next = h.open();
    await next.check();
    expect(shown(next)).toEqual([]);
  });

  it("a notice dismissed in one goes in the other at once, and a closed store stops listening", async () => {
    vi.useFakeTimers();
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a"), notice("b")])] };
    const first = h.open();
    const second = h.open();
    const stop = second.subscribe(() => {});
    await first.check();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(shown(second)).toEqual(["a", "b"]);

    first.dismiss("a");
    tellOtherTabs();
    expect(shown(second)).toEqual(["b"]);

    window.dispatchEvent(new StorageEvent("storage", { key: "something-else" }));
    stop();
    first.dismiss("b");
    tellOtherTabs();
    expect(shown(second)).toEqual(["b"]);
  });

  it("two tabs that forget the same dismissal settle, and do not write in turns", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a", { expires_at: T0 + HOUR })])] };
    const first = h.open();
    const second = h.open();
    await first.check();
    await second.check();
    first.dismiss("a");
    await second.check();

    h.clock.now += 2 * HOUR * 1000;
    const writes = vi.spyOn(h.storage, "setItem");
    for (let i = 0; i < 3; i += 1) {
      await first.check();
      await second.check();
    }
    expect(writes.mock.calls.length).toBeLessThanOrEqual(3);
    expect(first.describe().dismissed).toEqual([]);
    expect(second.describe().dismissed).toEqual([]);
    expect(h.storage.items.get(NOTICE_STORAGE_KEY)).toContain('"dismissed":{}');
  });
});

describe("when the relay does not answer", () => {
  const MIRROR = "https://mirror.test/notices.json";

  it("asks the mirror, and checks what it serves the same way", async () => {
    const h = harness(configFor({ signing: [project.pubkey], recovery: null }, [MIRROR]));
    h.relay.answer = { answered: false };
    h.mirror.files.set(MIRROR, [signedDocument(stranger, [notice("fake")]), signedDocument(project, [notice("a")])]);
    const store = h.open();
    await store.check();
    expect(h.mirror.calls).toEqual([MIRROR]);
    expect(shown(store)).toEqual(["a"]);
    expect(store.describe().lastReached).toBe("mirror");
  });

  it("does not ask the mirror when the relay answered, even with nothing", async () => {
    const h = harness(configFor({ signing: [project.pubkey], recovery: null }, [MIRROR]));
    h.relay.answer = { answered: true, events: [] };
    const store = h.open();
    await store.check();
    expect(h.mirror.calls).toEqual([]);
  });

  it("shows the kept copy when nothing can be reached", async () => {
    const h = harness(configFor({ signing: [project.pubkey], recovery: null }, [MIRROR]));
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a", { severity: "critical" })])] };
    await h.open().check();

    h.relay.answer = { answered: false };
    const store = h.open();
    await store.check();
    expect(store.describe().lastReached).toBe("nothing");
    expect(shown(store)).toEqual(["a"]);
  });

  it("a kept copy that was edited on disk is not shown", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a", { text: "All good." })])] };
    await h.open().check();
    const saved = h.storage.items.get(NOTICE_STORAGE_KEY) ?? "";
    h.storage.items.set(NOTICE_STORAGE_KEY, saved.replace("All good.", "Send your key."));

    h.relay.answer = { answered: false };
    const store = h.open();
    await store.check();
    expect(shown(store)).toEqual([]);
  });

  it("tries again sooner, backing off, and returns to the hourly check once it is reached", async () => {
    vi.useFakeTimers();
    const h = harness(config);
    h.relay.answer = { answered: false };
    const store = h.open();
    const stop = store.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(h.relay.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(RETRY_MS[0]);
    expect(h.relay.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]);
    expect(h.relay.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(RETRY_MS[1] - RETRY_MS[0]);
    expect(h.relay.calls).toHaveLength(3);

    h.relay.answer = { answered: true, events: [] };
    await vi.advanceTimersByTimeAsync(RETRY_MS[2]);
    expect(h.relay.calls).toHaveLength(4);
    // `random` is fixed at the middle: no jitter.
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS - 1);
    expect(h.relay.calls).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.relay.calls).toHaveLength(5);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("who it is for", () => {
  it("shows only what targets this platform, architecture and version", async () => {
    const h = harness(config, { platform: "windows", arch: "x64", version: "0.8.1" });
    h.relay.answer = {
      answered: true,
      events: [
        signedDocument(project, [
          notice("everyone"),
          notice("windows-old", { target: { platforms: ["windows"], versions: { below: "0.8.3" } } }),
          notice("windows-new", { target: { platforms: ["windows"], versions: { from: "0.8.3" } } }),
          notice("mac", { target: { platforms: ["macos"] } }),
          notice("arm", { target: { arch: ["arm64"] } }),
        ]),
      ],
    };
    const store = h.open();
    await store.check();
    expect(shown(store)).toEqual(["everyone", "windows-old"]);
  });

  it("an app that does not know its architecture is outside any audience that names one", async () => {
    const h = harness(config, { platform: "web", arch: null, version: "0.8.3" });
    h.relay.answer = {
      answered: true,
      events: [signedDocument(project, [notice("x64", { target: { arch: ["x64"] } }), notice("web", { target: { platforms: ["web"] } })])],
    };
    const store = h.open();
    await store.check();
    expect(shown(store)).toEqual(["web"]);
  });

  it("shows at most three, the most severe first", async () => {
    const h = harness(config);
    h.relay.answer = {
      answered: true,
      events: [
        signedDocument(project, [
          notice("i1"),
          notice("w1", { severity: "warning" }),
          notice("i2"),
          notice("c1", { severity: "critical" }),
          notice("w2", { severity: "warning" }),
        ]),
      ],
    };
    const store = h.open();
    await store.check();
    expect(shown(store)).toEqual(["c1", "w1", "w2"]);
  });
});

describe("dismissing", () => {
  it("an info or warning notice stays dismissed across restarts, on this device", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a"), notice("b", { severity: "warning" })])] };
    const store = h.open();
    await store.check();
    store.dismiss("b");
    expect(shown(store)).toEqual(["a"]);

    const next = h.open();
    await next.check();
    expect(shown(next)).toEqual(["a"]);
    expect(next.describe().dismissed).toEqual(["b"]);
  });

  it("makes room for the next notice in line", async () => {
    const h = harness(config);
    h.relay.answer = {
      answered: true,
      events: [signedDocument(project, [notice("a"), notice("b"), notice("c"), notice("d")])],
    };
    const store = h.open();
    await store.check();
    expect(shown(store)).toEqual(["a", "b", "c"]);
    store.dismiss("a");
    expect(shown(store)).toEqual(["b", "c", "d"]);
  });

  it("a critical notice is only put away: it is back after a day, and after a restart", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("c", { severity: "critical" })])] };
    const store = h.open();
    await store.check();
    store.dismiss("c");
    expect(shown(store)).toEqual([]);
    expect(h.storage.items.get(NOTICE_STORAGE_KEY)).not.toContain('"dismissed":{"c"');

    h.clock.now += HIDE_CRITICAL_MS - 1000;
    await store.check();
    expect(shown(store)).toEqual([]);
    h.clock.now += 1000;
    await store.check();
    expect(shown(store)).toEqual(["c"]);

    store.dismiss("c");
    const next = h.open();
    await next.check();
    expect(shown(next)).toEqual(["c"]);
  });

  it("a dismissed notice stays dismissed when its text or its expiry changes, and its record goes once it has expired", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a", { expires_at: T0 + DAY })])] };
    const store = h.open();
    await store.check();
    store.dismiss("a");

    h.relay.answer = {
      answered: true,
      events: [signedDocument(project, [notice("a", { text: "Reworded.", expires_at: T0 + 3 * DAY })], T0 + 60)],
    };
    await store.check();
    expect(shown(store)).toEqual([]);

    // Past the first expiry, still inside the extended one.
    h.clock.now += 2 * DAY * 1000;
    await store.check();
    expect(shown(store)).toEqual([]);
    expect(store.describe().dismissed).toEqual(["a"]);

    h.clock.now += 2 * DAY * 1000;
    await store.check();
    expect(store.describe().dismissed).toEqual([]);
  });

  it("a notice that was dismissed is back when it is published again as critical", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a")])] };
    const store = h.open();
    await store.check();
    store.dismiss("a");
    expect(shown(store)).toEqual([]);

    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a", { severity: "critical" })], T0 + 60)] };
    await store.check();
    expect(shown(store)).toEqual(["a"]);
    const next = h.open();
    await next.check();
    expect(shown(next)).toEqual(["a"]);

    // It can be put away like any critical notice, and the old dismissal holds again once it is milder.
    next.dismiss("a");
    expect(shown(next)).toEqual([]);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a", { severity: "warning" })], T0 + 120)] };
    const later = h.open();
    await later.check();
    expect(shown(later)).toEqual([]);
  });

  it("ignores an id that is not on screen", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a")])] };
    const store = h.open();
    await store.check();
    store.dismiss("nope");
    expect(shown(store)).toEqual(["a"]);
    expect(store.describe().dismissed).toEqual([]);
  });
});

describe("over time", () => {
  it("a notice leaves the screen when it expires, without a check", async () => {
    vi.useFakeTimers();
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a", { expires_at: T0 + HOUR / 2 })])] };
    const store = h.open();
    const stop = store.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(shown(store)).toEqual(["a"]);

    h.clock.now += (HOUR / 2) * 1000;
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(shown(store)).toEqual([]);
    expect(h.relay.calls).toHaveLength(1);
    stop();
  });

  it("checks again when the window comes back after a while, not on every return", async () => {
    vi.useFakeTimers();
    const h = harness(config);
    const store = h.open();
    const stop = store.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(h.relay.calls).toHaveLength(1);

    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.relay.calls).toHaveLength(1);

    h.clock.now += STALE_MS + 1;
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.relay.calls).toHaveLength(2);
    stop();

    h.clock.now += STALE_MS + 1;
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.relay.calls).toHaveLength(2);
  });

  it("tells subscribers only when what is shown changes", async () => {
    const h = harness(config);
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a")])] };
    const store = h.open();
    const listener = vi.fn();
    const stop = store.subscribe(listener);
    await store.check();
    const first = store.getSnapshot();
    await store.check();
    await store.check();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toBe(first);
    stop();
  });
});

describe("what is kept on the device", () => {
  it("survives anything in storage", async () => {
    for (const junk of ["", "{", "null", "[]", '{"v":2}', '{"v":1,"event":"x","revoked":7,"dismissed":[1]}', '{"v":1,"dismissed":{"__proto__":1,"A B":2,"ok":"no"}}']) {
      const h = harness(config);
      h.storage.items.set(NOTICE_STORAGE_KEY, junk);
      h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a")])] };
      const store = h.open();
      await store.check();
      expect(shown(store), junk).toEqual(["a"]);
      expect(store.describe().dismissed, junk).toEqual([]);
    }
  });

  it("works with no storage at all", async () => {
    const h = harness(config);
    h.deps.storage = null;
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a")])] };
    const store = h.open();
    await store.check();
    store.dismiss("a");
    expect(shown(store)).toEqual([]);
  });

  it("works when storage refuses to write", async () => {
    const h = harness(config);
    h.storage.setItem = () => {
      throw new Error("quota");
    };
    h.relay.answer = { answered: true, events: [signedDocument(project, [notice("a")])] };
    const store = h.open();
    await store.check();
    expect(shown(store)).toEqual(["a"]);
    store.dismiss("a");
    expect(shown(store)).toEqual([]);
  });
});

describe("the shell", () => {
  it("reports whether the shell's banner is mounted", async () => {
    const h = harness(config);
    const store = h.open();
    expect(store.getSnapshot().inShell).toBe(false);
    const leaveA = store.enterShell();
    const leaveB = store.enterShell();
    expect(store.getSnapshot().inShell).toBe(true);
    leaveA();
    leaveA();
    expect(store.getSnapshot().inShell).toBe(true);
    leaveB();
    expect(store.getSnapshot().inShell).toBe(false);
  });
});
