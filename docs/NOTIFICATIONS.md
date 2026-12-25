# Notifications (client)

How the desktop and web client decides what to tell the person, how it tells
them, and how the lists that drive it stay the same across their devices.
Code: `client/src/features/notifications/`, `client/src/store/slices/notificationSlice.ts`,
`client/src/lib/nostr/notificationEvaluator.ts`.

## One way in

Everything that notifies is an entry dispatched with `addNotification`. The
bell lists entries, the toast pops them up, `osNotifyMiddleware` turns a new
one into a system notification, and `useOsBadge` mirrors what is unread on the
app icon. Nothing else raises a notification.

An entry is **loud** or **quiet** (`quiet: true`):

| Loud (counted on the icon, may sound) | Quiet (a dot, never counted) |
|---|---|
| direct messages, mentions, replies to my notes, zaps, friend requests | reactions, reposts, posts and releases of people I subscribe to, replies in threads I follow, messages and posts in channels set to "all" |

A quiet entry never pops up in the app; it is listed, and may raise a paced
system notification. Two more flags shape delivery: `silent` (listed only: no
toast, no system notification) and `ephemeral` (feedback on the person's own
action; never saved, removed when not shown).

A toast that runs out or is closed was not read: only the toast goes, and the
entry stays unread in the bell until it is opened. The one exception is an
`ephemeral` entry, which the bell never lists.

**Grouping.** An entry with a `groupKey` folds into the unread entry with the
same key: one "Ada and 3 others reacted to your note", one "4 new replies in a
thread you follow". The folded entry keeps a count, the newest actors and the
ids of the events it holds (`sourceIds`, newest 50). Ids that fall out of it,
and entries dropped by the 100-entry cap, are remembered with the dismissed
ids, so a relay that sends them again cannot bring them back as new. The
words are built when shown (`notificationText.ts`), so a name that loads late
replaces the key.

**Do Not Disturb** silences presentation only: toasts, system notifications
and sounds. The bell and the icon still count what arrives. A zap of the
person's own that failed or was not confirmed is only a toast otherwise; with
Do Not Disturb on it is listed in the bell (`features/wallet/zapPayments.ts`).

## Where entries come from

- **Addressed to me** (`activity/`): replies, mentions, reactions, reposts
  and zaps on my notes. `notificationFeed.ts` opens two subscriptions at sign
  in (loud kinds, quiet kinds; `#p` = me) from the account's activity mark.
  A note that tags more than 20 accounts is no mention of anyone (`tagsCrowd`):
  every answer to one names all of them again. An answer to my own note is a
  reply however many it tags.
- **People I subscribe to**: top-level public notes, and new tracks and
  projects (private and unlisted ones are never announced, nor audio kept off
  the catalogue with `["catalog","none"]`, such as a clip attached to a note:
  the note is the post). A project and its tracks are one entry.
- **Threads I follow**: any new reply under the thread's root, from anyone but
  me. A reply to my own note stays a reply.
- **Spaces**: mentions as before; a channel set to "all" also lists one quiet
  entry per channel, only for a chat channel the person can see (the
  `channel` tag is the sender's word; a `VIEW_CHANNEL` deny hides it). The
  channel left open counts as unread while the window is hidden or another app
  is in front. Encrypted spaces never put message text in an entry (chat,
  mentions, replies, posts).
  - **Unread counts are kept only where they can be cleared.** A count is
    cleared by opening its channel, and every member is sent every channel's
    messages, so a message counts nothing under a channel the space does not
    have (deleted, or made up by the sender) or one hidden from the person.
    Before a space's channels are known the tag is all there is;
    `settleSpaceUnread` (dispatched by the channel list) then drops what the
    list cannot show and makes the space's totals the sum of what is left.
  - **Old messages.** A message from before the app started is listed without
    a pop-up or banner, and one more than two days older than that (a page of
    scrollback for a channel never opened on this device) gets no entry; a
    mention that old is listed silently. Unread counts do not depend on age.
- **Posts into a space** (`activity/spacePosts.ts`): music and articles
  published into the space (its `h` tag) list one quiet entry per channel set
  to "all", in the channel they name or the first open channel of their type.
  A member's ordinary public post also shows in a space's feed channels, but
  it was not posted into the space and lists nothing: following people is
  what subscriptions are for. Only posts first published during the session
  count. A track carries only the time of its latest version and a relay
  keeps only that version, so an edit of an old track looks new unless its
  address was remembered first: each space with a music channel set to
  "all" (and not muted) is asked for its music (`spacePrime.ts`, host relay,
  paged until a page comes back empty, at most 3000 tracks) when the session
  starts, when the space is set to "all", or at its first music post after
  that (a mute that ran out); the first time for all of it, later only from
  shortly before its last complete prime. Its live posts wait for that.
  Addresses go to `spacePostsSeen`, per space, written oldest first (3000
  each, 20 spaces, least recently met first out), apart from the release
  memory of people I subscribe to; a later version of a remembered one is an
  edit. Articles need no prime: they
  keep `published_at` across edits (never believed later than the version). A subscribed author's track is announced as their
  release instead. The host relay is asked for h-tagged articles on the same
  background subscription that carries the space's chat and music.
- **DMs**: one entry per message, filed under its conversation (a room's
  messages under the room). None for a muted conversation, nor for the one
  open in front of the person. A conversation left open while the window is
  hidden or another app is in front is not being looked at, so its messages
  are announced and count as unread; both clear when the person is back and
  the list is at its end. An entry that shows the text of a disappearing
  message carries its `expiresAt` and leaves the bell with it.
- **Friend requests and their answers**: one id per request or answer (its
  rumor id), so a relay that sends one again brings nothing back and the next
  one is announced. Someone who asks again while the first is unread keeps one
  entry. An answer more than two days older than the app's start (a new device
  reading the history) is listed as read.
- Music updates of saved items: unchanged.

`notificationEvaluator.ts` (startup bundle) only decides whether an event may
concern the person and forwards it; the judging code is a lazy chunk.

### The catch-up window

At sign in the feed asks from the account's activity mark (at most 14 days
back; 2 days on a device's first run, listed as read). Events from before the
session started are listed silently. The mark moves to the session start only
after every subscription had a complete answer: every relay the request
reached sent EOSE (a relay that was down never got it and does not hold the
answer back). After that, live events move it too.

A subscription is sent to the relays connected when it is opened. When a read
relay connects that the feed's subscriptions were not sent to (a slow one, one
learned this session, all of them after a start with no network), the feed
opens them again a few seconds later, so that relay is asked from the same
floor; what the session already met is dropped as a duplicate. A relay that
only reconnects is sent the open subscriptions by the relay manager itself.
Release primes wait only on relays that are sent the request: indexer relays
and a relay given up on this session never answer.

### Zaps

A zap receipt counts only when its embedded request is validly signed by the
zapper, the amounts agree, and the receipt is signed by the provider behind
my own Lightning address (`lib/lightning/verifiedZap.ts`, the check behind the
zap numbers too). While only a saved copy of my profile is known
(the relays have not answered for it yet), an unclear receipt is held, for at
most ten minutes, rather than dropped.

### Releases

A track's `created_at` is its latest edit, so that time alone cannot tell a
release from an edit. Tracks and projects now carry `published_at`, kept
across edits (`features/music/publishedAtFor.ts`, spec: "First publication"
in `docs/nips/NIP-XX-Music-Events.md`): a version first published before the
subscription is an edit. For versions without it, the account remembers the
release addresses it has met (`releasesSeen`, newest 2000): a later version of
a known address is an edit.
When someone is subscribed to, their releases from before the subscription
are fetched from the read relays (paged, so a large catalogue is covered) and
remembered without being announced; the person counts as primed (a
`primed:<pubkey>` mark in the same memory) only once every relay answered,
otherwise the next session asks again. A version carrying `revision_summary`
is never announced.

## Shared lists

Two self-encrypted kind-30078 records (NIP-44 to the account's own key) keep
the lists the same on every device. Both go through one engine,
`subscriptions/selfRecordSync.ts`:

- copies are read from the relays directly, each signature checked;
- nothing is published until the app relay (the authority) has answered and
  every copy that arrived is decrypted, nor while a newer copy cannot be read
  (a signer that timed out, a later version): writing over a record this
  device has not read would lose what it holds;
- when the copy relays keep lacks part of what all the copies merge to, the
  merge is published, so an app that wrote over a newer copy it had not read
  loses nothing for long;
- a copy that arrives while a publish is out (a signer waiting for approval)
  is merged onto what was published, not overwritten by it; when that merge
  is a list neither side held, it is stamped after both and goes out next;
- an answer counts only while the connection it came on lasts: while the app
  relay is out of reach nothing is published (the event would wait in the
  socket's queue and go out before the next read), and when it is back the
  record is read again before anything goes out;
- the subscription stays open, so another device's edit arrives live.

### `thewired:notifications`

`{ v: 1, updatedAt, prefs?, spaceModes?, watched?: { <pubkey>: { since } } }`

`updatedAt` stamps `prefs` and `watched` together; the newer document wins as
a whole, and on equal stamps the copy signed later. `spaceModes` merge per
space by their own `updatedAt`. This client writes only `watched` and
`updatedAt` and writes every other field back as merged, unknown ones included.

A subscribe or unsubscribe made before the record is read is kept as a pending
edit with the stamp of the list it was made on. A record newer than that list
is taken with the pending edits replayed on top, never replaced by the local
list as a whole. After a publish, the push server gets the same list
(`watchedPubkeys`). At most 500 people.

### `thewired:thread_subs`

`{ v: 1, threads: { <root note id>: <stamp> }, floor? }`

Signed stamps from `@ishtarservices/core`: `+t` followed at `t`, `−t` unfollowed
at `t`; per thread the larger `|t|` wins, so copies merge in any order. Past
800 entries the oldest unfollows are dropped and `floor` rises over them (the
body has to stay inside NIP-44's 65,535 bytes). At
most 500 threads followed. "Follow threads you reply to" (off by default)
follows a thread when the person replies in it.

## On the icon and the tray

`osBadge.ts`, desktop app only:

- macOS: the count with `setBadgeCount`; only quiet entries waiting show "•"
  (`setBadgeLabel`).
- Windows: an overlay image drawn on a canvas (the count, or a dot).
- Linux: the count only.
- Windows and Linux, while the tray icon exists ("keep running in the
  background"): a red dot for loud entries, a blue one for quiet ones, and
  the count in the tooltip (`background_set_unread`, drawn in Rust in
  `background/tray.rs`).

## Sound

With Sound on, a loud entry plays one: the system's own sound with the
banner (Glass on macOS, IM on Windows, `message-new-instant` on Linux), or a
short two-note chime when the window is in front or banners are off, at most
one every two seconds.

## Bundle

`activity/`, `subscriptions/` and `osNotify.ts` are lazy chunks;
`bundleHygiene.test.ts` fails on a static import that would pull them into
startup.

## Server pushes

What the backend sends to a phone or a closed browser is planned in
`services/backend` (`planNotifications.ts`, `notificationDispatcher.ts`), apart
from everything above.

- **Mute list.** A push is not queued for someone whose NIP-51 mute list (kind
  10000) names the person who acted (`p`), a note it points at (`e`), one of
  its hashtags (`t`) or a word in its text or a zap's comment (`word`). Only the
  public tags of a list published to our relay count: the server cannot read
  the encrypted part.
  A DM is never held back by it, because the server does not know who wrote it.
  If the lookup fails, the push goes out.
- **Retries.** A failed push is tried five times at most (30 s, then 1, 2 and 4
  minutes apart; a DM starts at 3 s), and only for the devices that missed it.
  A request that timed out may have arrived, so it is tried once more and no
  further.
- **Reposts** have their own preference, `reposts`. Nothing is pushed until a
  client sends it as `true`, because an app may have a switch for them the
  server was never told about. Until one sends it, the server answers `null`,
  not `false`: nobody chose it, so a client that adopts the server's
  preferences keeps its own.
- **Edits.** Editing a space message pushes nobody, by name or by `@everyone`.
- **Devices.** `POST /push/devices` takes Expo tokens only.

## Known gaps

- The push server's copy of `watchedPubkeys` carries no stamp: a late retry
  from one device can overwrite a newer list sent by another.
- A person added by a record merge whose posts this session already loaded
  elsewhere: those posts are not listed (the pipeline drops events it met).
- A release edited between a subscription made on another device and this
  device learning of it is announced once.
- A space track without `published_at` (published before the tag was
  written, or by a client that does not write it) edited while its space's
  prime is running is announced once. Tagged tracks are judged by the tag.
