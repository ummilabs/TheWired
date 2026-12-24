import { useCallback, useState } from "react";
import { X, Plus } from "lucide-react";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import { Toggle } from "@/components/ui/Toggle";
import { Avatar } from "@/components/ui/Avatar";
import { useProfile } from "../profile/useProfile";
import { useUnblock } from "@/hooks/useUnblock";
import {
  setShowReplies,
  setShowReposts,
  unhideAccount,
} from "@/store/slices/feedPrefsSlice";
import { persistCurrentFeedPrefs } from "./feedPrefsPersistence";
import type { MuteEntry } from "@/store/slices/identitySlice";
import { setMuted } from "../mutes/setMuted";
import {
  switchFriendsFeedChannel,
  refreshFriendsFeed,
} from "@/lib/nostr/groupSubscriptions";

function SectionHeader({ title }: { title: string }) {
  return (
    <div className="border-t border-border px-4 pb-1 pt-2.5 label-caps">
      {title}
    </div>
  );
}

const ROW_ACTION =
  "rounded-md px-2 py-0.5 text-xs text-soft transition-colors hover:bg-card hover:text-heading";

function AccountRow({
  pubkey,
  actionLabel,
  onAction,
}: {
  pubkey: string;
  actionLabel: string;
  onAction: () => void;
}) {
  const { profile } = useProfile(pubkey);
  const name =
    profile?.display_name || profile?.name || pubkey.slice(0, 8) + "...";
  return (
    <div className="flex items-center gap-2 px-4 py-1.5">
      <Avatar src={profile?.picture} alt={name} size="sm" />
      <span className="min-w-0 flex-1 truncate text-sm text-body">{name}</span>
      <button onClick={onAction} className={ROW_ACTION}>
        {actionLabel}
      </button>
    </div>
  );
}

function MutedAccountRow({ pubkey }: { pubkey: string }) {
  return <AccountRow pubkey={pubkey} actionLabel="Unmute" onAction={useUnblock(pubkey)} />;
}

function HiddenAccountRow({ pubkey }: { pubkey: string }) {
  const dispatch = useAppDispatch();
  const onUnhide = useCallback(() => {
    dispatch(unhideAccount(pubkey));
    persistCurrentFeedPrefs();
  }, [dispatch, pubkey]);
  return <AccountRow pubkey={pubkey} actionLabel="Unhide" onAction={onUnhide} />;
}

export function FeedPrefsPanel({ channelType }: { channelType: string }) {
  const dispatch = useAppDispatch();
  const showReplies = useAppSelector((s) => s.feedPrefs.showReplies);
  const showReposts = useAppSelector((s) => s.feedPrefs.showReposts);
  const hiddenPubkeys = useAppSelector((s) => s.feedPrefs.hiddenPubkeys);
  const muteList = useAppSelector((s) => s.identity.muteList);
  const [wordInput, setWordInput] = useState("");

  const ofType = (type: MuteEntry["type"]) => muteList.filter((m) => m.type === type).map((m) => m.value);
  const mutedPubkeys = ofType("pubkey");
  const mutedThreads = ofType("event");
  const mutedWords = muteList.filter((m) => m.type === "word" || m.type === "tag");

  const handleRepliesChange = useCallback(
    (on: boolean) => {
      dispatch(setShowReplies(on));
      persistCurrentFeedPrefs();
    },
    [dispatch],
  );

  const handleRepostsChange = useCallback(
    (on: boolean) => {
      dispatch(setShowReposts(on));
      persistCurrentFeedPrefs();
      // Resubscribe the live notes sub with/without kind:6; backfill a full
      // page when enabling so existing reposts show without a manual refresh.
      if (channelType === "notes") {
        switchFriendsFeedChannel("notes");
        if (on) refreshFriendsFeed("notes", true);
      }
    },
    [dispatch, channelType],
  );

  const addWord = useCallback(() => {
    const text = wordInput.trim();
    if (!text) return;
    setWordInput("");
    // "#nostr" mutes the hashtag, everything else the word or phrase.
    const hashtag = /^#(\S+)$/.exec(text);
    void (hashtag ? setMuted("tag", hashtag[1], true) : setMuted("word", text, true));
  }, [wordInput]);

  return (
    <div className="w-80 overflow-hidden rounded-xl border border-border bg-panel shadow-xl">
      <div className="px-4 py-2.5 text-sm font-medium text-heading">
        Feed preferences
      </div>
      <div className="max-h-96 overflow-y-auto pb-3">
        <Toggle
          label="Show replies"
          description="Include replies from people you follow"
          checked={showReplies}
          onChange={handleRepliesChange}
        />
        <Toggle
          label="Show reposts"
          description="Include notes reposted by people you follow"
          checked={showReposts}
          onChange={handleRepostsChange}
        />

        <SectionHeader title="Muted words and hashtags" />
        {mutedWords.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 px-4 pb-2">
            {mutedWords.map(({ type, value }) => {
              const label = type === "tag" ? `#${value}` : value;
              return (
                <span
                  key={`${type}:${value}`}
                  className="flex items-center gap-1 rounded-full bg-card px-2.5 py-0.5 text-xs text-body"
                >
                  {label}
                  <button
                    onClick={() => void setMuted(type, value, false)}
                    className="text-muted transition-colors hover:text-red-400"
                    title={`Unmute "${label}"`}
                  >
                    <X size={11} />
                  </button>
                </span>
              );
            })}
          </div>
        ) : (
          <p className="px-4 pb-2 text-xs text-muted">
            Notes and messages with a muted word or hashtag are hidden from you everywhere.
          </p>
        )}
        <div className="flex items-center gap-1.5 px-4 pb-1">
          <input
            value={wordInput}
            onChange={(e) => setWordInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addWord();
              }
            }}
            placeholder="Mute a word, phrase or #hashtag"
            className="min-w-0 flex-1 rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs text-heading placeholder:text-muted focus:border-border-light focus:outline-none"
          />
          <button
            onClick={addWord}
            disabled={!wordInput.trim()}
            title="Add muted word"
            className="rounded-md border border-border p-1.5 text-soft transition-colors hover:bg-card hover:text-heading disabled:opacity-50"
          >
            <Plus size={13} />
          </button>
        </div>

        <SectionHeader title={`Muted accounts (${mutedPubkeys.length})`} />
        {mutedPubkeys.length === 0 ? (
          <p className="px-4 pb-1 text-xs text-muted">
            Muted accounts are hidden everywhere. Your mute list is public, and other Nostr clients
            use it too.
          </p>
        ) : (
          mutedPubkeys.map((pk) => <MutedAccountRow key={pk} pubkey={pk} />)
        )}

        {mutedThreads.length > 0 && (
          <>
            <SectionHeader title={`Muted threads (${mutedThreads.length})`} />
            {mutedThreads.map((id) => (
              <div key={id} className="flex items-center gap-2 px-4 py-1.5">
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-body">{id}</span>
                <button onClick={() => void setMuted("event", id, false)} className={ROW_ACTION}>
                  Unmute
                </button>
              </div>
            ))}
          </>
        )}

        <SectionHeader title={`Hidden accounts (${hiddenPubkeys.length})`} />
        <p className="px-4 pb-1 text-xs text-muted">
          Hidden only from your Feed on this device — nothing is published.
        </p>
        {hiddenPubkeys.map((pk) => (
          <HiddenAccountRow key={pk} pubkey={pk} />
        ))}
      </div>
    </div>
  );
}
