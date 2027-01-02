# CLAUDE.md -- Project Instructions for Claude Code

## Project Overview

The Wired V1 is a decentralized Nostr-native media platform. The repo is a **pnpm monorepo** with:

| Service | Language | Port | Directory |
|---------|----------|------|-----------|
| Client | TypeScript/React/Tauri | 1420 | `client/` |
| Relay | Rust (axum + tokio + sqlx) | 7777 | `services/relay/` |
| Backend | Node.js/TypeScript (Fastify + Drizzle) | 3002 | `services/backend/` |
| Gateway | Go (NIP-98 auth + rate limiting) | 9080 | `services/gateway/` |
| Shared Types | TypeScript | - | `packages/shared-types/` |
| Landing | Astro + React | - | `services/landing/` |
| Proxy | Caddy (prod) | - | `services/proxy/` |

Infrastructure: PostgreSQL (5432), Redis (6380), Meilisearch (7700), LiveKit (7880) via `docker-compose.yml`.

The Rust relay also compiles to an **embedded SQLite** build (Cargo `embedded` feature) that runs in-process inside the Tauri client (port 7787) for self-hosted spaces — see `client/src-tauri/src/relay.rs`.

## Build & Development

```bash
pnpm install              # Install all workspace dependencies (from root)
pnpm dev                  # PRIMARY: full backend stack via process-compose TUI
                          #   (infra + native LiveKit + relay + backend + gateway, health-gated)
pnpm dev:client           # Vite dev server (web only, port 1420) — run in its own terminal
pnpm dev:backend          # Backend service with tsx watch
pnpm dev:gateway          # Go gateway
pnpm dev:relay            # Rust relay
pnpm dev:infra            # Start Postgres + Redis + Meilisearch + LiveKit (Docker, detached)
pnpm dev:services         # Start all Docker services
pnpm dev:down             # Stop the process-compose app processes (infra stays up)
pnpm build                # Build all packages
pnpm typecheck            # Typecheck all TypeScript packages
```

`pnpm dev` is the recommended path (one scrollable log pane per process, dependency ordering). The
client runs separately (`pnpm dev:client` or `cd client && pnpm tauri dev`). See README §Setup for the
process-compose TUI cheatsheet.

### Client (Tauri)

```bash
cd client && pnpm tauri dev    # Full Tauri desktop app with hot reload
cd client && pnpm tauri build  # Production desktop app bundle
```

### Type Checking

```bash
pnpm typecheck                           # All packages
pnpm --filter @thewired/client typecheck # Client only
pnpm --filter @thewired/backend typecheck # Backend only
```

### Rust (Relay)

```bash
cd services/relay && cargo check   # Check Rust compilation
cd services/relay && cargo build   # Build Rust binary
```

### Rust (Client Tauri)

```bash
cd client/src-tauri && cargo check   # Check Rust compilation
cd client/src-tauri && cargo build   # Build Rust binary
```

**Warning**: `cargo` commands change cwd. Use absolute paths for subsequent commands.

## Monorepo Structure

```
/
├── client/                    # Tauri + React client app
│   ├── src/                   # React source
│   ├── src-tauri/             # Rust Tauri backend
│   ├── package.json           # @thewired/client
│   ├── tsconfig.json          # Extends ../tsconfig.base.json
│   └── vite.config.ts
├── packages/
│   └── shared-types/          # @ishtarservices/shared-types (type-only package)
│       └── src/               # nostr.ts, space.ts, profile.ts, api.ts, permissions.ts, music.ts
├── services/
│   ├── backend/               # @thewired/backend (Fastify + Drizzle + PostgreSQL)
│   │   └── src/               # routes/, services/, workers/, db/, middleware/, lib/
│   ├── gateway/               # Go API gateway (NIP-98 + rate limiting)
│   │   └── internal/          # auth/, ratelimit/, proxy/, cors/, logging/
│   ├── relay/                 # Rust NIP-29 relay (axum + sqlx; pg + embedded sqlite)
│   │   └── src/               # nostr/, protocol/, db/, music/
│   ├── landing/               # Astro marketing site
│   └── proxy/                 # Caddy production proxy config
├── tools/                     # Tracked command-line tools (project-notices.ts → `pnpm notices`, check-env.ts → `pnpm check:env`)
├── config/livekit.yaml        # LiveKit SFU config
├── docs/                      # Design notes, plans, roadmaps (AI_ENGINE, DECENTRALIZED_SPACES, …)
├── docker-compose.yml
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── package.json               # Root workspace scripts
├── CLAUDE.md
└── ARCHITECTURE.md
```

## Client Structure (`client/src/`)

- `app/` -- App root, layout, routing
- `components/layout/` -- Shell components (Sidebar, CenterPanel, RightPanel, TopBar)
- `components/ui/` -- Shared primitives (Button, Avatar, Spinner)
- `features/` -- Feature modules, each self-contained (key ones; see the tree in ARCHITECTURE.md for the full list):
  - `chat/` -- Kind:9 real-time chat with optimistic UI
  - `identity/` -- Login, multi-account switcher, signer detection
  - `dm/` -- NIP-17 encrypted DMs, contacts, friend requests
  - `spaces/` -- NIP-29 spaces, channels, members, moderation; **three space modes** (see below)
  - `music/` -- Music library, player, upload (kinds 31683/33123/30119)
  - `voice/` + `calling/` + `media/` -- LiveKit voice/video channels + 1:1 DM calls (SFU-first, room `dm:<roomId>`), shared `MediaStage` layout engine. Contract: `docs/VOICE_CONTRACT.md`. A LiveKit identity is `<pubkey>` or `<pubkey>:<device>`: read the person with `voiceIdentityPubkey`, never test `identity === pubkey`. Media keys (`docs/E2EE_CALLS.md` §4.1): their times count from when a wrap arrived, never from when a slow signer had opened it
  - `ai/` -- Toggleable AI assistant: engine, providers, gated tools, artifacts (see below)
  - `wallet/` -- NIP-47 NWC wallet + NIP-57 zaps
  - `longform/`, `media/`, `profile/`, `relay/`, `discover/`, `notifications/`, `settings/`, `onboarding/`
- `lib/nostr/` -- Core Nostr protocol layer:
  - `relayManager.ts` -- Multi-relay WebSocket orchestrator (singleton)
  - `relayConnection.ts` -- Single WebSocket wrapper per relay
  - `subscriptionManager.ts` -- REQ/CLOSE/EOSE lifecycle (singleton)
  - `eventPipeline.ts` -- Entry point + the app's one pipeline instance (`processIncomingEvent`, `flushEventPipeline`, `resetEventPipelineCaches`). The stages live in `pipeline/`:
    - `ingest.ts` (validate → dedup → verify → dispatch → index → notify → flush), `batching.ts` (burst buffer, flush, entity sweep), `indexEvent.ts` (**the kind switch**), `deletionIndex.ts` / `modDeleteIndex.ts` (kind 5 / 9005 cases), `spaceFeeds.ts`, `giftWrapHandler.ts` + `friendWraps.ts` + `callWraps.ts` (kind 1059 rumors), `createEventPipeline.ts` (the factory), `evaluationOrder.ts` (import-order pin, don't reorder)
  - `loginFlow.ts` -- Entry point for the login path (`getSigner`, `performLogin`, `tryRestoreSession`, `switchAccount`, `performCleanup`, `performLogout`, …). The code lives in `login/`:
    - `performLogin.ts` (the bootstrap order), `signerSession.ts`, `restore.ts`, `accounts.ts`, `cleanup.ts` (teardown order), `state.ts` (the one shared state object), plus per-step modules (`relayBridge`, `userData`, `relayBootstrap`, `spaces`, `music`, `giftWrapSub`, `followers`, `sessionStore`) and `evaluationOrder.ts`
    - Start a listener that outlives `performLogin` with `startListener(name, …)` (`login/state.ts`): it stops the earlier one of that name, because a login can run again with no cleanup before it, and leaving the account stops them all
    - Import both from the entry files, never from `pipeline/*` or `login/*`
  - `dedup.ts` -- LRU deduplication (100k-entry `lru-cache`, zero false positives, supports `unmarkSeen` for retry)
  - `verifyWorkerBridge.ts` -- Main-thread bridge to Web Worker
  - `signer.ts` / `nip46Signer.ts` -- NostrSigner interface + factory; NIP-46 bunker backend
  - `secretStore.ts` -- transport-secret helpers (bunker URIs, NWC config, LLM keys) over the OS keychain
  - `giftWrap.ts` / `nip44.ts` / `nip17Room.ts` -- NIP-17 gift-wrap crypto (DMs, friend reqs, call signaling, group rooms)
  - `nip65.ts`, `filterBuilder.ts`, `channelRoutes.ts`, `publish.ts`
- `lib/lightning/` -- `zap.ts`, `lnurl.ts` (NIP-57), `bolt11.ts` (what an invoice asks for), `verifiedZap.ts` (is a zap receipt true?), `zapTotals.ts` (the zap numbers), `nwcClient.ts` (NIP-47 NWC)
- `lib/relay/embeddedRelay.ts` -- Control surface for the in-process Tauri SQLite relay
- `lib/db/` -- IndexedDB persistence (idb wrapper):
  - `database.ts` -- Schema definition, DB open/upgrade (versioned; one `thewired_v1` DB — per-account user-state rows are keyed by a `<pubkey>:` prefix in `userStateStore.ts`)
  - `eventStore.ts`, `profileStore.ts`, `userStateStore.ts`, `aiConversationStore.ts`
  - `eviction.ts` -- TTL + LRU cache eviction
- `store/` -- Redux store, one slice per area (identity, relays, spaces, spaceConfig, spaceE2ee, events, feed, feedPrefs, music, dm, friendRequest, notification, reactions, zaps, polls, wallet, ai, features, voice, call, emoji, gif, mediaPrefs, listenTogether, ui)
- `types/` -- Client TypeScript types (nostr, profile, space, chat, media, relay, ai, …)
- `workers/verifyWorker.ts` -- Web Worker for SHA-256 + schnorr verification

## Backend Structure (`services/backend/src/`)

- `routes/` -- Fastify route handlers (spaces, channels, roles, members, moderation, permissions, invites, search, feeds, discovery, push, notifications, analytics, insights, content, profiles, music, proposals, revisions, onboarding, nip05, blossom, gif, voice, **spaceRelays, relayTunnels**, hls, **wellKnown** (mobile universal-links AASA/assetlinks), **linkPreview** (OG share pages for thewired.app/music/* + /profile/*), health)
- `services/` -- Business logic (spaceDirectory, channel, role, moderation, permission, invite, search, feed, discovery, push, notificationEnqueue, analytics, content, music, **musicVisibility + blobAccess** (music access-control policy — see `docs/MUSIC_VISIBILITY.md`), **moderationService + spaceStanding + voiceModeration** (space bans, mutes, kicks) and **platformModeration + reportService** (suspensions, reports): what each action must stop is in `docs/MODERATION.md`, revision, proposal, onboarding, livekit, gif, profileCache, **relayRegistration, cloudflareTunnel**)
- `workers/` -- Background jobs. **`relayConnectionManager` + `ingestHandlers` replaced the old `relayIngester`** (multi-relay ingestion: platform relay + every registered decentralized-space relay). Plus `trendingComputer`, `profileRefresher`, `notificationDispatcher`, `analyticsAggregator`, `discoveryScoreComputer`, `searchIndexSweep`, `transcodeWorker`, `temporaryChannelSweep`, `voiceModerationSweep`.
- `db/schema/` -- Drizzle ORM table definitions (in `app` PostgreSQL schema)
- `db/migrations/` -- SQL migrations, applied in file-name order at startup, each in a transaction (one that cannot run in a transaction starts with the line `-- migrate:no-transaction` and holds a single statement). Before you pick a number, look at the open pull requests too
- `middleware/` -- authContext (X-Auth-Pubkey extraction), errorHandler
- `lib/` -- Redis client, Meilisearch client, Nostr event verifier, `relayUrlGuard` (SSRF guard for BYO relays), `pinnedGet` (GET from a host a stranger chose: use it with the guard's addresses, never a plain `fetch`)

## Gateway Structure (`services/gateway/internal/`)

- `auth/` -- NIP-98 (kind:27235) verification + middleware; kind-24242 (Blossom) tokens go through untouched and carry no identity (the backend verifies them on upload and delete)
- `requrl/` -- what "the URL of this request" is: the NIP-98 `u` check and the proxy both use it, so the signed path is the forwarded path. Never forward a path taken from `r.URL` directly
- `ratelimit/` -- Redis sliding-window per-pubkey limits, plus in-process per-IP limits (IPv6 by /64) that run before signature verification
- `proxy/` -- Reverse proxy to backend (strips `/api` prefix)
- `cors/` -- CORS middleware
- `logging/` -- Request logging middleware

## Relay Structure (`services/relay/src/`)

- `nostr/` -- Event types, filter matching, schnorr verification, NIP-29 handlers
  - **Groups** (`nostr/nip29/`, rules in `docs/DECENTRALIZED_SPACES.md`): every management event (9000–9022) passes `intake.rs` before its handler: it counts once, for the signed-in key that signed it, and names one group. A group changes only through `Db::manage_group`, which stores the event in the same transaction and keeps the order of changes, the last admin and `MAX_GROUP_MEMBERS`; never cut the 39002 list, clients take it for the full roster. The id of a deleted group or space is not given out again: whatever creates one asks `Db::group_id_used` (relay) or `spaceIdUsed` (backend) first.
  - Kind 20900 (the backend's "this space changed") is accepted from the ingest keys only, within a minute of being signed, and goes once to the members of the space. The client takes it from the app relay only, and asks the backend before it takes a space down.
- `protocol/` -- WebSocket message routing (REQ/EVENT/CLOSE/AUTH), subscription management, NIP-42, NIP-50, connection and publish limits
  - Every frame to a client goes through `WsOut` (`connection.rs`), which bounds each write by a timeout: never write to the socket directly. A REQ's answer is streamed (`stored.rs`), never collected. Live events go out as `LiveEvent::shared(event)`; on the publish path use `accept_live` (`handler.rs`), which also charges the key's event budget.
  - What a connection holds while it is open is bounded by `Allowance` (`subscription.rs`), half of it before the connection signs in. Anything new that is kept per connection needs a bound there.
- `db/` -- **Two backends behind a `Db` enum**: PostgreSQL (`event_store.rs`, `group_store.rs`) and embedded SQLite (`sqlite.rs`, `sqlite_groups.rs`, `embedded` Cargo feature). `membership_source.rs` abstracts membership authority (relay-native vs backend). Parity-tested in `tests/db_parity.rs`.
  - `relay.events` mirrors every `["h", id]` tag into `h_tags TEXT[]` (GIN) and keeps the scalar `h_tag = h_tags[1]`; invariant `h_tag IS NULL ⇔ h_tags = '{}'`. Backend "is it public?" checks read `h_tag IS NULL`; any-of membership reads `h_tags && …`. Multi-h events: read = member of ANY listed space, publish = member of EVERY resolved space (`nostr/membership_gate.rs`, max 16). See `docs/MUSIC_VISIBILITY.md`.
  - **Migrations** (`migrations/*.sql`, `db/migrations.rs`): `relay.schema_migrations` records each file, which then never runs again. Append a new numbered file and never edit one that shipped. A `Transaction` file runs before the relay serves; index builds go in a `Concurrent` file (`CREATE INDEX CONCURRENTLY`), which runs beside the serving relay, so no query may need its index to be correct. SQLite has its own ladder in `sqlite.rs` (`user_version`): change both.
  - Single-letter tag filters without a column of their own (`#t`, `#a`, …) use the GIN index on `tags` through one jsonpath condition (`tag_path` in `event_store.rs`); do not add a second condition for the same tag, the planner then misjudges it.
- `nostr/vanish.rs` -- NIP-62 (kind 62): deletes the account's events up to the request and the gift wraps addressed to it, and keeps them out (`relay.vanished`). A request has its own path past the space membership gate, so one with an `h` tag is refused: keep that. Requests stored before the relay acted on them are honoured at start. Relay events only: the backend's own tables are cleared by `DELETE /account`.
- `music/` -- Custom music event kind handling

## Key Architecture Patterns

### Singletons (Client)
`relayManager`, `subscriptionManager`, and `verifyBridge` are module-level singletons. Import and use them directly -- do not instantiate new instances.

### Client Event Flow
Relay message -> `relayConnection` -> `relayManager` routes to callbacks -> `subscriptionManager.onEvent` -> `eventPipeline.processIncomingEvent` (validate -> dedup -> Web Worker verify -> Redux dispatch + index)

### Signer Abstraction (Client)
`NostrSigner` interface with **three** backends (`signerType: "nip07" | "tauri_keystore" | "nip46" | null`):
- `NIP07Signer` -- delegates to `window.nostr` (browser extensions)
- `TauriSigner` -- delegates to Rust IPC commands (OS keychain)
- `Nip46Signer` -- delegates to a remote bunker over nostr-tools `BunkerSigner` (`nip46Signer.ts`); `connect()` requests the perms listed in `nip46Perms.ts`: `sign_event:<kind>` for every kind the app signs in the background, plus NIP-44, and never a bare `sign_event`. A background kind missing from that list makes a bunker prompt for each signature, so add new ones there: to `NIP46_ADDED_KINDS`, because a bunker connected before was never asked for them. Profile, follows, deletions, mute list and relay lists are left out on purpose: the bunker asks the user each time. Signing timeout is 90s, and 180s for those; restored on restart from the keychain secret store.

All signers serialize through the **signing queue** (so concurrent publishes don't interleave). It also ends a request that gets no answer, and media keys in voice channels rely on that: a key that waits for the signer counts as handed out. So no signer request for a gift wrap may go past the queue. A NIP-46 request the bunker asks the user about waits in a second lane (`approvalSigningQueue`), so it doesn't hold up background signing; `publish.ts` picks the lane. Use `getSigner()` from `loginFlow.ts`; use `signAndPublish()` from `publish.ts` for the common sign-and-send pattern. When adding a feature that signs, load the `nostr-publishing` skill.

**A relay's sign-in (NIP-42) is asked for once.** `relayManager` remembers a declined one for the session and answers no further challenge from that relay, whatever it refuses. A relay has one question open at a time, however many challenges it sends, and gets three signatures at most on one connection. Only something the person does lifts that, through `relayManager.signIn(url)` (Settings → Relays, creating or joining a space there); no answer in time counts until the next connection. Never sign a kind 22242 around it.

**A relay that only somebody else's data names is not signed in to at all** (`relayManager.isForeign`: an author's write relays, a hint in a post, a poll's relays, a message inbox). It would learn who is reading. The person is not asked, and a read it keeps back for that ends at once, empty. `pinRelay` and a plain `connect()` say that the person or the app chose the relay, so use them for those only (own lists, a space's host and mirrors), and `connectPeer` to send something to one that nobody here chose.

**Of the relays that somebody else's data names, use a few.** A list (an author's write relays, a poll's, a message inbox) goes through `isSafeRelayUrl` and `pickNamedRelays`: six, picked again on each use. Relay hints for one event go through `withHints`: three, and six for the whole text of a post (`parseContent`). What loads by itself (embeds, poll votes) shares twelve connections to such relays; what the person opens subscribes with the class `view` and is not held to that.

### A Person's Whole Lists (Client)
Follows, mutes, pins, message relays, the relay list and the profile are each one replaceable event that other apps write too: a version made from an old or an empty copy erases the rest. Change such a list only through `changeOwnList` (`lib/nostr/ownListRelays.ts`; its header shows how), never with `signAndPublish`, and never build it from what Redux holds, which lacks relay hints, pet names, unknown tags and the encrypted half (an entry of that one never moves to the public tags). A copy that a relay sends goes through `takeOwnList` (`ownListStore.ts`, safe at startup), which answers with the one to show. It waits for the disk, and the account may be left meanwhile: wait for it through `unlessLeft` (`login/unlessLeft.ts`; `whileSignedIn` in `ownListRelays.ts` is the one that throws) before anything is shown, saved or dialed. The store names the old account until long after its relays were hung up.
- **A list that was not found is not an empty one.** While a relay that may hold it is silent, a first one is refused. A first one starts with `keptEntries`: where versions up to 0.8.3 kept entries, there was a list, and then an unreachable relay stops it too.
- **The first relay list that arrives does not settle where the lists live.** A slower relay may have a newer one, so `ownRelaysKnown` waits for every relay it is looked up on. What nobody clicked for (`isAutomatic`) and the relay list itself are changed only when that is certain in this session; a click also goes by what was certain on this computer before.
- **A list is dated from before the relays were read**, however long the signer takes. Another device goes by that date to tell whether the list has seen its last change.
- **Features call `followUser` / `unfollowUser` (`lib/nostr/follow.ts`) and `setMuted` (`features/mutes/`).** They show the change at once, take it back when it was not saved, and tell the person themselves: they answer whether it was saved and never throw. A follow that comes with a new friend passes `keepTrying`: it tries again while the relays are silent, and says nothing.
- **What writes the follow, mute and pin lists is one lazy chunk**, `lib/nostr/ownListWriters.ts`. Name a new writer `<list>ListWrite.ts` and export it there.

What a login asks by itself for the person's lists and messages leaves out the relays that they have turned off (`withoutTurnedOff` in `relayList.ts`; the app relay always stays).

**The own profile (kind 0)** is saved through `saveProfile` (`features/profile/saveProfile.ts`; the three forms share `useProfileForm`). If the newest version says something that the person has not seen in the form, it is shown first and nothing is saved. A version counts only with their signature: `identity.profile` comes from `ownListStore`, never from the cache of everybody's profiles, which keeps no signatures.

### Identity Key Storage (Desktop — do not weaken)
An identity key exists nowhere but on the user's computer, so losing its stored copies ends the account. The rules in `client/src-tauri/src/keystore.rs`:
- **The app never removes a stored copy of a key unless another copy is proven and the person confirmed a backup.** The plaintext key file (`nostr_pk_<pubkey>.key`, owner-only) is the second copy next to the keychain item. `fallback_policy` drops it only when all three hold: a signed release build (`WIRED_SIGNED_RELEASE`), the keychain copy read back identical, and a confirmed backup (the `nostr_backup_ack_<pubkey>` marker: the onboarding tick for a key that was revealed in that step, Settings "I've saved my key", or an import). A tick the person has to give to get past a screen is not a backup: record one only where the key was shown or typed. Do not take a condition away; `fallback_policy_tests` checks every combination.
- **A key that no store holds is an error, not an account.** `keystore_generate_key` and `keystore_import_key` fail when `persist_identity_key` reports the key is not durable (the file holds it, or the keychain copy read back).
- **Key and secret files are written through `write_private`** (temp file, flush, rename): never open one with truncate. Old copies (legacy keychain items, the single-key-era file) are deleted only after the new copy is durable.
- **A stored key must stay reachable.** On Windows and Linux a credential store that cannot be read (no Secret Service running) does not end the lookup: the key file is read next (`os_store_read_for_lookup`; on macOS the one reported failure is a dismissed prompt, which does end it). `keystore_list_accounts` answers with the saved list plus every key file on disk, so a lost list does not hide a key.
- **Logging out asks about the key, and keeping it is the default.** Every control that logs a keystore account out goes through `useLogoutPrompt().askToLogOut` (`features/identity/`), which opens `LogoutKeyDialog` (lazy: keep it out of the startup bundle): keep the key on this computer (the primary button, and what Enter does), or also remove it. Accounts on a remote signer or a browser extension have no key here and are not asked; the question and the deletion are always by explicit pubkey, taken from `identity.accounts`, never "the active key". `removeAccount` and `performLogout` themselves never delete: they call `keystore_clear_active` (one account, or all), which erases the in-memory copy so that signing back in reads the keystore again (Touch ID where the key has it). The login screen and Add Account list the keys still in the keystore (`features/identity/StoredKeys.tsx`); each row can sign in to its account or remove its key from this computer (next rule).
- **A key is removed only by the person's own choice, before the logout, and only if every copy went.** There are three ways. The logout question's second step and Settings → Security → Delete Key remove the key of a signed-in account; both call `logOutRemovingKeys`. A row of the stored-keys list removes the key of an account nobody is signed in to: its control opens `RemoveStoredKeyDialog` (lazy: keep it out of the startup bundle), which calls `removeStoredKey`. That function refuses the key of a signed-in account and never calls `removeAccount` or `performLogout`; once the keystore has confirmed, `forgetSignedOutAccount` (same folder; it loads with the dialog, not at startup) takes that keystore account out of a saved session that was not restored, and does nothing while anyone is signed in. `logOutRemovingKeys` and `removeStoredKey` are in `removeKeysOnLogout.ts`, the one file that names `keystore_delete_key`; `keyDeletionCallers.test.ts` lists who may call each and fails on another. Every way warns with the same text (`KeyRemovalWarning`); with no confirmed backup it says the account cannot be recovered, says how to save the key first (Settings → Security; from the list, log in with the key first), and wants a tick. The stored-keys dialog reads the backup state for that exact pubkey (`TauriSigner.backupStatus(pubkey)`): a state it cannot read counts as no backup, and nothing can be removed while it is being read. No dialog shows the key, so none records a backup. `keystore_delete_key` answers `Ok` only when no copy is left, and an error means the account can still be signed in to. The order in `remove_account_key_in` is what makes both true, so keep it: the OS store first (`remove_key_from_os_store`: the single-key-era item when it holds this key, then the account's own item, each looked for again after the delete with `key_item_exists`), then the single-key-era file, then the key file and its `.tmp`, and only then the backup marker, the tier record and the account-list entry. A store that cannot be reached stops the removal, except for a key recorded as `FileOnly`; for that reason a failed keychain write never replaces a record that the store took the key earlier (`persist_identity_key_in`). On an error the account stays as it was (signed in, or still in the list) and the keystore's reason is shown; nothing may say "removed" in that case.
- **A key nobody has unlocked in this run is removed only after the OS has authenticated the device owner, where the computer can.** `keystore_delete_key` makes the check itself, in the same call as the deletion (`remove_after_check`), and decides whether it is needed from the keys it holds in memory (`key_is_unlocked`), never from an argument: a script that calls the command meets the same prompt. The authenticator is the reveal's (`os_auth::authenticate_device_owner`: LocalAuthentication on macOS, Windows Hello on Windows, none on Linux), and `removal_gate` lets two answers through. `Verified`, and `NoWayToCheck`: on a computer that cannot authenticate its owner at all (Linux, Windows without Hello, a Mac with no login password) the dialog's warning is the check, by the owner's decision, since signing in asks for nothing there either. `CouldNotAsk` (a check that exists but could not be asked right now: Hello busy, no prompt possible, an unknown answer), cancelled and failed remove nothing and touch no record. Do not let `CouldNotAsk` through as the reveal does (the reveal's confirm dialog is its floor; a removal has none). Only the availability question, asked before any prompt, may answer `NoWayToCheck`; the codes are classified by the integer functions in `os_auth.rs`, tested on every CI job. Do not add an argument or a second command that skips the check. It guards the key nobody signed in to and no more: on every tier but Touch ID, signing in reads the key with no prompt.
- **A keystore refusal must reach the screen.** Adding an account asks the keystore for the key before the account-switch loading screen goes up (`changeToNewAccount` in `login/accounts.ts`): that screen replaces the whole tree, and an error raised under it is never read.
- Settings → Security shows where the key is (`keychainTier`) and why a plaintext copy exists (`fallbackReason`); a new reason needs its text in `KeyStorageNotice.tsx`.

### Toggleable Features
Optional built-ins (AI, self-hosted spaces) are gated by `featuresSlice` flags (default off, Settings → Features) — NOT downloads. Gate new optional surfaces the same way.

### Three Space Modes
Spaces run in three modes side-by-side, gated by one client predicate (`features/spaces/spaceType.ts` → `isBackendBacked`): **Platform** (backend `app.*`), **Decentralized A-lite** (Platform space on a creator-chosen `hostRelay`), **NIP-29-native** (relay-only, no backend). `space.id` IS a NIP-29 group id and chat targets an arbitrary `hostRelay`. See `docs/DECENTRALIZED_SPACES.md`.

### Direct Messages (Client)
`features/dm/` and `dmSlice`. What goes over the wire and when is fixed in `docs/DM_WIRE_CONTRACT.md`; other clients follow it too, so a change of behaviour starts there.
- **One function says which conversation a message belongs to**: core's `placeDM` (contract §4.1), asked through `placeOf` in `lib/nostr/dmPlacement.ts`. Whatever carries a conversation id (a message, a reaction, a receipt, typing, a call, a notification) asks it; never read a `g` tag or a rumor's `conversationId` instead. Where a person is picked and their chat opens, call `notePerson` first.
- **A room's id is nobody's key.** A room is called by `roomTitle`, and no profile is looked up for its id. Its stored list says who is in it (`takeRoomMessage`), never the last message.
- **What the app sends on its own for a friend waits.** An answer or a follow that nobody clicked for goes through `sendWhatIsDue` (`friendRequest.ts`): only when the stored wraps have been read and opened, and by the rows as they stand then. Such an accept has the date of the request it answers, never one that is still ahead. An accept answers a request of mine and nothing else.
- **How far the inbox has been read is saved for each relay** (`login/giftWrapSub.ts`). The time moves only when that relay has sent all it had and all of it has been opened. A wait that ran out never moves it, nor does an EOSE that the client made up itself (`relayManager.isReqOpen` tells).
- **A wrap that was processed is not opened again**, however often a relay sends it (`isWrapDone` in `dmSlice.ts`). A kind of wrap that has to be looked at each time gets an exception there, as shared-project keys have.
- **A change to a sent message (edit, delete, reaction, its removal) goes out through `sendChange`** (`dmService.ts`). It follows the relays' answers, marks the message when none took the change ("Edit not sent", with Try again), and gives the change the expiration of its message.
- **Edits are ordered by when they were written, never by when they arrive**, and a delete is final (`applyDMControl`).
- **A message is read when it can be seen, not when its conversation is open.** Only `DMConversation` dispatches `markConversationRead`: window in front, list at its newest message. The unread count, the bell and read receipts all follow from it. The cursor goes to the newest message *somebody else* wrote: my own says nothing about what I have seen.
- **The shared read state is merged, never overwritten**: `dmReadState.ts` takes the newest copy from the relays into every publish, and keeps its subscription open for that.
- **A disappearing message takes every copy of its text along.** `pruneExpiredDMs` runs every ten seconds, in a hidden window too, and when the saved state is loaded. Anything new that keeps the text of a DM (a slice, a saved row, a banner) carries the message's `expiresAt` and lets go on that action.
- **`dmService.ts` stays out of the startup bundle.** Code that loads at startup (note cards, the call notice, the pipeline) reaches it through `import()` when it has something to send; `bundleHygiene.test.ts` lists who may import it directly.

### Encrypted Spaces (provisional, default-off feature)
A space can be end-to-end encrypted (`features/spaces/e2ee/`, `docs/E2EE_SPACES.md`): chat travels as kind **4290** sealed events under a per-epoch space key handed out in kind **4291** key grants; the codec is `packages/core/src/crypto/spaceKeys.ts` (imported only as `@ishtarservices/core/space-keys`; never re-export it from the package index, which puts it in the startup chunk), the contract constants `packages/shared-types/src/spaceE2ee.ts`. Load-bearing rules:
- **Epoch keys NEVER touch Redux or IndexedDB** — only the keyring's memory + the keychain (`secretStore`). `spaceE2eeSlice` holds non-secret state only.
- **Never publish plaintext content with an encrypted space's `h` tag.** `publish.ts` refuses to sign it; send through `sealForSpace`. The pipeline ignores plaintext kind 9 received there.
- **The key reconcile acts on the authority's roster fetched at that moment** (`freshRoster.ts`), never the cached `memberPubkeys`, and on the key holders the relay serves (`freshHolders.ts`), never a local note.
- **An encrypted space's id commits to its key root** (`e2e1-` + 128 bits of SHA-256 over a tag, the root and a salt; `committedSpaceId` in the codec). The guards (publish, ingest, composer, AI) decide from the id alone via `spaceIdFormat.ts` (tiny, startup-safe), feature on or off; grants in a space with any other id are ignored, and a first key is accepted only from the root the id commits to. Invite links are `/invite/<code>/<spaceId>` (`inviteLink.ts`); the join refuses a code the server resolves to another space. Keep the keyring, controller and codec off the startup path (dynamic `import()`).
- **No encrypted-space content in AI context** (`isEncryptedSpaceContent` in `features/ai/context/aiContext.ts`). A context builder takes the event or the space id, never bare text, so that it can refuse; an "Ask AI" control is shown only where it would not (`useCanAskAI`).
- **Key managers come from the epoch chain, never from the server's role list.** Accepting a grant goes through `judgeEpochGrant` (root pinned, `seq`/`prev` must link); look up `spaceE2ee.spaces` with `encryptedSpaceEntry` (own-property), since space ids are other people's strings.
- The relay has no code for these kinds on purpose; `services/relay/tests/sealed_space_events.rs` pins that they are gated and stored like chat.

### Releases That Aren't Public (Client)
A private or members-only track or project never leaves its audience: not its title, notes, address or files. The rules are in `docs/MUSIC_VISIBILITY.md` ("Client publishing rules").
- **Covers and audio are read as the viewer.** Draw a cover with `Artwork` or `CoverImage`, read audio through `audioAddressFor`. A plain `<img>` or `fetch` gets nothing.
- **An address says that the release exists.** An event that names one goes where the release goes (`publish.ts` sees to it unless the caller names relays). Send a question that names one to `relaysForRelease`, and list one only where `mayName` allows it.
- **A new version is built with `buildTrackVersion` / `buildAlbumVersion`** (`sharedKey/releaseEdit.ts`), which keep its form, its people and its spaces.

### AI Engine (security contracts — do not break)
Toggleable AI assistant in `features/ai/`. 3-tier engine (detect local Ollama/LM Studio · managed `llama-server` · cloud keys) behind one OpenAI-compatible adapter; every backend normalizes to a `ChatChunk` stream. Load-bearing rules:
- **API keys NEVER touch Redux** — only `llmManager` (singleton) memory + the OS keychain (`secretStore`). The `aiSlice` holds non-secret config only.
- **The managed engine's per-launch key never leaves the native process** (not Redux, not `llmManager`, not the keychain, not argv). The webview does not connect to the engine: its requests go over IPC (`llm_request`, a fixed two-route table) and Rust makes the HTTP call. Do not add a loopback HTTP scope or a runtime capability for it. The engine binds loopback, and no engine archive or model is fetched without a pinned SHA-256.
- **An engine the person runs on this computer (Ollama, LM Studio) is asked over IPC too** (`engineFetch` → `llm_local_request`, `src-tauri/src/llm/local.rs`): the page names a port and one of three fixed routes, Rust decides the rest. The built app's HTTP scope stays https-only (`ipc_acl_tests.rs`). Before widening the command, read "Local engines over IPC" in `docs/AI_ENGINE.md`.
- **The agent never signs.** Read tools auto-run (results framed untrusted via `frameUntrustedBlock`); write tools register a `PendingWrite` and are signed ONLY on human Approve in `gate/approveWrite.ts`. A tool call ends after 30 s or with Stop (`runTool`), so a tool hands `ctx.signal` to whatever it waits for.
- **Direct messages go to a model on another computer only after a yes, asked at the sending**: every request of a chat passes `clearToSend` (`engine/sendCheck.ts`). Where a model runs is decided by provider and model (`runsHere`), never by the address alone.
- **It starts with the feature and ends with the shell.** `AIRoot` loads `AIProvider`, and with it the engine, once the feature is on; `bundleHygiene.test.ts` fails when something at startup imports more. What `AIProvider` started (turns, keys in memory, the engine process) is stopped by the cleanup of its effect: logging out and switching accounts unmount the shell, so a branch for "nobody is signed in" never runs.
- Untrusted model output: `AIMarkdown` scheme-allowlists URLs, no `rehype-raw`; images are click-to-load. See `docs/AI_ENGINE.md`.

### Translating Posts (Desktop)
Public posts in another language can be translated on the reader's computer (`features/translate/`, `src-tauri/src/translate.rs`). Reasons, numbers and the release condition: `docs/TRANSLATION.md`.
- **Draw the text of a public post with `<PostText event content>`**, which adds the line; messages and profiles keep `RichContent`. `PostText.test.tsx` lists both.
- **A translation is display only**: never stored, published, or put in the event, a draft or an AI context.
- **The engine's worker stays a classic one and its script (`engine/vendor/`) byte for byte Mozilla's.** As a module it writes nonsense in WebKit, and no test can see that: after a change there, translate something in a built app.
- Mentions, links, tags and code go through `keep.ts`; never give a post to the engine directly.
- The native side fetches only what `translate/catalog.json` names, with its digest, and only after the reader agreed.

### Error Containment (Client)
Render errors are contained by `ErrorBoundary` (`components/ui/ErrorBoundary.tsx`) at five levels: app root (`main.tsx`), route level (`App.tsx`), each shell panel, modals, and each item in a list of untrusted event data. A boundary resets on Retry, when its `resetKeys` change, and on navigation (`BoundaryResetProvider` supplies the epoch: pathname + sidebar mode + active space/channel + music view).
- **New list of event-derived items** → wrap each item at its call site in `<ItemBoundary id={…} label="…" noun="…">`. Parse the event *inside* the wrapped component, not in the parent's `.map`, or the throw escapes the item.
- **New modal** → export it through `withModalBoundary(Inner, "label")` (`components/ui/withModalBoundary.tsx`); its fallback is a dismissible dialog.
- **New lazy view or modal** → `lazyView` / `lazyModal` (see Code Splitting), never React's own `lazy`: it keeps a failed import for good, so Retry could not load the chunk again. `bundleHygiene.test.ts` fails on one.
- **Crash log** (`lib/crash/`): a bounded, redacted ring buffer in `localStorage["wired:crashlog"]`, fed by boundaries and by global `error` / `unhandledrejection` handlers, surfaced only through "Copy diagnostics" (fallback UI + Settings → App) and `wiredDebug.crashes()`. It stays on the device. Records are built from an `Error`'s name, message and stack only and pass through `redact.ts`; never add props, state or event data to a record, and `label` must be a constant.
- **Dev fault injection**: `wiredDebug.crash("<scope>:<label>", { id })` makes that boundary's content throw; `wiredDebug.crash()` disarms. Compiled out of production builds.

### Untrusted Media and Embeds (Client)
- **Content warnings (NIP-36)**: any view that shows an event's text or media wraps both in `<ContentWarning event={event}>` (`components/content/ContentWarning.tsx`). Covered children are not mounted, so nothing is fetched; keep work on the event's media (preloads) inside it. A one-line text preview uses `coveredText` (`lib/content/contentWarning.ts`). Every cover of one event on screen opens and closes together. The cover must not hide who posted: where the covered part is what names the author, pass that as `whileCovered`. A warning is the tag or its `L`/`l` label form (`contentWarningOf`), and a chat message is flagged when it or its edit is (`withEditTags`). Add a new view to `contentWarningSites.test.tsx`.
- **Click to load** (Settings → App, "Load media automatically", on by default): `SmartImage`, `SmartVideo`, `InlineAudio`, `MediaGallery` and `EmbedRenderer` already wait for the click; a bare `<img>` of post media goes in `<ClickToLoad>`. Give it every URL the children may load (`url` plus `also`: other pictures, poster, fallback copies): the button names their hosts, and the click counts for those URLs only. With the setting off, `useMediaFallback` skips the author's own server list, which no button named. Pictures a post brings along (custom emoji, music, invite and link covers) show their placeholder instead; add new ones to `postCovers.test.tsx`.
- **Frames**: `EmbedFrame` is the only `<iframe>`, for https on the hosts in `lib/content/embedPatterns.ts`. The CSP `frame-src` lists the same hosts.
- **A NIP-05 address is its sender's claim** until the server has asked the domain (`nip05Checker`). Print one only through `<Nip05Handle>` (`features/profile/Nip05Handle.tsx`): a check mark on a confirmed address, plain text for one nobody could confirm yet, nothing where the domain names somebody else, and the end of the domain is never cut off. `Nip05Handle.test.tsx` lists the places and fails on a direct print. The app never asks a domain itself: that would tell its owner who looks at which profile. The server asks it about the people of this platform and about addresses on screen (`nip05State.ts` sends those that are due, signed), never because somebody read a profile. An AI model gets `knownNip05Handle`, not the claim. The state never goes on the profile object: what is stored there is published with the person's next edit.
- **A URL from an event tag** goes through `httpUrl` (`@ishtarservices/core`) in the parser, before anything renders it.

### Mutes and Reports (Client)
- **One check decides what a mute hides**: `mutedBy` in `lib/content/muted.ts` (accounts, threads, hashtags, words; never the person's own posts). Never hide something by comparing against `identity.muteList` yourself. A feed, a search, a notification and an AI context leave out what it names; the space feeds get that from `spaceSelectors.ts`. A conversation (chat, DMs, threads, quotes, a profile) wraps the event in `<Muted event={event}>` (`components/content/Muted.tsx`), outside its `ContentWarning`: a line with "Show" takes its place, so the answers to it stay reachable. A track, album or playlist that is named by its address goes in `<MutedRelease address={…}>`, a list of them judges `writtenRelease(…)`, and what was written with a zap comes from `useZaps`. Add a new view to `mutedSites.test.tsx`.
- **A list of replies goes through `useReplyFold`** (`components/content/ReplyFold.tsx`): replies of people the reader does not follow wait behind a button. What answers the reader, what somebody the reader knows has answered, and what the members of a space say there is always shown. The rule is `foldReplies` in `lib/content/replies.ts`; it knows nothing of mutes, so a muted reply still gets its line. Ask relays for the replies with `replyFilters` (same file): in the middle of a conversation, an answer names the root and not the note that is open.
- **A report (kind 1984) goes to the app relay and nowhere else.** It says who reported whom, and that relay shows it to its author and the moderators only. `useReport()` opens the dialog, and only `sendReport` (`features/reports/`) sends one: ids, never the reported text, and no `h` tag. Never give one to `signAndPublish` or to the default relays.

### OS Notifications (Client)
A notification is raised by dispatching `addNotification` (`notificationSlice`) and by nothing else. `osNotifyMiddleware` (`features/notifications/`) turns an entry that is really new into one OS notification, when the person has system notifications on and Do Not Disturb is off. Call sites and the toast never raise one themselves. (One native exception, outside the page on purpose: the first-close hint in "Background Mode" below.)
- **`osNotify.ts` is the only file that talks to the OS**: `tauri-plugin-notification` in the desktop app (the webview's own `Notification` is refused without a prompt on macOS), the web `Notification` API in a browser. `osNotifyMiddleware.test.ts` fails on a second caller.
- **Not in the startup bundle.** `Layout` loads `OsIntegration` (the badge and click hooks) with `lazyView`, and the middleware reaches `osNotify.ts` through `import()`. `bundleHygiene.test.ts` fails on a static import that would pull the OS layer back into startup, where the bundle budget has almost no room.
- **Clicks**: each OS notification carries its in-app id (the plugin's `extra`). `useOsNotificationClicks` brings the window forward and opens what it is about through `navigateToNotification`, the same as a click in the bell. Only a notification shown while that hook listens reports its click; Windows reports one only while the toast is on screen.
- **macOS cap (do not remove without a replacement)**: while something listens for clicks, the plugin holds a blocked thread and a half-second main-thread timer for every notification still in Notification Center (measured: about 0.7 ms CPU per second each). The `os_notifications_trim` command (`src-tauri/src/os_notifications.rs`) keeps only the newest 10 after each send and clears them when the window gets focus back.
- **`backgroundThrottling: "disabled"` in `tauri.conf.json` is load-bearing.** With the default, the macOS webview stops running about four minutes after its window is minimised or hidden: no relay messages, no timers, so no notifications, DMs or incoming calls until it is shown again. The setting only exists on macOS 14 and later. A Rust test pins it.
- **Loud and quiet.** Replies, mentions, DMs and zaps are loud: counted on the icon, may sound. Reactions, reposts, subscriptions, followed threads and channels set to "all" are `quiet`: a dot, never counted. Entries with a `groupKey` fold into one unread entry; ids that fall out of a group or off the 100-entry cap go to the dismissed list so a relay cannot bring them back. Do Not Disturb silences presentation only (toast, system notification, sound); the bell and the icon still count. Design and the shared records: `docs/NOTIFICATIONS.md`.
- **A space's unread counts are kept only under channels the person can open.** A count is cleared by opening its channel, and a message's `channel` tag is the sender's word, so the evaluator counts nothing under a channel the space does not have or one hidden from the person, and the channel list dispatches `settleSpaceUnread` to drop anything filed before the channels were known. Counting under an id nothing can open leaves a badge on the space for good.
- **The bell's list and the pop-ups are lazy chunks** (`NotificationPanel`, loaded when the pointer reaches the bell; `NotificationToast`, loaded by `Layout`). The toast stack shows every entry not yet marked `toastShown`, so one raised while it loads still pops up.
- **Judging is lazy.** `notificationEvaluator.ts` (startup) only forwards what may concern the person; `features/notifications/activity/` (classify, catch-up feed) and `subscriptions/` (the `thewired:notifications` and `thewired:thread_subs` record syncs, one engine in `selfRecordSync.ts`) are lazy chunks, pinned by `bundleHygiene.test.ts`.
- **Shared records never publish blind**: nothing goes out before the app relay answered and every copy is decrypted; a subscribe made before the record was read is replayed onto it, never published over it. Keep `foldNotificationsRecord` equal to the merge other clients of the record use (document by `updatedAt`, `spaceModes` per space).
- **Dock / taskbar badge**: `useOsBadge` mirrors the bell through `osBadge.ts`: a count with `setBadgeCount` (macOS, Linux), "•" via `setBadgeLabel` when only quiet entries wait (macOS), a drawn `setOverlayIcon` on Windows. On Windows and Linux the tray icon carries a red (loud) or blue (quiet) dot and the count in its tooltip (`background_set_unread`, drawn in Rust).
- **Sound**: the system sound rides the banner (`systemSound()` per platform); with the window in front or banners off, loud entries play a short WebAudio chime instead, at most one per 2 s.
- **Permissions go in two files.** Anything the webview calls on a plugin or a window must be granted in `capabilities/default.json` (the `tauri dev` origin) and in `capabilities/localhost.json` (the built app's origin), or it works in development and is refused in a release build. `ipc_acl_tests.rs` checks the notification ones.

### Zaps and the Wallet (Client)
- **A zap receipt proves nothing by itself: anyone can publish one, for any note and amount.** Everything that counts, shows or announces a zap goes through `verifyZap` (`lib/lightning/verifiedZap.ts`): the receipt must be signed by the key that the recipient's own Lightning provider announces, and the request in it by the zapper. While that key is not known, no number is shown. A receipt signed by another key is held to be false only after the relays were asked for the recipient's profile in this session, because a saved profile can name a provider they have left. Only `lib/lightning/zapTotals.ts` fills `zapsSlice`. Made-up receipts never add to a number, but a flood of them can hide true ones: a relay returns the newest 500 per filter.
- **A payment whose end is not known has not failed, whatever the wallet called it.** Wallets answer `PAYMENT_FAILED` or `{"preimage": ""}` for payments that are still under way, and `expired` for any invoice whose time is up. Their records decide (`walletManager.checkPayment`): a `state` in the lookup first, then a preimage, which counts only when its SHA-256 is the payment hash. While the wallet is still sending, or may yet take up the request, nothing offers to pay again or takes the person's word that it was not paid (`canRetry`, `canDeny`).
- **A retry pays the same invoice**, because a Lightning invoice is settled only once. A zap keeps the wallets that may still have its invoice (`told`). One gets on that list when it is told to pay, and off it only when its answer proves that it did nothing: the request never left, or it turned down the first one it got. With nobody on the list the zap can be changed and gets a new invoice. Otherwise `retryZap` hands out the same one for as long as it is valid; after that `startZap` asks every wallet on the list, and fetches another only when each of them, or the person who looked there, says that it was not paid. Both are in `features/wallet/zapPayments.ts`; do not add a way to pay around them, and do not show or copy an invoice anywhere: the list would no longer know who has it. A payment runs there and not in the dialog, so closing the dialog loses nothing and opening it again shows the payment.
- **Wallet connection strings stay in the keychain (`secretStore`) and in `walletManager`'s memory**, for as long as `WalletSession` is mounted. Never in Redux, a log or an error message. Logs hold no invoices, preimages or balances either.
- **Tests never reach a real wallet**: `FakeWallet` (`src/__tests__/helpers/fakeWalletRelay.ts`) sits behind the real nostr-tools socket code.

### Project Notices (Client)
Banners only the project can send, shown under the top bar and over the screens that have no shell (login, starting, updating). One signed kind-30078 document (`d` = `thewired:project_notices`) asked for at the app relay, with a static mirror behind it. Design, reasons and the sending tool: `docs/PROJECT_NOTICES.md`.
- **The pin is the trust.** `PROJECT_NOTICE_KEYS` in `packages/shared-types/src/projectNotices.ts` (signing keys, and one recovery key that alone can revoke a signing key). A document is read only if its signature verifies against a pinned key; nothing fetched at run time may add one. While no key is pinned the feature does nothing: no request, no timer, no storage.
- **A notice is plain text and at most one link from the allowlist** (`PROJECT_NOTICE_LINKS`). Never render it as markup, never add an image, never let a notice supply the button's words, and never render a link that did not come back from `classifyNoticeLink`. Each limit there bounds what a leaked signing key could put on screen: do not relax one.
- **One reader for the app and the tool.** Reading, checking, matching and choosing live in `packages/core/src/notices/projectNotices.ts`. The kept copy is passed to `chooseNoticeDocument` as `held` with whatever was fetched: that is the replay defence, so never show a fetched document without it, and never write the stored record except through the store's `update` (browser tabs share it). A revoked key stays on the recovery document's list after it has left the pin: older versions still pin it.
- **No NIP-40 `expiration` tag on the document**, and a breaking change to the format gets a new `d` tag, never a new `v` in place: old apps are who notices are for.
- **A notice never replaces the app tree**, never calls `addNotification`, raises no OS notification, and shares nothing with the updater.
- **One lazy chunk, loaded after first paint** through `ProjectNotices` in `app/lazyRoutes.tsx`. Import the contract only by subpath (`@ishtarservices/core/notices`, `@ishtarservices/shared-types/notices`) and never re-export it from a package index: the bundler puts everything reachable from an index into the startup chunks. `bundleHygiene.test.ts` checks all of it.
- **The fetch is outside `relayManager` and the pipeline on purpose** (`features/notices/noticeFetch.ts`): it runs signed out, takes no subscription slot, and is not account data.
- **Targeting by platform and architecture asks the native side** (`app_build_target`); the webview cannot tell an arm64 build from an x64 one. An app that does not know a targeting field, or its own architecture, is outside that audience.
- **Testing**: `VITE_NOTICE_TEST_*` stand in for the pin in development builds only, read in one block of `noticeConfig.ts` that a production build removes. `pnpm notices` (`tools/project-notices.ts`) creates, previews, publishes, lists, withdraws and revokes; its key comes from the environment of the run and is never written anywhere. `wiredDebug.notices()` says what the app sees and why.

### User Statuses (Client)
NIP-38 statuses, kind 30315 (`features/status/`): `general` is what somebody is up to, `music` what they are listening to.
- **Show one only through `<UserStatus>`**, the one part of it in the startup bundle. The store behind it (`statusStore.ts`) asks about everybody on screen in one request, keeps the answers for a while and never asks a relay that only somebody else's data names. No subscription per name, and nothing at startup. A list of the members of an encrypted space shows none: the request would tell other relays who belongs together.
- **Text and link are other people's.** They are shown as `readStatus` (`status.ts`) returns them: one short line without markup, and a link only with the site it really leads to. What the person has muted is left out (`mutedBy`), and so is a status with a content warning: one line has no room for a cover.
- **What the person listens to is off until they turn it on, and only public tracks are named.** `publicTrack` (`listening.ts`) asks the app relay each time; do not decide it from the track in the store, which may be an unpublished or an older version. The event that takes a status back is signed before the status, so it can go out at a logout, and a signer that twice in a row does not sign within three seconds (it asks the person, or is out of reach) turns the setting off.

### Background Mode (Desktop)
With "Keep running in the background" on (Settings → App; default on for macOS and Windows, off for Linux), closing the window hides it and the app keeps running: notifications, calls, music and a self-hosted space carry on. Quitting stays explicit. The way back is the Dock icon on macOS (`RunEvent::Reopen`), a tray icon with Open / Quit on Windows and Linux, and on every platform starting the app again.
- **Closing is decided in Rust, never by the page** (`src-tauri/src/background.rs`, `Builder::on_window_event`). Do not add `onCloseRequested` or a `tauri://close-requested` listener: Tauri then holds every close until the page answers, and a hung page never does. `backgroundMode.test.ts` fails on one.
- **The page only reports two facts** (`features/settings/backgroundMode.ts`): the setting (`background_set_keep_running`, at startup and on change; until it arrives, closing ends the app) and whether a call or voice channel is live (`background_set_live_session`). Both are sent by `backgroundStartup.ts`, loaded after the first paint through `app/afterStart.ts`; keep it out of the startup bundle.
- **A close during a call asks first**, in a native dialog: keep it running, end it, or cancel. "End" is sent to the page as the `background:end-live-session` event; the page ends every session and reports back, and only that report hides the window. With no answer in 8 s the window stays: a visible window beats a hidden one with a live microphone.
- **No way back, no hiding.** On Windows and Linux the window is hidden only while the tray icon exists (`background/tray.rs`); if it cannot be created the command answers `false`, the switch goes back off and closing quits. The tray is the app's one use of the `tray-icon` feature.
- **First-close hint**: the first hide posts one OS notification from Rust ("still running", how to quit), recorded by an empty `background_hint_shown` file in the app's local data folder.
- **`tauri-plugin-single-instance` must stay the first plugin**, and is registered in built apps only (`cfg(not(dev))`), so `tauri dev` instances stay independent. The asset port (`localhost.rs`) is taken after `build()` and before `run()`: by then a second copy has been handed over and has exited, and no window exists yet (windows are created in `setup`, when the event loop starts).
- **A busy asset port is waited for, not reported at once.** After an update the new version starts while the old one, or the installer, is still letting go of port 14420. `localhost::acquire` retries for up to 10 s with nothing on screen, asks whoever answers on the port for its page to tell an old copy of The Wired from another program (another program, or a port the system refuses, gets 1 s), and only then shows a native question with Try Again. The setup never navigates the window to the port without owning it.
- **A save that waits for `beforeunload` must also run when the window is hidden**: a window closed to the background never unloads its page, and the app can be quit from there without the page hearing of it. `backgroundStartup.ts` does this for DM, unsent-message, notification and music-library persistence (`saveWhatIsWaiting`, on `lib/windowHidden.ts`); add a new one there. It runs on every switch to another app, so each step must do nothing when nothing is pending.
- A full-screen window leaves full screen before it is hidden (macOS would keep its empty Space).
- **The window starts hidden and comes back where it was** (`"visible": false` in `tauri.conf.json`, `src-tauri/src/window_state.rs`). `window_state::restore` comes first in `setup` and always ends in `show_main_window`: whatever fails before that, the app never runs without a window. A saved place is fitted to the screens there are now (`place_on`, pure and tested), so that the title bar can always be reached. It is written down once the window lies still, never while it is hidden, minimised or full screen, or while the displays sleep. Its window handler is registered before this module's, which may hide the window. `tauri-plugin-window-state` is left out: it mixes up screens with different scales.
- **macOS 14 or later only.** Before that nothing keeps a hidden window's page running (`backgroundThrottling`, see above), so the command answers `false` there and closing quits, rather than leave an app that looks open and hears nothing.
- **While the window is hidden, macOS is kept from napping the app's own process** (`background/awake.rs`): an `NSProcessInfo` activity, held from the hide until the window is back, with options that leave the Mac and its display free to sleep (a test pins that). Without it the process that signs and decrypts for the page, posts notifications and runs the embedded relay drops to the lowest priority about half a minute after the window goes. Anything new that hides or shows the main window calls `settle_awake`, which reads where the window is instead of being told. **The page itself stays slowed**: WebKit moves its helper processes to background priority whenever no window shows the page, `backgroundThrottling` only stops them from being suspended, and no public interface changes that (`docs/KNOWN_ISSUES.md` #11).

### Links into the App (Desktop)
`nostr:<NIP-19 entity>` and `thewired:<path of a share link>` open the desktop app (`src-tauri/src/links.rs`, `features/links/`). Anybody can write such a link and any web page can have one opened, so **a link can only navigate**.
- **Rust keeps it, the page asks for it.** Rust checks scheme, length and characters, keeps the latest link and brings the window forward. The page takes it with `link_take`, which forgets it; the `link:waiting` event says that there is one and nothing more. A link that arrives before anybody is signed in waits.
- **`routeForLink`** (`linkRoute.ts`) reads it with `parsePlatformLink`, like a share link: content, people, spaces, the question whether to join. Never the settings, the editor or a conversation. A route it can lead to must do nothing by itself: no publishing, joining, sending, playing or installing. A `nostr:` link in an article takes the same way. An AI answer has no links into the app, and must not get any: a model's text does not send the person anywhere. Relays named in a link are not used.
- **It asks first when something typed could be lost** (`LinkOpener.tsx`, `typedText.ts`). The fields themselves are watched, so a new form or dialog is covered as it is. Only a `<form>` outside a dialog is not: it is taken for a composer that keeps its own draft, and a test lists those.
- **A page that asks a question (delete, unfollow, join) is keyed by what its address names** (`App.tsx`, `ArticlePage.tsx`). Otherwise a link to another article or person leaves the question open, and the answer acts on the new one.
- **The installers register the schemes**, from `plugins.deep-link` in `tauri.conf.json`: the Tauri CLI reads it without the plugin. `tauri-plugin-deep-link` is left out, because it hands every link to the page as it came. A test compares the setting with the schemes `links.rs` takes.

### Virtualized Lists (Client)
The long lists (space notes feed, profile tabs, posts in Discover, media grid, space chat, DM conversation, AI conversation) mount only the rows around the viewport, through `react-virtuoso` behind two shared components in `components/virtual/`:
- **`VirtualFeed`** — feeds. Scrolls inside the feed's existing scroll container, so headers and load-more controls scroll with it. Rows are spaced by its `gap` prop (padding, never margins: the virtualizer measures the row box).
- **`VirtualMessageList`** — chat-style lists. Opens on the newest row (or `initialRow`), follows appends only while the reader is at the bottom, keeps the reader's place when rows arrive above.
- **New long list** → use one of the two; keep each row keyed by its stable id and wrapped in `ItemBoundary`. Do not add render-caps or IntersectionObserver sentinels.
- **Rows unmount when scrolled away.** State a reader set on purpose (a draft, an open composer, an expanded thread) goes through `useRetainedState(key, initial)`, not `useState`; it is kept per account. Inline players in a row use `SmartVideo` / `InlineAudio`, which come back paused at the position they were left at (`useResumePlayback`), never a bare `<video>` / `<audio>`.
- **The list components decide nothing while rendering.** Follow / missed-append / prepend bookkeeping is derived from the last committed row keys and committed in effects, so a render React replays or discards changes nothing. Keep it that way: no ref writes and no layout reads in their render.
- **Scroll restore** is `useAnchoredScrollRestore` with `scrollToAnchor` (the saved card is usually not in the DOM); mark each card with `data-feed-anchor`. Code that keeps re-scrolling a virtual list for a while (a restore loop) calls `markProgrammaticScroll` (`lib/virtual/viewportAnchor.ts`) so the at-rest anchor keeper makes no corrections of its own meanwhile.
- **Tests** have no layout: wrap in `VirtualViewport` and await `virtualListSettled()` (`src/__tests__/helpers/virtualList.tsx`). See `docs/KNOWN_ISSUES.md` #1 for the design and measurements.

### Code Splitting (Client)
The startup bundle is the shell plus the landing view (space sidebar, chat / notes / media channels). Everything else is a lazy chunk: every other route, the music and AI sections, sidebar bodies per mode, right-panel tabs, the playback bar, the call view, onboarding, and the heavy modals. `client/src/__tests__/bundleHygiene.test.ts` fails on a static import that would undo this.
- **New route, panel or overlay** → `lazyView(() => import(...), <PanelLoading />)` (`components/ui/lazyView.tsx`). Routes go in `app/lazyRoutes.tsx`, which exports drop-ins with the Suspense fallback built in. The fallback must fill the same slot as the view (`PanelLoading` does; its spinner is delayed so a fast load shows none).
- **New heavy modal** → `lazyModal(() => import(...), "label")` (same file; see `features/spaces/lazyModals.tsx`). It loads on first open, stays mounted afterwards, and carries its own `ModalBoundary`, because the one from `withModalBoundary` lives inside the chunk that may fail to load.
- Both are built on `lazyWithRetry`, so a failed chunk shows the nearest boundary's fallback with Reload, and Retry or navigating re-imports. On WebKit (the desktop app on macOS) a chunk that failed stays failed until the page is reloaded, so a fallback of your own around a lazy view should offer the reload too (`reloadSuggested`). Put a boundary close enough that a failed chunk does not take down more than its own slot. The GIF, emoji and poll popovers of every composer come from `components/chat/lazyPickers.tsx`, which does that: a failed picker never costs the half-written message.
- **AI**: the shell mounts `AIRoot`, which loads `AIProvider` (the engine, its tools, the key handling) once AI is on and keeps it from then on, because it is what clears the keys and stops the engine. Nothing imports `AIProvider` statically. If it does not load, `AIRoot` says so. The AI settings do not wait for it: the store reads them when it starts, and `saveAIPrefs` takes only what changed and leaves the rest as stored.
- **Preloading** (`lib/lazyPreload.ts`): `preloadOnIntent(view)` spreads hover/focus handlers on the control that opens a view; `app/routePreload.ts` lists what is fetched when idle after startup. Add to the idle list only what people open first.
- **Something that runs as long as the app does and draws nothing** (cache upkeep, saving drafts, background mode) is started in `app/afterStart.ts`, a chunk `App` loads after the first paint.
- **Libraries that must stay behind a dynamic import**: `hls.js` (go through `lib/media/hls.ts`), `livekit-client` (go through `lib/webrtc/livekit.ts`, see below), `music-metadata`, the markdown pipeline (`ArticleMarkdown` via `LazyArticleMarkdown`, `AIMarkdown`), `recharts`, tiptap, dnd-kit (`ChannelTreeView` loads `ChannelTreeDnd` only for people who can arrange channels).
- **Block markdown in chat and DM messages** (headings, quotes, lists, rules, `[text](url)` links): `RichContent` loads `components/content/MessageBlocks.tsx` only when a message has such a line, and shows the message with inline marks until it arrives. Notes are not parsed for blocks. Links and fenced code are read from the message as typed (`lib/content/messageBlocks.ts`), before the NIP-27 parser cuts it up. A masked link prints its real host after the label, and a label that reads as another site's address is left as typed (`lib/content/linkLabel.ts`): do not relax either, and add a case to `linkAttacks.test.tsx` for each disguise that is found.
- **The rich text editor opens an article only if the same article comes back out of it** (`openArticle` in `features/longform/articleDocument.ts`: read with the article page's parser, written, read again, compared as readers see it). Anything else, a table for example, opens in the Markdown view with a sentence that names it. Never set content in that editor another way, and never let it write without this check: what it cannot hold is gone after one key press. New syntax needs its extension, a case in `toDocument` and a sample in `articleDocument.test.tsx`. In a text from the assistant (`articleSeed`) every picture waits for a click, in that view and in the preview, unless its address is in `shownPictures`.
- **Labelled links in articles and AI answers** follow the same rule through `lib/content/remarkRealHost.ts`: a label that reads as another site's address gets the real host printed after it. A new markdown view needs the plugin too. An embed card (`lib/content/embedPatterns.ts`) is made only for a URL whose own host is the platform's.
- **LiveKit**: feature code imports from `lib/webrtc/livekit.ts`, never from `livekitClient.ts`. The facade answers "no room" until something connects and loads the SDK on the first `connectToRoom`. Room listeners live in `lib/webrtc/roomEvents.ts`; the sync E2EE capability check is `lib/webrtc/e2ee/support.ts` (a test keeps it equal to the SDK's).
- **Playback** is driven by `AudioEngine` in `app/Layout.tsx`, not by the (lazy) playback bar, so a track never waits for the bar's chunk.
- `vite.config.ts` groups the startup code into four chunks (`react`, `nostr`, `vendor`, and the app shell in the entry) with Rolldown `codeSplitting` groups tagged `$initial`; lazy chunks are left to Rolldown, except the icons that several of them share (`icons`).

### State Management (Client)
- Redux is the single source of truth for all UI state
- `eventsSlice` uses `createEntityAdapter` keyed by event ID
- **Never select the event map in a component** (`s.events`, `s.events.entities`, `selectAll`): it changes with every incoming event. Use `useEventsByIds(ids)` (`store/eventSelectors.ts`) for an id list and `selectEventByAddress` (`eventsSlice.ts`) for a `kind:pubkey:d` address. The entity `ids` are in arrival order, not by time. `eventStoreRenders.test.tsx` counts renders and fails on a new whole-map selector
- **Never work out an age while rendering** ("5m ago"): the view may not render again. Use `<TimeAgo at format>` (`components/ui/TimeAgo.tsx`); all labels share one timer
- Secondary indices (`chatMessages`, `reels`, `longform`, `liveStreams`) are `Record<contextId, string[]>` pointing into the entity adapter
- IndexedDB is the persistence layer -- write-through on event receipt, read-first on startup
- **A record whose keys come out of events** (an id, a space, an artist's name) starts as `recordOf()` (`store/recordOf.ts`), never as `{}`: in a plain object `constructor` and `__proto__` are there from the start, and one tag with such a word can stop the login or write into every object of the app
- **The event cache is not a store of record** (`lib/db/eviction.ts`): every few hours, after a logout, and on Settings → Storage → Clear cache, what a relay can send again is removed from `events` and `profiles`, the only two stores it writes to. Its header lists what stays; `hydrateMusicFromCache` (`lib/nostr/login/music.ts`) loads the same music at the start, whatever its age, so change both together. An event that exists only on this computer must have its id in `music_local_ids` *before* it is written to `events` (`signAndSaveLocally`), and a logout keeps that list
- **The kind:5 rows in `events` are how the app remembers a deletion after a restart**: never clear them with the rest. `deletionsToKeep` (`eventStore.ts`) shares the room between their authors, both for the upkeep and for the login. A new kind that a deletion takes away goes into `DELETED_BY_ID` (`pipeline/deletionIndex.ts`), or it is back after a restart
- **Unsent messages** (`features/drafts/`): one draft per account and conversation, through `useComposer`, back after a restart. Space chat and DMs share one box, `MessageComposer`; `ChatInput` and `DMInput` only say how a message is sent. It is private text: never in Redux, a log, the crash log or an event, and the draft for an encrypted space is never written to the disk (`draftStorage.ts` reads that from the space id in its key). A composer is given its `conversation`, the files next to it the same `scope` (`useFileUpload`): those, a reply and an edit wait in memory only (`useRetainedState`). Its `onSend` rejects when the message did not go out, and only then: that is what brings the text back, in the order the messages were written
- **A draft goes with the place it was written in**: whatever removes a space, a channel or a conversation calls `forgetDrafts` with its key, and a logout `forgetDrafts` and `forgetRetained`. A channel that is only missing from a list is no reason: the list may have been asked for unsigned
- **What is being written in a room goes along when the room gets another id** (`moveDrafts`, called by `goOnAs` in `lib/nostr/dmPlacement.ts`): the text, the files, a reply, an edit, and what a send or an upload gives back late. So the key of anything the DM view keeps for a conversation ends with `:dm:<id>`.
- **A box where Enter sends** asks `isInputMethodKey` (`components/content/useListKeys.ts`) first: with Japanese and Chinese input, Enter also accepts the words, and WebKit reports that one without `isComposing`

### Share Pages (Backend)
`routes/linkPreview.ts` and `services/share/` answer shared links to notes, articles, profiles, spaces and music, on both hosts: the page, its preview card, the embed and the oEmbed answer. All of it is public, shows other people's words and pictures, and runs no script.
- **Everything shown comes through the public gate** (`services/publicEvents.ts`). Private, deleted, suspended and missing content get one answer, the same in every byte and header, so nobody can tell them apart. Names and pictures are no exception: `getPublicProfiles` reads each account's current kind 0, never `app.cached_profiles`, which keeps a profile its owner has deleted. And no denial rests on `suspensionService` alone, which takes a list it can't read as empty.
- **An addressable event has one page, its current version's.** The newest version is picked first and the gate looks at it afterwards. A visibility filter inside a `DISTINCT ON` brings back an older public version of something that is private now. A version found by its id or carried in a repost is never shown on its own word: unless this server holds one at least as new, every relay asked has to say which version it holds (`resolveEvent` in `services/share/model.ts`).
- **An answer given because something failed on this server is not cached**: a database read, a card that could not be drawn, too many relay lookups at once. Such a `catch` calls `noteStopgap()` (`lib/stopgap.ts`), and the route answers `no-store`. A relay that stays silent is not one of these: what was asked for counts as not found for a minute, which also spares the relays.
- **Caches are bounded by bytes** (`lib/byteCache.ts`), not by entries. Pages are not cached here, and a cached card is handed out only after the gate was asked again.
- **An uploaded picture goes through `lib/rasterGuard.ts` before a decoder sees it**: `inspectRaster`, `decodeBytes`, `pixelStreamFits`, then sharp with `ignoreIcc`. A limit on the file size does not bound what a decode costs.
- **A release's link is built by `musicPath`** (`services/share/model.ts`; in the app `features/music/musicLinks.ts`): the identifier as one escaped path segment, else the naddr, else the event id. The proxy answers 404 on the share hosts for an encoded slash or a dot segment, because it matches routes on the decoded path and forwards the typed one.
- **`WEB_PAGE_KINDS` (client) and `RENDERABLE_KINDS` (backend) hold the same kinds**: `webLinks.test.ts` compares them.

### Gateway Auth Flow
Client sends `Authorization: Nostr <base64(signed-kind-27235-event)>` -> Gateway verifies schnorr sig, checks created_at within 60s, validates URL/method tags -> injects `X-Auth-Pubkey` header -> proxies to backend. It accepts each signed event once, so every attempt signs its own. `api()` (`client/src/lib/api/client.ts`) repeats a request only after a `429` with a short `Retry-After`, which the server never acted on; do not repeat one after any other failure.

- **A route asks `requirePubkey` (401 without a caller) or `callerPubkey` (open to everybody) in `services/backend/src/lib/authz.ts`, never the header**: `middleware/authContext.ts` alone decides whether it holds. `callerIdentity.test.ts` fails on a new reader.
- An answer to a signed-in request is `no-store` unless its route sets a `Cache-Control` of its own (`middleware/noStore.ts`).

### Backend Database
Uses Drizzle ORM with PostgreSQL under the `app` schema. Separate from the relay's `relay` schema (both in same Postgres instance). A table that holds an account's data needs a statement in `services/accountDeletionService.ts` that goes by the table's own time (`Bound`: only what is from before the request), and a row in `accountDeletionBounds.test.ts`. Log why a query failed with `failureReason(err)` (`lib/failureReason.ts`): the error's own message holds every parameter, keys included.

### Uploaded Files
Contract: `docs/MEDIA_STORAGE.md`.
- **An upload is written with `spoolUpload`** (`services/backend/src/lib/spoolUpload.ts`), which leaves nothing on disk when the upload breaks off or is too large, **and stored with `storeBlob`** (`services/backend/src/services/blobStore.ts`).
- **A stored file is given up with `releaseBlob`** (same file), never by unlinking it or deleting its rows: other owners keep the file, and with the last one its cover sizes and HLS copy go too. It and `storeBlob` take turns per file, because the same bytes can be uploaded at the moment their last owner deletes them. Inside a larger transaction use its two halves: `dropClaim`, and `removeUnclaimed` after the commit.
- **The client deletes a release on the server before it publishes the kind 5** (`useDeleteMusic`). The server finds the release's files through the relay's copy of the event, and the kind 5 removes that copy. `features/music/releaseDeletion.ts` is the one place that asks relays to delete a release: it decides which of them are told its address.

### Search and Rankings (Backend)
- **Post and space search answers come from the tables, never from the index.** A hit only names an event or a space; what is shown is read from `relay.events` through the public gate (`services/eventSearchIndex.ts`) or from `app.spaces` (`services/spaceSearch.ts`). Documents of the public `events` index are built only in `lib/eventSearchDoc.ts`. Do not add a searchable or filterable attribute to an index that has data: the engine then indexes all of it again in one job.
- **Rankings count people, not events.** What people did, and who counts, is read in `services/engagement.ts` (`notSuspended`, `notBanned`, accounts the relay has known for a while); every number is in `lib/ranking/params.ts`. A list the client heads "Trending" holds only what people engaged with (`engaged` in the answer); what fills it up goes under "Recent".

### Tauri IPC Commands
Registered in `client/src-tauri/src/lib.rs`. Grouped by module:
- **`keystore.rs`** -- key + signing: `keystore_get_public_key`, `keystore_sign_event`, `keystore_has_key`, `keystore_get_secret_key`, `keystore_delete_key`, `keystore_import_key`, `keystore_generate_key`, `keystore_clear_active`; **multi-account**: `keystore_list_accounts`, `keystore_switch_account`; **NIP-44 v2**: `keystore_nip44_encrypt/_decrypt`; **transport secrets** (bunker URIs / NWC / LLM keys): `keystore_set_secret`, `keystore_get_secret`, `keystore_delete_secret`. A store that cannot be read is an error and not "nothing stored": lists are saved whole, so a caller that adds to one reads it first and saves nothing when that failed. On Linux, where the store is a service that may not be running, an empty `.in_store` file notes which secrets it has.
- **`relay.rs`** -- embedded SQLite relay: `relay_start`, `relay_stop`, `relay_status`, `relay_stats`, `relay_reset`.
- **`tunnel.rs` / `cloudflared.rs`** -- Cloudflare tunnel: `tunnel_start`, `tunnel_stop`, `tunnel_status`, `tunnel_named_identity`, `tunnel_set_custom`.
- **`os_notifications.rs`** -- `os_notifications_trim` (macOS: removes this app's older notifications from Notification Center; a no-op elsewhere).
- **`background.rs`** (+ `background/tray.rs`, `background/awake.rs`) -- keep running when the window is closed: `background_set_keep_running` (answers whether closing will now hide), `background_set_live_session`, `background_set_unread` (the tray's unread dot and tooltip).
- **`dropped_files.rs`** -- `dropped_file_read`: the bytes of a media file that was dropped on the window, each once; the last ten drops can wait to be read, and the composer shows a file that could not be. The page has no file system permission and `ipc_acl_tests.rs` fails on one: give a new need its own command, which decides in Rust which file it is.
- **`links.rs`** -- `link_take`: the link that opened the app (see "Links into the App").
- **`build_target.rs`** -- `app_build_target`: the platform and architecture this binary was compiled for (project notices are matched against it).
- **`relaunch.rs`** -- `app_relaunch`: restart the app (after an update). Use this, never the process plugin's `relaunch`: on macOS Tauri restarts with `open -n` while the old instance is still running, and the Dock then shows the app twice with the pinned icon looking closed. `app_relaunch` exits normally and a detached helper opens the app once the old process is gone. `useAppUpdater.relaunch.test.tsx` fails on a plugin `relaunch` import.
- **`app_update.rs`** -- `app_update_check`, `app_update_install`: find, download and install an update. The page uses these and holds no permission on the updater plugin; tests fail on a capability that grants one and on an import of `@tauri-apps/plugin-updater`. *Why not the plugin's install:* on Windows it hides the windows, removes the tray icon and drops the single-instance lock before it starts the installer, and when the installer cannot start it leaves the app running unseen, holding port 14420, so every later launch fails on the port. This module's install only takes the tray icon out of sight before the installer starts, and shows it again when the installer did not start. *Why not the plugin's check:* on Windows the app reads its own entry of `latest.json`, `windows-x86_64-gen2`. Versions up to 0.8.2 read `windows-x86_64`, and an installer Windows refuses to start (it refuses unsigned ones on some computers) leaves them hidden for good, so `release.yml` writes that entry only when `WINDOWS_INSTALLER_CODE_SIGNED` is `"true"`; without it they are offered no update. A test compares the entry name with the workflow. *A failed install is remembered* (`update_install_failed.json` in the local data folder): for a week the check answers that this version is not to be installed unasked, the startup screen says the failure once, and Settings → App still offers the version, with a link to the installers. *A download the updater's check refuses is recorded and said the same way* (`download_failure`): the plugin checks the file inside `Update::download`, so a bad signature, or a file signed as another version than the release list announced, comes back as a download error. It is reported as stage `install` with its own text, never "Windows did not start the installer"; only a download that did not arrive stays silent until the next start. *Old installers are removed on Windows* (`app_update/leftovers.rs`): each attempt leaves `<product name>-<version>-updater-<random>` in the temp folder, about 10 MB. A thread removes them a little after startup, never one less than an hour old, and the sweep and `Update::install` exclude each other through one lock: keep `leftovers::begin_install()` around the install.
- **`llm.rs`** (+ `llm/`) -- managed AI engine (`llama-server` child process): `llm_hardware_info`, `llm_models_list`, `llm_model_download`, `llm_download_cancel`, `llm_model_delete`, `llm_engine_ensure`, `llm_server_start`, `llm_server_stop`, `llm_server_status`, `llm_request`, `llm_request_cancel`. Every new command must also be added to `app_commands.rs` and `capabilities/app-commands.json` (`ipc_acl_tests.rs` enforces it).
- **`translate.rs`** -- the files of the translation engine: `translate_status`, `translate_download`, `translate_download_cancel`, `translate_file`, `translate_delete`.
- **`llm/local.rs`** -- `llm_local_request`: one of three fixed questions to an AI engine the person runs on this computer (see "AI Engine").

## Coding Conventions

- **TypeScript strict mode** -- `noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch`
- **Imports (client)** -- Use `@/*` path alias for `src/*` (configured in tsconfig + vite)
- **Imports (backend)** -- Use `.js` extension for ESM imports
- **Styling** -- Tailwind utility classes, no CSS modules. Dark theme colors from `client/src/styles/theme.ts`
- **Article text** -- `features/longform/articleBody.css` (`.article-body`) styles the reader, the preview and the rich editor; it loads with their lazy chunks. The Tailwind typography plugin is not installed, so `prose` classes do nothing
- **Components** -- Named exports, function components, hooks prefixed with `use`
- **Feature modules** -- Each feature in `client/src/features/<name>/` is self-contained with components, hooks, selectors, and parsers
- **No default exports** except `App.tsx` (required by React Router)
- **Forms with a picture** -- a Save button next to an `ImageUpload` stays disabled while `onUploadingChange` reports an upload: the form holds the picture's URL only once it has ended
- **Nostr types** -- `NostrEvent`, `UnsignedEvent`, `NostrFilter` from `client/src/types/nostr.ts` (or `@ishtarservices/shared-types`)
- **Redux hooks** -- Always use `useAppDispatch` and `useAppSelector` from `client/src/store/hooks.ts`
- **Text colours on light themes** -- derived in `lib/themeEngine.ts` so that words read at 4.5:1 on every surface up to a card and a dialog; dark themes use plain mixes. `text-primary` is the accent made as dark as that takes (`--text-color-primary`), while `bg-primary`, `border-primary` and `fill-primary` stay the accent itself. `text-faint` (3:1: times, separators) and `bg-faint` are split the same way. Words faded with an alpha (`text-muted/60`, `text-primary/70`) need a full-strength `light:text-…` next to it, and accent text on a dark scrim over a picture needs `light:text-white`. Status and category text (`text-red-400`, `text-warning`, …) works the same way: `lightInks` sets one readable ink per hue in `--text-color-<hue>-<step>`, and `bg-`, `border-` and `fill-` keep Tailwind's colour. A shade not used as text before needs a line in the `--text-color-*` block of `index.css`, and status text over a picture, video or black scrim needs the class `on-scrim` on it or around it. `themeContrast.test.ts` checks every preset, and the code colours of AI answers (`features/ai/markdown/codeColors.css`)

## Nostr Protocol Notes

- Use the `mcp__nostrbook` tools to look up NIP specs, event kinds, and tag definitions
- Event kinds used: 0, 1, 3, 7, 9, 20, 22, 34235/34236, 30023, 30311, 1311, 1059/13/14 (NIP-17), 1984 (NIP-56 reports), 9734/9735 (NIP-57 zaps), 13194/23194/23195/23196/23197 (NIP-47 NWC), 24133 (NIP-46), 10000, 10002, 10009, 10063, 22242, 24242, 27235, 30078 (NIP-78 — also decentralized-space layout/relay-set overlays), 31683/33123/30119 (music), 39000-39002 + 9000-9022 (NIP-29), 4290/4291 (encrypted spaces, provisional). Full table in README/ARCHITECTURE.
- Adding a new kind has many touch-points (`EVENT_KINDS`, routes, filterBuilder, the `indexEvent` switch in `lib/nostr/pipeline/indexEvent.ts`, slices, render components) — load the `nostr-kind-rendering` skill; a missed step means the event silently never appears.
- Bootstrap relays: `wss://relay.damus.io`, `wss://nos.lol`
- **A note or repost also goes to the people it names.** When a kind 1, 6 or 16 goes to the default relays, `signAndPublish` hands it to `lib/nostr/inboxRelays.ts` (lazy), which brings a copy to relays those people read from (their kind 10002). Nobody waits for that and nobody is told if it fails. Each copy gets a short connection of its own, never one from `relayManager.connectPeer`: those carry gift wraps, and nothing on them may name the sender. An event for named relays or a space, or a private one, is never brought anywhere. A deletion passes the tags of what it deletes as `notify`, so that it reaches the same relays.
- **A repost is for public notes.** It has the whole original inside, so `publish.ts` signs a kind 6 or 16 only when the original has no valued `h` or `visibility` tag, or when the repost carries the same ones itself. Offer no Repost where the original has one: the note-action hooks give no `repost` there, and `NoteActionBar` then shows no button.
- Channel routing is defined in `client/src/lib/nostr/channelRoutes.ts`; a space channel whose kinds can be for the space alone sets `spaceOnly` in `features/spaces/spaceChannelRoutes.ts`, so the space's relay is also asked by `#h`

## Dependencies of Note

- `lru-cache` -- event dedup (`dedup.ts`) and other bounded caches; construct with `new LRUCache({ max })`
- `react-virtuoso` -- list virtualization, used only through `components/virtual/` (`VirtualFeed`, `VirtualMessageList`); the plain `Virtuoso` component is MIT, its `VirtuosoMessageList` add-on is a paid product and is not used. Pinned to an exact version: the chat lists' bottom pin relies on it scrolling only through the element's `scrollBy` / `scrollTo`, which `virtualizerScrollContract.test.tsx` checks on every update
- `prosemirror-model` -- one version for all of Tiptap, held by the override in the root `package.json`. With two, every key press in the rich text editor throws; `RichArticleEditor.test.tsx` types through the page and catches it
- `hls.js` -- check `Hls.isSupported()` before use; Safari has native HLS
- `idb` -- typed IndexedDB wrapper; schema in `client/src/lib/db/database.ts`
- `nostr-tools` -- protocol utils + NIP-46 `BunkerSigner`. In the client, import from its subpaths (`nostr-tools/nip19`, `nostr-tools/pure`, …), never from the package root: the root is one file the bundler cannot split, so a single import from it puts all of it in the startup bundle (`bundleHygiene.test.ts` fails on one). `nip47` has no subpath
- `livekit-client` -- voice/video SFU client; value imports ONLY in `lib/webrtc/livekitClient.ts` and its E2EE helpers (type-only elsewhere). That module is itself loaded on demand through `lib/webrtc/livekit.ts`, so the SDK is not in the startup bundle
- `marked` + `rehype-highlight` -- AI chat markdown + code highlighting (own colours, no highlight.js theme); `recharts` -- AI artifact charts (lazy-loaded, code-split — keep it out of the main bundle)
- Tauri crates and their npm packages -- `tauri` with `@tauri-apps/api` and `@tauri-apps/cli`, `tauri-plugin-<name>` with `@tauri-apps/plugin-<name>` must be on the same major.minor, or `tauri build` stops at its version check. Move both sides in one change (`client/src-tauri/Cargo.lock` and `pnpm-lock.yaml`); `version_parity_tests.rs` compares the two lockfiles
- Tailwind v4 -- uses `@import "tailwindcss"` in CSS, NOT `@tailwind` directives
- Vite Web Workers -- use `new Worker(new URL("...", import.meta.url), { type: "module" })`
