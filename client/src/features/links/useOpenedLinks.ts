import { useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { isTauri } from "@/lib/platform";
import { onClickedLink, onOpenedLink } from "./openedLinks";

/** Goes to what a `nostr:` or `thewired:` link points at: one on the app's own
 *  pages, and in the desktop app one clicked in another program. */
export function useOpenedLinks(): void {
  const navigate = useNavigate();
  // Listening must not stop and start with every route change.
  const navigateRef = useRef(navigate);
  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);

  useEffect(() => {
    const open = (route: string) => navigateRef.current(route);
    const stopClicked = onClickedLink(open);
    const stopOpened = isTauri ? onOpenedLink(open) : undefined;
    return () => {
      stopClicked();
      stopOpened?.();
    };
  }, []);
}
