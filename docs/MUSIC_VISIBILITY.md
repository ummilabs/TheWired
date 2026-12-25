# Music Visibility Model

The intended (and, as of the soot-mobile launch fixes, enforced) semantics for
music events — kinds **31683** (track), **33123** (album), **30119** (playlist) —
across every layer that serves them. This is the reference the backend gates are
tested against; if behavior diverges from this document, the behavior is the bug.

## Visibility states

A music event is in exactly one state, derived from its tags:

| State | Tag shape | Written by |
|---|---|---|
| **public** | no `visibility` tag, no `h` tag | both clients |
| **space** | `["h", <spaceId>]` (no `visibility` tag; optional `["channel", <id>]`) | both clients |
| **space (multi)** | several `["h", <spaceId>]` tags — one per space the event is shared into (no `visibility` tag) | desktop (edits/moves preserve the set; the picker itself is single-select) |
| **private** | `["visibility","private"]` | desktop (NIP-44-encrypted content + cleartext `d`/`p` tags and file hashes), mobile (cleartext metadata tags) |
| **unlisted** | `["visibility","unlisted"]` | treated exactly like private everywhere server-side |
| **local** | `["visibility","local"]`; never published | desktop (a draft, kept on the computer it was made on) |

Both the desktop encrypted form and mobile's cleartext form of `private` must
stay supported: gates key on the *tags* (`visibility`, `h`, `p`), which are
cleartext in both forms. **Any valued `visibility` tag protects** — `private`,
`unlisted`, or an unknown future value — on every layer (relay column, backend
gates, search indexing), so an unrecognised value hides rather than exposes.
A value-less tag (`["h"]`, `["visibility"]`) is ignored everywhere; the mirrored
columns take the first *valued* tag. The relay mirrors `visibility` and `h` into dedicated
`relay.events` columns at insert time (`event_store.rs`), so backend queries can
filter without unpacking JSONB: `h_tags TEXT[]` holds every `h` value in tag
order and the scalar `h_tag` is `h_tags[1]`, with `h_tag IS NULL ⇔ h_tags = '{}'`
(so `h_tag IS NULL` still means "not space-scoped").

## Catalog listing (`catalog:none`)

Orthogonal to visibility. A kind-31683 track may carry `["catalog","none"]`,
meaning: *a real, playable, saveable track its author keeps OFF their catalog;
it lives in the note it was posted with.* Mobile writes it when a user attaches
audio to a plain note. The track is **public** (no `visibility` tag, no `h`
tag) so the note embed can resolve and play it for anyone.

A **listed public** music event is one with no `visibility` tag, no `h` tag,
no `["catalog","none"]` tag, and no `moved` tag (see §Search index). That is
the bar for every public discovery surface and every author-catalog shelf. The single predicate is
`isListedPublicMusic(tags)` in `services/backend/src/lib/musicListing.ts`
(re-exported from `services/musicVisibility.ts`); desktop and mobile parsers
keep their own one-liner (`MusicTrack.inCatalog` on desktop), as they already
do for `visibility`.

`catalog:none` is **not a visibility state and never gates reads**. It only
removes the event from "this author's discography" and "public discovery":

| Layer | listed public | `catalog:none` (public, unlisted) |
|---|---|---|
| Relay REQ | served | served (it's public; the note embed must resolve) |
| `/music/resolve/*`, `/music/access`, HLS, blobs, insights, proposals | as today | **unchanged**, as today |
| `/music/browse`, `/music/browse/albums`, trending sets | included | **excluded** (trending computer, Meilisearch query filter, route re-check) |
| `/search/music` | indexed + returned | indexed, **filtered out** at query time |
| `/discovery/spaces/music` (both `source=members` and `source=shares`) | included | **excluded** |
| Genre/tag counts | counted | not counted |
| OG track page | full metadata | full metadata (a shared note link should unfurl) |
| OG catalog page (`fetchPublicCatalogByPubkey`) | listed | **excluded** |
| Author shelves (mobile + desktop): profile, artist page, library, showcase picker | shown | **hidden**; the owner re-lists it via edit (desktop keeps it in *My Music* with an "Unlisted" label so it can be found) |

Implementation notes:

- **Meilisearch keeps unlisted tracks in the `tracks` index** with an
  `unlisted: true` field and filters them at query time (`NOT unlisted = true`)
  rather than excluding them from the index, because
  `musicService.getArtistSummary` (insights) enumerates an artist's tracks from
  that index and would otherwise lose the owner's play counts for their own
  clips. Docs indexed before the field existed have no attribute and still
  match the `NOT` clause (verified on Meilisearch 1.6), so a deploy does not
  blank browse/search; already-indexed clips are purged by
  the index rebuild, which also resets genre/tag counts to listed-only. The
  backend runs it at every start; `node dist/scripts/rebuildMusicIndex.js`
  (`pnpm music:rebuild-index` in development) runs it by hand, on the host only.
- **Postgres surfaces** (trending computer, `getListedSpaceMusic`,
  `fetchPublicCatalogByPubkey`) leave it out too: the first asks
  `isListedPublicMusic` about each event it chose, the others add
  `NOT (tags @> '[["catalog","none"]]'::jsonb)`, which the relay's GIN index on
  `tags` covers. No relay column.
- **Republishing must preserve the tag.** Any client that rebuilds a track from
  parsed fields (desktop edit / replace-audio / move / duplicate) threads
  `inCatalog` through, or an edit silently re-lists the clip.
- **Albums (33123) never carry it**; tracks only.
- This is unrelated to the legacy `["visibility","unlisted"]` state, which is
  treated as *private* everywhere server-side and which desktop's
  `visibilityOf` reads as `private`. Do not merge the two concepts: a
  `visibility:unlisted` track is hidden from everyone but its grantees; a
  `catalog:none` track is public to everyone, just not catalogued.

## Search index: one doc per release

The Meilisearch `tracks` and `albums` docs are keyed by **event id**, but a
release is an addressable event, so each edit is a new id. Ingest
(`syncMusicSearchDocs` in `workers/ingestHandlers.ts`) keeps exactly one doc
per address, the newest indexable version:

- A newer version (an edit, a shared project's owner-set change, a re-sign, a
  privatize, a `moved` stub) deletes every older version's doc and undoes the
  genre/tag counts of the ones that were counted (`music:counted_events`).
- An older version that arrives after a newer one changes nothing.
- A kind 5 by the author that names the address removes the release's doc. One
  that names an event id removes the doc of that version (`dropMusicVersions`):
  its address is still in use, on a relay whose events don't come here.
- Work for one address is serialized in-process, and each write is waited on
  (`waitForTask`) before the next version of that address looks for it:
  `processEvent` is fire-and-forget and every reconnect replays the music
  backfill.
- `/search/music` also returns one hit per address, the newest version
  (`newestPerAddress`), so an index written before this rule cannot show
  duplicates.
- `musicService.rebuildCounts` runs on every backend start and rebuilds both
  indexes and the counts from `relay.events`, which holds one row per address.

**Moved stubs** (soot `docs/collab-shared-key.md`): a key rotation or a
personal→shared conversion leaves a stub at the old address with a
`["moved", "<kind>:<new pubkey>:<d>"]` tag. It keeps the title but has no
audio, and clients never shelve, list or play it. So a stub is **never indexed
or counted** (`isIndexableMusic`), it is not listed public
(`isListedPublicMusic`), and ingesting it removes the old address's doc.

## Multi-space events

Any event — in practice the music kinds 31683/33123/30119/31686 — may carry
several `["h", <spaceId>]` tags. The contract, enforced by the relay and
mirrored by the backend:

- **Read (any-of):** the event is visible to the author, an access-granting
  `p`-tag (a release's, not a mention's), or a member of **any** listed space (see §"Who may view" for the
  one policy every layer applies). A `#h` filter matches on any of the tags,
  not just the first. Anonymous readers never see it.
- **Publish (all-of, relay gate):** the author must be a member of **every**
  listed space the relay can resolve (`app.spaces ∪ relay.groups`). Ids the
  relay does not know are ignored (the space may be hosted elsewhere), but at
  least one resolved membership is required — an event whose h tags are all
  unknown is rejected. More than 16 distinct `h` tags is rejected with
  `invalid: too many h tags`, on every kind and before any lookup. A single-`h`
  event behaves exactly as before.
- **Zap rollup:** a zap on a multi-space event counts toward each listed
  space (`discoveryService.rollupSpaceZaps` unnests `h_tags`).

## Who may view a non-public event

One policy, evaluated in this order on **every** layer — relay stored REQ and
NIP-50 search (`services/relay/src/nostr/access.rs` → `event_store.rs`,
`nip50.rs`, `sqlite.rs`), relay live broadcast (`connection.rs`), backend
routes (`services/backend/src/services/musicVisibility.ts` `isEventVisibleTo`)
and media (`blobAccess.ts` `authorizeProtectedRef`):

1. No valued `visibility` tag and no valued `h` tag → **public**, anyone.
2. Anonymous (un-AUTHed / no NIP-98) → **denied**.
3. The **author** → allowed.
4. An **access-granting `p` tag** (role table below) → allowed on an event with
   a `visibility` tag, whatever its kind, and in a space on the kinds that are
   shared by name (`SHARED_KINDS` in `access.rs`): the three releases (a grant is
   how a non-member is let into a space exclusive; WIR-76), the key grant of an
   encrypted space, and a removal. On every other kind in a space a `p` tag names
   who is mentioned, answered or added, and mentioning someone must not let them
   read it. The list says what is shared, so a kind nobody thought of stays with
   the members; a new kind that is shared by name has to be added to it.
5. Any valued `visibility` tag → **denied** (private is private even when it
   also carries `h`: a space never widens a private event to its members).
6. `h` only → allowed iff the reader is a member of **any** listed space and,
   in every listed space they belong to, the event's `channel` is open to them
   (VIEW_CHANNEL, docs/CHANNEL_LAYOUT.md § VIEW_CHANNEL is enforced by the
   server; backend `musicVisibility.memberMayView`).

Membership is the union of both worlds the relay knows
(`services/relay/src/db/membership_source.rs`): `app.space_members` (Platform
and A-lite spaces) **and** `relay.group_members` (NIP-29-native groups hosted
on this relay). The backend queries the same union
(`musicVisibility.spacesMemberOf`), so a native-group member who can read a
track over the relay can also resolve it, mint a token and fetch its media.
Both leave out anyone with an active ban in the space, whatever membership rows
exist ([MODERATION.md](./MODERATION.md)).
The embedded SQLite relay has only the relay-native world.

**The backend ingest role** (`RELAY_INGEST_PUBKEYS`, the pubkey of the backend's
`INGEST_SECRET_KEY`) is treated as a member of **every** space for rule 6
(`ReadCtx::serve_all_spaces`, honoured by REQ, NIP-50 search, live broadcast
and the SQLite build alike): that is how the backend ingester sees kind-9 space
chat to plan space-mention pushes and keep live space activity. It gets
nothing under rule 5 — a `visibility`-tagged event stays author/grantee-only
for the role too. Anonymous sockets and authenticated non-members are
unchanged.

Removal takes effect immediately on every DB-backed path (publish, REQ, search,
backend). Live broadcast uses a per-connection membership cache: the backend's
kind-20900 nudge clears it as soon as someone is removed, and it is refreshed
every 30 s in case a nudge is lost.

### p-tag roles

Music p-tags carry a role in the 4th element: `["p", <pubkey>, <relay>, <role>]`.

| Role | Grants access to private content? |
|---|---|
| `owner` | yes (human holder of a shared project key; the event is signed by the project key, so this is how holders read their own gated project as themselves — WIR-172) |
| `collaborator` | yes (project member: viewer) |
| `contributor` | yes (project member: may add their own tracks via kind-31685 proposals) |
| `editor` | yes (project member: may propose any change) |
| `artist` | yes (co-author identity) |
| `featured` | **no** — it is a credit, not a grant |
| any other role | no |
| no role (legacy) | yes (backward compat with pre-role events) |

## The enforcement matrix

| Layer | public | space (`h`) | private/unlisted | public + `catalog:none` |
|---|---|---|---|---|
| Relay query (NIP-01 REQ) | served | relay-gated per NIP-29 membership (any listed space) | relay-gated | served |
| `GET /music/resolve/*` | 200 | 404 unless member/author | 404 unless author/grantee | 200 |
| Album/playlist **child tracks** | included | dropped unless viewer authorized per child | dropped unless authorized | included |
| Browse / search index (Meilisearch, trending) | indexed, one doc per address (§Search index) | **never indexed** (ingest, rebuild, and trending all exclude; a formerly-public version's doc is removed on privatize) | never indexed | indexed with `unlisted: true`; **filtered out** of browse/search/trending/listed-space music; not counted in genre/tag chips |
| Raw blob `GET /<sha>` | 200, immutable cache | 404 without `?tk=` token or a request signed by an authorized pubkey (NIP-98, or a Blossom `t=get` token naming this server); `private, max-age=86400` when served (`MEDIA_STORAGE.md` §4) | same | 200, immutable cache |
| HLS `/hls/<sha>/…` (master, playlists, segments) | 200 | 404 without valid `?tk=`; `private, max-age=86400` when served | same | 200 |
| `GET /music/access` | `{gated:false}` | token minted for authorized viewers only, and only when the blob layer would serve that viewer the sha (see §Blob protection — an author cannot mint for a sha they did not upload) | same | `{gated:false}` |
| `GET /music/insights/*` | 200 | 404 unless member/author/grantee; **404 when no current event exists** (fail closed) | 404 unless author/grantee | 200 |
| `GET /music/revisions/*` | 200 | gated by the **current** version like `/music/resolve`: 404 unless member/author/grantee, 404 when no current event | same | 200 |
| `GET /search` (events index: 1/20/21/22/30023/34235/34236/30119) | indexed; every answer is read from `relay.events` through the same gate | **never indexed** (the index backs an unauthenticated route) | never indexed | indexed |
| Blossom `GET /list/:pubkey` | owner-only (the request must be signed by `:pubkey`: NIP-98, or a Blossom `t=list` token naming this server); it enumerates every uploaded sha, including ones whose only protection is the sha itself | | | |
| `GET /music/proposals/:pubkey/:slug` (kind-31685 list) | 200 | 404 unless member/author (same gate as the project itself; a missing project also 404s) | 404 unless author/grantee | 200 |
| `GET /music/proposals/outgoing` | the caller's own proposals (the request must be signed by them). A listen request is listed once the artist has answered it: until then the list reads the same whether or not there is such a release | | | |
| OG share pages (`thewired.app/music/*`) | full metadata | generic branded page — **no metadata, indistinguishable from a missing slug** | same | track page: full metadata; **absent from the catalog page** |
| "Listening to" status (kind 30315, desktop, off by default) | title, artist and link published | **never published** | never published | never published |

## Blob protection: deterministic per-sha semantics

Blobs are content-addressed and deduped, so one sha can be referenced by many
events by many uploaders. `services/blobAccess.ts` decides protection like this:

1. Only events **authored by an uploader of the blob** (`app.blob_owners` ∪
   `app.music_uploads`) count. A third party publishing an event referencing
   someone else's sha can neither protect it (no griefing kill-switch over
   public tracks) nor expose it.
2. If **any** owner-authored referencing event is public → the blob is public
   (that owner published the bytes openly; gating is moot).
3. Otherwise, if owner-authored protected events exist → protected; a viewer
   must be authorized against **at least one** of them (author / granting p-tag
   / space membership).
4. No owner-authored referencing event any more, but a protected one of theirs
   named the blob before → **closed**: its owners read it, nobody else. See
   "When a protected release is gone" below.
5. No owner-authored referencing events (just uploaded, or referenced only from
   NIP-44-encrypted details) → public by URL **as far as the music check goes**:
   the sha itself is the capability. So an encrypted release names the hashes of
   its files in clear tags (see "What an event says"). A blob
   uploaded *space-scoped* through BUD-02 (`h=<spaceId>`, `MEDIA_STORAGE.md`
   §3–4) is members-only from the moment it is uploaded: the blob layer's scope
   check gates it independently of this music check, and a music upload of the
   same bytes (a `neutral` owner) doesn't make it public. An owner's public
   music release does, though: someone else scoping a public track's bytes into
   their space can't take the track down.

### When a protected release is gone

The relay keeps one version per address and removes a deleted event for good, so
after a deletion request (kind 5), a request to vanish, an expiry or a new
version with other files, `relay.events` no longer says that a file was private
or for a space. `app.protected_media` does: the files each owner's protected
releases have named, with the address of the release. The backend notes them from
`relay.events` every minute (`workers/protectedMediaRecorder.ts`; the ingester
can't, because the relay does not send it events with a `visibility` tag), and
all that are there when it starts. When it deletes a release itself
(`musicService.deleteMusic`), it notes the files that stay.

A noted file that no release names is closed, except when it is still somebody's
to share by its plain URL (`protectedMedia.ownersOfClosedFile`):

- an owner uploaded the bytes openly (Blossom, no `h`), and not as a track.
  Files from before the upload states (migration 0035) say `public` for every
  owner, covers included. For those it does not count for an owner whose own
  protected release named the file. So a picture that somebody put up for
  everyone back then, and later used in a private release of their own, closes
  with that release until they upload it again;
- the address now holds the encrypted form of the release, which may need the file
  without naming it, or a `moved` stub, whose file belongs to a release under another
  key;
- another owner of the same bytes, who never published them in a protected
  release, has encrypted releases.

Uploading the file again starts over: the notes of releases that are gone are
dropped. A transfer of ownership takes them along.

## Capability tokens (`?tk=`)

`lib/mediaToken.ts`: HMAC over `<sha>.<exp>`, default TTL 24h. One token unlocks
**every rendition under one sha** (raw blob + full HLS ladder) — it is not bound
to a viewer. Policy (who may mint) lives at `/music/access`; the token is only
the transport for `<audio>`/hls.js, which cannot send NIP-98 headers.

### Design sketch: per-recipient listen grants (P3, not yet implemented)

Mobile wants "share a private WIP so the recipient can actually play it":

- **Grant path (preferred, Nostr-native):** the owner adds
  `["p", <recipient>, "", "collaborator"]` (or a future dedicated `listener`
  role granted access by `pTagGrantsAccess`) and republishes. The recipient then
  mints their own `?tk=` via `/music/access`. No new token machinery; revocation
  is republishing without the tag.
- **Link path (bearer):** extend `mintMediaToken` to a scoped variant
  (sha + longer TTL + optional recipient pubkey baked into the HMAC input) that
  the owner mints via a new `POST /music/access/grant`. Playable-by-link, but a
  leaked link is a leaked capability until expiry; do not exceed ~7d TTL, and
  keep tokens out of logs (the `?tk=` redaction in `server.ts` already covers
  this).

## Client publishing rules (desktop)

### Where events go

- **Gated events never default to public relays.** `lib/nostr/publish.ts`
  routes any event carrying a valued `h` or `visibility` tag that was published
  without explicit targets to the app relay plus the listed spaces' host relay
  sets (`lib/nostr/gatedTargets.ts`); `features/music/spacePublish.ts` falls
  back to the app relay, never the default write relays, for a space the client
  no longer knows. soot applies the same rule (app relay + host fan-out).
- **What names a protected release goes no further than the release.** A note,
  reaction, repost, comment or deletion repeats the release's address in an `a`
  tag, and the address alone says that the release exists. So an event without
  explicit targets takes over the scope of the releases it names
  (`inheritedScopeTags`). A kind-31685 proposal or listen request is for the
  release's owner: it goes to the app relay, plus the relays of the release's
  spaces, whether or not this device holds the release.
- **Asking names it too.** A REQ or a lookup with a release's address goes to
  `relaysForRelease(address)` (`lib/nostr/releaseRelays.ts`). For a release
  this device doesn't hold that is the app relay alone, since it may be a
  protected one. So may a track that is only known from Listen Together, unless
  the host says that it is public.
- **A deletion goes to our server first, then to the relays that have the
  release** (`takeDown` in `features/music/useDeleteMusic.ts`). The server finds
  the files of a release through the relay's copy of it, which the kind 5
  removes. When the server fails, nothing is sent and the panel says so.
- **Old copies.** A relay can still hold a version from when the release was
  public, or in another space. `releaseDeletion.ts` asks the author's write
  relays and the relays of their spaces for such versions, by author, so the
  question names no release. They get five seconds for all of it. Only versions
  with the author's valid signature count, since the deletion names them. A
  relay that can't answer is taken to have what it was sent, as far as this
  computer knows, and gets the kind 5 if it comes back while the app runs. The
  key of a shared project is only asked for where it is known: on the app relay,
  and elsewhere once a version was public (this computer has one, or the app
  relay has a profile of the key). A shared project that stops being public also
  empties that profile (kind 0), which says its title, its cover and who started
  it.
- **An edit takes the old copies with it** (`publishFor`). When a relay that had
  the release for other people doesn't get the new version, the edit first looks
  for old versions and signs their deletion, then signs the new version, and only
  then sends anything. A signer that refuses changes nothing. What counts is
  where the new version really goes: one for a space on another relay goes to
  that relay alone, so a public version on the app relay is deleted there. A
  version for the same people may stay on the app relay, which checks who asks.
  Every other edit doesn't wait. It looks for what an earlier one missed, and the
  bell says so when the deletion isn't signed.
- **A kind 5 names a release only where it is known already.** Its address is
  made from its title. The relays that have the release are told the address. A
  relay that only has an old version is told the event id, and the address too if
  that version was public. That can take a second signature. Releases on the same
  relays are deleted together, up to 50 at a time. Each such batch is signed
  before any of it is deleted, so a signer that refuses changes nothing about it.
- **A local release stays on its computer.** `signAndPublish` saves an event
  tagged `["visibility","local"]` here instead of sending it, so whatever changes
  a draft (the form, Move, new audio, a project's list) leaves it a draft. Each
  version replaces the one before it. Publishing a draft (`drafts.ts`) signs a
  new version without the tag, dated now. Deleting one tells nobody, unless a
  relay still has a version of it that was published before. Drafts from before
  the tag are known by the list of local event ids.
- **Saving a published release as Local takes it down** (`keepOnlyHere`), in the
  order of a deletion. The server keeps the files that the draft uses. The draft
  is dated after the kind 5 and saved before it is sent, because a kind 5 removes
  the versions up to its own date, here as well.
- **A release no relay takes is said, not lost.** `publishOutbox.ts` sends it
  again for a day, unless it has been changed or deleted since. After 10 seconds
  without an OK, and when every relay it is for refuses it for good (`blocked:`,
  `invalid:`), its author is told, with the relay's words.

### What an event says

- **The `d` of a release that isn't public is random** (`newReleaseSlug.ts`): a
  slug of the title would put the title into every link, note and request. A
  public release is named after its title, with a random ending when its author
  has a release there already: the new one would replace it. An edit, and a form
  that is sent again after an error, keep the `d` the release has.
- **An edit keeps what it doesn't change** (`sharedKey/releaseEdit.ts`):
  `spaceIds`, `channelId`, `sharingDisabled`, `inCatalog`, the audio's hash,
  every member with their role, and the form. A private release written with
  clear tags stays that way, because an app that doesn't know the encrypted form
  would lose it. Only a release that was encrypted is encrypted again, with one
  copy (`encrypted_content`) for each artist and member, the people its `p` tags
  let in.
- **An encrypted release names its files by type and hash**:
  `["imeta", "m audio/flac", "x <sha256>"]` for the audio and
  `["imeta", "m image/*", "x <sha256>"]` for the cover, after its other tags. The
  server needs the hash to know whose file it is. The address, the size and the
  duration are details, and stay encrypted; readers take everything from there
  and ignore these tags.
- **A list names only what its readers may know** (`releaseListing.ts`
  `mayName`). Something public lists public releases only; something for spaces
  lists what each of those spaces may see; something private lists anything.
  That holds for a project's tracks, a track's project, a published folder and
  the profile showcase. What may not be named is left out, and the form says so.
  Of a release that isn't loaded only the people whom the list was for so far may
  know. So it stays on a list that goes to no more people than before, and a
  published folder names it only if its published copy, or an open project in the
  folder, does so already. A project's form also offers to give its author's
  tracks the visibility chosen for the project.
- **An edit that narrows a release looks after the author's own events that name
  it** (`projectTracks.ts`). A project that is for more people stops listing the
  track, unless its author unticks that in the form. Tracks that stay for more
  people than their project stop naming it. A published folder and the showcase
  leave the release out the next time they are saved.
- **Notes on a release (31686)** are for whoever the release is for, in the
  release's channel if it has one, or for the author alone (kept on the device
  and never sent). Only a note on a public release can be public or for another
  space. The tags are in `docs/nips/NIP-XX-Music-Events.md` "Notes on a
  release".

### What leaves the audience

- **Only public releases leave their audience**: Repost (kind 6 embeds the
  whole event) and Post with Note are hidden and refused for `h` / private
  events. Copy Link and Send to DM share only the address and stay available.
- **Share to Space** posts a members-only release only in the chat and music
  channels of its own spaces, by address, and copies it nowhere. It is never
  posted in a notes channel, because a kind-1 note is public. A public release
  goes along to the space's host. The picker shows why a space can't have a
  release (`musicChannelPost.ts` `releaseShareBlockReason`).
- **Listen Together** sends a track's title, cover and media URLs only when
  every listener may see it: public always; space-scoped only inside a voice
  channel of one of its own spaces; private/unlisted/local never
  (`features/listenTogether/listenTogetherService.ts canShareTrackWithListeners`).

### Reading as someone it is for

- **Audio** is read through `audioAddressFor(track)` (`audioAddress.ts`), for
  playing, prefetching, waveforms, saving and exporting. It asks
  `/music/access` for a protected track and answers null when this account may
  not hear it. Its answer runs out, so it is never stored.
- **Covers** are drawn with `Artwork` or `CoverImage` (`useCover.ts`), never
  with a bare `<img>`. The cover of a release that isn't public is loaded with
  the viewer's media grant (`docs/MEDIA_STORAGE.md` §4), for which the server
  applies the same policy as `/music/access`. The grant is one signature a week
  for all covers, where the access routes would take one for each.
- **A space's shelf** asks the space's relay by `#h` as well as by author, so a
  release for the space is found whoever made it. What is listed and counted is
  what `isReleaseAllowedInSpace` allows.

## Known accepted gaps

- Unpublished uploads are public-by-URL until an event references them (rule
  5 above). So are the files of a release for a space on another relay: the
  events that reference them are not on ours. If a protected release here named
  them before, they are closed instead (rule 4), and only their owner can load
  them until they are uploaded again.
- An encrypted release that doesn't name its files: the blob URL inside the
  encrypted content is capability-by-obscurity; the backend cannot gate what it
  cannot see. The next edit adds the hashes.
- The files of a protected release are noted within a minute of its publication.
  One that is gone sooner counts as never published (rule 5), unless its author
  deleted it with `DELETE /music/track|album/…`.
- An encrypted copy of a protected release, at an address of its own, that
  doesn't name its files has no audio: the file is gated while the original is
  up, and closed once it is gone. Uploading the file again after that opens it
  for the copy.
- `visibility:unlisted` has no distinct behavior server-side; it is an alias of
  private until a product decision says otherwise.

## "From spaces" rail: shares, not membership

`GET /discovery/spaces/music?source=shares` serves public releases that were
**shared into a listed space's music channel** (a kind-9 shelf post carrying
`a` + `channel`, see `docs/nips/NIP-XX-Music-Events.md` "Kind-9 shelf post"),
annotated with the space the share landed in, ranked by share recency and
collapsed to each release's newest share (`sharedAt`, `sharedBy`, `shareCount`).
The default `source=members` is the older author-join (public music by people
who run or belong to a listed space).

The gate is on the **release**, never the share: the newest stored version of
the release must have no `h`, no `visibility` and no `catalog:none`. A member
may share a public track into a private room (the room stays private, the
track was already public); a space-exclusive, private or unlisted release never
surfaces no matter where it was shared, and a release whose newest version went
private drops off even though an older public version is still stored. Shares
by suspended pubkeys and releases by suspended authors are dropped, as is any
share older than 90 days (`SHARE_LOOKBACK_SEC`). Shares on decentralized-space
relays are not scanned; the rail reads the platform relay's `relay.events`.

## Cover art of protected releases

`POST /music/upload/cover` records the uploader as the blob's owner, so a
cover referenced by the author's private / space-scoped release (`image` tag,
or an `imeta` with `m image/*`) is gated by the same blob layer as the audio.
Header-less image loaders get the `?tk=` form from the access routes:
`GET /music/access/:pubkey/:slug` (track) returns `cover: { sha256, gated, url,
exp? }` next to the audio token, and `GET /music/access/album/:pubkey/:slug`
returns it for a project. A cover is minted only when the blob layer itself
would serve the viewer; a cover hosted elsewhere (public Blossom) comes back
`gated: false` with its plain URL. Clients should upload covers of protected
releases here, not to a public host. A viewer's media grant works on the same
URL (desktop uses that one, see "Client publishing rules").
