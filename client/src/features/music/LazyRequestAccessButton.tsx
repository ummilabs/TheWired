import type { ComponentProps } from "react";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { lazyView } from "@/components/ui/lazyView";

const Button = lazyView(
  () => import("./RequestAccessButton").then((m) => ({ default: m.RequestAccessButton })),
  null,
);

/**
 * `RequestAccessButton`, loaded on demand. The card of a release is part of the
 * startup bundle, and only one the reader can't open needs the code that asks
 * the artist. When it can't be loaded, only the button is missing: the card
 * still says that the release is unavailable.
 */
export function LazyRequestAccessButton(props: ComponentProps<typeof Button>) {
  return (
    <ErrorBoundary variant="inline" label="request-access" fallback={null}>
      <Button {...props} />
    </ErrorBoundary>
  );
}
