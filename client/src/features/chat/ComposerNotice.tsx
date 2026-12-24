import { useEffect, useState } from "react";
import { Lock, Timer } from "lucide-react";
import { slowModeLine } from "../spaces/postingLimits";

const STRIP = "flex items-center justify-center gap-2 border-t border-border px-4 py-2 text-muted";

/** One line above the composer: why nothing can be sent here. */
export function ComposerNotice({ text }: { text: string }) {
  return (
    <div role="status" className={STRIP}>
      <Lock size={14} />
      <span className="text-xs">{text}</span>
    </div>
  );
}

/** The same line while slow mode holds, counting down. */
export function SlowModeNotice({ until }: { until: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [until]);
  return (
    // A timer, not a status: a screen reader reads it when asked, not every second.
    <div role="timer" className={STRIP}>
      <Timer size={14} />
      <span className="text-xs tabular-nums">{slowModeLine(until, now)}</span>
    </div>
  );
}
