import { useMemo, type ReactNode } from "react";
import { writtenRelease } from "@/lib/content/muted";
import { useAppSelector } from "@/store/hooks";
import { Muted } from "./Muted";

/** What the mute list is asked about for a release that is named by its address. */
export function useWrittenRelease(address: string) {
  const release = useAppSelector(({ music }) => music.tracks[address] ?? music.albums[address] ?? music.playlists[address]);
  return useMemo(() => writtenRelease(address, release), [address, release]);
}

/** `<Muted>` for a release that a post or a message shares. */
export function MutedRelease({ address, children }: { address: string; children: ReactNode }) {
  return (
    <Muted event={useWrittenRelease(address)} className="mt-2">
      {children}
    </Muted>
  );
}
