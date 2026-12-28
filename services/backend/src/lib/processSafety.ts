/**
 * How this process ends: on a signal, or on an error nothing caught.
 *
 * Node's own default for an unhandled rejection or uncaught exception is to
 * print the error and exit at once, dropping in-flight requests, running
 * transcodes and the locks other replicas wait on. Here both log the error
 * and then run the same shutdown a signal does, with a limit on how long it
 * may take, and exit non-zero so the supervisor restarts the process. State
 * after an uncaught error is unknown, so the process never carries on.
 */

/** Below Docker's 10 s stop grace, so the drain ends itself and logs why
 *  rather than being SIGKILLed half way. */
export const DRAIN_TIMEOUT_MS = 8_000;

export interface ShutdownStep {
  name: string;
  run: () => unknown;
  /** Run after every other step has finished, in the order added: something
   *  the others still use. */
  last?: boolean;
}

export interface ProcessSafetyOptions {
  drainTimeoutMs?: number;
  exit?: (code: number) => void;
  log?: (message: string) => void;
  error?: (message: string, err?: unknown) => void;
}

export interface ProcessSafety {
  /** Add something to stop. Steps run side by side, so one that takes all the
   *  time there is (a transcode in progress) does not keep the others from
   *  finishing. */
  onShutdown(step: ShutdownStep): void;
  shutdown(reason: string, exitCode: number): Promise<void>;
  /** Install the signal and fatal-error handlers. Returns a remover. */
  install(): () => void;
}

export function createProcessSafety(opts: ProcessSafetyOptions = {}): ProcessSafety {
  const timeoutMs = opts.drainTimeoutMs ?? DRAIN_TIMEOUT_MS;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const log = opts.log ?? ((m: string) => console.log(m));
  const error = opts.error ?? ((m: string, err?: unknown) => console.error(m, err ?? ""));
  const steps: ShutdownStep[] = [];
  let draining: Promise<void> | null = null;
  // Raised, never lowered: a fatal error during a clean SIGTERM drain must
  // still end in a non-zero exit.
  let exitCode = 0;

  async function drain(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    const unfinished = new Set<string>();
    const stop = async (step: ShutdownStep) => {
      unfinished.add(step.name);
      try {
        await step.run();
      } catch (err) {
        error(`[shutdown] ${step.name} failed to stop:`, err);
      }
      unfinished.delete(step.name);
    };
    const work = (async () => {
      await Promise.all(steps.filter((s) => !s.last).map(stop));
      for (const step of steps.filter((s) => s.last)) await stop(step);
      return "done" as const;
    })();
    const outcome = await Promise.race([work, deadline]);
    clearTimeout(timer);
    if (outcome === "timeout") {
      error(`[shutdown] gave up after ${timeoutMs} ms waiting for: ${[...unfinished].join(", ")}`);
      exitCode = Math.max(exitCode, 1);
    } else {
      log("[shutdown] done");
    }
    exit(exitCode);
  }

  function shutdown(reason: string, code: number): Promise<void> {
    exitCode = Math.max(exitCode, code);
    if (!draining) {
      log(`[shutdown] ${reason}, shutting down...`);
      draining = drain();
    }
    return draining;
  }

  function install(): () => void {
    const onSigterm = () => void shutdown("SIGTERM received", 0);
    const onSigint = () => void shutdown("SIGINT received", 0);
    const onRejection = (reason: unknown) => {
      error("[fatal] unhandled promise rejection:", reason);
      void shutdown("fatal error", 1);
    };
    const onException = (err: unknown) => {
      error("[fatal] uncaught exception:", err);
      void shutdown("fatal error", 1);
    };
    process.on("SIGTERM", onSigterm);
    process.on("SIGINT", onSigint);
    process.on("unhandledRejection", onRejection);
    process.on("uncaughtException", onException);
    return () => {
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
      process.off("unhandledRejection", onRejection);
      process.off("uncaughtException", onException);
    };
  }

  return { onShutdown: (step) => void steps.push(step), shutdown, install };
}
