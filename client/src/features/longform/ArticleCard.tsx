import { useMemo, type ReactNode } from "react";
import { BookOpen } from "lucide-react";
import type { LongFormArticle } from "../../types/media";
import { ContentWarning } from "../../components/content/ContentWarning";
import { Muted } from "../../components/content/Muted";
import { TimeAgo } from "../../components/ui/TimeAgo";
import { formatRelativeVerbose } from "../../hooks/useRelativeTime";
import { useAppSetting } from "../settings/useAppSetting";
import { articleEvent } from "./useLongForm";

interface ArticleCardProps {
  article: LongFormArticle;
  onClick?: () => void;
  /** Goes under the card. Hidden with it when its author is blocked. */
  children?: ReactNode;
}

export function ArticleCard({ article, onClick, children }: ArticleCardProps) {
  // The card opens the article: with click-to-load its picture waits for that.
  const autoLoad = useAppSetting("autoLoadMedia");
  const event = useMemo(() => articleEvent(article), [article]);

  return (
    <Muted event={event}>
      <ContentWarning event={event}>
        <button
          onClick={onClick}
          className="flex w-full card-glass p-5 rounded-xl gap-5 text-left transition-all duration-150 hover-lift"
        >
          {article.image && autoLoad ? (
            <img
              src={article.image}
              alt={article.title}
              className="h-24 w-36 shrink-0 rounded-md object-cover"
            />
          ) : (
            <div className="flex h-24 w-36 shrink-0 items-center justify-center rounded-md bg-card-hover">
              <BookOpen size={24} className="text-faint" />
            </div>
          )}

          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-heading">{article.title}</h3>
            {article.summary && (
              <p className="mt-1 line-clamp-2 text-xs text-soft">
                {article.summary}
              </p>
            )}
            <div className="mt-2 flex items-center gap-2">
              {!!article.publishedAt && (
                <span className="text-xs text-muted">
                  <TimeAgo at={article.publishedAt} format={formatRelativeVerbose} />
                </span>
              )}
              {article.hashtags.slice(0, 3).map((tag) => (
                <span
                  key={tag}
                  className="rounded-full bg-primary/10 px-1.5 py-0.5 text-xs text-primary-soft"
                >
                  #{tag}
                </span>
              ))}
            </div>
          </div>
        </button>
      </ContentWarning>
      {children}
    </Muted>
  );
}
