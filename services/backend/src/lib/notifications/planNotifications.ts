/**
 * Which pushes does one ingested event produce?
 *
 * PURE and synchronous over pre-fetched deps (the planIngest idea): the
 * emitter (workers/ingestHandlers.emitNotifications) gathers parent authors,
 * display names, space names and watchers, then calls this; the intents go
 * through services/notificationEnqueue (per-user preference gate) into the
 * queue the dispatcher drains.
 *
 * Privacy stance — this is the one place push bodies are written:
 *  - DM pushes carry NO sender, text or thread: title "soot", body
 *    "new message". The gift wrap's author is ephemeral and its content
 *    opaque; we only know the recipient (`p`). The sender's own self-wrap is
 *    skipped upstream (ingestHandlers.isSelfPublishedWrap — the relay flags
 *    it from the publisher's NIP-42 identity).
 *  - reply / mention / reaction / repost / zap / post pushes carry short
 *    previews of PUBLIC relay content only, written by ./notePreview: a
 *    picture is "a photo", never its URL; a mentioned person is their name.
 *  - nobody is ever named by a hex or npub stub: a person the profile cache
 *    does not know is "someone".
 *  - release pushes carry the public title.
 * Every event here reached our own relay (the emitter gates on isOwnRelay);
 * anything published only elsewhere never pushes — best-effort by design.
 *
 * Where a tap lands — this is also the one place push links are written.
 * A link opens the thing the push is about, never something next to it:
 *  - a reply opens the reply (its thread shows the note it answers above
 *    it), not the recipient's own note;
 *  - a reaction to a chat message opens the channel at that message, when
 *    we hold the message and it is the recipient's; a chat mention opens
 *    the channel at the mentioning message (`?m=<id>`, which a client that
 *    does not know it ignores);
 *  - a like, a repost or a zap of the recipient's own track, project or
 *    article opens that page and is worded by what it is.
 *
 * Voice: lowercase, deadpan, no exclamation points (soot brief §03).
 */

import { nip19 } from "nostr-tools";
import type { IngestContext, NostrEvent } from "../../workers/ingestHandlers.js";
import { parseZapSats } from "../nostr/zapAmount.js";
import { verifyEvent } from "../nostr/eventVerifier.js";
import { capLine, noteLine, summarizeNote, targetNoun, type NoteSummary } from "./notePreview.js";
import { readReactionContent } from "./reactionContent.js";

export type NotificationType =
  | "reply"
  | "mention"
  | "reaction"
  | "zap"
  | "chat"
  | "dm"
  | "post"
  | "release"
  | "friend_request"
  | "follow"
  /** A saved track / project has a newer version (savedVersionService). */
  | "music_update"
  /** Something was reported in a space they moderate (spaceReportNotifier). */
  | "space_report";

export interface NotificationIntent {
  recipient: string;
  type: NotificationType;
  title: string;
  body: string;
  /** Deep link the tap opens (soot://…). */
  url: string;
  /** Rows sharing (recipient, collapseKey) send as one push. */
  collapseKey: string;
  data: Record<string, unknown>;
}

export interface PlanDeps {
  /** The relay's public URL, carried in DM push data so the iOS Notification
   *  Service Extension knows where to fetch the wrap (§8). */
  publicRelayUrl?: string;
  /** Unix seconds "now" for expiration checks (defaults to the clock). */
  nowSec?: number;
  /** Author of a note id we have in relay.events (undefined = unknown). */
  parentAuthorOf(eventId: string): string | undefined;
  /** Public content of a note we have (undefined = unknown, or not
   *  public). */
  notePreviewOf(eventId: string): string | undefined;
  /** That note's tags (`imeta` says what a URL without an extension is). */
  noteTagsOf?(eventId: string): string[][] | undefined;
  /** The kind of an event we have (undefined = unknown). */
  kindOf?(eventId: string): number | undefined;
  /** The chat channel a space message we have is in: its `channel` tag, or
   *  the space's default chat channel for an untagged one. Undefined when we
   *  do not have the message, it is not a chat message of `spaceId`, or the
   *  channel cannot be told. */
  chatChannelOf?(eventId: string, spaceId: string): string | undefined;
  /** Display name; `UNKNOWN_NAME` ("someone") when the profile cache has
   *  none — never a hex or npub stub. Asked for the author, a zapper, and
   *  everyone a previewed note mentions. */
  displayName(pubkey: string): string;
  spaceName(spaceId: string): string | undefined;
  /** Pubkeys subscribed to this author (app.watched_by). */
  watchersOf(author: string): string[];
  /** Who an `@everyone` in this space's chat reaches: the space's members
   *  that have somewhere to push to — and nobody unless the author holds
   *  MENTION_EVERYONE there (the emitter checks; absent = nobody). */
  everyoneRecipients?(spaceId: string): string[];
}

/** `@everyone` in a chat message — word-bounded so "@everyoneelse" and
 *  email-ish runs don't match. The mobile and desktop clients light their
 *  in-app badge on the same pattern; keep the three in step. */
export const EVERYONE_RE = /(^|[^\w@])@everyone(?![\w-])/i;

/** A space message that replaces the text of an earlier one: a new kind 9
 *  with `["e", <original id>, "", "edit"]`. */
export function isChatEdit(event: Pick<NostrEvent, "kind" | "tags">): boolean {
  return event.kind === 9 && event.tags.some((t) => t[0] === "e" && t[3] === "edit");
}

export const PREVIEW_MAX = 120;
export const KIND_GIFT_WRAP = 1059;
/** NIP-18 reposts: kind 6 of a note, kind 16 of anything else. */
export const REPOST_KINDS = new Set([6, 16]);
export const RELEASE_KINDS = new Set([31683, 33123]);
/** A wrap that expires within this many seconds is a signal, not a message:
 *  typing (20014) wraps carry `expiration = created_at + 30`. A call invite
 *  (+120) still pushes; so does a receipt (+7 d) from a sender that does not
 *  mark it quiet (below) — the server cannot see kinds, and the phone
 *  discards those (docs/DM_WIRE_CONTRACT.md §8). */
export const SIGNAL_WRAP_MAX_TTL_SEC = 60;
/** The tag a sender puts on the outer kind-1059 event of a wrap that must
 *  never alert — a receipt, an edit, a delete (contract §1, 1.7.0;
 *  shared-types `DM_QUIET_TAG`). It is the sender's word, covered only by
 *  the wrap's ephemeral signature: read it as "send nothing", never as a
 *  reason to trust or drop the wrap. */
export const QUIET_WRAP_TAG = "quiet";

const tagValue = (event: NostrEvent, name: string): string | undefined =>
  event.tags.find((t) => t[0] === name)?.[1];

/** Pure: is this gift wrap a short-lived signal (typing) — or already
 *  expired — and so never worth a push? A missing or malformed
 *  `expiration` is a message. */
export function isSignalWrap(event: NostrEvent, nowSec: number): boolean {
  const raw = tagValue(event, "expiration");
  if (!raw || !/^\d+$/.test(raw)) return false;
  return Number(raw) - nowSec <= SIGNAL_WRAP_MAX_TTL_SEC;
}

/** Pure: did the sender mark this gift wrap quiet? The name alone decides
 *  (`["quiet"]`; anything after it is ignored), so a later version of the
 *  tag that carries a value still reads as quiet here. */
export function isQuietWrap(event: NostrEvent): boolean {
  return event.tags.some((t) => t[0] === QUIET_WRAP_TAG);
}

/** Pure: a wrap that never pushes — marked quiet by its sender, or
 *  short-lived. The one question both the planner and the emitter ask. */
export function isSilentWrap(event: NostrEvent, nowSec: number): boolean {
  return isQuietWrap(event) || isSignalWrap(event, nowSec);
}

/** Distinct `p` recipients other than the author, in the order they are named.
 *  A Set: an event may name thousands. */
function mentionedPubkeys(event: NostrEvent): Set<string> {
  return new Set(event.tags.filter((t) => t[0] === "p" && t[1] && t[1] !== event.pubkey).map((t) => t[1]));
}

/** More distinct `p` recipients than this and an event pushes only to the
 *  one person it is about (the replied-to or reacted-to author), so one cheap
 *  event can't push to a scraped list of users. */
export const MAX_PUSH_RECIPIENTS = 20;

/** `mentionedPubkeys`, cut to `keep` alone when the list is too long. */
function pushRecipients(event: NostrEvent, keep?: string): string[] {
  const all = mentionedPubkeys(event);
  if (all.size <= MAX_PUSH_RECIPIENTS) return [...all];
  return keep && all.has(keep) ? [keep] : [];
}

/** One capped line of a note's content: its words, or what it carries
 *  when it has none ("a photo", "a link to example.com"). Mentions read
 *  "@someone" here — the planner passes names; this form is for callers
 *  that have none (a release title, a search snippet). Exported for tests. */
export function preview(content: string, max = PREVIEW_MAX): string {
  return noteLine(summarizeNote(content), max);
}

/** NIP-10: the note this one replies to — `reply` marker, else `root`
 *  marker, else the LAST positional `e` (deprecated positional scheme). */
export function threadParentId(event: NostrEvent): string | undefined {
  let reply: string | undefined;
  let root: string | undefined;
  let lastPositional: string | undefined;
  let sawMarker = false;
  for (const t of event.tags) {
    if (t[0] !== "e" || !t[1]) continue;
    const marker = t[3];
    if (marker === "reply") reply = t[1];
    else if (marker === "root") root = t[1];
    else if (marker === "mention") continue;
    else lastPositional = t[1];
    if (marker) sawMarker = true;
  }
  if (reply) return reply;
  if (root) return root;
  return sawMarker ? undefined : lastPositional;
}

function releaseAddress(event: NostrEvent): string | undefined {
  const d = tagValue(event, "d");
  return d ? `${event.kind}:${event.pubkey}:${d}` : undefined;
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * What a push about space chat opens: the space, one of its channels, or a
 * channel at one message (`?m=`, the form a shared message link uses; a
 * client that does not know it opens the channel). A channel's id is typed
 * by whoever sent the message, so it is written the way a link needs it.
 */
export function chatUrl(spaceId: string, channel?: string, messageId?: string): string {
  if (!channel) return `soot://space/${spaceId}`;
  const name = Buffer.from(channel, "utf8").toString("utf8");
  const at = messageId && HEX64.test(messageId) ? `?m=${messageId}` : "";
  return `soot://space/${spaceId}/channel/${encodeURIComponent(name)}${at}`;
}

/** The kinds with a page of their own, by what a push calls them. */
const ADDRESSED_NOUNS: Record<string, "track" | "project" | "article"> = {
  "31683": "track",
  "33123": "project",
  "30023": "article",
};

/**
 * The recipient's own track, project or article that a like, a repost or a
 * zap is about: the event's `a` tag (`kind:pubkey:d`), when the address is
 * the recipient's. The address is typed by the event's author, so it is only
 * ever used to pick one of the recipient's own pages; a `k` tag that names
 * another kind means the event is about something else.
 */
export function ownAddressed(
  event: NostrEvent,
  recipient: string,
): { noun: "track" | "project" | "article"; url: string } | undefined {
  const k = tagValue(event, "k");
  for (const tag of event.tags) {
    if (tag[0] !== "a" || !tag[1]) continue;
    const [kind, pubkey, ...rest] = tag[1].split(":");
    const d = rest.join(":");
    const noun = ADDRESSED_NOUNS[kind];
    if (!noun || pubkey !== recipient || !HEX64.test(pubkey) || !d) continue;
    if (k && k !== kind) continue;
    if (noun !== "article") return { noun, url: releaseUrl(noun, tag[1]) };
    try {
      // An article opens by its naddr: the one form every version of the
      // app's article link reads.
      return { noun, url: `soot://article/${nip19.naddrEncode({ kind: 30023, pubkey, identifier: d })}` };
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * What a push about a release opens. The last part of an address is free text
 * (its `d` tag), so it is written the way a link needs it: a "/", "?" or "#"
 * in it would otherwise end the address early.
 */
export function releaseUrl(noun: "track" | "project", address: string): string {
  const [kind, pubkey, ...d] = address.split(":");
  // Through UTF-8 first: half a surrogate pair would make the encoder throw.
  const name = Buffer.from(d.join(":"), "utf8").toString("utf8");
  return `soot://music/${noun === "track" ? "track" : "album"}/${kind}:${pubkey}:${encodeURIComponent(name)}`;
}

export function planNotifications(
  event: NostrEvent,
  ctx: IngestContext,
  deps: PlanDeps,
): NotificationIntent[] {
  // Only traffic on our own relay is trusted for pushes: a foreign relay must
  // not be able to make us push arbitrary people about arbitrary content.
  if (!ctx.isOwnRelay) return [];
  const out: NotificationIntent[] = [];
  const name = () => deps.displayName(event.pubkey);
  const nameOf = (pubkey: string) => deps.displayName(pubkey);
  /** A note of the recipient's that this event points at (liked, reposted,
   *  zapped), read for its words and media — or undefined when we do not
   *  have it or it is not public. */
  const targetSummary = (id: string): NoteSummary | undefined => {
    const content = deps.notePreviewOf(id);
    return content === undefined ? undefined : summarizeNote(content, { tags: deps.noteTagsOf?.(id), nameOf });
  };

  switch (event.kind) {
    case 1: {
      const parentId = threadParentId(event);
      const parentAuthor = parentId ? deps.parentAuthorOf(parentId) : undefined;
      // A space note (h-tagged) is for its members: content-free, like space
      // chat, so its text never transits Expo/APNs/FCM.
      const inSpace = !!tagValue(event, "h");
      const summary = summarizeNote(inSpace ? "" : event.content, { tags: event.tags, nameOf });
      const text = noteLine(summary, PREVIEW_MAX);
      const tagged = pushRecipients(event, parentAuthor);
      // A quote names the quoted note in a `q` tag (NIP-18) and its author
      // in a `p`: say "quoted your note", not "mentioned you".
      const quoted = event.tags.filter((t) => t[0] === "q" && t[1]);
      for (const recipient of tagged) {
        const isReply = !!parentId && parentAuthor === recipient;
        const isQuote = !isReply && quoted.some((t) => t[3] === recipient);
        out.push({
          recipient,
          type: isReply ? "reply" : "mention",
          title: isReply
            ? `reply from ${name()}`
            : isQuote
              ? `${name()} quoted your note`
              : `${name()} mentioned you`,
          body: inSpace ? (isReply ? "replied to you" : isQuote ? "quoted your note" : "mentioned you") : text,
          // The reply itself, for a reply too: its thread draws the note
          // it answers above it. (It used to open the recipient's own note,
          // with the reply somewhere under it.)
          url: `soot://note/${event.id}`,
          collapseKey: `activity:${recipient}`,
          data: { eventId: event.id, actor: event.pubkey },
        });
      }
      // Subscribed authors: top-level PUBLIC notes only — a reply is not a
      // post, and a space-exclusive (h-tagged) note must not reach watchers
      // outside the space.
      if (!parentId && !tagValue(event, "h")) {
        for (const watcher of deps.watchersOf(event.pubkey)) {
          if (watcher === event.pubkey || tagged.includes(watcher)) continue;
          out.push({
            recipient: watcher,
            type: "post",
            title: name(),
            body: noteLine(summary, PREVIEW_MAX, "posted"),
            url: `soot://note/${event.id}`,
            collapseKey: `release:${watcher}`,
            data: { eventId: event.id, actor: event.pubkey },
          });
        }
      }
      return out;
    }

    case 7: {
      const target = [...event.tags].reverse().find((t) => t[0] === "e")?.[1];
      if (!target) return out;
      // NIP-25 content (reactionContent.ts): a downvote tells nobody; an
      // emoji reaction names its first emoji (content is attacker-controlled,
      // so nothing else of it reaches a title); a custom :code: emoji is an
      // image a push can't draw, so it reads as a plain reaction.
      const reaction = readReactionContent(event.content);
      if (reaction.kind === "downvote") return out;
      const emoji = reaction.kind === "emoji" ? reaction.emoji : "";
      const targetAuthor = deps.parentAuthorOf(target);
      // A chat reaction (mobile/web wire contract: kind:7 on a kind:9 carries
      // ["h", spaceId]) is about a space message, not a note — word it and
      // deep-link it like a space mention. The target's content is a
      // non-public space message, so the body stays empty.
      const spaceId = tagValue(event, "h");
      const spaceName = spaceId ? deps.spaceName(spaceId) ?? "a space" : undefined;
      // A space holds notes too. What was reacted to: our own copy's kind
      // when we have it, else what the reaction says (`k`), else a message.
      const claimedKind = tagValue(event, "k") ?? "";
      const targetKind = deps.kindOf?.(target) ?? (/^\d{1,6}$/.test(claimedKind) ? Number(claimedKind) : 9);
      const spaceNote = targetKind === 1;
      for (const recipient of pushRecipients(event, targetAuthor)) {
        if (spaceId) {
          // The channel, and the message in it, only for the message's own
          // author: they wrote there. Anyone else gets the space.
          const channel = !spaceNote && targetAuthor === recipient ? deps.chatChannelOf?.(target, spaceId) : undefined;
          const thing = spaceNote ? "note" : "message";
          out.push({
            recipient,
            type: "reaction",
            title: emoji
              ? `${name()} reacted ${emoji} to your ${thing} in ${spaceName}`
              : `${name()} reacted to your ${thing} in ${spaceName}`,
            body: "",
            url: spaceNote ? `soot://note/${target}` : chatUrl(spaceId, channel, target),
            collapseKey: `space:${spaceId}:${recipient}`,
            data: {
              eventId: event.id,
              actor: event.pubkey,
              targetEventId: target,
              spaceId,
              ...(channel ? { channelId: channel } : null),
            },
          });
          continue;
        }
        // The target's preview is only for its author — a p-tag doesn't
        // entitle an arbitrary recipient to another note's content.
        const liked = targetAuthor === recipient ? targetSummary(target) : undefined;
        // Their own track, project or article: named as that, and opened on
        // its own page (a note thread has nothing to show for it).
        const addressed = ownAddressed(event, recipient);
        // What was liked, by name: a note that is only a picture is "your
        // photo" (its preview used to be the picture's URL, shown as
        // "[link]"); one with words is "your note" and the words follow.
        const noun = addressed?.noun ?? (liked ? targetNoun(liked) : "note");
        const words = !addressed && liked?.words ? capLine(liked.text, 80) : "";
        out.push({
          recipient,
          type: "reaction",
          title: emoji
            ? `${name()} reacted ${emoji}`
            : reaction.kind === "custom"
              ? `${name()} reacted to your ${noun}`
              : `${name()} liked your ${noun}`,
          body: emoji
            ? words || (liked || addressed ? `to your ${noun}` : "")
            : words || (noun === "link" ? liked!.links[0] : ""),
          url: addressed?.url ?? `soot://note/${target}`,
          collapseKey: `activity:${recipient}`,
          data: { eventId: event.id, actor: event.pubkey, targetEventId: target },
        });
      }
      return out;
    }

    case 6:
    case 16: {
      // A repost (NIP-18): `e` names the note, `p` its author. Pushed under
      // the "reaction" type: it uses a like's channel, and the app lists both
      // under activity. `data.repost` is what the preference gate keys its
      // own switch on (off until a client sends it). The content (a copy of
      // the reposted event) is never read: the preview comes from our own
      // copy of the note, for its author only. A repost into a space is for
      // the space: its author may not be a member, so nobody is told.
      if (tagValue(event, "h")) return out;
      const target = [...event.tags].reverse().find((t) => t[0] === "e")?.[1];
      if (!target) return out;
      const targetAuthor = deps.parentAuthorOf(target);
      const k = tagValue(event, "k");
      const music = k === "31683" ? "track" : k === "33123" ? "project" : undefined;
      for (const recipient of mentionedPubkeys(event)) {
        // Only the note's author is told; a `p` for anyone else is a mention
        // inside the reposted note, not a repost of theirs. When we do not
        // hold the note, the first `p` is the author by NIP-18.
        const isAuthor = targetAuthor ? targetAuthor === recipient : recipient === tagValue(event, "p");
        if (!isAuthor) continue;
        const reposted = targetAuthor === recipient ? targetSummary(target) : undefined;
        // Their own track, project or article opens on its own page.
        const addressed = ownAddressed(event, recipient);
        out.push({
          recipient,
          type: "reaction",
          title: `${name()} reposted your ${addressed?.noun ?? music ?? (reposted ? targetNoun(reposted) : "note")}`,
          body: !addressed && reposted?.words ? capLine(reposted.text, 80) : "",
          url: addressed?.url ?? `soot://note/${target}`,
          collapseKey: `activity:${recipient}`,
          data: { eventId: event.id, actor: event.pubkey, targetEventId: target, repost: true },
        });
      }
      return out;
    }

    case 9735: {
      const recipient = tagValue(event, "p");
      if (!recipient) return out;
      // "N sats from <name>" attributes a payment to a person, so the zapper
      // is taken ONLY from the embedded 9734 zap request, and only when that
      // request verifies as an event signed by that key — the receipt's
      // description is otherwise attacker-typed text, and anyone can publish
      // a receipt naming a pubkey they don't control. (The amount comes from
      // parseZapSats, which decodes the bolt11 invoice and cross-checks the
      // request's own claim against it.)
      const description = tagValue(event, "description");
      if (!description) return out;
      let zapper: string | undefined;
      let comment = "";
      try {
        const req = JSON.parse(description) as NostrEvent;
        if (req.kind === 9734 && verifyEvent(req)) {
          zapper = req.pubkey;
          if (typeof req.content === "string") comment = req.content;
        }
      } catch {
        // malformed 9734 — no push
      }
      if (!zapper || zapper === recipient) return out;
      const sats = parseZapSats(event.tags);
      if (sats <= 0) return out;
      const target = tagValue(event, "e");
      // The zapper's comment, else what was zapped — only for its author.
      const zapped = target && deps.parentAuthorOf(target) === recipient ? targetSummary(target) : undefined;
      const said = noteLine(summarizeNote(comment, { nameOf }), 80);
      // A zap of their own track, project or article (the receipt copies the
      // request's `a` tag) opens that page.
      const addressed = ownAddressed(event, recipient);
      out.push({
        recipient,
        type: "zap",
        title: `${sats} sats from ${deps.displayName(zapper)}`,
        body: said || (addressed ? `for your ${addressed.noun}` : zapped ? `for your ${targetNoun(zapped)}` : ""),
        url: addressed?.url ?? (target ? `soot://note/${target}` : `soot://profile/${zapper}`),
        collapseKey: `activity:${recipient}`,
        data: { eventId: event.id, actor: zapper, sats, targetEventId: target },
      });
      return out;
    }

    case 9: {
      // An edit carries the whole new text: whoever the message was for heard
      // about it when it was sent.
      if (isChatEdit(event)) return out;
      const spaceId = tagValue(event, "h");
      if (!spaceId) return out;
      const channel = tagValue(event, "channel");
      const knownSpace = deps.spaceName(spaceId);
      // "<name> in <space>" / "mentioned you". A space we cannot name (no
      // row yet, a lookup that failed) is not called "a space" in a title:
      // the sentence moves to "<name> mentioned you" / "in a space".
      const chatTitle = (verb: string) => (knownSpace ? `${name()} in ${knownSpace}` : `${name()} ${verb}`);
      const chatBody = (verb: string) => (knownSpace ? verb : "in a space");
      // Content-free, like DM pushes: space chat (private spaces included)
      // must not transit Expo/APNs/FCM. The app fetches the message on open.
      // The channel, at this message.
      const url = chatUrl(spaceId, channel, event.id);
      const tagged = pushRecipients(event);
      for (const recipient of tagged) {
        out.push({
          recipient,
          type: "chat",
          title: chatTitle("mentioned you"),
          body: chatBody("mentioned you"),
          url,
          collapseKey: `space:${spaceId}:${recipient}`,
          data: { eventId: event.id, actor: event.pubkey, spaceId, channelId: channel },
        });
      }
      // `@everyone`: every member the emitter hands us (it only does when
      // the author may ping everyone here). Someone tagged by name already
      // has the personal push above. `data.everyone` is what the preference
      // gate keys the per-user and per-space "@everyone off" switches on.
      if (EVERYONE_RE.test(event.content)) {
        for (const recipient of deps.everyoneRecipients?.(spaceId) ?? []) {
          if (recipient === event.pubkey || tagged.includes(recipient)) continue;
          out.push({
            recipient,
            type: "chat",
            title: chatTitle("mentioned everyone"),
            body: chatBody("mentioned everyone"),
            url,
            collapseKey: `space:${spaceId}:${recipient}`,
            data: { eventId: event.id, actor: event.pubkey, spaceId, channelId: channel, everyone: true },
          });
        }
      }
      return out;
    }

    case KIND_GIFT_WRAP: {
      // Content-free by construction: we know only who it is FOR.
      const recipient = tagValue(event, "p");
      if (!recipient) return out;
      // Typing, call control and media keys (≤ 60 s) would buzz the phone
      // for nothing — a room fans a key wrap to every co-participant on each
      // join, leave and reconnect. Same for a wrap its sender marked quiet
      // (receipt, edit, delete, un-react): before the mark, each of those
      // went out as a "new message" the phone then had to throw away.
      if (isSilentWrap(event, deps.nowSec ?? Math.floor(Date.now() / 1000))) return out;
      // data = DMPushData (shared-types): the NSE fetches `eventId` from
      // `relay` over an authenticated socket and decrypts on device.
      // `expiresAt` lets the dispatcher retire a wrap nobody can decrypt any
      // more instead of pushing a loud, empty "new message". The account's
      // pubkey stays out of the payload: Expo, APNs and FCM see only the
      // token, an opaque wrap id and the relay.
      const expiration = tagValue(event, "expiration");
      const expiresAt = expiration && /^\d+$/.test(expiration) ? Number(expiration) * 1000 : undefined;
      out.push({
        recipient,
        type: "dm",
        title: "soot",
        body: "new message",
        url: "soot://dm?segment=messages",
        collapseKey: `dm:${recipient}`,
        data: {
          type: "dm",
          eventId: event.id,
          relay: deps.publicRelayUrl ?? "",
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        },
      });
      return out;
    }

    default: {
      if (!RELEASE_KINDS.has(event.kind)) return out;
      const address = releaseAddress(event);
      if (!address) return out;
      const visibility = tagValue(event, "visibility");
      if (visibility === "private" || visibility === "unlisted") return out;
      // Space-exclusive (h-tagged) releases are non-public everywhere else
      // (isNonPublicEvent); watchers may not be members of the space.
      if (tagValue(event, "h")) return out;
      // A release without a title is "new track", not "new track: untitled".
      const title = capLine(tagValue(event, "title") ?? "", 80);
      const noun = event.kind === 31683 ? "track" : "project";
      const tagged = mentionedPubkeys(event);
      for (const watcher of deps.watchersOf(event.pubkey)) {
        if (watcher === event.pubkey || tagged.has(watcher)) continue;
        out.push({
          recipient: watcher,
          type: "release",
          title: name(),
          body: title ? `new ${noun}: ${title}` : `new ${noun}`,
          url: releaseUrl(noun, address),
          collapseKey: `release:${watcher}`,
          data: { address, actor: event.pubkey, kind: event.kind },
        });
      }
      return out;
    }
  }
}
