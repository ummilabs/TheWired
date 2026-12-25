import type { NostrEvent } from "../../types/nostr";
import { store } from "../../store";

/** Hard ceiling on queued (not-yet-started) wraps. A cold-start backlog of
 *  thousands of gift wraps would otherwise fire thousands of concurrent signer
 *  calls. Past this we drop + let the caller unmark for a later retry. */
const MAX_PENDING = 300;

/** Concurrency by signer: a NIP-46 bunker round-trips over the network per
 *  decrypt (serialize to 1); the OS keychain (tauri) is local and fast; a NIP-07
 *  extension is in between. */
function concurrencyForSigner(): number {
  switch (store.getState().identity.signerType) {
    case "tauri_keystore":
      return 4;
    case "nip46":
      return 1;
    default:
      return 2; // nip07
  }
}

/** How often `drained` looks again. */
const CHECK_MS = 300;
/** A wrap that does not come is given up after this many looks at an idle
 *  queue (half a minute). */
const MAX_LOOKS = 100;

/**
 * Concurrency-limited queue for gift-wrap (kind:1059) decryption (audit #4/#25).
 * The pipeline submits wraps fire-and-forget; the queue defers them and runs at
 * most N at once so a backlog can't saturate the signer (and, for NIP-46, flood
 * the bunker). The handler (handleGiftWrap) is unchanged and re-reads identity
 * itself, so a wrap that dequeues after an account switch is dropped there.
 */
/** Handler for one queued wrap. `receivedAt` (unix seconds) is when the wrap
 *  reached the queue: expiry is judged against it, not against the moment a
 *  slow signer finally gets to the wrap (DM_WIRE_CONTRACT §5). It answers
 *  `false` for a wrap it could not open now and wants to see again. */
type WrapHandler = (event: NostrEvent, receivedAt: number) => Promise<boolean | void> | boolean | void;

class DecryptQueue {
  private queue: { event: NostrEvent; receivedAt: number }[] = [];
  private active = 0;
  private handler: WrapHandler | null = null;

  /** Ids of the wraps this session has opened. */
  readonly opened = new Set<string>();
  /** Has this session read everything the app relay had stored for us? The
   *  inbox reconcile sets it (features/dm/dmSync.ts). */
  caughtUp = false;
  /** When a wrap came in, or had been opened, last. */
  private lastAt = 0;

  /** Wired once by eventPipeline at module init. */
  setHandler(handler: WrapHandler): void {
    this.handler = handler;
  }

  /** Returns false if the queue is saturated (caller should unmark for retry). */
  submit(event: NostrEvent): boolean {
    if (this.queue.length >= MAX_PENDING) return false;
    this.lastAt = Date.now();
    this.queue.push({ event, receivedAt: Math.floor(this.lastAt / 1000) });
    this.pump();
    return true;
  }

  /** Drop everything queued (account switch / logout). In-flight handlers finish
   *  but self-guard on identity. */
  clear(): void {
    this.queue = [];
    this.opened.clear();
    this.caughtUp = false;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  /** Resolves when no wrap waits or is being opened any more, or after `maxMs`.
   *  Says which of the two it was. */
  async drained(maxMs = Infinity): Promise<boolean> {
    const end = Date.now() + maxMs;
    do await new Promise((r) => setTimeout(r, CHECK_MS));
    while (this.active + this.queue.length > 0 && Date.now() < end);
    return this.active + this.queue.length === 0;
  }

  /** Is there nothing more to come of what was stored for us? When the app relay
   *  is away, or stopped half way, `quietMs` without a wrap are the end of it. */
  hasAll(quietMs: number): boolean {
    return this.caughtUp || Date.now() - this.lastAt >= quietMs;
  }

  /** Have all of these been opened? Waits for the ones on their way. */
  async allOpened(ids: Iterable<string>, live: () => boolean): Promise<boolean> {
    const done = () => [...ids].every((id) => this.opened.has(id));
    for (let look = 0; look < MAX_LOOKS && live() && !done(); look++) await this.drained();
    return done();
  }

  private pump(): void {
    const limit = concurrencyForSigner();
    while (this.active < limit && this.queue.length > 0) {
      const { event, receivedAt } = this.queue.shift()!;
      this.active++;
      Promise.resolve(this.handler?.(event, receivedAt))
        .then((ok) => {
          if (ok !== false) this.opened.add(event.id);
        })
        .catch(() => {
          /* handler self-handles errors; never let one wrap wedge the queue */
        })
        .finally(() => {
          this.lastAt = Date.now();
          this.active--;
          this.pump();
        });
    }
  }
}

export const decryptQueue = new DecryptQueue();
/** Exported for tests (so each gets a fresh instance, not the shared singleton). */
export { DecryptQueue };
