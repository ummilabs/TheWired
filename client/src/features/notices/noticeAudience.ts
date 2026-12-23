/**
 * Which app this is, for matching a notice's target: platform, architecture
 * and version.
 *
 * In the desktop app the answer comes from the native side (`app_build_target`:
 * what the binary was compiled for). The page cannot tell by itself: the macOS
 * webview reports an Intel Mac on Apple silicon, and no webview says which
 * build of the app it is running in. If the command fails, the platform falls
 * back to the user agent and the architecture stays unknown, which keeps this
 * app out of any audience that names one.
 */
import {
  PROJECT_NOTICE_ARCHS,
  type ProjectNoticeArch,
  type ProjectNoticeAudience,
  type ProjectNoticePlatform,
} from "@ishtarservices/shared-types/notices";

type DesktopPlatform = Exclude<ProjectNoticePlatform, "web">;

/** Rust's `std::env::consts::OS` → a notice platform. */
export function platformFromOs(os: unknown): DesktopPlatform | "unknown" {
  return os === "windows" || os === "macos" || os === "linux" ? os : "unknown";
}

/** Rust's `std::env::consts::ARCH` → a notice architecture, or null for one notices cannot name. */
export function archFromRust(arch: unknown): ProjectNoticeArch | null {
  const name = arch === "x86_64" ? "x64" : arch === "aarch64" ? "arm64" : null;
  return name && (PROJECT_NOTICE_ARCHS as readonly string[]).includes(name) ? name : null;
}

export function platformFromUserAgent(userAgent: string): DesktopPlatform | "unknown" {
  // Windows first: nothing else says "Windows", while Android says "Linux".
  if (/Windows/i.test(userAgent)) return "windows";
  if (/Android/i.test(userAgent)) return "unknown";
  if (/Mac OS X|Macintosh/i.test(userAgent)) return "macos";
  if (/Linux|X11/i.test(userAgent)) return "linux";
  return "unknown";
}

function isDesktopApp(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function detectAudience(): Promise<ProjectNoticeAudience> {
  const version = __APP_VERSION__;
  if (!isDesktopApp()) return { platform: "web", arch: null, version };
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const target = await invoke<{ os?: unknown; arch?: unknown }>("app_build_target");
    const platform = platformFromOs(target?.os);
    if (platform !== "unknown") return { platform, arch: archFromRust(target?.arch), version };
  } catch {
    // Fall through: an app that cannot ask still knows its platform.
  }
  return { platform: platformFromUserAgent(navigator.userAgent), arch: null, version };
}
