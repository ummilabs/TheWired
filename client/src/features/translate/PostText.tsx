import { useState, type ComponentProps } from "react";
import { RichContent } from "@/components/content/RichContent";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { lazyView } from "@/components/ui/lazyView";
import { isGatedTags } from "@/lib/nostr/gatedTargets";
import { isTauri } from "@/lib/platform";
import type { NostrEvent } from "@/types/nostr";

const TranslateLine = lazyView(() => import("./TranslateLine").then((m) => ({ default: m.TranslateLine })), null);

/**
 * The text of a post, with an offer to translate it below where that is
 * possible. For public posts: one that belongs to a space or is private gets
 * its text and nothing else. What is translated is drawn in place of the
 * content and goes nowhere else.
 */
export function PostText({
  event,
  content,
  className,
  translatable = true,
  ...rest
}: ComponentProps<typeof RichContent> & { event: NostrEvent; className?: string; translatable?: boolean }) {
  const [shown, setShown] = useState<{ text: string; lang?: string } | null>(null);
  return (
    <>
      <div className={className} lang={shown?.lang}>
        <RichContent {...rest} content={shown?.text ?? content} event={event} />
      </div>
      {translatable && isTauri && !isGatedTags(event.tags) && (
        <ErrorBoundary variant="inline" scope="item" label="translate" fallback={null}>
          <TranslateLine id={event.id} content={content} onShow={setShown} />
        </ErrorBoundary>
      )}
    </>
  );
}
