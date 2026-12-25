import type { MouseEvent, ReactNode } from "react";
import { useInRouterContext, useNavigate } from "react-router-dom";
import { APP_LINK_ATTR } from "@/hooks/useExternalLinkHandler";

interface AppLinkProps {
  /** The web URL as written: what the link shows, and what "copy link" copies. */
  url: string;
  /** The in-app route that shows the same thing. */
  path: string;
  /** Shown in place of the URL (a markdown link's label); the URL moves to the tooltip. */
  children?: ReactNode;
}

const LINK_CLASS = "text-primary light:text-primary-soft hover:underline break-all";

/**
 * A link to the platform's own web host (a profile, a space, music) that a
 * click opens in the app rather than in a browser tab. A click with a modifier
 * key opens the web page instead, and so does any click outside the router.
 *
 * In the desktop app the global external-link handler sees the web href first
 * (it listens in the capture phase): `APP_LINK_ATTR` tells it to leave a plain
 * click to this component, and it sends a modifier click to the system browser.
 */
export function AppLink(props: AppLinkProps) {
  return useInRouterContext() ? (
    <RoutedAppLink {...props} />
  ) : (
    <a
      href={props.url}
      title={props.children ? props.url : undefined}
      dir={props.children ? undefined : "ltr"}
      target="_blank"
      rel="noopener noreferrer"
      className={LINK_CLASS}
    >
      {props.children ?? props.url}
    </a>
  );
}

function RoutedAppLink({ url, path, children }: AppLinkProps) {
  const navigate = useNavigate();
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      // Web context only: in the desktop app the link handler has taken it.
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    navigate(path);
  };
  const marker = { [APP_LINK_ATTR]: "" };
  return (
    <a
      href={url}
      title={children ? url : undefined}
      // An address is set apart from the text around it, as in `RichContent`.
      dir={children ? undefined : "ltr"}
      onClick={onClick}
      rel="noopener noreferrer"
      className={LINK_CLASS}
      {...marker}
    >
      {children ?? url}
    </a>
  );
}
