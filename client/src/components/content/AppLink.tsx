import type { MouseEvent } from "react";
import { useInRouterContext, useNavigate } from "react-router-dom";

interface AppLinkProps {
  /** The web URL as written: what the link shows, and what "copy link" copies. */
  url: string;
  /** The in-app route that shows the same thing. */
  path: string;
}

const LINK_CLASS = "text-primary hover:underline break-all";

/**
 * A link to the platform's own web host (a profile, a space, music) that a
 * click opens in the app rather than in a browser tab. A click with a modifier
 * key opens the web page instead, and so does any click outside the router.
 */
export function AppLink(props: AppLinkProps) {
  return useInRouterContext() ? (
    <RoutedAppLink {...props} />
  ) : (
    <a href={props.url} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
      {props.url}
    </a>
  );
}

function RoutedAppLink({ url, path }: AppLinkProps) {
  const navigate = useNavigate();
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    navigate(path);
  };
  return (
    <a href={url} onClick={onClick} rel="noopener noreferrer" className={LINK_CLASS}>
      {url}
    </a>
  );
}
