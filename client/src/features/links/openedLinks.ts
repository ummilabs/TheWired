import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { routeForLink } from "./linkRoute";

type Open = (route: string) => void;

/** Keep in step with `LINK_WAITING_EVENT` in `src-tauri/src/links.rs`. */
const LINK_WAITING_EVENT = "link:waiting";

async function openWaitingLink(open: Open): Promise<void> {
  const link = await invoke<string | null>("link_take");
  const route = link && routeForLink(link);
  if (route) open(route);
}

/**
 * Calls `open` with the route of each link that is clicked in another program
 * (desktop app only). A link waits on the native side until it is asked for
 * here, so the one that started the app, and one clicked while nobody was
 * signed in, are opened too. Returns a function that stops listening.
 */
export function onOpenedLink(open: Open): () => void {
  let stopped = false;
  let unlisten: (() => void) | undefined;
  const take = () => openWaitingLink(open).catch((err) => console.warn("[links]", err));

  // Listening comes first: a link that arrives between the two is not missed.
  void listen(LINK_WAITING_EVENT, take).then(
    (stop) => {
      if (stopped) return stop();
      unlisten = stop;
      void take();
    },
    (err) => console.warn("[links]", err),
  );
  return () => {
    stopped = true;
    unlisten?.();
  };
}

/**
 * Calls `open` with the route of each `nostr:` link that is clicked inside the
 * app: in an article, in an AI answer. A browser would look for another program
 * that takes them, and the desktop app drops them. Returns a function that
 * stops listening.
 */
export function onClickedLink(open: Open): () => void {
  const clicked = (event: MouseEvent) => {
    const anchor = (event.target as Element).closest?.("a");
    // In the article editor a click places the cursor.
    if (!anchor || anchor.isContentEditable) return;
    const route = routeForLink(anchor.getAttribute("href") ?? "");
    if (!route) return;
    event.preventDefault();
    // What the link is in (a card, a row) may open something of its own.
    event.stopPropagation();
    open(route);
  };
  document.addEventListener("click", clicked, true);
  return () => document.removeEventListener("click", clicked, true);
}
