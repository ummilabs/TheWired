import type { ComponentProps, ComponentType } from "react";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { lazyView } from "@/components/ui/lazyView";
import { Spinner } from "@/components/ui/Spinner";

/**
 * What a composer opens in an `AnchoredPopover`, loaded the first time it is
 * opened. A box of the same size stands in for it meanwhile, so the popover
 * finds its place once. One that fails to load says so in that box: any
 * boundary further out would take the half-written message with it.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lazyPicker<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
  label: string,
  size: string,
): ComponentType<ComponentProps<T>> {
  const box = `${size} flex flex-none items-center justify-center rounded-xl border border-border bg-panel`;
  const View = lazyView(
    load,
    <div className={box}>
      <Spinner />
    </div>,
  );
  return function LazyPicker(props) {
    return (
      <ErrorBoundary label={label} className={box}>
        <View {...props} />
      </ErrorBoundary>
    );
  };
}

export const LazyGifPicker = lazyPicker(
  () => import("./GifPicker").then((m) => ({ default: m.GifPicker })),
  "gif-picker",
  "w-[360px] h-[420px] max-h-(--popover-max-h,420px)",
);

export const LazyEmojiPicker = lazyPicker(
  () => import("./EmojiPicker").then((m) => ({ default: m.EmojiPicker })),
  "emoji-picker",
  "w-[352px] h-[435px] max-h-(--popover-max-h,435px)",
);

export const LazyPollComposer = lazyPicker(
  () => import("@/features/polls/PollComposer").then((m) => ({ default: m.PollComposer })),
  "poll-composer",
  "w-[min(460px,calc(100vw-24px))] h-[320px] max-h-(--popover-max-h,90vh)",
);
