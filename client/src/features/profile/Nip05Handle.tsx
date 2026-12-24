import type { ComponentType } from "react";
import { lazyView } from "@/components/ui/lazyView";
import type { Nip05HandleProps } from "./Nip05HandleView";

/**
 * A person's NIP-05 address: the only way to print one. A profile's `nip05` is
 * its sender's own claim, so it is plain muted text until the server has
 * confirmed it, and is not shown when its domain names somebody else.
 *
 * Loaded on demand, because some of the places are in the startup bundle. If
 * it cannot be loaded there is no address, and the place around it stands.
 */
export const Nip05Handle = lazyView<ComponentType<Nip05HandleProps>>(
  () =>
    import("./Nip05HandleView").then(
      (m) => ({ default: m.Nip05HandleView }),
      () => ({ default: (props) => props.fallback }),
    ),
  null,
);
