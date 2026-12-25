import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { DraftsList } from "@/features/longform/DraftsList";
import { clearCache } from "@/lib/db/eviction";
import { isTauri } from "@/lib/platform";
import { formatBytes } from "@/lib/relay/embeddedRelay";
import { useAppSelector } from "@/store/hooks";
import { measureStorage, type StorageUse } from "./storageUse";

const PARTS: [keyof StorageUse, string][] = [
  ["cache", "Cache: posts, profiles and music details"],
  ["account", "Private messages, spaces, library and settings"],
  ["music", "Downloaded music"],
  ["drafts", "Drafts and unsent messages"],
  ["ai", "AI conversations"],
];

const KEPT = [
  "Private messages, spaces and settings",
  "Drafts, unsent messages and posts waiting to be sent",
  "Downloaded music and the music in your library",
  "Your own releases and articles",
  "AI conversations",
  "Account keys",
];

/** Settings → Storage: what the app keeps on this computer, and how to clear
 *  the part of it that relays can send again. */
export function OnThisComputer() {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const [use, setUse] = useState<StorageUse>();
  /** Undefined while counting, null when the data could not be read. */
  const [total, setTotal] = useState<number | null>();
  const [asking, setAsking] = useState(false);
  const [timesCleared, setTimesCleared] = useState(0);

  useEffect(() => {
    let stopped = false;
    void (async () => {
      let sum = 0;
      for await (const now of measureStorage()) {
        if (stopped) return;
        setUse(now);
        sum = Object.values(now).reduce((a: number, b: number) => a + b, 0);
      }
      // What it really takes on the disk, where the browser tells.
      const real = await navigator.storage?.estimate?.().catch(() => undefined);
      if (!stopped) setTotal(real?.usage ?? sum);
    })().catch(() => !stopped && setTotal(null));
    return () => {
      stopped = true;
      setTotal(undefined);
    };
  }, [timesCleared]);

  // The desktop app asks for this at every start (`app/afterStart.ts`).
  const [persists, setPersists] = useState(true);
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    if (!isTauri) void navigator.storage?.persisted?.().then(setPersists, () => {});
  }, []);
  const askToKeep = async () => {
    const agreed = await navigator.storage.persist().catch(() => false);
    setPersists(agreed);
    setRefused(!agreed);
  };

  const clear = async () => {
    try {
      await clearCache();
    } catch {
      throw new Error("The cache could not be cleared. Try again.");
    }
    setTimesCleared((n) => n + 1);
  };

  return (
    <div className="space-y-4">
      <div className="card-glass rounded-xl p-4">
        <div className="flex items-baseline justify-between gap-3">
          <h3 className="text-sm font-semibold text-heading">On this computer</h3>
          <span className="text-xs text-soft">
            {total === undefined ? "Counting…" : total === null ? "Could not be read" : `About ${formatBytes(total)}`}
          </span>
        </div>
        <dl className="mt-3 space-y-1.5 text-xs">
          {PARTS.filter(([part]) => part === "cache" || use?.[part]).map(([part, label]) => (
            <div key={part} className="flex justify-between gap-3">
              <dt className="text-soft">{label}</dt>
              <dd className="shrink-0 text-heading">{use ? formatBytes(use[part]) : "…"}</dd>
            </div>
          ))}
        </dl>
        <div className="mt-3 flex items-center justify-between gap-3">
          <p role="status" className="text-xs text-muted">
            {timesCleared ? "Cache cleared." : "Old parts of the cache are removed on their own."}
          </p>
          <Button size="sm" variant="secondary" className="shrink-0" onClick={() => setAsking(true)}>
            Clear cache
          </Button>
        </div>
        {!persists && (
          <p className="mt-3 border-t border-border pt-3 text-xs text-muted">
            Your browser may delete all of this when the disk is full.{" "}
            {refused ? (
              "It did not agree to keep it."
            ) : (
              <button type="button" onClick={() => void askToKeep()} className="font-medium text-primary light:text-primary-soft hover:underline">
                Ask it to keep it
              </button>
            )}
          </p>
        )}
      </div>

      <DraftsList pubkey={pubkey} />

      <ConfirmDialog
        open={asking}
        title="Clear the cache?"
        body={
          <>
            <p>
              This removes the posts, space messages, profiles and music details that are kept here so that the app opens
              faster. They load again when you need them. Something your relays no longer have will not come back.
            </p>
            <p className="mt-3 font-medium text-muted">What stays</p>
            <ul className="mt-1 list-disc pl-4">
              {KEPT.map((line) => <li key={line}>{line}</li>)}
            </ul>
          </>
        }
        confirmLabel="Clear cache"
        onConfirm={clear}
        onClose={() => setAsking(false)}
      />
    </div>
  );
}
