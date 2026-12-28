import { useEffect, useState } from "react";
import { Toggle } from "@/components/ui/Toggle";
import { getUserState } from "@/lib/db/userStateStore";
import { useAppSelector } from "@/store/hooks";
import { LISTENING_KEY, setListening } from "./listening";

/** Settings → Profile: whether the person's status says what they listen to. */
export function ListeningSection() {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const [on, setOn] = useState(false);
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let isCurrent = true;
    void getUserState<boolean>(LISTENING_KEY).then((saved) => {
      if (isCurrent) setOn(saved === true);
    });
    return () => {
      isCurrent = false;
    };
  }, [pubkey]);

  const change = async (next: boolean) => {
    if (asking) return;
    setAsking(true);
    setProblem(null);
    const reason = await setListening(next).catch(() => "This could not be saved.");
    if (!reason) setOn(next);
    setProblem(reason);
    setAsking(false);
  };

  return (
    <div className="rounded-xl border border-border bg-panel">
      <Toggle
        label="Show what I'm listening to"
        description="While you play a public track, its title, artist and link are published as your status, where everybody can see them and keep a record."
        checked={on}
        onChange={(next) => void change(next)}
      />
      {asking && <p className="px-4 pb-3 text-xs text-muted">Waiting for your signer…</p>}
      {problem && (
        <p role="alert" className="px-4 pb-3 text-xs text-red-400">
          {problem}
        </p>
      )}
    </div>
  );
}
