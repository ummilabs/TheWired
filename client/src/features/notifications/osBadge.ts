/**
 * The attention cue on the app's dock or taskbar icon. Desktop app only.
 *
 * - A count: loud notifications waiting (DMs, mentions, replies, zaps…).
 * - A dot: only quiet ones wait (reactions, subscriptions, busy spaces).
 *
 * macOS shows a count with `setBadgeCount` and the dot as a "•" badge label.
 * Windows has no badge on a taskbar button, only a small overlay image, so
 * the count (or the dot) is drawn into one. Linux takes a count only (the
 * launcher entry API has no dot, and many desktops show no count either).
 *
 * On Windows and Linux the tray icon (there while "keep running in the
 * background" is on) carries the same cue for a window out of sight: a dot,
 * and the count in its tooltip (`background_set_unread`, drawn in Rust).
 */
import type { Attention } from "@/store/slices/notificationSlice";
import { inDesktopApp } from "./osNotify";

const OVERLAY_SIZE = 32;

function onWindows(): boolean {
  return /Win/.test(navigator.platform);
}

function onMacOS(): boolean {
  return /Mac/.test(navigator.platform);
}

/** What the Windows overlay reads: a taskbar overlay has room for two characters. */
export function overlayLabel(count: number): string {
  return count > 9 ? "9+" : String(count);
}

/** A red disc with the count on it, or a small dot when `count` is 0, as raw
 *  RGBA. Null when there is no canvas. */
function drawOverlay(count: number): Uint8Array | null {
  const canvas = document.createElement("canvas");
  canvas.width = OVERLAY_SIZE;
  canvas.height = OVERLAY_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const half = OVERLAY_SIZE / 2;
  ctx.fillStyle = "#e5484d";
  ctx.beginPath();
  ctx.arc(half, half, count > 0 ? half : half / 2, 0, Math.PI * 2);
  ctx.fill();

  if (count > 0) {
    ctx.fillStyle = "#ffffff";
    ctx.font = `bold ${count > 9 ? 17 : 21}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(overlayLabel(count), half, half + 1);
  }

  return new Uint8Array(ctx.getImageData(0, 0, OVERLAY_SIZE, OVERLAY_SIZE).data.buffer);
}

/** Tell the tray icon what waits (Windows and Linux; macOS has no tray). */
async function setTrayUnread({ count, quiet }: Attention): Promise<void> {
  if (onMacOS()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("background_set_unread", { count: Math.max(0, Math.floor(count)), quiet });
  } catch {
    // An app built before the command: no cue on the tray.
  }
}

/** Show `attention` on the icon; nothing waiting removes the cue. */
export async function setOsBadge(attention: Attention): Promise<void> {
  if (!inDesktopApp()) return;
  const { count, quiet } = attention;
  void setTrayUnread(attention);

  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const appWindow = getCurrentWindow();

    if (!onWindows()) {
      if (count > 0) {
        await appWindow.setBadgeCount(count);
      } else if (quiet && onMacOS()) {
        await appWindow.setBadgeLabel("•");
      } else {
        await appWindow.setBadgeCount(undefined);
        if (onMacOS()) await appWindow.setBadgeLabel(undefined);
      }
      return;
    }

    if (count <= 0 && !quiet) {
      await appWindow.setOverlayIcon(undefined);
      return;
    }
    const rgba = drawOverlay(count);
    if (!rgba) return;
    const { Image } = await import("@tauri-apps/api/image");
    const image = await Image.new(rgba, OVERLAY_SIZE, OVERLAY_SIZE);
    try {
      await appWindow.setOverlayIcon(image);
    } finally {
      await image.close();
    }
  } catch {
    // This platform or desktop environment shows no badge.
  }
}
