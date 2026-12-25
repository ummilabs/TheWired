import type { ComponentType } from "react";
import { lazyView } from "@/components/ui/lazyView";
import type { UserStatusViewProps } from "./UserStatusView";

/** The first seconds of the app are for what the person came for. */
const AFTER_START_MS = 10_000;

/**
 * What somebody is up to (NIP-38), and nothing at all where there is nothing.
 *
 * The places that show it are in the startup bundle; the rest is loaded with
 * the first of them, once the app has started. If that fails they stay empty.
 */
export const UserStatus = lazyView<ComponentType<UserStatusViewProps>>(
  () =>
    new Promise((resolve) => setTimeout(resolve, AFTER_START_MS - performance.now()))
      .then(() => import("./UserStatusView"))
      .then(
        (m) => ({ default: m.UserStatusView }),
        () => ({ default: () => null }),
      ),
  null,
);
