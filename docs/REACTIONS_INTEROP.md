# Reactions, un-react and DM reactions — web ↔ mobile wire contract

The desktop/web client and the mobile app share one wire format for reactions
so a reaction set on either surface renders on the other. The contract below is
fixed; do not invent different tags or kinds. Mobile implements the same
read-side leniencies (rumorId-first-then-wrapId, `"" → "+"`, unknown typed
rumors dropped), so either client can ship ahead of the other.

| Feature | Event | Shape |
|---|---|---|
| Reaction | kind 7 | `["e", targetId]`, `["p", targetAuthor]`, `["k", String(target.kind)]`; content = emoji, `""` normalized to `"+"`; a custom emoji's content is `:shortcode:` and needs `["emoji", shortcode, url]` (NIP-30), with the address of its pack as a fourth element when it has one. Target is a chat message (kind 9): additionally `["h", spaceId]`, published to the space's relay set (host + mirrors). |
| Un-react | kind 5 | `["e", reactionEventId]`, `["k", "7"]`; content `""`. Chat reactions: additionally `["h", spaceId]` so `#h` subscribers receive it. **Never** e-tag the target message — only the reaction event id. |
| Chat reply | kind 9 | `["q", targetEventId]` + `["p", targetPubkey]` (`buildChatMessage`, unchanged). |
| DM reaction | NIP-17 typed rumor | rumor kind 14, tags `["type", "dm_reaction"]`, `["e", <rumorId of target>]`; content = unicode emoji. Removal: `["type", "dm_reaction_remove"]`, same `e` tag, content = the emoji removed. Dual-wrapped like `dm_edit` (recipient wrap + self wrap sharing one rumor). Anchor is the **rumor id**, never a wrap id. Unicode, or `:shortcode:` of the built-in pack: a DM keeps a reaction's name and no address, so no other custom emoji. |
| DM reply | rumor `q` tag | Write `["q", <target's rumorId>]`. Read: resolve rumorId-first, wrapId-fallback (older clients quoted wrap ids, which differ per holder). |

## Custom emoji

- **The image is the event's.** A reaction or post is drawn with the address in
  its own `emoji` tag, never with what a pack here holds under the same name.
  Two images with one name are two reactions (`reactionKey`,
  `features/emoji/customEmoji.ts`).
- **The built-in pack** (`features/emoji/sootPack.ts`, images in
  `public/emoji/soot/`) is published as the set
  `30030:265652922d9492f2926e1428c0b9b8c2707e318108786eaf4ddb9def80d8d859:soot`.
  Its files are addressed as `https://api.thewired.app/<sha256>.png`. An address
  with one of the pack's hashes, on any server, is drawn from the app, and
  counts as the same reaction whichever drawing it names. The list and the
  images are generated together: don't edit them by hand.
- **A space's emoji** are the backend's: `GET /spaces/:id/emoji` for whoever can
  read the space, `POST` and `DELETE` with `MANAGE_SPACE`. An image is one the
  caller uploaded to our server as a `spaceAsset`, at most 256 KB, 100 a space.
  Names that start with `soot_` are taken. A change sends the space nudge
  (kind 20900) with `emoji` in `what`. Messages carry ordinary NIP-30 tags, so
  any client can draw them, and a removed emoji stays in old messages.
  A kind 30030 with an `h` tag says nothing about a space: any member can write
  one.
- **A person's own** are their kind 10030, their own kind 30030 sets and the
  sets the 10030 names. Sets of anybody else that pass by are not offered.

## Where it lives (client/)

- **Builders** — `lib/nostr/eventBuilder.ts`: `buildReaction(…, spaceId?)`,
  `buildReactionDeletion(pubkey, reactionEventId, spaceId?)`.
- **Single publish path** — `features/reactions/reactionToggle.ts`:
  `toggleReaction` (same emoji = un-react, different emoji adds — chat allows
  several per user), `toggleLike` (notes: any own reaction = liked; unlike
  retracts every own reaction, one kind 5 each), relay targeting
  (`reactionRelayTargets`) and the `h` rule (`reactionSpaceId`). Optimistic
  removal with rollback on publish failure. Used by `ReactionPicker`,
  `ChatMessage` pills, `useNoteActions`, `useProfileNoteActions`.
- **Subscriptions** — kind 7 is part of the chat routes (`channelRoutes.ts`,
  `spaceChannelRoutes.ts`) and the background host sub (`groupSubscriptions.ts`).
  `splitChatFilters` (`filterBuilder.ts`) keeps reactions in their own filter so
  they don't consume the 50-message page. Note engagement subs
  (`engagementCollector.tsx`) carry a kind-5 leg whose
  `#e` unions note ids with already-known reaction ids (a kind 5 references the
  reaction, not the note; coverage converges as the sub re-fires).
- **Pipeline** — kind 7 folds into `reactionsSlice` (shape-based, `h` ignored);
  kind 5 → `removeReactionByEventId` (reactor-gated); a kind 5 that arrives
  *before* its kind 7 pre-suppresses it (step 3d). Typed rumors `dm_reaction` /
  `dm_reaction_remove` → `handleDMReactionWrap` → `dmSlice.reactDMMessage` /
  `removeDMReaction`. Unknown `type` rumors are dropped.
- **DM state** — `DMMessage.reactions?: Record<emoji, reactorPubkey[]>`, max 16
  distinct emoji; wrap-id dedup (self-wrap echo applies once); reactions that
  arrive before their target are buffered in `pendingReactions` and drained by
  `addDMMessage`. `replyToWrapId` keeps its name for persistence but holds "the
  q value"; `resolveDMReplyTarget` (`dmUtils.ts`) does rumorId → wrapId
  resolution and the jump uses the resolved message's wrapId.
- **UI** — `components/chat/ReactionPills.tsx` (shared by chat + DMs, own pills
  highlighted, tap toggles); `ReactionPicker` has a select-only, unicode-only
  mode for DMs; DM bubbles get a hover React button and a context-menu entry,
  hidden for legacy rows without a `rumorId`.

## Backend

Chat reactions reach the push planner (`services/backend/src/lib/notifications/planNotifications.ts`)
because they carry `["p", author]`. An h-tagged kind 7 is worded and deep-linked
as a space message ("<name> reacted 🔥 to your message in <space>",
`soot://space/<id>`, empty body since space messages are non-public), collapsed
per space, and gated by the recipient's "reactions" preference. Un-tagged
reactions keep the note wording. `ingestHandlers` also bumps
`member_engagement` counters for h-tagged kind 7s.

DM reactions travel as gift wraps, so the backend only ever sees a content-free
"new message" push for the recipient. The sender's own devices are not pushed for
the sender's copy (messages, edits, deletes, reactions): the relay marks it from
the NIP-42 identity of whoever published it (`DM_WIRE_CONTRACT.md` §7.3). Mobile
consumes `GET /gif/trending|search` and `POST /gif/register-share` as-is.
