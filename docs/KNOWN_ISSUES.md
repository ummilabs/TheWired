# Known Issues & Deferred Fixes

Tracked, intentionally-deferred work and rough edges. Each entry says **why** it
was deferred and **where** the fix would land, so it can be picked up cleanly.

Most entries below came out of the client **event-storm optimization** work
(profile/spaces floods + UI freeze). The shipped parts of that work are
summarized in the agent memory (`project_perf_optimizations.md`); what remains
is here.

---

## Deferred — Client performance

### 1. List virtualization (SHIPPED)

The long lists render through `react-virtuoso`: only the rows around the
viewport are mounted. Chosen over a headless virtualizer because it already
does what these lists need and would otherwise be hand-written: measured
variable heights, a scroll parent that is not the list itself (profile page),
prepending without moving the viewport, and opening on a given row.

**What is virtualized**

| List | Component | Shared piece |
|---|---|---|
| Space notes feed | `NotesFeed.tsx` | `VirtualFeed` |
| Profile tabs (Notes, Reposts, Replies, Media, Reads) | `ProfilePage.tsx` | `VirtualFeed` |
| Media grid | `MediaFeed.tsx` | `VirtualFeed`, one row of tiles per item |
| Space chat | `ChatView.tsx` | `VirtualMessageList` |
| DM conversation | `DMConversation.tsx` | `VirtualMessageList` |
| AI conversation | `AIMessageList.tsx` | `VirtualMessageList` |

**How it holds together** (`client/src/components/virtual/`, `client/src/lib/virtual/`)

- **Feeds** scroll inside the scroll container they always had
  (`customScrollParent`), so a composer or profile header above and the
  load-more control below scroll with them. The render-caps and their reveal
  sentinels are gone; the profile's local paging is driven by the list
  reporting that its last row is rendered. The relay "Load more" button keeps
  its loading, error and retry states.
- **Scroll restoration is anchor-based everywhere** (`useAnchoredScrollRestore`,
  now also for the space feeds, per channel and media filter tab). The saved
  card is usually not in the DOM of a virtualized list, so the hook asks the
  list to bring it in and then re-pins as before. Row heights measured during
  the session are remembered (`itemHeights.ts`) and handed back as starting
  estimates.
- **Message lists** open on the newest row or the unread divider, follow a row
  appended at the tail only while the reader is at the bottom, and keep the
  reader's place when older rows arrive above: the number of rows added at the
  head is worked out from the row keys (`prependShift.ts`) and handed to the
  virtualizer. The bottom pin is released by the reader moving up, not by the
  list correcting its own offset right after a resize.
- **Scroll anchoring at rest** (`viewportAnchor.ts`). The virtualizer turns the
  browser's scroll anchoring off and only compensates while the list is being
  scrolled up. Once scrolling has been quiet for a moment, `ViewportAnchor`
  remembers the row at the top of the viewport and puts it back when rows
  above it change height (media arriving late, AI bubbles dropping their
  action row during a stream). It never undoes a scroll: any scroll is the new
  place. The one scroll it holds through is the virtualizer making room for
  rows added above, which the list announces. It also answers the virtualizer:
  a correction that scrolls the list up looks to the virtualizer like the
  reader scrolling up, and for a moment it then compensates for size changes
  above the viewport itself, on top of the keeper (a reader scrolled up in an
  AI conversation moved by up to 240 px when a reply started, on a production
  bundle only; dev builds order the two differently). The keeper hears each
  of those `scrollBy` calls as it is made and puts its row back before the
  frame is painted.
- **Engagement** follows the rendered range (`useEngagementRange`) instead of
  an observer per card or the first 100 notes, so notes far down a feed get
  their counts. Stored engagement is fetched once per note (a one-shot request
  that closes on EOSE); one live subscription covers the notes rendered right
  now and is replaced as that set changes, so a note stays live for as long as
  it is on screen. Its un-react leg is re-issued as reaction ids become known.
- **Card state survives unmounting** (`useRetainedState`): reply and quote
  drafts, open composers, expanded threads, hidden media. Kept per account:
  the next account to look at the same note does not find it.
- **Inline video and audio** stop when their card leaves the rendered window
  (the element is gone) and come back paused at the position they were left
  at (`useResumePlayback`, in `SmartVideo` and `InlineAudio`). The music
  player is a single element outside the lists and is not affected.
- Every row keeps its `ItemBoundary` and its stable key.

**Measured** (headless Chrome, 1400×900, before = the commit this branched
from, same identity and content, runs back to back):

Elements in the document with the list at rest, and rows mounted:

| List | Elements (before → after) | Rows mounted |
|---|---|---|
| Space notes feed, 500 notes | 35,689 → 711 | 30+ per reveal → 5 |
| Profile feed, 50 to 250 notes | 1,871 → 881 at the top; 18,005 → 872 after scrolling through 250 | 20 per page → 7 |
| Media grid, 650 tiles | 2,919 → 770 | 30+ per reveal → 7 rows |
| Space chat, 3,050 messages | 134,808 → 936 | 3,050 → 17 |
| DM conversation, 2,000 messages | 96,872 → 838 | 2,000 → 23 |
| AI conversation, 200 messages | 10,695 → 1,249 | 200 → 7 |

Opening the list (dev builds; median of 3, the DM row is the first open):

| List | Content on screen after | Long tasks in the first 4 s |
|---|---|---|
| Space chat, 3,050 messages | 2,464 → 140 ms | 377 → 0 ms |
| DM conversation, 2,000 messages (first open) | 1,570 → 162 ms | 2,076 → 68 ms |
| Space notes feed, 500 loaded | 55 → 133 ms | 0 → 54 ms |

Scripted scroll of 1,200 frames at 60 px per frame (down and up), 4× CPU
throttle. Chat and DM on production bundles of both:

| List | Mean frame (up / down) | Worst frame | Long tasks |
|---|---|---|---|
| Space chat | 120.5 / 94.0 → 25.9 / 21.2 ms | 2,000 → 50 ms | 1,207 (126.6 s) → 0 |
| DM conversation | 41.8 / 40.2 → 33.3 / 33.3 ms | 1,217 → 34 ms | 142 (13.5 s) → 0 |

The feeds on dev builds, which overstates the cost of mounting a row (the
local test stack went away before the feeds could be measured on production
bundles):

| List | Mean frame | p95 frame | Long tasks |
|---|---|---|---|
| Space notes feed | 26.8 → 18.6 ms | 67 → 33 ms | 57 (4.3 s) → 1 (0.05 s) |
| Profile feed | 17.7 → 19.4 ms | 17 → 33 ms | 3 (0.7 s) → 9 (0.5 s) |
| Media grid | 22.8 → 30.1 ms | 33 → 100 ms | 16 (6.8 s) → 176 (17.1 s) |

Without the throttle every list holds 16.7 ms frames on both; the worst frame
goes from 50–133 ms to 17–33 ms on the feeds. The media grid is the one place
that got worse in a measurement: rows of four tiles now mount while scrolling
in both directions, where the old render-cap mounted each tile once and kept
it. On a dev build under a 4× throttle that costs more than it saves. A CPU
profile of the dev build shows React's development-only checks dominating row
mounts, so the dev figure overstates it, but the grid was not measured on a
production bundle.

**Trade-offs and what is not covered**

- Rows outside the window are unmounted. State a row keeps in plain `useState`
  is lost when it scrolls far away; the state readers set on purpose goes
  through `useRetainedState`. New per-row state that must survive needs the
  same.
- An inline video or audio no longer keeps playing once its card is far
  outside the viewport, and a video sent to picture-in-picture or fullscreen
  from the browser's own controls closes when that happens. Before, the
  element stayed mounted and kept playing out of sight.
- The chat lists tell the virtualizer's scrolls from the reader's by wrapping
  `scrollBy` / `scrollTo` on the scroller. That relies on how `react-virtuoso`
  is built, so the dependency is pinned to an exact version and
  `virtualizerScrollContract.test.tsx` fails if a version scrolls another way.
- A smooth scroll only animates to a row that is rendered or close to it. A
  jump to a far message or a far "scroll to bottom" goes straight there.
- A feed opened at the very top lets new rows push in, as before. Further
  down, a new row at the top no longer moves what the reader is looking at.
- Find-in-page and anything else that walks the DOM only sees mounted rows.
- Live QA was done in Chromium. The desktop app's WebKit webview has not been
  exercised with these lists.
- In tests there is no layout: wrap the list in `VirtuosoMockContext`
  (`src/__tests__/helpers/virtualList.tsx`), and wait for
  `virtualListSettled()` before querying by role in a list that opens on a
  given row.
- The feed indices are still capped (500 per space feed and media index, 1000
  per author), and the chat subscription still asks for one page: a list only
  gets as long as what the client holds.

### 2. Unmemoized `articles` selector → re-render warning (SHIPPED)

`useProfileNotes` selects the article events with a stable array and parses them
in a `useMemo`. No component selects the whole event map any more: use
`useEventsByIds` or `selectEventByAddress`. `eventStoreRenders.test.tsx` counts
the renders and fails on a new whole-map selector.

### 3. Account-switch freeze (PARTLY SHIPPED — the longest task remains)

The original note blamed `switchAccount` → `performCleanup` →
`relayManager.disconnectAll()` and the redial storm. Profiling a switch between
two accounts in 30 spaces each (loaded feed on screen, dev build) says
otherwise: relay teardown and dialing are 1–2% of the main-thread time. About
85% is React rendering, in three places — the app shell re-mounting when the
switch overlay lifts, the feed's first page rendering, and the shell
re-rendering once per joined space as each space's member list revalidated.

**Shipped:**
- **No-op member syncs skip the store** (`store/thunks/spaceMembers.ts`). After
  a login or switch every space re-fetches the roster it just hydrated from
  IndexedDB; an unchanged answer no longer dispatches. This was the largest
  post-switch cost.
- **Staggered, prioritised redial** (`relayManager.ts`). The platform relay
  dials at once, then a burst of 4, then one relay per 40 ms in rank order:
  the user's write relays, their read-only relays, fan-out targets.
- **Quiet teardown.** `disconnectAll()` no longer fires two store updates per
  relay; `performCleanup` clears the connection rows with one action.

**Measured** (longest main-thread task / total long-task time / long tasks per
switch, medians of 5 switches, builds run back to back):

| | before | after |
|---|---|---|
| 4× CPU throttle | 213 ms / 843 ms / 8 | 221 ms / 407 ms / 2 |
| no throttle | 54 ms / 54 ms / 1 | 58 ms / 58 ms / 1 |

Total blocked time halved and the trail of long tasks after the switch is
gone, but the **longest single task did not move**: it is the shell re-mount,
which no relay-side change touches. The ~1.9 s figure in the original note was
never reproduced with these accounts.

**Still open — where the rest lives:**
- The shell mounts in one synchronous render when `identity.switchingAccount`
  flips back (`App.tsx`). Options: reveal before hydration finishes so the
  mount is cheap and data streams in, or stop rendering closed modals
  (`CreateSpaceModal`, `CreateAlbumModal`, `UploadTrackModal` render on every
  shell update).
- The feed's first paint. Since list virtualization (#1) it mounts only the
  cards in the window instead of a page of 30; the switch has not been
  re-measured since.
- `performLogin` hydration is shared with cold start (#9).

### 4. Relay connection noise from outbox fan-out (SHIPPED)

Outbox routing dials each viewed author's NIP-65 write relays (7–21 per
profile), and an unreachable one used to be redialed forever, each attempt
logging `WebSocket … failed` in the console. Two profiles with dead write
relays produced 97 fan-out dials in 150 s with no end in sight.

**Shipped** (`relayConnection.ts`, `relayManager.ts`, `reconnect.ts`):
- **Strikes.** A connect that never opens, times out (`CONNECT_TIMEOUT`, 15 s),
  or opens and closes again within `STABLE_AFTER` (5 s) is a strike. A
  connection that holds resets the count.
- **Tiers.** `relayManager` classifies every relay at failure time:
  - *app* — the platform relay. Retried forever.
  - *pinned* — relays the user or the app chose: the user's relay list, DM
    relays, anything a feature `connect()`s explicitly, space hosts and mirrors
    (`pinRelay`, called by `groupSubscriptions`), bootstrap and indexer relays.
    Retried forever.
  - *transient* — relays dialed only because someone else's data names them:
    the auto-dial in `relayManager.subscribe` (outbox), a DM recipient's inbox
    (`connectPeer`), the search relay. After `STRIKE_LIMIT` (3) strikes the
    relay is **dropped for the session**: 3 dials, then nothing. Subscriptions
    it never answered get an end-of-stored-events so no EOSE quorum sits out
    its timeout, and later subscriptions skip it.

  Every tier backs off on the same schedule as before (1, 2, 4 … capped at
  60 s). The noise came from fan-out relays, and those are now dropped, so the
  cap for chosen relays did not need to change.
- **Not the relay's fault.** A transient relay is only dropped while some
  non-loopback relay is connected (and `navigator.onLine` is true). With the
  network down it keeps backing off instead.
- **Reset.** The browser `online` event clears strikes, redials whatever was
  backing off and lifts session drops that a live subscription still wants.
  So does an outside relay connecting after none had been connected for 10 s
  (wake from sleep), at most once a minute — a single relay flapping does not
  count.
- **Asking again dials at once.** `relayManager.connect()` on a chosen relay
  that is waiting out its backoff dials immediately (a send to a space whose
  host just came back does not wait for the retry timer), at most once per
  5 s per relay. Transient callers never shorten a backoff.
- Failed dials no longer trip the reconnect-storm detector, and a past storm
  now expires on its own. Dead relays used to hold every healthy relay's
  reconnect to the 10 s storm cooldown.

- **Idle sockets are closed.** A transient relay that no subscription names any
  more is hung up after `IDLE_CLOSE_AFTER` (2 min), and a socket that carried
  only wraps to a DM recipient's inbox after `PEER_IDLE_CLOSE_AFTER` (30 s).
  Subscriptions that go to every read relay ride along on such a socket but do
  not keep it open, and neither do lookups once they are over. Nothing unsent is thrown away, the relay is not marked
  dropped (it is dialed again when something names it), and no other tier is
  ever closed for being idle. The search relay is not closed either once we AUTH
  to it: each new connection costs a signature, and a browser extension asks the
  person for every one.
- **No sign-in where nobody chose the relay.** A transient relay, the search relay
  aside, gets no answer to its AUTH challenge, and the person is not asked
  (`relayManager.isForeign`): it would learn who is reading. A read that it keeps
  back for that (`auth-required:`) ends at once, empty. It is signed in to from the
  moment it becomes a relay of the person's own: one in their relay list or
  message inbox, the host or a mirror of a space they are in (`pinRelay`, at login
  and when an admin adds one), the relay of a group they import. What it kept back
  is asked for again then. A vote reaches a poll's relays as a wrap reaches an
  inbox (`connectPeer`): nothing else of the person's goes there.
- **A relay that asked for AUTH is remembered** for the session. Its next
  connection holds the REQs until the AUTH is answered, so the first one is not
  spent on a relay that hides what we may read. A space's REQ (`#h`) that did
  go out before the AUTH is sent again after it. The signer gets one question
  per relay at a time, however many reads the relay refuses and however many
  challenges it sends meanwhile, and three at most on one connection. After a
  no nothing is asked any more, and nothing is held.
- **Few relays per post, and for all posts together.** For what its text refers
  to, a post gets six, three for one reference (`parseContent`), and one more for
  the note it quotes in a tag. Embeds and the votes of a poll load by themselves,
  so all of them together keep twelve connections open to such relays
  (`relayManager.dialNamed`): one that nothing uses any more makes room, and with
  none the relay is not asked and nobody waits for it. What the person opens (a
  profile, an article, a note) is always dialed.
- **Six of a longer list.** Of an author's write relays, a poll's relays and a
  recipient's message relays the app uses six: connected ones first, dead ones
  last, picked again on each visit or message (`pickNamedRelays`). A space has six
  mirrors at most.
- A group-import preview dials its relay as transient and hangs up when the
  dialog closes without a join (`relayManager.release`).

**Left as is:** a dead relay in the user's own list is still dialed (at most
once a minute, as before) and still logs each attempt; that is the price of
never dropping a relay the user chose.

### 5. "Load more" on accounts with many joined spaces (SHIPPED)

The REQ behind "Load more" was an ordinary subscription. When an account's
standing subs filled a relay's cap, the REQ went to the back of `deferredSubs`,
nothing was sent, and the button spun for the 30 s timeout and then silently went
back to "Load more".

**Shipped:**
- **"Load more" is the top class** (`page`; `feedPager.ts`, for feeds and for the
  profile page), so on a full relay it takes a slot from a lookup or a background
  sub and gives it back once that relay has answered, however long the others take.
  The classes and who yields to whom are in #8. Refreshes (including the automatic
  first fetch of a feed) rank as the view on screen, one below, so they cannot
  crowd it out.
- **Error and retry.** If the relays the list waits for are not connected (after
  a 4 s grace for a reconnect), the feed shows "Couldn't reach a relay to load
  more." with a Retry button; if they are and did not answer in time, it shows
  "The relays took too long to answer." State lives in
  `feed.meta[contextId].loadMoreError`.

**Trade-off:** the parked sub misses live events while it is closed. It is
re-sent with its original filters, so stored events inside its `since`/`limit`
window come back; a sub that only wants events newer than "now" can miss what
arrived in that gap.

#### It also left posts out (SHIPPED)

A feed had one position for all relays: the oldest post it had. "Load more" asked
every relay for what is older than that. A small relay with ten posts from three
years put the position three years back, and everything the other relays held in
between was skipped. The same happened between the filters of one request, and any
event that reached the app moved the position: a profile visit, a quoted old note,
a Discover result. "Refresh" went on from the newest one in the same way. With one
relay that holds 200 posts and one that holds ten old ones, a reader could reach
40 of the 210.

**Shipped** (`feedPager.ts`, `feedPosition.ts`):
- **One position per relay and filter**, moved only by that relay's own answers to
  the feed's own requests. They are read where the subscription receives them,
  before duplicates are dropped.
- **The list ends where it is complete** (`feed.meta[contextId].loadedTo`) while
  there is more to load. Older posts may be in the store already; they show when
  the reader gets there, so a new page always appears below.
- **The end is an empty answer from every relay.** A short one proves nothing,
  because relays have limits of their own. A silent relay is not at its end: the
  message and Retry stay, a second try goes on without it, and its posts are filled
  in when it is back. Only a relay that has been down since before the feed was
  opened is not waited for, or a dead one would hold every feed. What it has is
  filled in too, once it is back.
- **A refresh, a reconnect or coming back to a channel** asks for the newest posts
  again and closes the gap to what was loaded before. An answer that does not say
  what is new (only posts dated far ahead, a group of authors that got nothing next
  to a busy one) is asked for again. If the relay goes silent before the gap is
  closed, the message shows.
- **A changed request** (somebody followed, reposts switched on) starts every relay
  at the top and brings it down to where the list ended, so the change is filled in
  there too.
- **What was not asked for, or is not what its signature says, counts as not sent.**
  A relay that lies spoils only its own position.
- Feed indexes keep the newest 2,000 posts by date. They kept the 500 that arrived
  last, so a long feed lost its newest ones.

**Not covered:**
- Beyond 2,000 posts in one list, "Load more" brings nothing visible.
- A second that holds more posts than a relay hands out at a time cannot be paged
  through. The rest of it is lost, the feed goes on below.
- A post that reaches a relay late, with an old date, while the app is offline is
  not found by a refresh if the list was already loaded past that date.
- A relay that refuses reads for good never proves that it is at its end, so "Load
  more" stays.
- `longform.global`, which the articles on a profile are read from, still keeps the
  500 that arrived last, over all authors.
- The music channel shows what it has and has no end line: the reader picks the
  order of that list.

### 6. Media-feed video thumbnails — re-seek caching (SHIPPED, with residual)

Posterless videos (plain kind:1 videos with no `imeta` thumb) used to re-decode a
first frame every time they scrolled back into view: the near-viewport gate is
non-sticky, so the tile unmounted on scroll-away and **re-seeked from scratch** on
return. On media-dense feeds (100+ videos) those repeated 300–1100ms decodes were
the residual main-thread hitches left after the engagement-storm fix.

**Shipped** (branch `perf/media-thumb-cache`):
- **Enqueue debounce** (`ENQUEUE_DEBOUNCE_MS`, `LazyVideoFrame`): a tile scrolled
  past in <200ms never acquires a load slot, so fast scrolling stops flooding
  `videoLoadQueue` with doomed seeks.
- **Bounded poster cache** (`lib/cache/videoPosterCache.ts`): the painted first
  frame is captured (canvas → JPEG **data URL**) into a 250-entry LRU and rendered
  as a cheap `<img>` on scroll-back instead of re-mounting a `<video>`. Data URLs
  (not blob object-URLs) → no revoke lifecycle, and an evicted entry can't break a
  still-rendered `<img>`. Capture is **silent** (no mid-view re-render) so the
  on-screen tile never flickers; the `<img>` takes over only on the next scroll-by.

**Residual (CORS-bound) — left as a known limit:** reading frame pixels needs a
`<video crossorigin="anonymous">`, which only works on hosts that send permissive
CORS headers; tainted hosts fall back to the old re-seek (no cache entry). The
first video from a non-CORS host does one `crossorigin`→plain remount, then the
origin is remembered (`corsBlockedOrigins`) so later tiles skip the probe. So an
all-non-CORS feed gets only the debounce, not the cache. If that ever matters, the
universal fallback is **B2 — a bounded mounted-`<video>` LRU** (keep the N
most-recently-seeked tiles mounted; no canvas/CORS, but a smaller cap since a live
`<video>` costs more than a JPEG).

### 8. APP_RELAY subscription-cap relief (PARTLY SHIPPED)

**Why:** the platform relay (`APP_RELAY`) is in both `PROFILE_RELAYS` and
`BOOTSTRAP_RELAYS` and is the broadcast target for the feed *plus* every joined
space/channel, engagement, profile, and DM sub, so a busy account (large follow
list / many spaces) exceeds its NIP-11 `max_subscriptions` (100). Which subs won
the slots used to be the order they were opened in, so the chat on screen could
silently never subscribe behind profile and engagement lookups.

**Shipped: classes** (`subClass.ts`, scheduled per socket in
`relayConnection.ts`). Every subscription has one, `background` unless its caller
says otherwise:

| class | what | on a full relay |
|---|---|---|
| `page` | a page the reader asked for ("load more") | takes a slot at once: from a lookup, else a background sub, else an alert |
| `view` | the chat, feed, thread or article on screen | takes a slot at once: from a lookup, else a background sub. Never loses its own |
| `alert` | background chat, gift wraps, mentions, space keys | takes a slot from a lookup; from background only when more than two of those are live |
| `background` | everything else, live reactions and poll votes among it | takes a slot from a lookup, but leaves lookups two |
| `lookup` | one-shot fetches: reaction history, profiles, quotes, follow lists | takes turns, see below |

- **No starvation.** A lookup or page the relay has answered (EOSE) is the first
  to yield, and a lookup that closes passes its slot to the next, so lookups move
  through a slot one after the other. When higher classes
  fill the relay, up to two settled background subs lend their slots to
  lookups; if only alerts and views are live, an alert lends one, at most every
  10 s. A sub that gave up its slot goes back to the front of its class.
- **A view waits only behind other views and pages**, i.e. only when those alone
  fill the relay.
- **The cap is what the relay does, not only what it says.** A `CLOSED … too
  many subscriptions` lowers the cap for that socket to what was live when
  the REQ went out, and the refused sub waits its turn.
- **After a reconnect** REQs go out in class order.

**Trade-off:** a sub that lent its slot misses live events for that time; it is
re-sent with its original filters, as in #5.

**Still open:**
- `relayManager.ts` broadcast fan-out (`subscribe` with no `relayUrls`): stop
  blasting every broadcast sub at `APP_RELAY`; route by need.
- `engagementCollector.ts` / `groupSubscriptions.ts`: consolidate engagement and
  per-space subs to lower the raw sub count on a single relay.

### 9. Cold-start main-thread freeze (~5.5s on initial login)

**Why:** On a fresh launch (observed on 0.6.3), `main-thread frozen 5558ms
(severe)` fires ~7.5s after start, during initial login hydration + first feed
render (IDB hydration, engagement/sub setup, first `NotesFeed` paint).
**Pre-existing** — not introduced by the relay churn fix, and distinct from the
account-switch freeze (#3, ~1900ms via `switchAccount`/`performCleanup`); this one
is the initial cold-start path. The minified stack points at a heavy synchronous
pass during first render (`qw`).

**Where:** `performLogin` (`lib/nostr/login/performLogin.ts`) initial subscribe/hydrate path + the first feed render +
engagement collector setup. Likely wants heavy first-render work deferred
(idle/chunked scheduling). List virtualization (#1) has since cut the first feed
render down to the cards in the window; re-measure before going further. Overlaps
the broader event-storm work (`project_app_freeze_investigation`). Re-measure with
`wiredDebug` to attribute the stall (IDB hydration vs render vs sub setup) before
optimizing.

### 10. In-app screen-share window picker (Meet/Zoom style)

**Why deferred:** `getDisplayMedia` never exposes the window list — the WebView
owns the chooser (macOS 14 WebKit: the "Share This Window / Share This Screen"
overlay where you must click the actual window; macOS 15+: Apple's system
picker; Windows WebView2: Edge's picker dialog). The Chromium-only hints we set
(`selfBrowserSurface: "exclude"`, `surfaceSwitching`, `systemAudio`) are ignored
by WebKit. Meet gets Chrome's picker; Zoom/Discord are Electron and use
`desktopCapturer`, which Tauri has no equivalent for. So a thumbnail grid in
our UI is not a UI change — it needs a native capture pipeline.

**Design (when picked up):**
1. Rust enumerates windows + monitors with thumbnails (`xcap` crate; macOS
   Screen Recording permission is already declared in `Info.plist`).
2. Meet-style picker grid in `features/voice/` refreshing thumbnails every ~1–2s.
3. On pick, Rust captures that source continuously (~15 fps, ≤1080p), JPEG-encodes
   frames and streams them over a local WebSocket to the WebView.
4. The WebView paints frames to a canvas and publishes `canvas.captureStream()`
   as the LiveKit screen-share track — tiles, encoding presets and focus mode
   are unchanged downstream.

**Trade-offs:** ~1 core of CPU on the sharer (capture + JPEG + H.264), 100–200ms
added latency, text slightly softer than the native path (JPEG hop), Windows
occluded-window capture quirks (`PrintWindow`), and no system audio through
this path. Ship behind a "Custom window picker" toggle with the OS picker as the
fallback. Estimate: 3–5 days for both platforms including permission prompts.

**The floating "is sharing a window" bar on Windows** (checked 2026-12-02)
also comes from `getDisplayMedia`: WebView2 shows Chromium's capture bar, and
it names the page's origin, so it reads "http://localhost:14420 is sharing a
window". WebView2 has no API to rename or hide it (`ScreenCaptureStarting` can
only cancel the capture), and Chromium decides whether to show it per request,
with no command-line switch or feature. Serving from another origin would wipe
everyone's stored data and still show a URL. Its Stop sharing button works:
LiveKit unpublishes the ended track and the app's own "You're sharing your
screen" pill goes away with it. The native pipeline above is the only way to
drop the bar.

**Where:** `client/src-tauri/src/` (new `screencap.rs` + IPC commands),
`client/src/features/voice/devices/` (picker UI), `lib/webrtc/livekitClient.ts`
(`setScreenShareEnabled` gains a `source` option that publishes a canvas track
via `localParticipant.publishTrack`).

### 11. A hidden window's page runs slowly on macOS (PARTLY SHIPPED)

**What happens:** with "Keep running in the background" on and the window
closed, the app keeps working but its page is slowed. A 100 ms `setInterval`
fires about twice a second. On an idle Mac a command to the page is still
answered in 2 to 10 ms; with every CPU core busy with other work the page stalls
for seconds at a time (measured on macOS 27.2, Apple M3 Max: nine in ten
commands answered within 0.3 to 8 s, the slowest took 1.4 to 14 s). Messages,
notifications and incoming calls still arrive; on a busy machine they arrive
late.

**Why:** three separate things, read from RunningBoard's lines in the unified
log (`Set darwin role to`, `Set AppNap state`) and from thread priorities
(`ps -M`):

1. The page does not run in the app's process but in WebKit's helpers
   (WebContent, Networking, GPU). One to four seconds after no window shows the
   page (hidden, minimised, or completely covered by other windows), WebKit
   gives up its foreground claim on them and macOS moves all three to the
   Background role: their threads run only when nothing else wants the CPU.
   `backgroundThrottling: "disabled"` (`WKPreferences.inactiveSchedulingPolicy =
   none`) keeps them from being *suspended*, which is what makes background mode
   work at all; it does not keep them in the foreground.
2. WebKit aligns a hidden page's timers to one second.
3. macOS naps the app's own process (App Nap) half a minute to a minute after
   its window goes: lowest priority, timers coalesced.

**Shipped:** the third. `background/awake.rs` holds an `NSProcessInfo` activity
(`NSActivityUserInitiatedAllowingIdleSystemSleep`) while the window is hidden,
so the process that signs and decrypts for the page, posts notifications and
runs the embedded relay is not napped. With every core busy, over six
alternating trials each, it answered in a median of 12 ms with none of 401
calls over a quarter of a second (slowest 0.19 s); without, 51 ms with one call
in six over a quarter of a second (slowest 2.2 s). It takes no power assertion,
so the Mac and its display sleep as before, and it made no measurable
difference to CPU use or wake-ups while idle. `NSActivityLatencyCritical` on
top brings the median to 1 ms, but Apple reserves it for work that needs exact
timing.

**Why the rest is deferred:** no public interface reaches the first two. What
does work uses private ones, and was tried on macOS 27.2 only:

- a RunningBoard assertion (`RBSAssertion`, private `RunningBoardServices`
  framework) carrying WebKit's own "Foreground" attribute (domain
  `com.apple.webkit`) on each helper process, taken from the app's process.
  The helper pids come from WebKit SPI (`_webProcessIdentifier`,
  `_networkProcessIdentifier`, `_gpuProcessIdentifier`);
- the `WKPreferences` key `pageVisibilityBasedProcessSuppressionEnabled` set to
  0, without which the WebContent process stays at the lowest priority even
  with the assertion;
- `hiddenPageDOMTimerThrottlingEnabled` set to 0 for the timers.

With all three, and every core busy, nine in ten commands to the hidden page
were answered within 2 to 12 ms and the slowest took 4 to 26 ms; timers ran at
their own rate. The cost while hidden and idle was about three times the
wake-ups (1,300 a minute against 450) and half as much CPU again (0.2 s a
minute against 0.14 s). The larger cost is the dependency: any macOS update may
change these interfaces, and the app supports macOS 14 and later. If this is
picked up, put it behind a setting that is off by default, look every class and
selector up by name and do nothing when one is missing, and make the claim
follow the WebContent process when WebKit replaces it.

Not measured: a page that is playing audio or holds the microphone. WebKit
keeps its own foreground claim for those, so calls and music should not be
slowed; check before relying on it.

**Where:** `client/src-tauri/src/background/awake.rs`, `settle_awake` in
`client/src-tauri/src/background.rs`.

---

## Deferred — Architecture

### 7. Nostrify-style transport refactor (separate thread)

Adopting `req()`/`AbortSignal` + an `NStore`-shaped interface over
`relayConnection`/`relayManager`/`subscriptionManager`. **Does not fix
performance and is not a federation prerequisite** — it's an ergonomics/
maintainability investment. See the section below for what it must preserve.

---

## Planned Nostrify refactor — contracts the optimization work added

If/when the transport layer is refactored, these seams from the perf work are
**load-bearing** and must be preserved (or re-homed):

1. **The `relayUrl` source distinction into `processIncomingEvent` is the
   batching seam.** `isBurstSource()` (`lib/nostr/pipeline/batching.ts`) batches only `ws(s)://`
   sources; synthetic sources (`"local"` optimistic sends, `"resolve"`/`"search"`/
   `"browse"`/`"embedded"`) stay immediate so awaiting callers read fresh state.
   Whatever replaces `subscriptionManager.onEvent` **must keep passing a real
   relay URL for live subs and the synthetic strings for optimistic/resolver
   paths.** If events arrive without that tag, optimistic sends get a 50ms delay
   and resolvers read stale Redux.

2. **Keep feeding the batching buffer, not per-event dispatch.** The buffer +
   coalesced flush live in the event pipeline (`lib/nostr/pipeline/batching.ts`, downstream of transport). A
   `for await (const msg of pool.req(...))` loop should still call
   `processIncomingEvent(event, relayUrl)` per event — do **not** reintroduce
   per-event `store.dispatch`.

3. **`relayManager.onReconnect()` is now used** by the background-chat-sub rebuild
   (`groupSubscriptions.ts`) to refresh `since` on reconnect. A `req()` model
   handles reconnect internally — re-expose an equivalent reconnect signal, or
   move the fresh-`since` rebuild into the new resubscribe path.

4. **`subscriptionManager.getReconnectSince(subId)` is now wired** (was dead
   code) — the bg-sub rebuild uses it so a reconnect doesn't replay the whole
   backlog. The new model needs a per-subscription "latest event seen" to carry a
   fresh `since` on resubscribe.

5. **`relayManager.subscribe` auto-dials unconnected target relays read-only.**
   Outbox (`useAuthorWriteRelays`) relies on this: passing an author's write-relay
   URLs auto-connects them. An `NPool`-style model needs the same lazy `open(url)`.

6. **These are the call sites the refactor touches** — all go through
   `subscriptionManager.subscribe/close` + `relayManager.onReconnect/
   closeSubscription`, and map cleanly to `req()` + `AbortSignal` (abort = close):
   - `engagementCollector.ts` (`EngagementWindow` — open/close per scroll chunk; the poster child for AbortSignal)
   - `groupSubscriptions.ts` (host-relay bg chat subs, per-channel subs)
   - `feedPager.ts` (feeds and profile tabs: the live subs and "Load more")
   - `useProfileNotes.ts` `useAuthorWriteRelays` (one-shot NIP-65 lookup)
   - `profileCache.ts` `relayFetch` (batched kind:0)

7. **Coalescing opportunity the refactor unlocks:** the per-host background chat
   sub (multi-`#h`) and the active-channel chat sub overlap (both query
   `kinds:[9,5,9005]` + `#h` for the active space). Dedup catches the
   double-delivery today, but a coalescing layer (which `NStore`/`req()` enables)
   could merge them.

8. **Reactions are no longer stored as full events** — they live in
   `reactionsSlice` (`byTarget`/`byEventId`). If the refactor touches the kind:7
   path, keep routing to `addReaction`, not `addEvent`.

9. **Test mocks to update:** 4 test files mock `relayManager` and/or
   `subscriptionManager` (`zap`, `profileCache`, `groupSubscriptions`,
   `subscriptionManager`). Changing these singletons' shapes requires updating the
   mocks — a partial mock that omits a now-required method (e.g. `onReconnect`)
   throws *"X is not a function"* at module load via the transitive import chain.
