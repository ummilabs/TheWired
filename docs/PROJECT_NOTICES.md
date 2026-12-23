# Project notices

A project notice is a short message that only the project can send, shown as a
banner inside the app: "this version cannot update itself, install the fixed
one", "the relay restarts tonight", "calls are unreliable today".

It exists because the updater used to be the only way to reach an installed
app, and an update is exactly what can fail. Notices use a different path, so
one can be shown when the updater is the thing that is broken.

Two limits are accepted and cannot be designed away:

- Only versions that ship with this code can show a notice.
- An app that does not open shows nothing.

Code:

| Part | Where |
|---|---|
| Types and constants, including **the pinned keys** and the link allowlist | `packages/shared-types/src/projectNotices.ts` |
| Reading, checking, matching, choosing (the app and the sending tool run the same code) | `packages/core/src/notices/projectNotices.ts` |
| What the tool needs on top (drafting, the audience table) | `packages/core/src/notices/noticeAuthoring.ts` |
| Fetch, the store, the schedule, this build's audience | `client/src/features/notices/` |
| The banner | `client/src/components/layout/ProjectNoticeBar.tsx` |
| Platform and architecture of the desktop build | `client/src-tauri/src/build_target.rs` (`app_build_target`) |
| The sending tool | `tools/project-notices.ts` (`pnpm notices`) |

**As shipped the feature is inert.** `PROJECT_NOTICE_KEYS` holds no key, and
with no key the app makes no request, starts no timer and stores nothing. It
starts working in the first release built after a key is pinned there.

## Transport

**One signed Nostr event, asked for at the app relay, with a static mirror
behind it.**

The app opens one WebSocket to the app relay, sends one `REQ` for the notice
document of each pinned key, reads until `EOSE` and closes
(`noticeFetch.ts`). If the relay does not answer within 6 seconds (no
connection, a `CLOSED`, no end of answer), it reads the mirror: a static file
holding the same signed event, on hosting that shares nothing with the relay
(`PROJECT_NOTICE_MIRRORS`, a raw file on a branch of the project's public
repository). The mirror is asked **only** when the relay gave no answer; a
relay that answers "nothing" is an answer.

Neither host is trusted. Both only carry an event whose signature is checked
against the pinned key, so a relay or a file host that is taken over can
withhold a notice but cannot write one.

The schedule (`noticeStore.ts`): the first check 2 seconds after the notice
chunk has loaded, then every hour give or take 10 minutes, so installed apps
do not ask in step. A check that reached nothing is retried after 5, 10, 20
and then every 40 minutes. Coming back to the window or back online checks
again when the last check is more than 15 minutes old. Expiry is looked at
every 30 seconds without asking anyone.

### Why the fetch does not go through the event pipeline

The app's relay traffic normally goes through `relayManager`,
`subscriptionManager` and the event pipeline. The notice fetch does not:

- It has to work on the login screen, before any relay is connected and
  before there is an account.
- The pipeline files events under accounts, Redux indices and IndexedDB. A
  notice is none of those; it is one device-wide document checked against a
  pinned key.
- It must not take one of the relay's subscription slots, which the app's own
  traffic is short of.
- Joining the pipeline would put notice code in the startup bundle (the kind
  switch is startup code). See "Bundle" below.

### Rejected

- **A file polled over HTTPS as the only source.** Simple, but a second
  thing to keep available, and nothing the app does not already depend on is
  gained: the app is of little use without its relay anyway. It is kept as
  the fallback instead.
- **A backend route.** The backend sits behind the same host and proxy as the
  relay, so it fails with it, and the gateway requires a signed-in account.
- **Public relays as the fallback.** They drop or rate-limit kinds they do not
  know, and they would learn which addresses run the app.
- **The updater's manifest.** It is the channel that failed.
- **Push or OS notifications.** They need an account and the OS's permission,
  and an urgent notice has to reach an app nobody has signed in to.

## Format

One addressable event (NIP-01: kind, author and `d` tag are its address):

```jsonc
{
  "kind": 30078,                                   // NIP-78 application data
  "pubkey": "<a pinned key>",
  "created_at": 1798000000,
  "tags": [
    ["d", "thewired:project_notices"],
    ["alt", "The Wired project notices"]           // NIP-31
  ],
  "content": "{\"v\":1,\"notices\":[…]}"
}
```

and its content:

```jsonc
{
  "v": 1,
  "notices": [
    {
      "id": "win-update-0-9-0",            // a-z 0-9 '-', 1 to 40; a dismissal is remembered against it
      "severity": "critical",              // info | warning | critical
      "text": "This version cannot update itself. Install the fixed version from the downloads page.",
      "expires_at": 1798600000,            // required
      "action": {                          // optional
        "url": "https://github.com/ummilabs/TheWired/releases/latest",
        "label": "update"                  // update | read
      },
      "target": {                          // optional; a missing field matches everyone
        "platforms": ["windows"],
        "arch": ["x64"],
        "versions": { "from": "0.9.0", "below": "0.9.2" }
      }
    }
  ],
  "revoked": ["<signing key>"]             // read only from the recovery key's document
}
```

**Kind 30078** rather than a new kind: NIP-78 is for exactly this (data one
app keeps for itself, `d` naming the app and the context, content in any
format), relays already store it, and the app already uses it for its other
records. NIP-78 suggests relays serve such data only to its owner after AUTH;
the app relay does not gate this kind, and notices depend on that: the
document must be readable by anyone, signed in or not.

**All notices in one document**, not one event per notice:

- Withdrawing is publishing the document without the notice. With one event
  per notice it would be a deletion request, which a relay may not honour and
  a mirror cannot express.
- "What is live right now" is one event, so there is one thing to compare,
  keep and refuse replays against.
- A static file can mirror it.

An empty document (`"notices": []`) is still published after the last notice
is withdrawn. It is what tells an app that the notices it kept are gone.

**No NIP-40 `expiration` tag on the document.** Each notice has its own
`expires_at` inside the signed content. A relay that honours NIP-40 stops
serving an expired event; if the newest document disappeared that way, an
older signed copy could be published in its place and would be the newest the
relay has.

**The schema version** is `v`, and it is never raised in place. An app that
meets a `v` it does not know refuses the document. A breaking change
therefore gets a **new `d` tag**, and the old document keeps being published
next to it: the apps that only know the old one are the ones notices exist
for.

**Unknown fields**, so later versions can add to the format:

| Where | An app that does not know it | The tool |
|---|---|---|
| A field on the document, a notice or an action | ignores it | refuses to sign |
| An action `label` | shows "Read more" | refuses |
| A field in `target`, or in `target.versions` | **does not show the notice** | refuses |
| A platform or architecture name | never matches it | refuses |
| A `severity` | drops that notice | refuses |

The `target` row is the one that fails closed: an app that cannot evaluate a
targeting rule cannot know it is in the audience, and showing "your version is
broken" to everyone is worse than showing it to nobody new.

## Trust

**The pin** is `PROJECT_NOTICE_KEYS` in
`packages/shared-types/src/projectNotices.ts`: a list of signing keys and one
recovery key, compiled into the app. A document is read only if its signature
verifies against one of them. Nothing fetched at run time can add a key.

**Two kinds of key, so a leaked one can be stopped in apps already
installed:**

- A **signing key** publishes notices. It is the one in day-to-day use.
- The **recovery key** is kept offline. Its documents are shown like a
  signing key's, and it alone can switch a signing key off, by listing it in
  `revoked`. It cannot revoke itself, and a signing key's `revoked` list is
  ignored.

A revocation is remembered on the device and never forgotten. From then on
the revoked key's documents lose whatever their date, and the app no longer
asks for them. An app that was offline during the revocation learns of it the
next time it reads the recovery key's document, so **every later recovery
document repeats the list** (the tool does this). That includes keys that have
since left the pin: the versions that still pin a leaked key are the ones that
need its revocation, so the reader keeps every listed key, pinned in its own
version or not, and `revoke` accepts one that this checkout no longer pins.
Rotation without a leak is the same mechanism in slow motion: pin the new
signing key in a release, and revoke the old one when enough apps have the new
pin.

A revoked key's document does not count for dates either. A new document is
dated after the ones it replaces, and the holder of a leaked key could
otherwise date theirs as far ahead as apps accept, which would leave no date at
which the revocation could be sent.

If the recovery key itself leaks there is no remote fix: the pin changes in
the next release, and until then the damage limits below are what holds.

**What a leaked signing key can do, at worst**, until it is revoked:

- Show up to three banners of **plain text**, one line each, 200 characters
  at most. No markup, no images. Control characters, line separators,
  direction overrides and zero-width characters are refused, so text cannot
  be hidden, reordered or made to look like part of the app.
- Attach at most one button per banner, whose **words are the app's own**
  ("Get the update" or "Read more"), leading only to a place on the **link
  allowlist** (`PROJECT_NOTICE_LINKS`):
  - the project's site, on five exact paths (`/`, `/support`, `/privacy`,
    `/terms`, `/community-guidelines`). Exact paths because the same host
    also serves pages for anyone's profile and music;
  - the project's releases page and anything below it;
  - the project's own spaces, by pinned space id. The list ships empty.

  A link must be `https://`, a lowercase host written exactly, a plain path,
  and nothing else: no port, credentials, query, fragment, percent-escape or
  dot segment. A notice whose link is not allowed is refused **whole**: shown
  without its link it would say something other than what was signed.
- Nothing lasts: every notice must expire, at most 90 days after its
  document was signed.

It cannot run code, open a link without a click, raise an OS notification,
block the app or reach the updater.

The remaining risk is persuasion: text that tells people to do something
harmful by hand ("download from example.com"). The text cannot be a link and
the button cannot leave the allowlist; revocation is the answer to the rest.

**Replay.** The app keeps the signed document it last accepted and passes it
to `chooseNoticeDocument` (as `held`) together with whatever the relay or
mirror serves.
The newest that verifies wins, so an older copy, however validly signed,
loses to the one already seen. That is also what keeps a withdrawn notice
withdrawn. Two documents of the same second are settled the way NIP-01
settles replaceable events (the lower id stands), and the tool dates every
new document at least one second after the one it replaces.

A document dated more than 15 minutes ahead of the device's clock is refused,
so a single far-future document cannot shadow every later one. The kept copy is
the exception: it passed this check when it was accepted, and is not held
against the clock again. Otherwise a clock that is set back would make it "from
the future", and any older copy would take its place. Only a newer document, or
the revocation of its author, replaces it.

Size limits bound everything read: 64,000 characters per relay message, 16
events per answer, 16,384 characters of content, 8 tags, 8 notices, 16 revoked
keys, 200,000 characters of mirror file.

## Targeting

A notice with no `target` is for everyone. Every field present must match.

| Field | Values | Matched against |
|---|---|---|
| `platforms` | `windows`, `macos`, `linux`, `web` | what the binary was compiled for; `web` in a browser |
| `arch` | `x64`, `arm64` | what the binary was compiled for |
| `versions.from` | a version | the app's own version; inclusive |
| `versions.below` | a version | exclusive |

**Platform and architecture** come from the native side in the desktop app
(`app_build_target`, the compiler's own `OS` and `ARCH`). The page cannot
tell by itself: the macOS webview reports an Intel Mac on Apple silicon, and
no webview knows which build of the app it runs in. An x64 build running
under emulation answers `x64`, which is right: a notice about a build has to
match the build. In a browser the platform is `web` and the architecture is
unknown. If the command fails, the platform falls back to the user agent and
the architecture stays unknown.

**An app that does not know a thing is outside every audience that names
it.** Unknown architecture never matches a notice with `arch`; a version that
does not parse never matches a notice with `versions`.

**Versions** are compared as SemVer 2.0.0, exactly, by `compareVersions`:

- Three numeric parts, compared as numbers (`0.10.0` is above `0.9.0`).
- No `v` prefix and no two-part versions. A bound that is not a version makes
  the notice invalid; it is never interpreted.
- A pre-release comes before its release: `0.9.0-beta.1` is below `0.9.0`.
  So `"below": "0.9.0"` includes the 0.9.0 betas, and `"from": "0.9.0"`
  excludes them.
- Build metadata (`+…`) is ignored.
- `from` must be below `below`, or the notice is invalid.

`from` is inclusive and `below` is exclusive so that "everything before the
fix" is written with the fixed version itself: `{"below": "0.9.2"}`.

A target can name versions released before notices existed, but those apps
have no code to show one. The tool says so under its audience table.

## Lifecycle

**Severity**

| | Shown as | Screen reader | Can it be closed |
|---|---|---|---|
| `info` | "Notice", an info icon | `status` (waits its turn) | Dismissed for good |
| `warning` | "Warning", a triangle | `status` | Dismissed for good |
| `critical` | "Urgent", an octagon, a heavier edge | `alert` (interrupts) | "Hide for now": back after 24 hours or when the app restarts |

A critical notice cannot be dismissed for good because the person it is for
may not be the person who first sees it, and because it is the one kind that
must still be there after "not now".

**Dismissal is per device, not per account.** A notice is about the app on
this computer, and it is shown before anyone has signed in. Everything is kept
under one `localStorage` key, `wired:project-notices`: the signed document
last accepted, revoked keys, and dismissed ids with the expiry each had. All
of it is read back as untrusted input; the document's signature is checked
again on every use. A dismissal is forgotten once its notice has expired and
is gone from the document, and a dismissed notice whose life is extended
stays dismissed.

**In a browser, every open tab shares that key**, so the record is never
written from memory alone. Each write first takes in what is stored now: all
revocations and dismissals of both, and the newer document. A tab also hears
when another one writes, so a notice dismissed in one goes in the others.

**Replace**: publish a notice with the same id. Whoever dismissed the old
text does not see the new one; use a new id when they should (the tool says
so). The exception is a notice published again as `critical`: a dismissal
holds for `info` and `warning` only, so it is shown to everyone.

**Withdraw**: publish the document without it. Apps drop it at their next
check, an hour away at most for an app that is running.

**Expiry** is looked at on the device every 30 seconds, so a notice ends on
time in an app that reaches nothing.

**Nothing is shown before the first check has settled**, so a notice
withdrawn since the last run never flashes on screen. If nothing can be
reached, the kept copy is shown: a notice often matters most when the relay
is down.

## The banner

One row per notice: an icon, the severity word, the text, at most one action,
and the control that closes it.

- **Severity never rests on colour.** Each level has its own icon and its own
  visible word; colour and a left edge come on top.
- **In the app shell** it is a strip under the top bar and part of the
  layout. It opens and closes by growing from and to nothing over 200 ms, so
  the panels below slide instead of jumping; with reduced motion it does not
  animate. A chat pinned to its newest message stays pinned through both.
- **Everywhere else** (login, the starting screen, the update screen) it is
  pinned over the top of the window and pushes nothing. Those screens have no
  layout it could be part of, and it must not move a form someone is typing
  in. On macOS it starts below the window buttons and can be used to drag the
  window, like the top bar.
- **A notice never replaces the app tree.** It is a strip, at most 40% of the
  window high, and scrolls inside itself beyond that. This is the difference
  from the update screen and the account-switch screen: an error raised under
  a screen that replaces the tree is never read, and a notice that hid the
  app would be a way to lock people out of it.
- **More than one**: up to three, the most severe first, then document order.
  A dismissed notice gives its place to the next. The tool warns when an
  audience would be sent more than three.
- **Narrow windows**: the text wraps, and where a row has no room for both,
  the controls drop under the text. Nothing scrolls sideways. The desktop
  window is never narrower than 900 px.
- **Keyboard**: the action and the close control are ordinary focusable
  controls with a visible focus ring. After closing a notice the focus moves
  to the next notice's close control, not to the top of the page. Closing the
  last one leaves nothing to move to.
- **Links.** A link to one of the project's spaces opens inside the app when
  the shell is on screen; on the login screen there is no app to open it in,
  so it opens the web page. Site and release links open in the system
  browser, and say so to a screen reader.
- **Errors.** Each row sits in its own `ItemBoundary`, and the link is
  checked against the allowlist again inside the row, so one bad notice
  cannot take the others or the shell with it. The lazy chunk has its own
  boundary with an empty fallback: if it fails to load, the app is as it was
  without it.

## Relation to other surfaces

- **Not the bell, not an OS notification.** Those are per-account records of
  things people did; a notice is from the project, to the device, and has to
  work signed out. A notice never calls `addNotification`, and a test fails
  if the notice code references the notification or OS layers. A later
  version could add an OS notification for `critical`; that would be a
  decision of its own, since it would let the project interrupt people
  outside the app.
- **Next to the update screen (`AutoUpdateGate`), independent of it.** The
  updater installs; a notice only tells. They share no code, storage, request
  or key, so a broken updater cannot take notices with it, and a notice can
  say "the update will not install, get it here" on the update screen itself
  (the floating strip is layered above that screen, which fills the window; a
  test compares the two). A notice cannot start, stop or
  redirect an update.

## Bundle

The startup bundle has almost no room, so none of this is in it.

- The banner, the store, the fetch and the contract are one lazy chunk,
  loaded after first paint through `lazyView` in `app/lazyRoutes.tsx`
  (`ProjectNotices`). It is mounted in `Layout` (the shell strip) and in
  `App` (the floating strip). The startup cost is the two mount points.
- The contract is exposed only through **subpath exports**:
  `@ishtarservices/core/notices` and `@ishtarservices/shared-types/notices`.
  It must never be re-exported from either package's index: the bundler
  groups everything reachable from a package index into the startup chunks.
- The store is a module-level store read with `useSyncExternalStore`, not a
  Redux slice, because a slice would have to be registered at startup.
- `bundleHygiene.test.ts` fails on a static import of the notice code from
  outside the chunk, on a re-export from a package index, on the banner being
  loaded from anywhere but `lazyRoutes.tsx`, and on the test override being
  read outside its development-only block.

## The sending tool

`pnpm notices <command>` (`tools/project-notices.ts`). It checks everything
with the same code the app runs, in strict mode, so what it signs is what an
app accepts.

| Command | Does |
|---|---|
| `create` | Writes a notice file from flags and shows it as the app would |
| `preview <file>` | Checks a file and prints who would see it |
| `publish <file> --dry-run` | Everything but signing and sending |
| `publish <file>` | Adds or replaces the notice in the live document |
| `withdraw <id>` | Publishes the document without it |
| `list` | What is live, when each expires, who sees it |
| `revoke <signing key>` | Recovery key only: switches a signing key off, and publishes an empty document unless `--keep <id>` names a notice |
| `pubkey` | The public key of the key in the environment, and whether the apps pin it |

- **Who sees it.** `preview`, `publish` and `list` print a table of versions
  (from the release tags, plus the edges of each notice's range) against
  Windows, macOS and Linux on x64 and arm64, and the web. It also says which
  audience would be sent more than three notices, and which would not be
  shown.
- **It never publishes blind.** It reads the live document first and stops if
  the relay does not answer: publishing a document built from nothing would
  withdraw every live notice. Expired notices are dropped on the way and
  named.
- **The key is given at run time and goes nowhere.** `NOTICE_NSEC`, or
  `NOTICE_BUNKER` for a NIP-46 remote signer (then the key is not on the
  machine at all). It is read from the environment only, never taken as a
  flag, never written to a file, never printed, and a value that does not
  parse is not echoed back.
- **A remote signer is contacted last.** Each run connects as a new client, and
  many signers accept a `bunker://` address for one connection only. So the
  file, the relay and the ids are checked first, and `list` and `--dry-run` do
  not contact it at all. `pubkey` does. If the signer works that way, make a
  new address for each run that signs.
- **It refuses a key the apps do not pin**, so a notice nobody would show is
  never published by mistake.
- **No default relay.** `--relay` must be given every time.
- **It checks its own work.** The signed event is read back with the app's
  reader before it is sent, and afterwards **each** relay is asked what it
  serves. If one of them does not serve the new document, the run fails and
  names it, whatever the others did. It also says so when the relay the apps
  ask (from `client/.env.production`) is not among those named.
- **`--mirror-file <path>`** writes the signed event as the mirror file, for
  committing to the mirror branch, once every relay serves it. If the file is
  already there and newer than the relay, the run starts from it.
- **`--mirror-only`**, with `--mirror-file`, is for while the relay is down: the
  apps are reading the mirror then, and the relay cannot be asked. The run
  starts from the file (save the one the mirror serves now there first), signs,
  and writes the new document into it. Changes that only the relay had are not
  in it. When the relay is back, publish or withdraw with `--relay` and the same
  `--mirror-file`, so both hold the same document again.
- **`revoke`** starts from what stands *without* the revoked key, so nothing
  that key signed is carried into a document signed by the recovery key. What is
  left can be an old document, with notices that were withdrawn since by the key
  being revoked. So it carries over none of them unless `--keep <id>` names it,
  and prints what it leaves out.

## Development and testing

The pin cannot be exercised without the project's key, so a development
build (`import.meta.env.DEV`) accepts a stand-in. It is read in one place,
`noticeConfig.ts`, inside a block the production build removes; a test keeps
it there, and a production bundle built with the variables set holds none of
them.

| Variable | |
|---|---|
| `VITE_NOTICE_TEST_PUBKEY` | A throwaway signing key (64 hex). Without it the others do nothing |
| `VITE_NOTICE_TEST_RECOVERY` | A throwaway recovery key |
| `VITE_NOTICE_TEST_SPACE` | One space id to allow as a link |
| `VITE_NOTICE_TEST_MIRROR` | A mirror on `http://localhost` or `127.0.0.1` only |

With the stand-in the real mirror is never contacted. The tool's matching
flags are `--test-key` (allows an unpinned key, against a relay on this
machine only), `--test-signing <hex>` (the run's key acts as the recovery
key, the named key as the signing key) and `--test-space <id>`.

`wiredDebug.notices()` in the console says what this app sees and why: the
pinned keys, the audience, when it last checked and what it reached, why each
candidate was refused, what is shown, dismissed and hidden.
`wiredDebug.notices("check")` asks again first.

## Known limits

- **A device whose clock is more than 15 minutes slow** refuses a newly
  signed document as "from the future" until the clock is fixed or 15 minutes
  have passed on it. A clock that is fast shows notices as expired early.
- **A fresh install that cannot reach the relay** has no kept copy to compare
  with, so it shows whatever validly signed document the mirror serves, even
  an old one. Expiry bounds this to 90 days, and the mirror file should be
  updated with every publish.
- **A relay that answers but withholds the document** is not covered by the
  mirror, which is asked only when the relay gave no answer. The relay is the
  project's own; the case in mind is an outage, not a hostile relay.
- **The relay and the mirror host see a request** from each running app,
  about hourly, signed in or not: an address and a time, nothing about the
  account. The mirror is contacted only while the relay is unreachable.
- **One language.** The text is shown as written.
