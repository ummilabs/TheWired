/**
 * The unread count on the app's dock or taskbar icon. Desktop app only.
 *
 * macOS and Linux take a number. Windows has no count on a taskbar button,
 * only a small overlay image, so the count is drawn into one.
 */
import { inDesktopApp } from "./osNotify";

const OVERLAY_SIZE = 32;

function onWindows(): boolean {
  return /Win/.test(navigator.platform);
}

/** What the Windows overlay reads: a taskbar overlay has room for two characters. */
export function overlayLabel(count: number): string {
  return count > 9 ? "9+" : String(count);
}

/** A filled red disc with the count on it, as raw RGBA. Null when there is no canvas. */
function drawOverlay(count: number): Uint8Array | null {
  const canvas = document.createElement("canvas");
  canvas.width = OVERLAY_SIZE;
  canvas.height = OVERLAY_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const half = OVERLAY_SIZE / 2;
  ctx.fillStyle = "#e5484d";
  ctx.beginPath();
  ctx.arc(half, half, half, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "#ffffff";
  ctx.font = `bold ${count > 9 ? 17 : 21}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(overlayLabel(count), half, half + 1);

  return new Uint8Array(ctx.getImageData(0, 0, OVERLAY_SIZE, OVERLAY_SIZE).data.buffer);
}

/** Set the badge to `count`; zero or less removes it. */
export async function setOsBadge(count: number): Promise<void> {
  if (!inDesktopApp()) return;

  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const appWindow = getCurrentWindow();

    if (!onWindows()) {
      await appWindow.setBadgeCount(count > 0 ? count : undefined);
      return;
    }

    if (count <= 0) {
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
