import { useEffect } from "react";

const isTauri =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Schemes the system opener may receive. Matches the opener plugin's default
 *  URL scope (http/https/mailto); nothing else leaves the app this way. */
const OPENER_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/**
 * Decide what a click on `href` (resolved against the current document) should
 * do inside the privileged webview:
 *  - `inapp`: same-origin → leave it to the router / browser default.
 *  - `open`:  a different origin with an opener-safe scheme → system browser.
 *  - `block`: anything else (javascript:, nostr:, file:, unparsable) → cancel.
 *    What a `nostr:` link points at is opened by `features/links/openedLinks.ts`,
 *    which listens for the same click.
 * Pure, so it is unit-testable without a DOM event.
 */
export function classifyLink(
  href: string,
  base: string = window.location.href,
): { action: "inapp" } | { action: "open"; url: string } | { action: "block" } {
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return { action: "block" };
  }
  if (url.origin === new URL(base).origin && url.origin !== "null") {
    return { action: "inapp" };
  }
  if (OPENER_SCHEMES.has(url.protocol)) return { action: "open", url: url.href };
  return { action: "block" };
}

/**
 * Marks an anchor to a page the app shows itself (`AppLink`: a profile, space
 * or music link on the platform's own web host). Its href is the web URL, but
 * a plain click is the component's to handle: it navigates in the app, so the
 * interceptor below only keeps the webview from following the href. A click
 * with a modifier key asks for the web page and goes to the system browser
 * like any other external link.
 */
export const APP_LINK_ATTR = "data-app-link";

function hasModifier(e: MouseEvent): boolean {
  return e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;
}

/**
 * Global click interceptor for the Tauri webview: any anchor whose RESOLVED
 * origin differs from the app's is external and never navigates the privileged
 * window — http(s)/mailto go to the system browser, everything else is dropped.
 * (The Rust `on_navigation` guard is the backstop for non-anchor navigations.)
 * An `APP_LINK_ATTR` anchor clicked without a modifier is left to its own
 * handler (and never followed), and so is a button in any link. In web context
 * this is a no-op.
 */
export function useExternalLinkHandler() {
  useEffect(() => {
    if (!isTauri) return;

    const handler = async (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      const anchor = target.closest("a");
      if (!anchor) return;

      const href = anchor.getAttribute("href");
      if (!href) return;

      // A picture that waits for a click can be the label of a link: that click is for its button.
      const onButton = anchor.contains(target.closest("button"));
      if (onButton || (anchor.hasAttribute(APP_LINK_ATTR) && !hasModifier(e))) {
        // Capture runs before React's handlers: stopping the event here would keep the
        // button or AppLink from acting. Only the webview's own follow is cancelled.
        e.preventDefault();
        return;
      }

      const decision = classifyLink(href);
      if (decision.action === "inapp") return;

      e.preventDefault();
      e.stopPropagation();
      if (decision.action === "block") return;

      try {
        const { openUrl } = await import("@tauri-apps/plugin-opener");
        await openUrl(decision.url);
      } catch (err) {
        console.error("Failed to open URL:", err);
      }
    };

    document.addEventListener("click", handler, true);
    return () => document.removeEventListener("click", handler, true);
  }, []);
}
