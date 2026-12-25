# NIP-29 Chat — Bugs Fixed and Remaining Work

This doc tracks the multi-layered NIP-29 chat read-path investigation. It serves as both a record of what's been fixed and a roadmap for what's still outstanding.

The original symptom: **users (especially "9-Alpha", who had 27 cached spaces) reported that messages in spaces don't reliably send/receive**. Restarting the app sometimes briefly worked. "Switch spaces and back" sometimes recovered. Per-account variance was extreme: same machine, same build, same network — purely account-dependent.

The investigation found **at least eight distinct issues** across client and relay. Five were fixed early. Phase 1 (this doc's primary cap fix) covers the dominant cause for power users. Phases 2 and 3 have shipped too; the sections below say how. Line numbers are from when each part was written.

---

## Already shipped (early fixes)

These five were addressed before Phase 1 cap work. They are documented here for reference; the fixes themselves live in the commit history.

| # | Symptom | Fix |
|---|---|---|
| 1 | Client published kind:9 to NIP-65 outbox relays instead of the space's host relay | `useChat.ts` `sendMessage` / `deleteMessageForEveryone` / `modDeleteMessage` / `editMessage` now read `space.hostRelay` from Redux and pass `[hostRelay]` as the publish target |
| 2 | NIP-42 AUTH challenge silently dropped pre-login (`getSigner()` returned null on connections opened during boot) | `RelayConnection` now caches the unanswered challenge (`pendingAuthChallenge`); `relayManager.replayAuth()` re-attempts AUTH after `loginFlow` dispatches `login(...)` |
| 3 | Production relay's `RELAY_URL` env was unset → AUTH event's `relay` tag mismatched the server's expected URL → AUTH always failed | Set `RELAY_URL: wss://relay.thewired.app` in `/opt/thewired/docker-compose.prod.yml`. Committed default `${RELAY_URL:-ws://localhost:7777}` to repo `docker-compose.yml` |
| 4 | Migration `0015_seed_spaces.sql` baked `ws://localhost:7777` into prod's `app.spaces.host_relay` for all 27 seed spaces; built clients then routed kind:9 to nonexistent localhost | One-time UPDATE on prod DB. Migration patched to read from `current_setting('app.relay_host')` GUC. Client-side auto-heal in `spaceStore.ts:loadSpaces` rewrites cached `ws://localhost:7777` to current `APP_RELAY` on load |
| 5 | Suspected admin/membership misconfiguration | Verified `creator_pubkey` and `app.space_members` are correct for the seed spaces. Not a bug, but ruled out as a cause |

---

## Phase 1 — Subscription cap exhaustion (shipped)

### Problem

Both ends had a 20-subscription-per-connection cap (`relayConnection.ts:13`, `services/relay/src/protocol/subscription.rs:10`). For users with many cached spaces:

- `loginFlow.ts` schedules ~5 priority subs to `wss://relay.thewired.app` (relay list, DM list, user metadata, music, music-tagged) before bg chat subs.
- `startBackgroundChatSubs` opens **one bg chat sub per joined space** — for 9-Alpha that was 27.
- Plus gift wrap and follower subs after.
- Total: ~34 subs targeting one relay.

Three failure modes compounded:

1. **Off-by-one in client cap check** — `relayConnection.ts:198` was `if (activeSent >= maxSubs)` but `activeSent` already included the new sub from the prior `subscriptions.set`. Practical client cap was 19.
2. **Subs past the cap got deferred and stayed deferred** — `drainDeferred` only fires from `closeSubscription`. Bg chat subs are never closed; deferred subs sat forever. For 9-Alpha, **the channel REQ when entering chat was sub #35 → deferred → never sent → no historical messages**.
3. **resubscribe ignored the cap on reconnect** — sent all `this.subscriptions` entries; relay rejected overflow with `["CLOSED","subId","error: too many subscriptions"]`; client's CLOSED handler permanently deleted them from `this.subscriptions`. So every reconnect lost a few subs.

This explained why 9-Alpha (27 spaces) was "most affected" while users with 1-3 spaces "sometimes worked, sometimes stopped after a while".

### Fix

| File | Change |
|---|---|
| `client/src/lib/nostr/relayConnection.ts:13` | `DEFAULT_MAX_SUBS` 20 → 100 |
| `client/src/lib/nostr/relayConnection.ts:198-204` | `>=` → `>` (off-by-one) with comment explaining `activeSent` semantics |
| `client/src/lib/nostr/relayConnection.ts::resubscribe()` | Now resets `deferredSubs` (server state is fresh after reconnect) and pre-splits entries into to-send vs. to-defer respecting `maxSubscriptions` |
| `services/relay/src/protocol/subscription.rs:10` | `MAX_SUBSCRIPTIONS` 20 → 100 |
| `services/relay/src/server.rs:112` | NIP-11 `max_subscriptions` 20 → 100 |

### Cap sizing rationale

100 subs × ~1KB/Filter ≈ 100KB per connection. For 1k concurrent users on the production host: ~100MB extra memory vs. the old cap. Negligible.

A filter that names a whole follow list is much larger, up to about 200KB, so the count alone does not bound the memory. `Allowance` (`protocol/subscription.rs`) therefore limits the filters of a connection together as well: 100 subscriptions and 2 MiB of filters when it is signed in, half of both before that. A client at its limit before signing in is told `auth-required:`.

The hot CPU path is `subs.matching_subs(&event)` on every broadcast. With cap 100 vs. 20, that's 5× more `Filter::matches` calls per connection per broadcast. Each call is ~1µs for chat-shaped filters. Even at 100 broadcasts/sec across 1k connections, total CPU is well under 10 cores. **If event rates ever spike to thousands/sec, the win is hashing `authors`/`#h` arrays into HashSets at sub-registration, not lowering the cap.**

### Tests

- **Rust unit tests** (`services/relay/src/protocol/subscription.rs::tests`):
  - `accepts_up_to_max_subscriptions` — 100 distinct subs all accepted
  - `rejects_overflow_with_too_many_subscriptions_error` — 101st rejected with the canonical error string
  - `close_frees_slot_for_new_subscription` — close opens a slot
  - `reusing_sub_id_does_not_consume_cap_slot` — same sub_id is upsert; critical for resubscribe correctness on reconnect
- **Vitest tests** (`client/src/lib/nostr/__tests__/relayConnection.test.ts`):
  - `subscription cap` describe block: cap behavior, off-by-one regression, deferred-drain on close
  - `resubscribe respects cap` describe block: reconnect doesn't blow the cap, deferred queue rebuilt fresh, no subs lost
- **Stress tests** (`services/relay/tests/stress_subs.rs`, `#[ignore]` by default):
  - `cap_before_sign_in_accepts_50_then_rejects_51` — full WS protocol verification of the cap; the test does not sign in, so it gets half
  - `many_concurrent_connections_each_50_subs` — 20 parallel connections × 50 subs each, sanity check under concurrent load

  Run against a live relay:
  ```sh
  pnpm dev:infra && pnpm dev:relay   # in another shell
  cd services/relay && cargo test --test stress_subs -- --ignored --nocapture
  ```

### Deploy ordering

Server first. If the client is bumped to 100 while the relay still caps at 20, the relay will CLOSE overflow and the client's CLOSED handler will permanently delete those subs from its tracking — strictly worse than the bug we fixed.

1. Deploy new relay image (Docker/cargo build → push to prod)
2. Verify NIP-11 advertises `max_subscriptions: 100` (`curl -H 'Accept: application/nostr+json' https://relay.thewired.app`)
3. Ship new client (Tauri build + web bundle)

### What this does NOT fix

The other two hypotheses from the investigation are still real and tracked below.

---

## Phase 2 — Broadcast filter checks space membership (shipped)

### Problem

`services/relay/src/connection.rs::is_event_visible_to()` is the gate every broadcast event passes through before subscription matching. Originally, for an h-tagged event the function kept the event only if the client was the author or p-tagged. It did **not** check `app.space_members` — so when a member of `seed0000001b` published a kind:9 with `["h", "seed0000001b"]`, the broadcast filter dropped it for every other space member who wasn't explicitly @-mentioned. Other members **never saw live messages** — only history via REQ (which uses the proper member-aware query at `event_store.rs:208-228`).

This is why "switch spaces and back" had a chance of recovering: switching forces a new REQ, and the REQ path correctly consulted `app.space_members`.

The original author's note "broadcast leaks are a lower-priority gap covered by h-tag matching in the subscription filter" was a misunderstanding — `is_event_visible_to` runs **before** `subs.matching_subs()`, so the filter never saw the event.

### Fix

Per-connection cache populated from `app.space_members` on AUTH success, consulted by `is_event_visible_to` for h-tagged events.

| File | Change |
|---|---|
| `services/relay/src/db/space_membership.rs` (since replaced by `db/membership_source.rs`) | `query_for_pubkey(pool, pubkey) -> HashSet<String>` reads from `app.space_members` |
| `services/relay/src/db/mod.rs` | Registers the new module |
| `services/relay/src/connection.rs` | Adds `space_memberships: HashSet<String>` per-connection. `is_event_visible_to` takes the set as parameter. For h-tagged events, returns true when `space_memberships.contains(h_tag)`, after the existing author / p-tag checks. Threads the cache through to `handler::handle_message`. |
| `services/relay/src/protocol/handler.rs` | `handle_message` and `handle_auth` take `&mut HashSet<String>`. On AUTH success, calls `space_membership::query_for_pubkey` and replaces the cache. DB failures are logged at warn level and the cache stays empty (h-tagged broadcasts hide, which is the safe default; REQ history still works because the SQL filter is independent of this cache). |

### Cost

One indexed DB query per AUTH (fast — `app.space_members` has a `(pubkey)` index). Constant-time set lookups on every broadcast. No per-broadcast DB calls.

### Cache freshness (resolved in `ed7f48f`)

The initial Phase 2 cache only refreshed on AUTH (initial connect + every reconnect), so mid-session membership changes didn't invalidate it. `ed7f48f` ("Single-source-of-truth members + reactive kick handling") closed that gap with a two-part scheme:

- **Receive path — 30 s TTL lazy refresh.** `connection.rs::maybe_refresh_memberships` re-queries `app.space_members` when the cache is older than `MEMBERSHIP_TTL` (30 s), but *only* when an h-tagged event is about to be forwarded — idle connections never poll the DB. A kicked user keeps reading their old channels for at most 30 s before being cut off, even on a long-lived socket.
- **Publish path — authoritative per-EVENT gate.** `space_membership::is_space_member` (consulted in `handler.rs` on every accepted h-tagged EVENT) hits the DB directly, so a kicked user can't *publish* into a space the moment the kick lands, regardless of any stale receive-side cache.

This was chosen over the "refresh on inbound `kind:9000/9001/9021/9022` membership events" idea floated earlier — that approach races the backend `relayIngester` (the relay broadcasts the membership event before `app.space_members` is updated, so an immediate re-query reads stale data). The TTL + authoritative-publish split sidesteps the race entirely.

**Since then both worlds end the cache early**, and the 30 s are only what is left when that goes missing. The backend sends its kind 20900 nudge *after* it has written `app.space_members`, which settles the race above. The relay's own groups never had it: `relay.group_members` is changed before the relay broadcasts a `kind:9000/9001/9021/9022`, so that event ends the view of the person it moves (`connection.rs::moves_reader`).

### Tests

- **Unit tests** in `services/relay/src/connection.rs::tests` — eight tests covering: public events visible to anonymous, anonymous blocked from protected, author always sees own, p-tagged sees event, **space member sees h-tagged broadcast (the fix)**, **non-member blocked from h-tagged broadcast**, **empty memberships block other authors' h-tagged events**, visibility-tagged falls back to author/p-tag without h-tag.
- **Integration tests to add** (when the harness for stress_subs is upgraded to spawn the relay in-process): `broadcast_reaches_space_members`, `broadcast_blocked_for_non_member`, `cache_persists_across_broadcasts`.

---

## Phase 3 — REQ races AUTH on every WebSocket connect (shipped)

### Problem

The client sent every REQ as soon as the socket opened. The relay's AUTH challenge was read only after that, and signing the answer takes 50-200 ms (longer with a remote signer). The relay answered the REQs before it knew who was asking: no h-tagged events, then EOSE. Every cold start and every reconnect could therefore show a space without its history.

### Fix

Both sides changed.

- **Client** (`client/src/lib/nostr/relayConnection.ts`): once a relay has sent a challenge, REQs are held on every later connect until it accepts the AUTH, or until a short timeout, so that a signer that is not there cannot block reading. A relay that has never challenged gets its REQs at once, so nothing waits for a challenge that may never come.
- **Relay** (`services/relay/src/protocol/handler.rs`): a read that needs a signed-in key is refused with `CLOSED … auth-required:` instead of an empty answer. The client keeps such a subscription, waits for the AUTH and sends it again. This also covers the first connection to a relay, before the client knows that it challenges.

### Tests

- `client/src/lib/nostr/__tests__/relayConnection.test.ts` and `relayConnectionWireV1.test.ts`: held REQs, the timeout, `auth-required`.
- `services/relay/tests/gift_wrap_gate.rs`, `nip29_native.rs`: a read before AUTH is refused with that reason.

---

## Smaller items from the investigation

- **One background chat subscription per host relay: done.** `groupSubscriptions.ts` opens one subscription for all spaces on the same relay (`"#h": [id1, …, idN]`) and opens it again when a space is joined or left, with `getReconnectSince` as its `since`.
- **A CLOSED for "too many subscriptions": done.** The client puts the subscription back in line (a bounded number of times) and remembers the relay's real limit for that connection.
- **One signature per AUTH challenge: done.** `tryAuth` does not ask the signer again while it is still working on the same challenge.
- **Second Redux dispatch in `useChat.sendMessage`: still there, and harmless.** `signAndPublish` has already put the message through the pipeline, so `addEvent` and `indexChatMessage` change nothing.

---

## Stress / load testing

`services/relay/tests/stress_subs.rs` is the entry point for protocol-level stress tests. Tests are `#[ignore]` by default — run them against a live relay:

```sh
pnpm dev:infra && pnpm dev:relay   # in another shell
cd services/relay
cargo test --test stress_subs -- --ignored --nocapture
```

Override the target relay with `STRESS_RELAY_URL=ws://...`. As Phase 2/3 fixes land, add the integration tests listed in those sections to this file.

For higher-concurrency capacity work (1k+ clients, sustained throughput), the tests are a starting point but you'd want a proper load harness (e.g., a separate Rust binary spinning thousands of `tokio_tungstenite` clients) writing to histograms — out of scope here.
