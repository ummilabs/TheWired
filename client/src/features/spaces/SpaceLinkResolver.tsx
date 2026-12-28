import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { Spinner } from "@/components/ui/Spinner";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import { previewDiscoverSpace, setSidebarMode } from "@/store/slices/uiSlice";
import { setLastChannel } from "@/lib/db/lastChannelCache";
import { getSpace } from "@/lib/api/spaces";
import { parseDiscoverSpaces } from "@/lib/api/discover";
import { loadChannelLayout } from "@/store/thunks/channelLayout";
import { isBackendBacked } from "./spaceType";
import { useSpace } from "./useSpace";

/** How long a link waits for the space's channel list before it opens anyway. */
const LIST_WAIT_MS = 4_000;

/**
 * `/space/:spaceId[/channel/:channelId]`: a space link from content
 * (thewired.app or soot.win) opened inside the app. A member lands in the
 * space, on the linked channel when it has one, else where they last were;
 * anyone else gets the Discover preview, with its Join button. A space the
 * backend won't describe (private, or gone) says so.
 */
export function SpaceLinkResolver() {
  const { spaceId, channelId } = useParams<{ spaceId: string; channelId?: string }>();
  const navigate = useNavigate();
  const dispatch = useAppDispatch();
  const { selectSpace } = useSpace();
  const mine = useAppSelector((s) => (spaceId ? s.spaces.list.find((x) => x.id === spaceId) : undefined));
  const channels = useAppSelector((s) => (spaceId ? s.spaces.channels[spaceId] : undefined));
  const [missing, setMissing] = useState(false);
  const key = `${spaceId}/${channelId ?? ""}`;
  // One resolution per link: selecting the space changes the state read above.
  const handled = useRef<string | null>(null);

  // The channel list here can be older than the linked channel, or not loaded
  // yet: when it lacks the channel, the current one is asked for, once.
  const listed = !!channelId && !!channels?.some((c) => c.id === channelId);
  const [asked, setAsked] = useState<string | null>(null);
  const asking = !!channelId && !listed && !!mine && isBackendBacked(mine) && asked !== key;

  useEffect(() => {
    if (!asking || !spaceId) return;
    let current = true;
    const answered = () => {
      if (current) setAsked(key);
    };
    dispatch(loadChannelLayout(spaceId)).then(answered, answered);
    const timer = setTimeout(answered, LIST_WAIT_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [asking, spaceId, key, dispatch]);

  useEffect(() => {
    if (!spaceId) {
      setMissing(true);
      return;
    }
    if (asking || handled.current === key) return;
    handled.current = key;

    if (mine) {
      // selectSpace restores the space's last channel: make that the linked
      // one, if the space has it.
      if (listed) setLastChannel(spaceId, channelId);
      dispatch(setSidebarMode("spaces"));
      selectSpace(spaceId);
      navigate("/", { replace: true });
      return;
    }

    let cancelled = false;
    setMissing(false);
    getSpace(spaceId)
      .then((res) => {
        if (cancelled) return;
        const [preview] = parseDiscoverSpaces([res.data]);
        if (!preview) {
          setMissing(true);
          return;
        }
        dispatch(previewDiscoverSpace(preview));
        navigate("/discover", { replace: true });
      })
      .catch(() => {
        if (!cancelled) setMissing(true);
      });
    return () => {
      cancelled = true;
      handled.current = null;
    };
  }, [spaceId, channelId, key, mine, listed, asking, dispatch, navigate, selectSpace]);

  if (!missing) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Spinner size="lg" />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-3 border-b border-border px-4 py-3">
        <button
          onClick={() => navigate(-1)}
          aria-label="Back"
          className="rounded-full p-1.5 text-muted hover:text-heading hover:bg-surface-hover transition-colors"
        >
          <ArrowLeft size={18} />
        </button>
        <h2 className="text-lg font-semibold text-heading">Space</h2>
      </div>
      <div className="flex flex-col items-center gap-3 py-16 text-center">
        <p className="text-sm text-muted">This space is private or no longer exists.</p>
        <p className="max-w-sm text-xs text-muted">If you were sent an invite link, open that instead.</p>
        <button
          onClick={() => navigate(-1)}
          className="rounded-lg bg-surface-hover px-4 py-2 text-sm text-heading hover:bg-surface-hover/80 transition-colors"
        >
          Go back
        </button>
      </div>
    </div>
  );
}
