import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const appWindow = vi.hoisted(() => ({
  setBadgeCount: vi.fn(),
  setOverlayIcon: vi.fn(),
}));
const image = vi.hoisted(() => ({ close: vi.fn() }));
const ImageApi = vi.hoisted(() => ({ new: vi.fn() }));

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => appWindow }));
vi.mock("@tauri-apps/api/image", () => ({ Image: ImageApi }));

import { overlayLabel, setOsBadge } from "../osBadge";

function enterDesktopApp(platform: string) {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
}

/** jsdom has no canvas; give it one that hands back a blank 32×32 bitmap. */
function stubCanvas() {
  const fillText = vi.fn();
  const context = {
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    fillText,
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(32 * 32 * 4) })),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    context as unknown as CanvasRenderingContext2D,
  );
  return { fillText };
}

beforeEach(() => {
  appWindow.setBadgeCount.mockReset().mockResolvedValue(undefined);
  appWindow.setOverlayIcon.mockReset().mockResolvedValue(undefined);
  image.close.mockReset().mockResolvedValue(undefined);
  ImageApi.new.mockReset().mockResolvedValue(image);
});

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
});

describe("setOsBadge", () => {
  it("does nothing in a browser", async () => {
    await setOsBadge(3);

    expect(appWindow.setBadgeCount).not.toHaveBeenCalled();
    expect(appWindow.setOverlayIcon).not.toHaveBeenCalled();
  });

  it.each(["MacIntel", "Linux x86_64"])("sets the count on %s", async (platform) => {
    enterDesktopApp(platform);

    await setOsBadge(3);

    expect(appWindow.setBadgeCount).toHaveBeenCalledWith(3);
    expect(appWindow.setOverlayIcon).not.toHaveBeenCalled();
  });

  it("removes the count at zero", async () => {
    enterDesktopApp("MacIntel");

    await setOsBadge(0);

    expect(appWindow.setBadgeCount).toHaveBeenCalledWith(undefined);
  });

  it("draws the count into a taskbar overlay on Windows and frees the image", async () => {
    enterDesktopApp("Win32");
    const { fillText } = stubCanvas();

    await setOsBadge(4);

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

    await expect(setOsBadge(4)).resolves.toBeUndefined();

    expect(image.close).toHaveBeenCalledTimes(1);
  });

  it("removes the Windows overlay at zero without drawing anything", async () => {
    enterDesktopApp("Win32");

    await setOsBadge(0);

    expect(appWindow.setOverlayIcon).toHaveBeenCalledWith(undefined);
    expect(ImageApi.new).not.toHaveBeenCalled();
  });

  it("leaves the overlay alone when there is no canvas to draw on", async () => {
    enterDesktopApp("Win32");
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

    await setOsBadge(4);

    expect(ImageApi.new).not.toHaveBeenCalled();
    expect(appWindow.setOverlayIcon).not.toHaveBeenCalled();
  });

  it("swallows a platform that has no badge", async () => {
    enterDesktopApp("Linux x86_64");
    appWindow.setBadgeCount.mockRejectedValue(new Error("unsupported"));

    await expect(setOsBadge(2)).resolves.toBeUndefined();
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
