import { useCallback, useMemo, useState } from "react";
import { useAppSelector } from "../../store/hooks";
import { selectMyVote, type PollVoteEntry } from "../../store/slices/pollsSlice";
import { buildPollVote } from "../../lib/nostr/eventBuilder";
import { signAndPublish } from "../../lib/nostr/publish";
import { confirmSpacePost } from "../../lib/nostr/spaceVerdicts";
import { pickNamedRelays } from "../../lib/nostr/namedRelays";
import { relayManager } from "../../lib/nostr/relayManager";
import { resolveRelaySet } from "../spaces/relaySet";
import { isSafeRelayUrl } from "../../lib/security/ssrfGuard";
import type { ParsedPoll } from "./pollParser";

/** The space a poll was asked in, if the person is in it. */
function usePollSpace(poll: ParsedPoll) {
  return useAppSelector((s) =>
    poll.spaceId ? s.spaces.list.find((sp) => sp.id === poll.spaceId) : undefined,
  );
}

/**
 * Relay targets for a poll's votes: a space poll uses the space's relay set
 * (authority + mirrors); otherwise the poll's own relay tags — untrusted
 * event data, SSRF-screened before dialing, and a few of them only. Empty
 * result = caller falls back to the user's default relays.
 */
export function usePollRelays(poll: ParsedPoll): string[] {
  const space = usePollSpace(poll);

  return useMemo(() => {
    if (space?.hostRelay) {
      return resolveRelaySet({
        hostRelay: space.hostRelay,
        relayUrls: space.relayUrls ?? [],
      });
    }
    return pickNamedRelays(poll.relays.filter((u) => isSafeRelayUrl(u)));
  }, [space?.hostRelay, space?.relayUrls, poll.relays]);
}

/**
 * Voting on a NIP-88 poll. `castVote` publishes a kind:1018 replacement vote
 * (latest created_at per pubkey wins, so change-vote is just re-casting).
 *
 * Optimistic UI comes from `signAndPublish`'s local pipeline pass (the 1018
 * case folds into the polls aggregate) — no hand-dispatch. Until signing
 * succeeds nothing was applied; a vote the space's relay refuses is taken back
 * (spaceVerdicts.ts), and `castVote` rejects with the reason.
 */
export function useVote(poll: ParsedPoll): {
  myVote: PollVoteEntry | undefined;
  castVote: (optionIds: string[]) => Promise<void>;
  isVoting: boolean;
  canVote: boolean;
} {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const myVote = useAppSelector((s) => selectMyVote(s, poll.id, pubkey));
  const relayTargets = usePollRelays(poll);
  const inSpace = !!usePollSpace(poll)?.hostRelay;
  const [isVoting, setIsVoting] = useState(false);

  const ended = poll.endsAt !== undefined && Math.floor(Date.now() / 1000) > poll.endsAt;
  const canVote = !!pubkey && !ended;

  const castVote = useCallback(
    async (optionIds: string[]) => {
      if (!pubkey || optionIds.length === 0 || isVoting) return;
      if (poll.endsAt !== undefined && Math.floor(Date.now() / 1000) > poll.endsAt) return;

      setIsVoting(true);
      try {
        const unsigned = buildPollVote(pubkey, poll.id, optionIds, {
          spaceId: poll.spaceId,
        });
        // relayManager.publish silently drops targets that aren't connected.
        // A relay that only the poll names gets the vote and nothing else.
        for (const url of relayTargets) {
          if (inSpace) relayManager.connect(url, "read+write");
          else relayManager.connectPeer(url);
        }
        const signed = await signAndPublish(
          unsigned,
          relayTargets.length ? relayTargets : undefined,
        );
        await confirmSpacePost(signed.id);
      } finally {
        setIsVoting(false);
      }
    },
    [pubkey, poll.id, poll.spaceId, poll.endsAt, relayTargets, inSpace, isVoting],
  );

  return { myVote, castVote, isVoting, canVote };
}
