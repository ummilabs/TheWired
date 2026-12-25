import type { ReactNode } from "react";
import { EyeOff } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { ShownAccount } from "@/hooks/useMutedBy";
import { useRetainedState } from "@/hooks/useRetainedState";
import { selectMuteRules } from "@/lib/content/muted";
import { useAppSelector } from "@/store/hooks";

/**
 * The posts on a profile. Those of a muted account stay back as one until the
 * reader asks for them, and then all of them are shown: a line in the place
 * of each card would make them ask again for every post.
 */
export function MutedProfile({ pubkey, className, children }: { pubkey: string; className: string; children: ReactNode }) {
  const muted = useAppSelector((s) => pubkey !== s.identity.pubkey && selectMuteRules(s).accounts.has(pubkey));
  const [asked, setAsked] = useRetainedState(`muted-profile:${pubkey}`, false);

  if (muted && !asked) {
    return (
      <div className={`${className} flex flex-col items-center gap-3 text-center`}>
        <EyeOff size={32} className="mt-8 text-faint" aria-hidden="true" />
        <p className="text-sm text-muted">Posts are hidden because you blocked this account</p>
        <Button variant="secondary" size="sm" onClick={() => setAsked(true)}>
          Show posts
        </Button>
      </div>
    );
  }
  return (
    <ShownAccount.Provider value={muted ? pubkey : null}>
      <div className={className}>{children}</div>
    </ShownAccount.Provider>
  );
}
