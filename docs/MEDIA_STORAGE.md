# Media storage contract (desktop ↔ mobile ↔ backend)

Where uploaded media goes, who can read it, and how clients render media from
any Blossom server. Shared code lives in `@ishtarservices/core` (`src/media/`);
both apps MUST route every upload through `resolveUploadPlan` and every
own-server space blob through `withMediaGrant`.

## 1. Upload policy

Every upload has a context. There is no default context: a new upload surface
has to pick one.

| Context | Used for | Servers | Scope | Public fallback |
|---|---|---|---|---|
| `space` (gateable) | attachments on `h`-tagged events in a Platform / A-lite space | our server only | `h=<spaceId>` (members-only) | never |
| `space` (not gateable) | attachments in a NIP-29-native group (any relay) | our server only | none | never |
| `spaceAsset` | space icon, onboarding images, space emoji sets, images inside space-exclusive articles | our server only | none | never |
| `dm` | NIP-17 DM / room attachments (AES-GCM ciphertext, `DM_WIRE_CONTRACT.md` §3.4) | personal list | none | never |
| `private` | local-only content (desktop "private" music notes) | personal list | none | never |
| `public` | notes, replies, public articles, profile picture/banner | personal list | none | `PUBLIC_FALLBACK_SERVERS` when `publicFallback` is on |

- **Personal list**: the user's custom servers (+ ours when `keepWiredBackup`),
  or just our server when no custom list is enabled (the default).
- **Gateable** = backend-backed (`space_mode` `platform` or `decentralized`;
  desktop `isBackendBacked`). NIP-29-native groups are also joined from other
  clients (Flotilla, 0xchat, Chachi) that cannot present a media grant, so
  their media is stored unscoped on our server: the hash URL only travels inside
  members-only events.
- **Failure**: when every server in the plan fails, the composer shows an error
  with Retry. Nothing is silently sent anywhere outside the plan.
- **Scoped upload rejected** (403 not a member / 422 not gateable): retry ONCE
  unscoped on our server (`plan.retryUnscoped`), never elsewhere.
- **Context is fixed per attachment.** A pending attachment whose context no
  longer matches the send target (space switched, visibility changed) is
  re-uploaded under the new context or dropped — never sent as-is.
- Music audio and covers keep their own routes (`/music/upload*`) and gate
  (`MUSIC_VISIBILITY.md`).

## 2. Preferences doc

Kind 30078, `d = thewired:media_servers`, plaintext JSON (not secret; the
optional 10063 publish makes it public anyway):

```json
{ "v": 1,
  "custom": { "enabled": false, "servers": [], "keepWiredBackup": true },
  "publicFallback": true,
  "publishServerList": false }
```

- `parseMediaPrefs` returns the defaults for anything unreadable or with an
  unknown `v`, and drops invalid servers. The defaults mean "our server only",
  so a missing, broken or not-yet-loaded doc can never widen where bytes go.
- Clients track `absent | loaded | failed`. While `failed` (relay error,
  timeout) they upload with defaults and **disable saving**, so a read failure
  can't overwrite the real doc with defaults. Saving is read-modify-write.
- Custom servers: https, public host, origin only, max 5
  (`normalizeBlossomServer`). Other users' clients refuse plain-http / private
  hosts, so such a server would make the uploads invisible to everyone else.
  Dev builds may pass `allowInsecureDev` for a local test server.
- **kind 10063** (BUD-03): Settings can import the user's existing list, and
  opt-in publish `custom.servers` as 10063 (never an empty list; ask before
  replacing a different existing 10063).

## 3. Upload request (BUD-02 `PUT /upload`)

Auth is one kind-24242 event per upload (`buildBlossomUploadAuth`):
`t=upload`, `x=<sha256>`, `size`, `m`, `expiration` (+300 s), one
`server=<hostname>` per server in the plan (lowercase, no port; BUD-11), and
`h=<spaceId>` only for a scoped upload.

Our server:

| Condition | Response |
|---|---|
| more than one `h` tag | 400 |
| `server` tags present, none in `BLOSSOM_SERVER_NAMES` | 403 |
| sha on the denylist (moderator-removed) | 451 |
| `h` names a space that isn't backend-known with `space_mode` platform/decentralized | 422 `space_not_gateable` |
| uploader isn't a member of the `h` space | 403 `not_a_member` |
| per-pubkey rate or daily byte quota exceeded | 429 |
| larger than `MAX_BLOB_SIZE`, declared or while it arrives | 413 |

A body that is refused or breaks off leaves no file behind (`lib/spoolUpload.ts`,
used by the music uploads too): only finished uploads count toward the quota.

On success it records the uploader as an owner of the blob, in one of three states:
`public` (an unscoped upload), `scoped` (+ a `blob_scopes(sha, space, pubkey)`
row), or `neutral` (music routes). `public` is never downgraded.

The descriptor `url` is `<PUBLIC_URL>/<sha256>.<ext>` for `jpg png gif webp
avif mp4 webm mov` (`MEDIA_EXT_BY_MIME`) and extensionless otherwise. GET
accepts both forms.

A client keeps a server's `url` only if it names the uploaded hash
(`<origin>/<sha256>[.<ext>]`, any host); otherwise it uses
`<server>/<sha256>.<ext>`, which every Blossom server answers. The URL is what
gets published, so a server doesn't get to put any other link there.

The preflight (`HEAD /upload`) answers 411 without `X-Content-Length` and 400
when it isn't a whole number above zero.

Content type is sniffed from the bytes. Allowed image/audio/video/pdf types are
served as such with `X-Content-Type-Options: nosniff`. SVG is served with
`Content-Security-Policy: sandbox`. Anything else is served as
`application/octet-stream` with `Content-Disposition: attachment`.

## 4. Read gate

`authorizeBlobRead(sha, {tk, viewer})` guards `GET`/`HEAD /<sha>[.<ext>]`,
`?w=` variants and every `/hls/<sha>/…` route.

- **Music check**: `blobAccess.getMusicBlobStatus`, by the rules of
  [MUSIC_VISIBILITY.md](./MUSIC_VISIBILITY.md) §Blob protection. A file whose
  protected release is gone stays closed to everyone but its owners.
- **Scope check**: public if any owner is `public`, or every owner is
  `neutral` / there are no owners, or an owner has published the bytes in a
  public music event (someone re-uploading a public release into their space
  can't make it members-only). Otherwise scoped to the union of the scoped
  owners' spaces. Scoped with no scope rows left → deny (never public).
- The blob is **public** only if both checks say public.
- Otherwise it is **allowed** if any of these holds:
  - a valid music token for the sha
  - a valid viewer grant, or a signed request (NIP-98, or a Blossom `t=get`
    token), whose pubkey is an owner, an admin, a member of any scope space, or
    authorized by the music policy
- A `t=get` or `t=list` token counts only when one of its `server` tags names
  this server. BUD-11 lets a token leave the tag out, which makes it valid
  everywhere: any other server it was shown to could fetch the signer's private
  media here with it. A `t=get` token that doesn't hold is an anonymous
  request, never an error.

| Outcome | Response |
|---|---|
| denied | `404`, the same answer as for a hash that was never uploaded |
| correctly signed but expired token | `401 {"error":"token_expired"}` |
| gated response (every gate mode) | `Cache-Control: private, max-age=86400` |

`SPACE_MEDIA_GATE`: `off` (scope check skipped), `log` (would-deny is logged,
then served), `enforce`. Scope rows are recorded in every mode.

### Viewer grant

`GET /api/media-grant` (NIP-98) → `{ "token": "v1.<pubkey>.<exp>.<hmac>", "exp": <unix> }`

- `hmac = HMAC-SHA256(MEDIA_TOKEN_SECRET, "media-viewer:v1.<pubkey>.<exp>")`, hex.
  Domain-separated from music tokens: neither ever verifies as the other.
- `exp = (floor(now / 604800) + 2) * 604800`. Valid for at least one week; the
  URL is stable all week, so images aren't refetched daily.
- Revocation is the membership check on every GET (60 s cache), not expiry.
  A kicked member's still-valid grant stops working within a minute.
- Clients re-mint when `exp` is below the value the formula gives for "now",
  and once more after any media load error.

## 5. Rendering rules

- **Grant timing**: clients mint the grant at login. Members-only own-server
  media that renders before it exists waits up to 2 s for it (a same-size
  placeholder), so the first request already carries the token.
- **Token**: append `?tk=<grant>` ONLY to own-origin sha URLs
  (`withMediaGrant`), and only for media carried by an event with an `h` tag
  and for the cover of a release that isn't public (`useCover` on desktop).
  Do this once at the parse chokepoint, so every consumer (image, video,
  audio, lightbox, preload, download) gets the tokened URL. Copy/share/link
  `href`s use `stripMediaGrant`.
- **Classification**: extension first; for an extensionless sha URL use the
  event's imeta `m`; else one cached `HEAD` probe (carrying the token).
- **On load error**:
  1. re-mint the grant and retry once (media elements can't see the status);
  2. then `blobFallbackCandidates`: imeta `fallback`, our server, the author's
     kind 10063, each by hash;
  3. then a "media unavailable" tile — not a bare link.
- **Loopback aliases**: `localhost`, `127.x` and `[::1]` with the same port are
  one origin (`sameServerOrigin`); a dev build's URLs and API base may name it
  differently.
- **Encrypted DM blobs**: the same candidate chain. `sha256(ciphertext) === x`
  is still verified before decrypting, so a candidate server can't swap bytes.

## 6. Moderation and deletion

- **The `app.blobs` row stands for the file.** Ownership, scope and
  `app.music_uploads` rows reference it and go with it, so no list names a file
  that is gone.
- **Giving up a file** goes through `releaseBlob` (`services/blobStore.ts`):
  the caller's ownership and upload rows go, and with the last owner the file,
  its cover sizes and its HLS copy. It does nothing for a caller who has no
  claim on the file. It takes turns with `storeBlob`, which every upload ends
  in: the same bytes can be uploaded by somebody else at that moment. A caller
  with more to do in the same transaction uses its two halves: `dropClaim` for
  the rows, and `removeUnclaimed` for the bytes once that is committed.
- **Deleting a release** (`DELETE /music/track|album/:pubkey/:slug`) gives up its
  audio and cover. The release, its older versions and the claims on its files go
  in one transaction, because the release is the only record of what its files
  are. A file stays when
  - another release needs it: one of the same author, or anybody's with the same
    cover URL;
  - its author uses it for something else, since the same bytes are stored once:
    another event of theirs names it (an avatar, a picture in a note), a space
    has it as its image or welcome image, or its `upload_state` is not `neutral`,
    so it was also uploaded outside the music routes. That last one says nothing
    about the audio of a track from before the states were kept, when every owner
    row became `public`;
  - the app says so: `?keep=<sha256>,<sha256>` names files the author uses where
    the server cannot look, in a draft on their computer or inside an encrypted
    private release, and `?keep=all` is for an app that cannot read one of its
    own releases.

  The app can name further files of the release with `?files=<sha256>,<sha256>`,
  for a release the server cannot read or never had. They go under the same
  conditions. None of these conditions counts when a moderator removes a
  release: then its files go whatever else names them. What stays of a private
  or space release is closed to everyone but its author
  ([MUSIC_VISIBILITY.md](./MUSIC_VISIBILITY.md) §Blob protection).
- **Account deletion** gives up every file the account had before the request, in
  one step of its own and in the same way. The step before it, which deletes the
  releases, leaves their files alone. The purge can run late or again, when the
  account is in use again. So a file stays when the account has uploaded it since,
  or published something since that names it.
- **Admin removal** of an event (`platformModeration.removeEvent`) deletes the
  own-server blobs it references that the event's author owns, and denylists
  their shas (another user's media can't be taken down by quoting its URL in a
  reported event). Music routes refuse denylisted shas too (451). The removal and
  `storeBlob` take turns as above, so an upload of the same bytes at that moment
  goes with them or is refused.
  Over a child's safety, or when the admin asks for it, the files aren't deleted:
  they move to `<BLOB_DIR>/held/`, which nothing serves
  ([MODERATION.md](./MODERATION.md) §Reports about a child). A backup or a copy of
  the blob folder takes them along.
- **Admins** pass the read gate, so reported space media can be reviewed.
- **Not yet**: deleting a chat message (kind 5 / NIP-29 9005) doesn't delete
  its blob. The blob stays members-only. GC is a follow-up.
