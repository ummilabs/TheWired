import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import { looksLikeNip44 } from "./nip44Shape";
import { visibilityOf } from "./visibilityOf";

export { looksLikeNip44 };

/**
 * Granting a listen request = the owner republishes the target (same kind and
 * d, fresh created_at) with the requester added as a VIEWER:
 *
 *   ["p", requester, "", "collaborator"]
 *
 * `collaborator` is the role the backend's pTagGrantsAccess honours and the
 * one desktop parsers read as `collaborators`. When the event is desktop's
 * NIP-44-encrypted private form (`["visibility","private"]` + content the
 * owner can decrypt from self, what buildPrivateTrackEvent writes), the
 * grant also appends a per-viewer copy:
 *
 *   ["encrypted_content", nip44Encrypt(requester, plaintext), requester]
 *
 * Private events with empty or cleartext content (soot uploads) need only the
 * p-tag. Everything else is preserved verbatim, in order; the grant only
 * appends. A project's gating is per event (blob/HLS), so the plan also pushes
 * the viewer onto every child track the owner authored.
 *
 * The Members panel of a project works the same way (planAddMember,
 * planRemoveMember): it changes the published events, so what this app doesn't
 * know about them survives.
 */

export interface GrantCrypto {
  /** Decrypt `ciphertext` the owner encrypted to themselves. */
  decryptSelf(ciphertext: string): Promise<string>;
  /** Encrypt `plaintext` for `recipient`. */
  encryptFor(recipient: string, plaintext: string): Promise<string>;
}

/** Roles that unlock protected content — mirror of the backend's
 *  `pTagGrantsAccess` (blobAccess.ts). `featured` is a credit, not a grant;
 *  a role-less p-tag is a legacy grant. */
const ACCESS_ROLES: ReadonlySet<string> = new Set(["owner", "artist", "collaborator", "contributor", "editor"]);

export function pTagGrantsAccess(tag: readonly string[], pubkey: string): boolean {
  if (tag[0] !== "p" || tag[1] !== pubkey) return false;
  const role = tag[3];
  return !role || ACCESS_ROLES.has(role);
}

/** Are the details of this private event encrypted, one copy per reader? */
function isEncrypted(event: Pick<NostrEvent, "tags" | "content">): boolean {
  return visibilityOf(event.tags) === "private" && !!event.content && looksLikeNip44(event.content);
}

function hasCopyFor(event: Pick<NostrEvent, "tags">, pubkey: string): boolean {
  return event.tags.some((t) => t[0] === "encrypted_content" && t[2] === pubkey);
}

/** Every `h` value on the event, deduped, in tag order. */
export function spaceIdsOf(event: Pick<NostrEvent, "tags">): string[] {
  return [...new Set(event.tags.filter((t) => t[0] === "h" && t[1]).map((t) => t[1]))];
}

export type AccessState =
  /** No visibility gate, no space: anyone can already play it. */
  | "public"
  /** The requester is the author or already holds what a grant would add. */
  | "has-access"
  /** Space-scoped (`h`), and the requester is neither a member nor named on
   *  it. Answering a request doesn't go around the space: they join it. */
  | "space"
  /** Private and the requester lacks a grant (or their decryptable copy). */
  | "needs-grant";

/**
 * Where does `requester` stand against this event? Synchronous: the encrypted
 * form is detected by content shape. Space membership comes from the caller
 * (it needs member lists): `spaceMember` = member of ANY of the event's spaces.
 */
export function accessStateFor(
  event: Pick<NostrEvent, "pubkey" | "tags" | "content">,
  requester: string,
  opts: { spaceMember?: boolean } = {},
): AccessState {
  if (requester === event.pubkey) return "has-access";
  const scope = visibilityOf(event.tags);
  if (scope === "public") return "public";
  if (scope === "space" && opts.spaceMember) return "has-access";
  if (!event.tags.some((t) => pTagGrantsAccess(t, requester))) return scope === "space" ? "space" : "needs-grant";
  return isEncrypted(event) && !hasCopyFor(event, requester) ? "needs-grant" : "has-access";
}

/** When to date a new version of `prev`: it only replaces one that is older. */
export function republishTime(prev: Pick<NostrEvent, "created_at">, now = Math.floor(Date.now() / 1000)): number {
  return Math.max(now, prev.created_at + 1);
}

/**
 * `prev` with `requester` added as a viewer, or null when nothing would change
 * (author, or already granted with any copy they need). Appends only.
 */
export async function grantViewerOnEvent(
  prev: NostrEvent,
  requester: string,
  crypto: GrantCrypto,
  now: number = Math.floor(Date.now() / 1000),
): Promise<UnsignedEvent | null> {
  if (!requester || requester === prev.pubkey) return null;

  const appended: string[][] = [];
  if (!prev.tags.some((t) => pTagGrantsAccess(t, requester))) {
    appended.push(["p", requester, "", "collaborator"]);
  }

  // Only the NIP-44 form needs a per-viewer copy. Cleartext content (a soot
  // description) is skipped by shape, so the signer is never asked to decrypt
  // something that isn't a ciphertext (a NIP-07 extension would prompt for it).
  if (isEncrypted(prev) && !hasCopyFor(prev, requester)) {
    let plaintext: string;
    try {
      plaintext = await crypto.decryptSelf(prev.content);
    } catch (err) {
      throw new Error(
        `Couldn't decrypt this private release to share it${err instanceof Error ? ` (${err.message})` : ""}.`,
      );
    }
    appended.push(["encrypted_content", await crypto.encryptFor(requester, plaintext), requester]);
  }

  return appended.length > 0 ? withTags(prev, [...prev.tags, ...appended], now) : null;
}

/** The next version of `prev` with these tags and everything else as it was. */
function withTags(prev: NostrEvent, tags: readonly string[][], now: number): UnsignedEvent {
  return {
    pubkey: prev.pubkey,
    created_at: republishTime(prev, now),
    kind: prev.kind,
    tags: tags.map((t) => [...t]),
    content: prev.content,
  };
}

/** The project's child-track refs the owner authored (`a` tags), deduped, in order. */
export function ownedChildTrackRefs(project: Pick<NostrEvent, "tags" | "pubkey">): string[] {
  const prefix = `31683:${project.pubkey}:`;
  return [...new Set(project.tags.filter((t) => t[0] === "a" && t[1]?.startsWith(prefix)).map((t) => t[1]))];
}

function addressOf(event: Pick<NostrEvent, "kind" | "pubkey" | "tags">): string {
  return `${event.kind}:${event.pubkey}:${event.tags.find((t) => t[0] === "d")?.[1] ?? ""}`;
}

/** The newest of `events` for each track of `project` that has its author, in
 *  the project's order. Refs with no known event are skipped. */
function latestOwnedChildren(project: NostrEvent, events: readonly NostrEvent[] | undefined): NostrEvent[] {
  if (project.kind !== 33123) return [];
  const latestByRef = new Map<string, NostrEvent>();
  for (const ev of events ?? []) {
    if (ev.kind !== 31683 || ev.pubkey !== project.pubkey) continue;
    const ref = addressOf(ev);
    const known = latestByRef.get(ref);
    if (!known || ev.created_at > known.created_at) latestByRef.set(ref, ev);
  }
  return ownedChildTrackRefs(project).flatMap((ref) => latestByRef.get(ref) ?? []);
}

/**
 * Everything the owner republishes to grant one listener: the target and, for
 * a project, each owned child track the requester can't play yet. Only events
 * in the "needs-grant" state change. Empty when nothing needs changing (the
 * caller then just resolves the request).
 *
 * `childTracks` holds the latest known event per child ref.
 */
export async function planGrant(params: {
  target: NostrEvent;
  requester: string;
  me: string;
  childTracks?: readonly NostrEvent[];
  crypto: GrantCrypto;
  /** Is the requester a member of any of these spaces? */
  isSpaceMember?: (spaceIds: string[]) => boolean;
  now?: number;
}): Promise<UnsignedEvent[]> {
  const { target, requester, me, crypto } = params;
  const now = params.now ?? Math.floor(Date.now() / 1000);
  if (target.pubkey !== me) throw new Error("Only the owner can grant access.");

  const out: UnsignedEvent[] = [];
  for (const ev of [target, ...latestOwnedChildren(target, params.childTracks)]) {
    const spaceMember = params.isSpaceMember?.(spaceIdsOf(ev)) ?? false;
    if (accessStateFor(ev, requester, { spaceMember }) !== "needs-grant") continue;
    const granted = await grantViewerOnEvent(ev, requester, crypto, now);
    if (granted) out.push(granted);
  }
  return out;
}

interface MemberChange {
  project: NostrEvent;
  pubkey: string;
  /** The latest known event per track of the project. */
  childTracks?: readonly NostrEvent[];
  now?: number;
}

/** What a change of members touches. The project comes last: the panel lists
 *  people from it, so a run that stops halfway can be repeated. */
function memberEvents({ project, childTracks }: MemberChange): NostrEvent[] {
  return [...latestOwnedChildren(project, childTracks), project];
}

/**
 * Everything the owner republishes to put someone on a project. On a public
 * one that is a credit. On any other they become a viewer, there and on each
 * owned track they can't open yet; unlike a request for a space release, the
 * owner is choosing this person, so it needs no membership.
 */
export async function planAddMember(
  params: MemberChange & { crypto: GrantCrypto; isSpaceMember?: (spaceIds: string[]) => boolean },
): Promise<UnsignedEvent[]> {
  const { project, pubkey, crypto, now = Math.floor(Date.now() / 1000) } = params;
  if (visibilityOf(project.tags) === "public") {
    const credited = project.tags.some((t) => t[0] === "p" && t[1] === pubkey && t[3] === "featured");
    return credited ? [] : [withTags(project, [...project.tags, ["p", pubkey, "", "featured"]], now)];
  }
  const out: UnsignedEvent[] = [];
  for (const ev of memberEvents(params)) {
    const spaceMember = params.isSpaceMember?.(spaceIdsOf(ev)) ?? false;
    const state = accessStateFor(ev, pubkey, { spaceMember });
    if (ev !== project && (state === "public" || state === "has-access")) continue;
    const granted = await grantViewerOnEvent(ev, pubkey, crypto, now);
    if (granted) out.push(granted);
  }
  return out;
}

/**
 * Everything the owner republishes to take someone off a project: their
 * credit and member tags on the project, their member tags on its owned
 * tracks, and their encrypted copies. An `artist` or `owner` tag stays, and so
 * does a credit on a single track; those are changed elsewhere. An artist may
 * still open the release, so they keep their copy.
 */
export function planRemoveMember(params: MemberChange): UnsignedEvent[] {
  const { project, pubkey, now = Math.floor(Date.now() / 1000) } = params;
  const out: UnsignedEvent[] = [];
  for (const ev of memberEvents(params)) {
    const isArtist = ev.tags.some((t) => t[0] === "p" && t[1] === pubkey && t[3] === "artist");
    const kept = ev.tags.filter((t) => {
      if (t[0] === "encrypted_content") return t[2] !== pubkey || isArtist;
      if (t[0] !== "p" || t[1] !== pubkey) return true;
      return t[3] === "artist" || t[3] === "owner" || (t[3] === "featured" && ev !== project);
    });
    if (kept.length < ev.tags.length) out.push(withTags(ev, kept, now));
  }
  return out;
}
