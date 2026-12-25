import { isFrameUrl, type EmbedMatch } from "@/lib/content/embedPatterns";

interface EmbedFrameProps {
  embed: EmbedMatch;
  title: string;
  className: string;
  onError: () => void;
}

/**
 * The app's one `<iframe>`: a player from a known host, over https, that can
 * not navigate the app or submit forms.
 *
 * `allow-same-origin` lets the frame be its own site (its own storage and
 * API), never ours, because only hosts from the list get here. All four
 * players need it. Without it YouTube, X and TikTok stay blank and Spotify
 * shows a play button that does nothing (checked 2026-12-23).
 * YouTube also needs the referrer, or it answers "Error 153".
 */
export function EmbedFrame({ embed, title, className, onError }: EmbedFrameProps) {
  if (!isFrameUrl(embed.embedUrl)) return null;
  return (
    <iframe
      src={embed.embedUrl}
      title={title}
      className={className}
      sandbox="allow-scripts allow-same-origin allow-popups"
      referrerPolicy="strict-origin-when-cross-origin"
      loading="lazy"
      allowFullScreen
      allow="autoplay; encrypted-media; fullscreen"
      onError={onError}
    />
  );
}
