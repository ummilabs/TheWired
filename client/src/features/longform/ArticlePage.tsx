import { useEffect, useRef, useState } from "react";
import { useParams, useNavigate } from "react-router-dom";
import * as nip19 from "nostr-tools/nip19";
import { useAppSelector } from "@/store/hooks";
import { Spinner } from "@/components/ui/Spinner";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { ArticleReader } from "./ArticleReader";
import { useArticle } from "./useArticle";
import { buildDeletionEvent } from "@/lib/nostr/eventBuilder";
import { signAndPublish } from "@/lib/nostr/publish";

/** Route component for `/article/:id` — accepts a hex event id or an naddr/nevent/note. */
export function ArticlePage() {
  const { id = "" } = useParams<{ id: string }>();
  // Keyed, so that a link to another article does not leave the question about
  // deleting this one open over it.
  return <Article key={id} id={id} />;
}

function Article({ id }: { id: string }) {
  const navigate = useNavigate();
  const myPubkey = useAppSelector((s) => s.identity.pubkey);
  const spaces = useAppSelector((s) => s.spaces.list);
  const { article, raw, loading, notFound } = useArticle(id);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // A remote signer can take minutes to answer. A link may have led to another
  // page by then, and that one is not the one to go back from.
  const isShown = useRef(false);
  useEffect(() => {
    isShown.current = true;
    return () => {
      isShown.current = false;
    };
  }, []);

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Spinner size="lg" />
      </div>
    );
  }

  if (notFound || !article) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="text-sm text-muted">This article could not be found.</p>
        <button
          onClick={() => navigate(-1)}
          className="rounded-lg bg-surface-hover px-4 py-2 text-sm text-heading hover:bg-surface-hover/80"
        >
          Go back
        </button>
      </div>
    );
  }

  const isAuthor = !!myPubkey && article.pubkey === myPubkey;
  const naddr = nip19.naddrEncode({
    kind: 30023,
    pubkey: article.pubkey,
    identifier: article.dTag,
    relays: [],
  });

  const handleDelete = async () => {
    if (!myPubkey) return;
    // Space-exclusive articles live on the space host relay — delete them there.
    const hTag = raw?.tags.find((t) => t[0] === "h")?.[1];
    const host = hTag ? spaces.find((s) => s.id === hTag)?.hostRelay : undefined;
    const addr = `30023:${article.pubkey}:${article.dTag}`;
    const unsigned = buildDeletionEvent(myPubkey, { addressableIds: [addr] });
    await signAndPublish(unsigned, host ? [host] : undefined);
    if (isShown.current) navigate(-1);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <ArticleReader
        article={article}
        onBack={() => navigate(-1)}
        onEdit={isAuthor ? () => navigate(`/write/${naddr}`) : undefined}
        onDelete={isAuthor ? () => setConfirmDelete(true) : undefined}
      />

      <ConfirmDialog
        open={confirmDelete}
        title={`Delete "${article.title.trim() || "Untitled"}"?`}
        body="This publishes a deletion request to relays. It can't be guaranteed to remove every copy, but compliant relays and clients will drop it."
        confirmLabel="Delete article"
        danger
        onConfirm={handleDelete}
        onClose={() => setConfirmDelete(false)}
      />
    </div>
  );
}
