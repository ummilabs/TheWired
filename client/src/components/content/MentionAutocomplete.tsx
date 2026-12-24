import { useEffect, useState } from "react";
import { Avatar } from "@/components/ui/Avatar";
import { profileCache } from "@/lib/nostr/profileCache";
import type { Kind0Profile } from "@/types/profile";
import { useListKeys } from "./useListKeys";

interface MentionAutocompleteProps {
  query: string;
  onSelect: (pubkey: string, displayName: string) => void;
  onClose: () => void;
  /** When provided, prioritize these pubkeys (e.g. space members) in results */
  scopedPubkeys?: string[];
}

interface SearchResult {
  pubkey: string;
  profile: Kind0Profile;
}

const nameOf = ({ pubkey, profile }: SearchResult) => profile.display_name || profile.name || pubkey.slice(0, 8);

export function MentionAutocomplete({
  query,
  onSelect,
  onClose,
  scopedPubkeys,
}: MentionAutocompleteProps) {
  const [results, setResults] = useState<SearchResult[]>([]);
  const pick = (result: SearchResult) => onSelect(result.pubkey, nameOf(result));
  const { active, setActive, listRef } = useListKeys(query, results.length, (i) => results[i] && pick(results[i]), onClose);

  useEffect(() => {
    let r: SearchResult[];
    if (scopedPubkeys?.length) {
      if (query === "") {
        // Empty query (user just typed "@"): show all scoped members
        r = scopedPubkeys.slice(0, 8).map((pk) => ({
          pubkey: pk,
          profile: profileCache.getCached(pk) ?? {},
        }));
      } else {
        r = profileCache.searchScoped(query, scopedPubkeys, 8);
      }
    } else {
      r = query === "" ? [] : profileCache.searchCached(query, 8);
    }
    setResults(r);
  }, [query, scopedPubkeys]);

  if (results.length === 0) return null;

  return (
    // Position-agnostic panel — the caller (AnchoredPopover) places it and may
    // cap its height via --popover-max-h; the list scrolls within that.
    <div
      ref={listRef}
      className="max-h-[var(--popover-max-h,16rem)] w-72 max-w-[var(--popover-max-w,18rem)] overflow-y-auto rounded-lg border border-border-light bg-panel shadow-xl"
    >
      {results.map((r, i) => {
        const name = nameOf(r);
        return (
          <button
            key={r.pubkey}
            type="button"
            className={`flex w-full items-center gap-3 px-3 py-2 text-left transition-colors ${
              i === active ? "bg-surface-hover" : "hover:bg-surface-hover"
            }`}
            onMouseEnter={() => setActive(i)}
            onMouseDown={(e) => {
              e.preventDefault(); // Don't blur textarea
              pick(r);
            }}
          >
            <Avatar src={r.profile.picture} alt={name} size="xs" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-heading">{name}</div>
              {r.profile.name && r.profile.display_name && (
                <div className="truncate text-xs text-muted">@{r.profile.name}</div>
              )}
            </div>
            {r.profile.nip05 && (
              <span className="truncate text-xs text-faint max-w-[100px]">
                {r.profile.nip05}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
