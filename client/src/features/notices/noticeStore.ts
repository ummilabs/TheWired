/**
 * The notices this window shows, and everything that decides them: the copy
 * kept from last time, the periodic check, dismissals.
 *
 * A module-level store read with `useSyncExternalStore`, not a Redux slice: a
 * slice would have to be registered in the startup bundle, and nothing else
 * in the app reads this. It lives in the lazy notice chunk with its banner.
 *
 * What is remembered, per device and not per account (a notice is shown on
 * the login screen too), under one `localStorage` key:
 *  - the signed document last accepted. Passing it back in with whatever a
 *    relay or mirror serves is what refuses an older copy (see
 *    `chooseNoticeDocument`), and it is what shows when nothing can be reached.
 *  - signing keys the recovery key has revoked.
 *  - the notices this person dismissed.
 * All of it is read back as untrusted input: the document's signature is
 * checked again on every use.
 */
import { chooseNoticeDocument, noticesFor, type NoticeDocumentRefusal, type ReadNoticeDocument } from "@ishtarservices/core/notices";
import {
  PROJECT_NOTICE_ID_RE,
  PROJECT_NOTICE_MAX_NOTICES,
  PROJECT_NOTICE_MAX_SHOWN,
  type ProjectNotice,
  type ProjectNoticeAudience,
} from "@ishtarservices/shared-types/notices";
import { registerDebugCommand } from "@/lib/debug/logger";
import { detectAudience } from "./noticeAudience";
import { isInert, noticeConfig, type NoticeConfig } from "./noticeConfig";
import { askMirror, askRelay, type RelayAnswer } from "./noticeFetch";

export const NOTICE_STORAGE_KEY = "wired:project-notices";

/** The first check, once the chunk has loaded: after the startup rush. */
export const FIRST_CHECK_MS = 2_000;
/** Between checks, give or take the jitter, so installed apps do not ask in step. */
export const CHECK_EVERY_MS = 60 * 60_000;
export const CHECK_JITTER_MS = 10 * 60_000;
/** After a check that reached nothing: sooner, then backing off. */
export const RETRY_MS = [5 * 60_000, 10 * 60_000, 20 * 60_000, 40 * 60_000] as const;
/** Coming back to the window, or back online, checks again when the last check is older than this. */
export const STALE_MS = 15 * 60_000;
/** How often expiry is looked at. */
export const TICK_MS = 30_000;
/** A critical notice cannot be dismissed, only put away for this long (or until the app restarts). */
export const HIDE_CRITICAL_MS = 24 * 60 * 60_000;
/** Dismissals remembered. */
const MAX_DISMISSED = 64;

export interface NoticeSnapshot {
  /** What to show now, the most severe first. */
  readonly notices: readonly ProjectNotice[];
  /** The app shell is on screen and shows them itself. */
  readonly inShell: boolean;
}

export interface NoticeStoreDeps {
  config: NoticeConfig;
  audience: () => Promise<ProjectNoticeAudience>;
  askRelay: (url: string, authors: readonly string[]) => Promise<RelayAnswer>;
  askMirror: (url: string) => Promise<unknown[] | null>;
  storage: Pick<Storage, "getItem" | "setItem"> | null;
  /** Milliseconds. */
  now: () => number;
  /** 0 ≤ n < 1. */
  random: () => number;
}

export interface NoticeStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => NoticeSnapshot;
  /** Dismiss a notice: for good, or for a day when it is critical. */
  dismiss: (id: string) => void;
  /** The shell's banner is mounted. Returns the call that takes it back. */
  enterShell: () => () => void;
  /** Check now (tests, and `wiredDebug.notices("check")`). */
  check: () => Promise<void>;
  /** What the store knows, for diagnosis. No secrets: there are none here. */
  describe: () => Record<string, unknown>;
}

interface Kept {
  event: unknown;
  revoked: string[];
  /** Notice id → the `expires_at` it had when dismissed. */
  dismissed: Map<string, number>;
}

const EMPTY: NoticeSnapshot = Object.freeze({ notices: Object.freeze([]), inShell: false });
const HEX64 = /^[0-9a-f]{64}$/;

function readKept(storage: NoticeStoreDeps["storage"]): Kept {
  const kept: Kept = { event: null, revoked: [], dismissed: new Map() };
  try {
    const raw = storage?.getItem(NOTICE_STORAGE_KEY);
    if (!raw) return kept;
    const saved: unknown = JSON.parse(raw);
    if (typeof saved !== "object" || saved === null || (saved as { v?: unknown }).v !== 1) return kept;
    const { event, revoked, dismissed } = saved as { event?: unknown; revoked?: unknown; dismissed?: unknown };
    if (typeof event === "object" && event !== null) kept.event = event;
    if (Array.isArray(revoked)) {
      kept.revoked = revoked.filter((key): key is string => typeof key === "string" && HEX64.test(key)).slice(0, 16);
    }
    if (typeof dismissed === "object" && dismissed !== null && !Array.isArray(dismissed)) {
      for (const [id, expiresAt] of Object.entries(dismissed)) {
        if (kept.dismissed.size >= MAX_DISMISSED) break;
        if (PROJECT_NOTICE_ID_RE.test(id) && typeof expiresAt === "number" && Number.isSafeInteger(expiresAt)) {
          kept.dismissed.set(id, expiresAt);
        }
      }
    }
  } catch {
    // Unreadable: start clean. The relay has the document.
  }
  return kept;
}

function writeKept(storage: NoticeStoreDeps["storage"], kept: Kept): void {
  try {
    storage?.setItem(
      NOTICE_STORAGE_KEY,
      JSON.stringify({ v: 1, event: kept.event, revoked: kept.revoked, dismissed: Object.fromEntries(kept.dismissed) }),
    );
  } catch {
    // Storage full or refused: this session still has it in memory.
  }
}

export function createNoticeStore(deps: NoticeStoreDeps): NoticeStore {
  const { config } = deps;
  const inert = isInert(config);
  const listeners = new Set<() => void>();
  /** Critical notices put away: id → until (ms). Never stored: a restart shows them again. */
  const hidden = new Map<string, number>();

  let kept: Kept = { event: null, revoked: [], dismissed: new Map() };
  let standing: ReadNoticeDocument | null = null;
  let audience: ProjectNoticeAudience | null = null;
  let snapshot: NoticeSnapshot = EMPTY;
  let shells = 0;
  /** Nothing is shown before the first check has settled, so a notice withdrawn since last time never flashes. */
  let ready = false;
  let running = false;
  let loaded = false;
  let checking: Promise<void> | null = null;
  let failures = 0;
  let lastCheckAt = 0;
  let lastReached: "relay" | "mirror" | "nothing" | null = null;
  let lastRefused: NoticeDocumentRefusal[] = [];
  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined;

  const emit = () => {
    for (const listener of listeners) listener();
  };

  function recompute(): void {
    let notices: ProjectNotice[] = [];
    try {
      if (ready && audience) {
        const nowMs = deps.now();
        const nowSecs = Math.floor(nowMs / 1000);
        const current = noticesFor(standing, audience, nowSecs, { links: config.links, max: PROJECT_NOTICE_MAX_NOTICES });

        let dirty = false;
        const live = new Set(current.map((notice) => notice.id));
        for (const notice of current) {
          // A dismissed notice whose life was extended stays dismissed.
          const until = kept.dismissed.get(notice.id);
          if (until !== undefined && until < notice.expires_at) {
            kept.dismissed.set(notice.id, notice.expires_at);
            dirty = true;
          }
        }
        for (const [id, until] of kept.dismissed) {
          if (until <= nowSecs && !live.has(id)) {
            kept.dismissed.delete(id);
            dirty = true;
          }
        }
        for (const [id, until] of hidden) if (until <= nowMs) hidden.delete(id);
        if (dirty) writeKept(deps.storage, kept);

        notices = current
          .filter((notice) => !kept.dismissed.has(notice.id) && !hidden.has(notice.id))
          .slice(0, PROJECT_NOTICE_MAX_SHOWN);
      }
    } catch {
      // Whatever went wrong, the answer is "no notices", never a broken app.
      notices = [];
    }
    const inShell = shells > 0;
    if (inShell === snapshot.inShell && JSON.stringify(notices) === JSON.stringify(snapshot.notices)) return;
    snapshot = { notices, inShell };
    emit();
  }

  function scheduleNextCheck(): void {
    clearTimeout(checkTimer);
    if (!running) return;
    const delay =
      failures > 0
        ? RETRY_MS[Math.min(failures, RETRY_MS.length) - 1]
        : CHECK_EVERY_MS + Math.round((deps.random() * 2 - 1) * CHECK_JITTER_MS);
    checkTimer = setTimeout(() => void check(), delay);
  }

  async function runCheck(): Promise<void> {
    try {
      audience ??= await deps.audience();
      const authors = [
        ...config.keys.signing.filter((key) => !kept.revoked.includes(key)),
        ...(config.keys.recovery ? [config.keys.recovery] : []),
      ];

      let served: unknown[] | null = null;
      lastReached = "nothing";
      const relay = await deps.askRelay(config.relay, authors);
      if (relay.answered) {
        served = relay.events;
        lastReached = "relay";
      } else {
        // Only now: a relay that answered "nothing new" is an answer.
        for (const mirror of config.mirrors) {
          served = await deps.askMirror(mirror);
          if (served) {
            lastReached = "mirror";
            break;
          }
        }
      }

      const candidates = kept.event ? [kept.event, ...(served ?? [])] : (served ?? []);
      const choice = chooseNoticeDocument(candidates, {
        keys: config.keys,
        now: Math.floor(deps.now() / 1000),
        revoked: kept.revoked,
      });
      standing = choice.document;
      lastRefused = choice.refused;

      // The kept copy is only ever replaced by the document that won, never
      // dropped: a moment in which nothing reads must not open the door to an
      // older copy later.
      const event = choice.document ? choice.document.event : kept.event;
      const changed =
        JSON.stringify(event) !== JSON.stringify(kept.event) ||
        JSON.stringify(choice.revoked) !== JSON.stringify(kept.revoked);
      if (changed) {
        kept = { ...kept, event, revoked: choice.revoked };
        writeKept(deps.storage, kept);
      }
      failures = served ? 0 : failures + 1;
    } catch {
      failures += 1;
    } finally {
      lastCheckAt = deps.now();
      ready = true;
      recompute();
      scheduleNextCheck();
    }
  }

  /** Read what was kept, once, before anything is decided. */
  function load(): void {
    if (loaded) return;
    loaded = true;
    kept = readKept(deps.storage);
  }

  function check(): Promise<void> {
    if (inert) return Promise.resolve();
    load();
    checking ??= runCheck().finally(() => {
      checking = null;
    });
    return checking;
  }

  const onReturn = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (deps.now() - lastCheckAt > STALE_MS) void check();
  };

  function start(): void {
    if (running || inert) return;
    running = true;
    load();
    checkTimer = setTimeout(() => void check(), FIRST_CHECK_MS);
    tickTimer = setInterval(recompute, TICK_MS);
    if (typeof window !== "undefined") {
      window.addEventListener("online", onReturn);
      window.addEventListener("focus", onReturn);
      document.addEventListener("visibilitychange", onReturn);
    }
  }

  function stop(): void {
    if (!running) return;
    running = false;
    clearTimeout(checkTimer);
    clearInterval(tickTimer);
    if (typeof window !== "undefined") {
      window.removeEventListener("online", onReturn);
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      start();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop();
      };
    },
    getSnapshot: () => snapshot,
    dismiss(id) {
      const notice = snapshot.notices.find((entry) => entry.id === id);
      if (!notice) return;
      if (notice.severity === "critical") {
        hidden.set(id, deps.now() + HIDE_CRITICAL_MS);
      } else {
        if (kept.dismissed.size >= MAX_DISMISSED) {
          // Make room: the one that expires first goes.
          const first = [...kept.dismissed].sort((a, b) => a[1] - b[1])[0];
          if (first) kept.dismissed.delete(first[0]);
        }
        kept.dismissed.set(id, notice.expires_at);
        writeKept(deps.storage, kept);
      }
      recompute();
    },
    enterShell() {
      shells += 1;
      recompute();
      let left = false;
      return () => {
        if (left) return;
        left = true;
        shells -= 1;
        recompute();
      };
    },
    check,
    describe: () => ({
      inert,
      relay: config.relay,
      mirrors: config.mirrors,
      pinned: { signing: config.keys.signing, recovery: config.keys.recovery },
      audience,
      lastCheckAt: lastCheckAt ? new Date(lastCheckAt).toISOString() : null,
      lastReached,
      refused: lastRefused,
      document: standing
        ? { author: standing.author, createdAt: standing.createdAt, id: standing.event.id, entries: standing.entries.length }
        : null,
      revoked: kept.revoked,
      shown: snapshot.notices.map((notice) => notice.id),
      dismissed: [...kept.dismissed.keys()],
      hidden: [...hidden.keys()],
    }),
  };
}

let appStore: NoticeStore | null = null;

/** The app's one store. Created on first use, so importing this file does nothing. */
export function noticeStore(): NoticeStore {
  if (!appStore) {
    const store = createNoticeStore({
      config: noticeConfig(),
      audience: detectAudience,
      askRelay,
      askMirror,
      storage: typeof localStorage === "undefined" ? null : localStorage,
      now: Date.now,
      random: Math.random,
    });
    // `wiredDebug.notices()`: what this app sees and why. `("check")` asks again first.
    registerDebugCommand("notices", (action) =>
      action === "check" ? store.check().then(() => store.describe()) : store.describe(),
    );
    appStore = store;
  }
  return appStore;
}
