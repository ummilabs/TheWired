import { useEffect } from "react";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { lazyView } from "@/components/ui/lazyView";
import { useAppSelector } from "@/store/hooks";
import { selectFeatureEnabled, FEATURE_AI } from "@/store/slices/featuresSlice";

// Brings the engine, its tools and the key handling with it. AI is off for
// most people, so none of that is in the startup bundle.
const AIProvider = lazyView(() => import("./AIProvider").then((m) => ({ default: m.AIProvider })), null);

/** AI has been on since the app started, for any account. */
let hasBeenOn = false;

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
    <ErrorBoundary variant="inline" scope="overlay" label="ai-provider" fallback={null}>
      <AIProvider />
    </ErrorBoundary>
  );
}
