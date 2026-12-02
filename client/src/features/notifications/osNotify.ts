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
 */

export interface OsNotification {
  /** The in-app notification's id. A browser replaces an earlier one with the same id. */
  id: string;
  title: string;
  body: string;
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

/**
 * Show an OS notification, unless the app's window has focus: the in-app
 * toast already covers that case.
 */
export function showOsNotification(notification: OsNotification): void {
  if (typeof document === "undefined" || document.hasFocus()) return;

  if (inDesktopApp()) {
    void showInDesktopApp(notification);
    return;
  }

  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    const shown = new Notification(notification.title, {
      body: notification.body,
      icon: "/favicon.svg",
      tag: notification.id,
    });
    shown.onclick = () => {
      window.focus();
      shown.close();
      clickHandler?.(notification.id);
    };
  } catch {
    // Some browsers only allow notifications from a service worker.
  }
}

async function showInDesktopApp({ id, title, body }: OsNotification): Promise<void> {
  try {
    const plugin = await import("@tauri-apps/plugin-notification");
    if (!(await plugin.isPermissionGranted())) return;
    plugin.sendNotification({ title, body, extra: { [CLICK_ID]: id } });
  } catch {
    return;
  }
  settleOnFocus();
  void trimDelivered(MAX_WAITING_ON_MACOS);
  await requestAttention();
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
