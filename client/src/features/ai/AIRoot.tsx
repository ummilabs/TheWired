import { useEffect } from "react";
import { Button } from "@/components/ui/Button";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { lazyView } from "@/components/ui/lazyView";
import { useAppSelector } from "@/store/hooks";
import { selectFeatureEnabled, FEATURE_AI } from "@/store/slices/featuresSlice";

// Brings the engine, its tools and the key handling with it. AI is off for
// most people, so none of that is in the startup bundle.
const AIProvider = lazyView(() => import("./AIProvider").then((m) => ({ default: m.AIProvider })), null);

/** AI has been on since the app started, for any account. */
let hasBeenOn = false;

/** Without this notice, AI would look as if nothing had ever been set up. */
function LoadFailure({ retry }: { retry: () => void }) {
  return (
    <div
      role="alert"
      className="fixed right-4 top-16 z-40 flex max-w-[calc(100vw-2rem)] items-center gap-2 rounded-2xl border border-border card-glass px-4 py-3 text-xs text-soft shadow-xl"
    >
      The AI assistant didn't load.
      <Button variant="accent" size="sm" onClick={retry}>
        Try again
      </Button>
      <Button variant="secondary" size="sm" onClick={() => window.location.reload()}>
        Reload app
      </Button>
    </div>
  );
}

/**
 * Mounts `AIProvider` once AI is on, and keeps it from then on: when AI is
 * turned off, or another account without AI logs in, it is what takes the API
 * keys out of memory and stops the engine.
 */
export function AIRoot() {
  const on = useAppSelector(selectFeatureEnabled(FEATURE_AI));
  useEffect(() => {
    if (on) hasBeenOn = true;
  }, [on]);

  if (!on && !hasBeenOn) return null;
  return (
    <ErrorBoundary
      variant="inline"
      scope="overlay"
      label="ai-provider"
      fallback={({ retry }) => on && <LoadFailure retry={retry} />}
    >
      <AIProvider />
    </ErrorBoundary>
  );
}
