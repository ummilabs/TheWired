import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  installed: new Set<string>(),
  calls: [] as string[],
  fail: {} as Record<string, string>,
  hold: null as Promise<void> | null,
}));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage: (event: unknown) => void = () => {};
  },
  invoke: async (command: string, args: { id: string; kind: string; onEvent: { onmessage: (e: unknown) => void } }) => {
    const name = command.replace("translate_", "");
    if (name === "status") {
      const pair = (id: string) => ({
        id, precision: "int8shiftAlphaAll", files: ["model", "lex", "vocab"], download_bytes: 100, installed: native.installed.has(id),
      });
      return {
        locales: ["en-US"], host: "models.example", engine_bytes: 10, engine_installed: native.installed.has("engine"),
        pairs: ["es>en", "en>es", "de>en", "en>de", "fr>en", "en>fr"].map(pair),
      };
    }
    native.calls.push(`${name} ${args.id}${args.kind ? ` ${args.kind}` : ""}`);
    if (native.fail[name]) throw { code: native.fail[name], message: "no" };
    if (name === "download") {
      args.onEvent.onmessage({ event: "progress", downloaded: 5, total: 10 });
      await native.hold;
      if (native.calls.includes(`download_cancel ${args.id}`)) throw { code: "cancelled" };
      native.installed.add(args.id);
    }
    if (name === "delete") native.installed.delete(args.id);
    if (name === "file") return new ArrayBuffer(8);
  },
}));

import { createBergamot } from "../engine/bergamot";
import type { Asked } from "../engine/protocol";

const workers: FakeWorker[] = [];
/** What the worker answers: an error for a kind named here. */
let broken: string | null = null;
class FakeWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  asked: string[] = [];
  ended = false;
  constructor() {
    workers.push(this);
  }
  postMessage(ask: Asked) {
    this.asked.push(ask.kind === "load" ? `load ${ask.pair}` : ask.kind === "translate" ? `translate ${ask.pairs}` : ask.kind);
    const answer =
      broken === ask.kind ? { id: ask.id, error: "abort" } : { id: ask.id, texts: ask.kind === "translate" ? ask.texts.map((t) => `<${t}>`) : undefined };
    queueMicrotask(() => this.onmessage?.({ data: answer }));
  }
  terminate() {
    this.ended = true;
  }
}
const engine = () => createBergamot(() => new FakeWorker() as unknown as Worker);
const open = new AbortController().signal;

beforeEach(() => {
  native.installed = new Set(["engine", "es>en"]);
  native.calls = [];
  native.fail = {};
  native.hold = null;
  workers.length = 0;
  broken = null;
});

describe("what has to be downloaded", () => {
  it("is known for each pair, and null for one there is no model for", async () => {
    native.installed.clear();
    const bergamot = engine();
    expect(bergamot.missing("es", "en")).toBeNull(); // not asked yet
    await bergamot.info();
    expect(bergamot.missing("es", "en")).toBe(110);
    expect(bergamot.missing("es", "de")).toBe(210);
    expect(bergamot.missing("xx", "en")).toBeNull();
    expect(bergamot.missing("en", "en")).toBeNull();
  });

  it("is fetched with one count, the engine first", async () => {
    native.installed.clear();
    const bergamot = engine();
    await bergamot.info();
    const seen: number[] = [];
    await bergamot.download("es", "de", (received) => seen.push(received), open);
    expect(native.calls.filter((call) => call.startsWith("download"))).toEqual(["download engine", "download es>en", "download en>de"]);
    expect(seen).toEqual([5, 15, 115]);
    expect(bergamot.missing("es", "de")).toBe(0);
    expect(bergamot.packs().map((pack) => pack.id)).toEqual(["es>en", "en>de"]);
  });

  it("stops at the engine where that does not run", async () => {
    native.installed.clear();
    broken = "start";
    await expect(engine().download("es", "en", () => {}, open)).rejects.toMatchObject({ problem: "unsupported" });
    expect(native.calls).not.toContain("download es>en");
    expect(workers[0].ended).toBe(true);
  });

  it.each([
    ["network", "download"],
    ["hash_mismatch", "checksum"],
    ["insufficient_disk", "disk"],
    ["io", "failed"],
  ])("says why it failed: %s", async (code, problem) => {
    native.fail = { download: code };
    await expect(engine().download("de", "en", () => {}, open)).rejects.toMatchObject({ problem });
  });

  it("is cancelled on the native side", async () => {
    let go = () => {};
    native.hold = new Promise((resolve) => (go = resolve));
    const stop = new AbortController();
    const download = engine().download("de", "en", () => {}, stop.signal);
    await vi.waitFor(() => expect(native.calls).toContain("download de>en"));
    stop.abort();
    go();
    await expect(download).rejects.toMatchObject({ problem: "cancelled" });
    expect(native.calls).toContain("download_cancel de>en");
  });
});

describe("translating", () => {
  it("loads a model once, and goes through English between two others", async () => {
    native.installed = new Set(["engine", "es>en", "en>de"]);
    const bergamot = engine();
    await bergamot.info();
    expect(await bergamot.translate(["uno", "dos"], "es", "en")).toEqual(["<uno>", "<dos>"]);
    await bergamot.translate(["tres"], "es", "de");
    expect(workers).toHaveLength(1);
    expect(workers[0].asked).toEqual(["start", "load es>en", "translate es>en", "load en>de", "translate es>en,en>de"]);
  });

  it("starts over rather than hold more than two models", async () => {
    native.installed = new Set(["engine", "es>en", "de>en", "fr>en"]);
    const bergamot = engine();
    await bergamot.info();
    for (const from of ["es", "de", "fr"]) await bergamot.translate(["x"], from, "en");
    expect(workers.map((worker) => worker.ended)).toEqual([true, false]);
  });

  it("lets the engine go a minute after it was last used", async () => {
    vi.useFakeTimers();
    try {
      const bergamot = engine();
      await bergamot.info();
      await bergamot.translate(["x"], "es", "en");
      vi.advanceTimersByTime(59_000);
      expect(workers[0].ended).toBe(false);
      vi.advanceTimersByTime(2_000);
      expect(workers[0].ended).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts anew after the engine broke", async () => {
    const bergamot = engine();
    await bergamot.info();
    broken = "translate";
    await expect(bergamot.translate(["x"], "es", "en")).rejects.toMatchObject({ problem: "failed" });
    expect(workers[0].ended).toBe(true);
    broken = null;
    expect(await bergamot.translate(["x"], "es", "en")).toEqual(["<x>"]);
  });

  it("finds out that a file is gone", async () => {
    const bergamot = engine();
    await bergamot.info();
    native.installed.delete("es>en");
    native.fail = { file: "not_installed" };
    await expect(bergamot.translate(["x"], "es", "en")).rejects.toMatchObject({ problem: "failed" });
    expect(bergamot.missing("es", "en")).toBe(100);
  });

  it("removes a language", async () => {
    const bergamot = engine();
    await bergamot.info();
    await bergamot.remove("es>en");
    expect(bergamot.packs()).toEqual([]);
  });
});

it("the worker stays a classic one, and the engine's script as Mozilla made it", async () => {
  // As a module the engine writes nonsense in WebKit, and no test here has one.
  const files = import.meta.glob<string>(["../engine/*.ts", "../engine/vendor/*.js"], { query: "?raw", import: "default", eager: true });
  expect(files["../engine/bergamot.ts"]).toContain('new Worker(new URL("./translate.worker.ts", import.meta.url))');
  expect(files["../engine/translate.worker.ts"]).not.toMatch(/^(import (?!type )|export )/m);
  const script = new TextEncoder().encode(files["../engine/vendor/bergamot-translator.js"]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", script));
  expect([...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("")).toBe("faff1ef6285b0d26f01787776fd49299dfb756ecb9688aa990c250e66797b47d");
});
