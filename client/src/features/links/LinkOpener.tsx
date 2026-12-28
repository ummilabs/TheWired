import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { isTauri } from "@/lib/platform";
import { onClickedLink, onOpenedLink } from "./openedLinks";
import { couldLoseText, isArticleEditor, watchTyping } from "./typedText";

/**
 * Goes to what a `nostr:` or `thewired:` link points at: one on the app's own
 * pages, and in the desktop app one clicked in another program. Asks first when
 * something typed could be lost, and shows nothing but that question.
 */
export function LinkOpener() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  /** Where the link leads that waits for an answer. */
  const [asked, setAsked] = useState<string | null>(null);

  // Listening must not stop and start with every change of page.
  const here = useRef({ navigate, pathname });
  useEffect(() => {
    here.current = { navigate, pathname };
  }, [navigate, pathname]);

  useEffect(() => {
    const go = (route: string) => {
      const ask = couldLoseText(here.current.pathname);
      setAsked(ask ? route : null);
      if (!ask) here.current.navigate(route);
    };
    const stop = [
      watchTyping(),
      // The preview in the article editor is there to be looked at.
      onClickedLink((route) => {
        if (!isArticleEditor(here.current.pathname)) go(route);
      }),
    ];
    if (isTauri) stop.push(onOpenedLink(go));
    return () => stop.forEach((end) => end());
  }, []);

  return (
    <ConfirmDialog
      open={asked !== null}
      title="Open the link?"
      body="It leads to another page. What you have typed here and not saved or sent may be lost."
      confirmLabel="Open the link"
      onConfirm={() => navigate(asked!)}
      onClose={() => setAsked(null)}
    />
  );
}
