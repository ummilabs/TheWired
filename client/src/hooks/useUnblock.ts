import { useCallback } from "react";
import { setMuted } from "@/features/mutes/setMuted";

/** Returns a callback that removes the given pubkey from the mute/block list */
export function useUnblock(pubkey: string): () => void {
  return useCallback(() => void setMuted("pubkey", pubkey, false), [pubkey]);
}
