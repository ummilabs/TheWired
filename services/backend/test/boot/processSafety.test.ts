/**
 * A fatal error or a signal ends the process through one bounded shutdown.
 * The exit itself is tested on a real child process.
 */
import { describe, it, expect, vi } from "vitest";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createProcessSafety } from "../../src/lib/processSafety.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function make(drainTimeoutMs = 1000) {
  const exit = vi.fn();
  const error = vi.fn();
  return { exit, error, safety: createProcessSafety({ drainTimeoutMs, exit, error, log: () => {} }) };
}

describe("shutdown", () => {
  it("runs the steps side by side, the `last` ones after them in order, then exits", async () => {
    const { safety, exit } = make();
    const order: string[] = [];
    const step = (name: string, ms: number, last = false) =>
      safety.onShutdown({ name, last, run: async () => { await sleep(ms); order.push(name); } });
    step("queue", 0, true);
    step("pool", 0, true);
    step("slow", 40);
    step("fast", 1);
    await safety.shutdown("test", 0);
    expect(order).toEqual(["fast", "slow", "queue", "pool"]);
    expect(exit.mock.calls).toEqual([[0]]);
  });

  it("carries on when a step throws or rejects", async () => {
    const { safety, exit, error } = make();
    const pool = vi.fn();
    safety.onShutdown({ name: "sync", run: () => { throw new Error("boom"); } });
    safety.onShutdown({ name: "async", run: async () => { throw new Error("boom"); } });
    safety.onShutdown({ name: "pool", last: true, run: pool });
    await safety.shutdown("test", 0);
    expect(pool).toHaveBeenCalledOnce();
    expect(error.mock.calls.map(([m]) => m)).toEqual([
      expect.stringContaining("sync"),
      expect.stringContaining("async"),
    ]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("gives up after the limit, says what was still running, and exits non-zero", async () => {
    const { safety, exit, error } = make(30);
    safety.onShutdown({ name: "transcoder", run: () => new Promise(() => {}) });
    safety.onShutdown({ name: "http", run: () => {} });
    await safety.shutdown("test", 0);
    expect(error.mock.calls[0][0]).toMatch(/waiting for: transcoder$/);
    expect(exit.mock.calls).toEqual([[1]]);
  });

  it("drains once, and a fatal error during a clean drain still exits non-zero", async () => {
    const { safety, exit } = make();
    const run = vi.fn(() => sleep(20));
    safety.onShutdown({ name: "x", run });
    const first = safety.shutdown("SIGTERM", 0);
    await Promise.all([first, safety.shutdown("fatal", 1)]);
    expect(run).toHaveBeenCalledOnce();
    expect(exit.mock.calls).toEqual([[1]]);
  });

  it("installs its handlers and takes them off again", () => {
    const { safety } = make();
    const events = ["SIGTERM", "SIGINT", "unhandledRejection", "uncaughtException"] as const;
    const count = () => events.map((e) => process.listenerCount(e));
    const before = count();
    const remove = safety.install();
    expect(count()).toEqual(before.map((n) => n + 1));
    remove();
    expect(count()).toEqual(before);
  });
});

describe("a real process", () => {
  const module = resolve(__dirname, "../../src/lib/processSafety.ts");
  /** Run `body` in a child that has the handlers installed and a timer that
   *  would keep it alive for good. */
  function child(body: string, onReady?: (kill: (s: NodeJS.Signals) => void) => void) {
    const code = `
      import { createProcessSafety } from ${JSON.stringify(module)};
      const safety = createProcessSafety({ drainTimeoutMs: 300 });
      safety.install();
      safety.onShutdown({ name: "worker", run: () => console.log("drained") });
      setInterval(() => {}, 1000);
      console.log("ready");
      ${body}
    `;
    return new Promise<{ code: number | null; signal: string | null; out: string }>((done) => {
      const p = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
        cwd: resolve(__dirname, "../.."),
      });
      let out = "";
      let told = false;
      const read = (chunk: Buffer) => {
        out += String(chunk);
        if (!told && out.includes("ready")) {
          told = true;
          onReady?.((s) => p.kill(s));
        }
      };
      p.stdout.on("data", read);
      p.stderr.on("data", read);
      p.on("close", (exitCode, signal) => done({ code: exitCode, signal, out }));
    });
  }

  it("logs, drains and exits 1 on an unhandled rejection", async () => {
    const r = await child(`Promise.reject(new Error("nobody caught me"));`);
    expect(r).toMatchObject({ code: 1, signal: null });
    expect(r.out).toContain("[fatal] unhandled promise rejection");
    expect(r.out).toContain("nobody caught me");
    expect(r.out).toContain("drained");
  });

  it("does the same on an uncaught exception, even when a step hangs", async () => {
    const r = await child(`
      safety.onShutdown({ name: "stuck", run: () => new Promise(() => {}) });
      setTimeout(() => { throw new Error("thrown in a timer"); }, 1);
    `);
    expect(r).toMatchObject({ code: 1, signal: null });
    expect(r.out).toContain("[fatal] uncaught exception");
    expect(r.out).toContain("waiting for: stuck");
  });

  it("exits 0 on SIGTERM", async () => {
    const r = await child("", (kill) => kill("SIGTERM"));
    expect(r).toMatchObject({ code: 0, signal: null });
    expect(r.out).toContain("drained");
  });
});
