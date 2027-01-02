/**
 * Space-config-changed nudges.
 *
 * The backend publishes a kind 20900 event, tagged `["d", spaceId]` plus one
 * `["what", …]` per changed area, after every admin write to a platform
 * space (services/backend/src/services/spaceSignalService.ts). It carries no
 * data: this module turns it into the matching REST refetch, so a rename,
 * a deleted channel, a role edit or a kick made on another device or on
 * mobile lands here without a reload. REST stays the authority: anyone may
 * have sent a nudge, so none is believed, not even "deleted", and one costs a
 * fetch at most. Bursts coalesce per space.
 */
import type { AppDispatch, RootState } from "../index";
import type { NostrEvent } from "../../types/nostr";
import { updateSpace, updateSpaceFeedSources } from "../slices/spacesSlice";
import { setRoles, setBans, setMutes, setMyPermissions, setMyChannelOverrides } from "../slices/spaceConfigSlice";
import { addNotification } from "../slices/notificationSlice";
import { ApiRequestError } from "../../lib/api/client";
import { getSpace, fetchFeedSources } from "../../lib/api/spaces";
import { fetchRoles, fetchMyChannelPermissions } from "../../lib/api/roles";
import { fetchBans, fetchMutes } from "../../lib/api/moderation";
import { updateSpaceInStore } from "../../lib/db/spaceStore";
import { normalizeRelayUrl } from "../../lib/nostr/relayUrl";
import { isBackendBacked } from "../../features/spaces/spaceType";
import { cleanupSpaceState } from "../../features/spaces/spaceCleanup";
import { resubscribeActiveChannel } from "../../features/spaces/resubscribeActiveChannel";
import { syncSpaceMembers } from "./spaceMembers";
import { loadChannelLayout } from "./channelLayout";
import { loadSpaceEmoji } from "./spaceEmoji";
import type { SpaceRole, Ban, Mute } from "../../types/space";

export const SPACE_CHANGE_KINDS = ["meta", "channels", "roles", "members", "moderation", "feed", "emoji", "deleted"] as const;
export type SpaceChange = (typeof SPACE_CHANGE_KINDS)[number];

/** `{ spaceId, changes }` from a nudge, or null when it isn't one we read. */
export function parseSpaceConfigChanged(event: NostrEvent): { spaceId: string; changes: SpaceChange[] } | null {
  const spaceId = event.tags.find((t) => t[0] === "d")?.[1];
  if (!spaceId) return null;
  const changes = event.tags
    .filter((t) => t[0] === "what")
    .map((t) => t[1])
    .filter((w): w is SpaceChange => (SPACE_CHANGE_KINDS as readonly string[]).includes(w));
  return changes.length > 0 ? { spaceId, changes } : null;
}

/** Does the server say this space does not exist? Not when it can't be asked,
 *  and not for a 404 that isn't its own. */
const isGone = (spaceId: string): Promise<boolean> =>
  getSpace(spaceId).then(
    () => false,
    (err) => err instanceof ApiRequestError && err.status === 404 && err.code === "NOT_FOUND",
  );

/** Refetch what a nudge named. Each area is independent: one failing fetch
 *  (no permission for bans, backend hiccup) never blocks the others. */
export function syncSpaceConfig(spaceId: string, changes: readonly SpaceChange[]) {
  return async (dispatch: AppDispatch, getState: () => RootState): Promise<void> => {
    const space = getState().spaces.list.find((s) => s.id === spaceId);
    if (!space || !isBackendBacked(space)) return;
    const me = getState().identity.pubkey;
    const wants = new Set(changes);

    // A nudge isn't proof: only the server's own word takes a space away. Without
    // it the rest of the nudge is looked at like any other.
    if (wants.has("deleted") && (await isGone(spaceId))) {
      const { identity, spaces } = getState();
      // Deleted from here, or another account is in by now.
      if (identity.pubkey !== me || !spaces.list.some((s) => s.id === spaceId)) return;
      cleanupSpaceState(spaceId, dispatch);
      dispatch(
        addNotification({
          id: `space-gone-${spaceId}`,
          type: "chat",
          title: "Space removed",
          body: `${space.name} was deleted by its owner.`,
          timestamp: Date.now(),
        }),
      );
      return;
    }

    const jobs: Promise<unknown>[] = [];

    if (wants.has("meta")) {
      jobs.push(
        getSpace(spaceId).then((res) => {
          const current = getState().spaces.list.find((s) => s.id === spaceId);
          if (!current) return;
          const d = res.data;
          const updated = {
            ...current,
            name: d.name || current.name,
            about: d.about ?? undefined,
            picture: d.picture ?? undefined,
            listed: typeof d.listed === "boolean" ? d.listed : current.listed,
          };
          dispatch(updateSpace(updated));
          void updateSpaceInStore(updated).catch(() => {});
        }),
      );
    }

    if (wants.has("channels")) {
      // Channels + subfolders + revision in one fetch (flat list on an older backend).
      jobs.push(dispatch(loadChannelLayout(spaceId)));
    }

    if (wants.has("roles")) {
      jobs.push(
        fetchRoles(spaceId).then((roles) => {
          if (roles.length > 0) dispatch(setRoles({ spaceId, roles: roles as SpaceRole[] }));
        }),
      );
    }

    if (wants.has("members")) {
      jobs.push(
        dispatch(syncSpaceMembers(spaceId)).catch(async () => {
          // A private space hides its list from whoever is outside it.
          const { leaveRemovedSpace } = await import("../../features/spaces/leaveRemovedSpace");
          await leaveRemovedSpace(spaceId);
        }),
      );
    }

    // Curated feed sources moved: the open feed channel's author filter with them.
    if (wants.has("feed")) {
      jobs.push(
        fetchFeedSources(spaceId).then((res) => {
          const current = getState().spaces.list.find((s) => s.id === spaceId);
          if (!current || !Array.isArray(res.data)) return;
          const updated = { ...current, feedPubkeys: res.data };
          dispatch(updateSpaceFeedSources({ spaceId, pubkeys: res.data }));
          void updateSpaceInStore(updated).catch(() => {});
          resubscribeActiveChannel(getState(), updated);
        }),
      );
    }

    if (wants.has("emoji")) jobs.push(dispatch(loadSpaceEmoji(spaceId)));

    // My own standing may have moved with roles or member-roles.
    if (wants.has("roles") || wants.has("members")) {
      jobs.push(
        fetchMyChannelPermissions(spaceId).then((result) => {
          dispatch(setMyPermissions({ spaceId, permissions: result.spacePermissions, isAdmin: result.isAdmin }));
          dispatch(setMyChannelOverrides({ spaceId, overrides: result.channelOverrides }));
        }),
      );
    }

    if (wants.has("moderation") || wants.has("members")) {
      const perms = getState().spaceConfig.myPermissions[spaceId] ?? [];
      const mod = perms.includes("BAN_MEMBERS") || perms.includes("MUTE_MEMBERS") || perms.includes("MANAGE_SPACE");
      if (mod) {
        jobs.push(fetchBans(spaceId).then((bans) => dispatch(setBans({ spaceId, bans: bans as Ban[] }))));
        jobs.push(fetchMutes(spaceId).then((mutes) => dispatch(setMutes({ spaceId, mutes: mutes as Mute[] }))));
      }
    }

    await Promise.allSettled(jobs);
  };
}

/** Per-space coalescing: a burst of nudges inside the window runs once with
 *  the union of its changes. */
const pending = new Map<string, { changes: Set<SpaceChange>; timer: ReturnType<typeof setTimeout> }>();
export const CONFIG_SYNC_DEBOUNCE_MS = 400;

export function scheduleSpaceConfigSync(spaceId: string, changes: readonly SpaceChange[], dispatch: AppDispatch): void {
  const existing = pending.get(spaceId);
  if (existing) {
    for (const c of changes) existing.changes.add(c);
    return;
  }
  const timer = setTimeout(() => {
    const entry = pending.get(spaceId);
    pending.delete(spaceId);
    if (entry) void dispatch(syncSpaceConfig(spaceId, [...entry.changes]));
  }, CONFIG_SYNC_DEBOUNCE_MS);
  pending.set(spaceId, { changes: new Set(changes), timer });
}

/**
 * A nudge is sent once and never stored: whoever was offline has missed it. So
 * when a space's relay is back, the space that is open is read again as if all
 * of it had changed. The others are read when they are opened.
 */
export function catchUpAfterReconnect(
  relayUrl: string,
  { dispatch, getState }: { dispatch: AppDispatch; getState: () => RootState },
): void {
  const { activeSpaceId, list } = getState().spaces;
  const space = list.find((s) => s.id === activeSpaceId);
  if (!space || normalizeRelayUrl(space.hostRelay) !== normalizeRelayUrl(relayUrl)) return;
  const changes = SPACE_CHANGE_KINDS.filter((k) => k !== "deleted" && (k !== "feed" || space.mode === "read"));
  scheduleSpaceConfigSync(space.id, changes, dispatch);
}

/** Test-only. */
export function _resetPendingConfigSyncs(): void {
  for (const entry of pending.values()) clearTimeout(entry.timer);
  pending.clear();
}
