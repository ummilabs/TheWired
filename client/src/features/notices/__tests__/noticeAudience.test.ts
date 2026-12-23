import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { detectAudience } from "../noticeAudience";

const win = window as unknown as Record<string, unknown>;

afterEach(() => {
  delete win.__TAURI_INTERNALS__;
  invoke.mockReset();
  vi.restoreAllMocks();
});

describe("detectAudience", () => {
  it("in a browser: the web platform, no architecture, the built version, and no native call", async () => {
    await expect(detectAudience()).resolves.toEqual({ platform: "web", arch: null, version: __APP_VERSION__ });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("in the desktop app: what the binary was built for", async () => {
    win.__TAURI_INTERNALS__ = {};
    invoke.mockResolvedValue({ os: "windows", arch: "x86_64" });
    await expect(detectAudience()).resolves.toEqual({ platform: "windows", arch: "x64", version: __APP_VERSION__ });
    expect(invoke).toHaveBeenCalledWith("app_build_target");

    invoke.mockResolvedValue({ os: "macos", arch: "aarch64" });
    await expect(detectAudience()).resolves.toMatchObject({ platform: "macos", arch: "arm64" });
  });

  it("an architecture notices cannot name stays unknown", async () => {
    win.__TAURI_INTERNALS__ = {};
    invoke.mockResolvedValue({ os: "linux", arch: "riscv64" });
    await expect(detectAudience()).resolves.toMatchObject({ platform: "linux", arch: null });
  });

  it("when the native side cannot be asked: the platform from the user agent, the architecture unknown", async () => {
    win.__TAURI_INTERNALS__ = {};
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/131");
    invoke.mockRejectedValue(new Error("not allowed by ACL"));
    await expect(detectAudience()).resolves.toEqual({ platform: "windows", arch: null, version: __APP_VERSION__ });

    invoke.mockResolvedValue({ os: "plan9", arch: "x86_64" });
    await expect(detectAudience()).resolves.toEqual({ platform: "windows", arch: null, version: __APP_VERSION__ });
  });
});
