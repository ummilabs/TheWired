/**
 * Notifications shown by the operating system.
 *
 * The desktop app sends them through the Tauri notification plugin:
 * Notification Center on macOS, toasts on Windows, the D-Bus notification
 * service on Linux. The webview's own `Notification` is not an option there:
 * on macOS it answers a permission request with "denied" and never prompts. In
 * a browser the web `Notification` API is used.
 *
 * `osNotifyMiddleware` is the only caller of `showOsNotification`. To notify,
 * dispatch `addNotification`; do not call this from a feature.
 *
 * Pacing, so a burst (a reconnect after sleep, a busy thread) is not a wall
 * of banners: a group (a thread's replies, an author's posts) shows at most
 * one banner a minute, or one every ten minutes when quiet; past three
 * banners in ten seconds the rest are counted into one "N more" banner. Only
 * a loud notification asks for attention (dock bounce, taskbar flash), once
 * per spell away from the window. The bell and the app icon still count
 * everything.
 *
 * Sound (Settings → Notifications → Sound) is for loud notifications only:
 * the system's sound with the banner, or a short chime from the app when no
 * banner is shown (the window is in front, or banners are off).
 */
import type { InAppNotification, NotificationPreferences } from "@/store/slices/notificationSlice";
import { profileCache } from "@/lib/nostr/profileCache";
import { describeNotification, leadActor, nameOrKey } from "./notificationText";

interface OsBanner {
  /** The in-app notification's id, reported back on click. */
  id: string;
  /** A banner with the same tag replaces the earlier one (browsers only). */
  tag: string;
  title: string;
  body: string;
  /** Loud: may ask for attention and play a sound. */
  loud: boolean;
  sound: boolean;
}

export const BURST_WINDOW_MS = 10_000;
export const BURST_MAX = 3;
export const LOUD_GROUP_GAP_MS = 60_000;
export const QUIET_GROUP_GAP_MS = 10 * 60_000;
const MAX_TRACKED_GROUPS = 200;
/** The id a "N more notifications" banner reports on click: it opens nothing. */
export const SUMMARY_ID = "os-summary";

let recentBanners: number[] = [];
let suppressed = 0;
let summaryTimer: ReturnType<typeof setTimeout> | null = null;
const lastBannerByGroup = new Map<string, number>();

/** Test seam: forget the pacing state. */
export function resetOsPacing(): void {
  recentBanners = [];
  suppressed = 0;
  if (summaryTimer) clearTimeout(summaryTimer);
  summaryTimer = null;
  lastBannerByGroup.clear();
  attentionRequested = false;
  lastChime = 0;
  audio = null;
}

type ClickHandler = (id: string) => void;

/** Key the in-app id travels under, so a click can be traced back to it. */
const CLICK_ID = "wiredNotificationId";

/**
 * How many notifications macOS may keep in Notification Center waiting for a
 * click. While something listens for clicks, the plugin holds a thread and a
 * half-second timer for each one that is neither clicked nor cleared, so the
 * number has to stay small (`os_notifications.rs` has the measurement).
 */
const MAX_WAITING_ON_MACOS = 10;

/** True inside the desktop app's webview, false in a browser. */
export function inDesktopApp(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function onMacOS(): boolean {
  return /Mac/.test(navigator.platform);
}

/**
 * Ask for permission to show OS notifications; resolves true when it is held.
 * The desktop app holds it without asking: there the operating system's own
 * notification settings decide what is shown.
 */
export async function requestOsNotificationPermission(): Promise<boolean> {
  if (inDesktopApp()) {
    try {
      const plugin = await import("@tauri-apps/plugin-notification");
      if (await plugin.isPermissionGranted()) return true;
      return (await plugin.requestPermission()) === "granted";
    } catch {
      return false;
    }
  }

  if (typeof Notification === "undefined") return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  return (await Notification.requestPermission()) === "granted";
}

let clickHandler: ClickHandler | null = null;

/**
 * Call `handler` with a notification's id when the person clicks it in the
 * OS; the app's window is brought forward first. Returns a function that stops
 * listening.
 *
 * Only notifications shown while a handler is registered report their click.
 * Windows reports one only while the toast is still on screen.
 */
export function onOsNotificationClick(handler: ClickHandler): () => void {
  clickHandler = handler;
  let stopped = false;
  let unregister: (() => void) | null = null;

  if (inDesktopApp()) {
    void (async () => {
      try {
        const plugin = await import("@tauri-apps/plugin-notification");
        const listener = await plugin.onAction((event) => {
          // "tap" is the notification itself; anything else is an action button.
          if (event.actionId !== "tap") return;
          const id = event.notification?.extra?.[CLICK_ID];
          if (typeof id !== "string") return;
          void focusAppWindow();
          handler(id);
        });
        const remove = () => void listener.unregister().catch(() => {});
        if (stopped) remove();
        else unregister = remove;
      } catch {
        // The plugin reports no clicks here; a click still activates the app.
      }
    })();
  }

  return () => {
    stopped = true;
    if (clickHandler === handler) clickHandler = null;
    unregister?.();
    unregister = null;
  };
}

/** At most one chime this often, however many notifications arrive. */
export const CHIME_GAP_MS = 2_000;
let lastChime = 0;
let audio: AudioContext | null = null;

/** A short two-note chime, made by the page (no sound file to load). */
function playChime(): void {
  const now = Date.now();
  if (now - lastChime < CHIME_GAP_MS) return;
  lastChime = now;
  const Ctx =
    typeof window === "undefined"
      ? undefined
      : (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
  if (!Ctx) return;
  try {
    audio ??= new Ctx();
    const ctx = audio;
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    const t = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.08, t + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
    gain.connect(ctx.destination);
    for (const [freq, start] of [
      [880, 0],
      [1318.5, 0.09],
    ]) {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, t + start);
      osc.connect(gain);
      osc.start(t + start);
      osc.stop(t + 0.4);
    }
  } catch {
    // No audio output: nothing to play.
  }
}

/** The system sound a loud banner plays, by platform. */
function systemSound(): string {
  if (onMacOS()) return "Glass";
  if (/Win/.test(navigator.platform)) return "IM";
  return "message-new-instant"; // freedesktop sound theme
}

/**
 * Tell the person about an in-app notification outside the app's window: a
 * system banner while the window is not in front (the in-app toast covers
 * the other case) and the pacing above lets it through, and a sound for a
 * loud one when Sound is on.
 */
export function showOsNotification(
  n: InAppNotification,
  prefs?: Partial<Pick<NotificationPreferences, "sound" | "browserNotifications">>,
): void {
  if (typeof document === "undefined") return;
  const loud = !n.quiet;
  const sound = loud && prefs?.sound === true;
  if (document.hasFocus() || prefs?.browserNotifications === false) {
    if (sound) playChime();
    return;
  }
  const now = Date.now();

  if (n.groupKey) {
    const last = lastBannerByGroup.get(n.groupKey);
    const gap = n.quiet ? QUIET_GROUP_GAP_MS : LOUD_GROUP_GAP_MS;
    if (last !== undefined && now - last < gap) return;
    lastBannerByGroup.delete(n.groupKey);
    lastBannerByGroup.set(n.groupKey, now);
    if (lastBannerByGroup.size > MAX_TRACKED_GROUPS) {
      lastBannerByGroup.delete(lastBannerByGroup.keys().next().value as string);
    }
  }

  recentBanners = recentBanners.filter((t) => now - t < BURST_WINDOW_MS);
  if (recentBanners.length >= BURST_MAX) {
    suppressed += 1;
    summaryTimer ??= setTimeout(showSummary, BURST_WINDOW_MS);
    return;
  }
  recentBanners.push(now);

  const actor = leadActor(n);
  const profile = actor ? profileCache.getCached(actor) : null;
  const text = describeNotification(n, nameOrKey(profile?.display_name || profile?.name, actor));
  deliver({
    id: n.id,
    tag: n.groupKey ?? n.id,
    title: text.title,
    body: text.body,
    loud,
    sound,
  });
}

function showSummary(): void {
  summaryTimer = null;
  const count = suppressed;
  suppressed = 0;
  if (count === 0 || typeof document === "undefined" || document.hasFocus()) return;
  deliver({
    id: SUMMARY_ID,
    tag: SUMMARY_ID,
    title: count === 1 ? "1 more notification" : `${count} more notifications`,
    body: "Open The Wired to see them.",
    loud: false,
    sound: false,
  });
}

function deliver(banner: OsBanner): void {
  if (inDesktopApp()) {
    void showInDesktopApp(banner);
    return;
  }

  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    const shown = new Notification(banner.title, {
      body: banner.body,
      icon: "/favicon.svg",
      tag: banner.tag,
      silent: !banner.sound,
    });
    shown.onclick = () => {
      window.focus();
      shown.close();
      clickHandler?.(banner.id);
    };
  } catch {
    // Some browsers only allow notifications from a service worker.
  }
}

async function showInDesktopApp({ id, title, body, loud, sound }: OsBanner): Promise<void> {
  try {
    const plugin = await import("@tauri-apps/plugin-notification");
    if (!(await plugin.isPermissionGranted())) return;
    plugin.sendNotification({
      title,
      body,
      extra: { [CLICK_ID]: id },
      // Without a sound name the banner is silent on macOS and Windows.
      ...(sound ? { sound: systemSound() } : null),
    });
  } catch {
    return;
  }
  settleOnFocus();
  void trimDelivered(MAX_WAITING_ON_MACOS);
  if (loud && !attentionRequested) {
    attentionRequested = true;
    await requestAttention();
  }
}

/**
 * macOS only: remove this app's notifications from Notification Center except
 * the `keep` newest. The plugin cannot remove a shown notification there.
 */
async function trimDelivered(keep: number): Promise<void> {
  if (!onMacOS()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("os_notifications_trim", { keep });
  } catch {
    // Nothing to trim, or the command is unavailable.
  }
}

let awaitingFocus = false;
/** Attention was asked for since the window last had focus. */
let attentionRequested = false;

/**
 * Once the window has focus again, what was raised while it was away is
 * settled: the attention request is withdrawn (not every Linux window manager
 * does that by itself) and macOS's Notification Center is cleared of this
 * app's notifications, which the bell still lists.
 */
function settleOnFocus(): void {
  if (awaitingFocus) return;
  awaitingFocus = true;
  window.addEventListener(
    "focus",
    () => {
      awaitingFocus = false;
      attentionRequested = false;
      void withdrawAttention();
      void trimDelivered(0);
    },
    { once: true },
  );
}

/** Bounce the dock icon once (macOS) or flash the taskbar button (Windows, Linux). */
async function requestAttention(): Promise<void> {
  try {
    const { getCurrentWindow, UserAttentionType } = await import("@tauri-apps/api/window");
    await getCurrentWindow().requestUserAttention(UserAttentionType.Informational);
  } catch {
    // No attention request on this platform.
  }
}

async function withdrawAttention(): Promise<void> {
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().requestUserAttention(null);
  } catch {
    // Nothing to withdraw.
  }
}

/** Bring the app's window to the front, wherever it was left. */
async function focusAppWindow(): Promise<void> {
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const appWindow = getCurrentWindow();
    await appWindow.show().catch(() => {});
    await appWindow.unminimize().catch(() => {});
    await appWindow.setFocus().catch(() => {});
  } catch {
    // Clicking the notification activates the app on most systems anyway.
  }
}
