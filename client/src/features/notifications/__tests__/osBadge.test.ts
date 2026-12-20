import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const appWindow = vi.hoisted(() => ({
  setBadgeCount: vi.fn(),
  setBadgeLabel: vi.fn(),
  setOverlayIcon: vi.fn(),
}));
const image = vi.hoisted(() => ({ close: vi.fn() }));
const ImageApi = vi.hoisted(() => ({ new: vi.fn() }));

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => appWindow }));
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/image", () => ({ Image: ImageApi }));

import { overlayLabel, setOsBadge } from "../osBadge";

const loud = (count: number) => ({ count, quiet: false });
const NOTHING = { count: 0, quiet: false };
const ONLY_QUIET = { count: 0, quiet: true };

function enterDesktopApp(platform: string) {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
}

/** jsdom has no canvas; give it one that hands back a blank 32×32 bitmap. */
function stubCanvas() {
  const fillText = vi.fn();
  const arc = vi.fn();
  const context = {
    beginPath: vi.fn(),
    arc,
    fill: vi.fn(),
    fillText,
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(32 * 32 * 4) })),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    context as unknown as CanvasRenderingContext2D,
  );
  return { fillText, arc };
}

beforeEach(() => {
  appWindow.setBadgeCount.mockReset().mockResolvedValue(undefined);
  appWindow.setBadgeLabel.mockReset().mockResolvedValue(undefined);
  appWindow.setOverlayIcon.mockReset().mockResolvedValue(undefined);
  image.close.mockReset().mockResolvedValue(undefined);
  ImageApi.new.mockReset().mockResolvedValue(image);
  invoke.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
});

describe("setOsBadge", () => {
  it("does nothing in a browser", async () => {
    await setOsBadge(loud(3));

    expect(appWindow.setBadgeCount).not.toHaveBeenCalled();
    expect(appWindow.setOverlayIcon).not.toHaveBeenCalled();
  });

  it.each(["MacIntel", "Linux x86_64"])("sets the count on %s", async (platform) => {
    enterDesktopApp(platform);

    await setOsBadge(loud(3));

    expect(appWindow.setBadgeCount).toHaveBeenCalledWith(3);
    expect(appWindow.setOverlayIcon).not.toHaveBeenCalled();
  });

  it("removes the count and the dot when nothing waits", async () => {
    enterDesktopApp("MacIntel");

    await setOsBadge(NOTHING);

    expect(appWindow.setBadgeCount).toHaveBeenCalledWith(undefined);
    expect(appWindow.setBadgeLabel).toHaveBeenCalledWith(undefined);
  });

  it("shows a dot label on macOS when only quiet notifications wait", async () => {
    enterDesktopApp("MacIntel");

    await setOsBadge(ONLY_QUIET);

    expect(appWindow.setBadgeLabel).toHaveBeenCalledWith("•");
    expect(appWindow.setBadgeCount).not.toHaveBeenCalled();
  });

  it("shows the count, not a dot, when loud and quiet notifications both wait", async () => {
    enterDesktopApp("MacIntel");

    await setOsBadge({ count: 2, quiet: true });

    expect(appWindow.setBadgeCount).toHaveBeenCalledWith(2);
    expect(appWindow.setBadgeLabel).not.toHaveBeenCalled();
  });

  it("shows nothing on Linux for quiet-only (the launcher has no dot; the tray shows it)", async () => {
    enterDesktopApp("Linux x86_64");

    await setOsBadge(ONLY_QUIET);

    expect(appWindow.setBadgeCount).toHaveBeenCalledWith(undefined);
    expect(appWindow.setBadgeLabel).not.toHaveBeenCalled();
  });

  it("draws a small dot without a number into the Windows overlay for quiet-only", async () => {
    enterDesktopApp("Win32");
    const { fillText, arc } = stubCanvas();

    await setOsBadge(ONLY_QUIET);

    expect(fillText).not.toHaveBeenCalled();
    expect(arc).toHaveBeenCalledWith(16, 16, 8, 0, Math.PI * 2);
    expect(appWindow.setOverlayIcon).toHaveBeenCalledWith(image);
  });

  it("draws the count into a taskbar overlay on Windows and frees the image", async () => {
    enterDesktopApp("Win32");
    const { fillText } = stubCanvas();

    await setOsBadge(loud(4));

    expect(fillText).toHaveBeenCalledWith("4", 16, 17);
    expect(ImageApi.new).toHaveBeenCalledTimes(1);
    const [rgba, width, height] = ImageApi.new.mock.calls[0];
    expect(rgba).toBeInstanceOf(Uint8Array);
    expect(rgba).toHaveLength(32 * 32 * 4);
    expect([width, height]).toEqual([32, 32]);
    expect(appWindow.setOverlayIcon).toHaveBeenCalledWith(image);
    expect(image.close).toHaveBeenCalledTimes(1);
    expect(appWindow.setBadgeCount).not.toHaveBeenCalled();
  });

  it("frees the image even when Windows refuses the overlay", async () => {
    enterDesktopApp("Win32");
    stubCanvas();
    appWindow.setOverlayIcon.mockRejectedValue(new Error("refused"));

    await expect(setOsBadge(loud(4))).resolves.toBeUndefined();

    expect(image.close).toHaveBeenCalledTimes(1);
  });

  it("removes the Windows overlay at zero without drawing anything", async () => {
    enterDesktopApp("Win32");

    await setOsBadge(NOTHING);

    expect(appWindow.setOverlayIcon).toHaveBeenCalledWith(undefined);
    expect(ImageApi.new).not.toHaveBeenCalled();
  });

  it("leaves the overlay alone when there is no canvas to draw on", async () => {
    enterDesktopApp("Win32");
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

    await setOsBadge(loud(4));

    expect(ImageApi.new).not.toHaveBeenCalled();
    expect(appWindow.setOverlayIcon).not.toHaveBeenCalled();
  });

  it("swallows a platform that has no badge", async () => {
    enterDesktopApp("Linux x86_64");
    appWindow.setBadgeCount.mockRejectedValue(new Error("unsupported"));

    await expect(setOsBadge(loud(2))).resolves.toBeUndefined();
  });
});

describe("the tray icon", () => {
  it.each(["Win32", "Linux x86_64"])("is told what waits on %s", async (platform) => {
    enterDesktopApp(platform);
    stubCanvas();
    await setOsBadge({ count: 3, quiet: true });
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("background_set_unread", { count: 3, quiet: true }),
    );
  });

  it("is not asked about on macOS (no tray) or in a browser", async () => {
    enterDesktopApp("MacIntel");
    await setOsBadge(loud(2));
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    await setOsBadge(loud(2));
    await Promise.resolve();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does without when the app has no such command", async () => {
    enterDesktopApp("Linux x86_64");
    invoke.mockRejectedValue(new Error("unknown command"));
    await expect(setOsBadge(loud(1))).resolves.toBeUndefined();
  });
});

describe("overlayLabel", () => {
  it("caps at two characters", () => {
    expect(overlayLabel(1)).toBe("1");
    expect(overlayLabel(9)).toBe("9");
    expect(overlayLabel(10)).toBe("9+");
    expect(overlayLabel(250)).toBe("9+");
  });
});
