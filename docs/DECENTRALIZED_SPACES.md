# Decentralized Spaces — implementation status & remaining work

> Status: **M0–M7 + M9 shipped; M8 (E2EE / Model B) has a design and a first slice behind a
> default-off feature.**
> Companion to `PACKAGES_DESIGN.md` §6/§7. The M8 design lives in `docs/E2EE_SPACES.md`.

The Wired runs **three space modes side by side**, gated by one client predicate
(`isBackendBacked`) and one relay authority resolver, so Platform spaces stay
byte-for-byte unchanged:

| Mode | Metadata / roles / channels | Membership authority | Host relay | Backend dep |
|---|---|---|---|---|
| **Platform** (default) | backend `app.*` | `app.space_members` | platform relay | full |
| **Decentralized A-lite** | backend `app.*` | `app.space_members` | creator-chosen | full (BYO relay) |
| **NIP-29-native** | relay events (39000/1/2 + 30078) | relay (`relay.group_members`) | creator-chosen / imported | none |

`space.id` already **is** a NIP-29 group id and chat already targets an arbitrary
`hostRelay`, which is what made this additive rather than a rewrite.

## Shipped milestones

- **M0 — Foundations.** `spaceType` discriminant + helpers (`features/spaces/spaceType.ts`);
  backend `space_mode` / `ingestion_tier` / `external_origin` columns + `app.space_relays`
  registry (migration `0024`); relay R0 prereqs (filter-limit clamp, `spawn_blocking`
  verify, `p_tags`/`e_tags` columns).
- **M1 — Decentralized A-lite.** `RelayPicker` + NIP-11 capability probe; CreateSpaceModal
  Platform/Decentralized control; A-lite is a Platform space on a creator-chosen `hostRelay`
  (no other client change).
- **M2 — NIP-29-native create + import (interop core).** 9007/9002/9021/9022 event builders;
  native create; `ImportSpaceModal` (`host'groupId` / `naddr` / `nostr:` / deep link);
  39000/39001/39002 synthesized into the same Redux slices the backend path writes; the relay
  emits + signs + stores 39xxx (group state author-pinned to the relay key); `loginFlow` purge
  excludes native spaces.
- **M3 — Multi-relay ingestion + registration + tiered discovery.** Backend
  `relayConnectionManager` (desired-set diff, per-relay collapse, SSRF guard, rate cap,
  `allowedSpaceIds` h-tag guard); `POST/GET/DELETE /spaces/:id/relays`; `ingestion_tier`
  none → discovery → full so private decentralized spaces cost zero backend ingestion.
- **M4 — Portable channel layout (kind 30078).** `wired:layout:<groupId>` overlay (and reads
  Obelisk's `obelisk:layout:`), author-authorized + sanitized. Admins now publish it (h-tagged,
  real subfolder names, a pinned `default` channel) when they create, move, rename or delete
  channels and subfolders; the binding layout is chosen among authorized candidates. Contract:
  `docs/CHANNEL_LAYOUT.md`.
- **M5 — Private / gated spaces.** REQ-AUTH cold-start race fix in `relayConnection.ts`;
  per-group `is_private` enforcement — an anonymous/non-member REQ to a private group gets an
  explicit `CLOSED auth-required` instead of a silent empty EOSE.
- **M6 — Embedded SQLite relay ("host on my machine").** The shared `thewired-relay` crate
  compiled with an `embedded` Cargo feature (`enum Db { Pg | Sqlite }`, parity-tested) runs
  in-process inside `src-tauri` (`relay_start/stop/status/stats/reset`). Loopback by default;
  relay signing identity in the OS keychain; `hosted_only` write policy (owner-only group
  creation, hosted-groups-only writes, per-connection rate cap). Stable port **7787**
  (per-dev-instance offset; falls back to an OS-assigned port if taken) so a space's address
  survives restarts.
- **M7 — Tunneling & naming.** `cloudflared` downloaded-on-enable (Cloudflare-signed +
  `codesign`-verified, as a separate process — no app-bundle signing change). Host-a-Relay
  offers **three public-access tiers**:
  - **Default** — `<id>.relay.thewired.app`, backend-provisioned via `POST /relays/tunnel/provision`
    (NIP-98-authed; calls the Cloudflare API to create the tunnel + CNAME; connector secret is
    generated and held on-device, never stored server-side). At most `MAX_RELAY_TUNNELS` people
    have one; past that a new owner gets 503 `TUNNEL_LIMIT`, and everybody who has one keeps it.
  - **Quick** — `*.trycloudflare.com`, zero-config but ephemeral; the only option that needs no
    platform setup (dev / forks / before the CF token is wired).
  - **Custom** — bring-your-own public `wss://` URL (the user runs their own tunnel/reverse
    proxy; we run no process and just record the address).

  Plus **LAN-bind** (binds `0.0.0.0`, reports a VPN-aware LAN IP — prefers a physical interface
  over a VPN tunnel) and a NIP-42 AUTH relaxation for `hosted_only` relays so private groups
  authenticate over loopback/LAN/tunnel.
- **M9 — Relay sets & mirror coordination.** Single signing **authority** + N transport
  **replicas** under the same group id; kind-30078 `wired:relays:<groupId>` overlay; client
  publishes to all + reads from any (dedup by id). Authority offline ⇒ existing members keep
  reading/posting; only membership/moderation changes freeze until it returns.

## What our relay holds a group to

For NIP-29-native groups, on the platform relay and on the embedded one alike
(`services/relay/src/nostr/nip29/`):

- **An id is given out once.** It stands for one group and its history: the id of a deleted
  group or space, or one that stored events name, is refused for a new one. The relay
  remembers its own in `relay.retired_groups`, the backend in `app.retired_space_ids`; both
  check both (the embedded relay has only its own).
- **A management event counts once, for the key that signed it.** Kinds 9000–9022 are taken
  over a connection that is signed in (NIP-42) with that key, and name one group. The same
  event again is answered `OK true "duplicate:"` and changes nothing, so a client that lost
  the answer sends it again and is done. An event is stored together with what it changes:
  one that failed (`error:`) changed nothing, and can be sent again too.
- **The later one stands.** An event signed before the last change to the same member, or
  before the last edit of the group, is refused with `invalid:`.
- **Roles.** `["p", <pubkey>, "admin"]` on a 9000 makes someone an admin, `"member"` takes
  that back, and without a role (or with one the relay does not have) a member keeps theirs.
  No management event takes the last admin from a group: a sole admin makes someone else an
  admin and then leaves. (Deleting an account does not ask: a group whose only admin did that
  goes on without one.)
- **Size.** A group takes up to 5,000 members. The member list (39002) is always sent whole,
  because clients read "not on it" as "not a member". A larger group from before keeps its
  members. The lists of a deleted group (39001, 39002) are deleted with it.
- **The host relay decides.** The app removes a member or saves new group details on its own
  side only after that relay has said yes (`client/src/features/spaces/publishToHost.ts`).
- **Platform and A-lite spaces keep their members in the backend.** The relay refuses to add
  or let in anyone there (9000, 9021); a leave (9022) is stored and the backend acts on it.

## Remaining

### M8 — E2EE / Model B  ← design + first slice, behind a default-off feature

The end-to-end-encrypted tier — the one place message content is hidden from the relay (so
server-side moderation of content, search, analytics, and push are necessarily off there;
"Model B").

- **Encrypted spaces** — a space whose chat travels as sealed events under a shared,
  per-epoch space key that rotates when a member is removed. The relay keeps gating,
  rate-limiting and deleting them like any `h`-tagged event and stores only ciphertext.
  Design, wire format and the open contract decisions: **`docs/E2EE_SPACES.md`**. The first
  slice (create, key hand-over, sealed chat, rotation) ships behind the "Encrypted spaces"
  feature (Settings → Features, default off); the wire format is provisional until those
  decisions are made.
- **NIP-17 gift-wrapped rooms** — small ad-hoc encrypted rooms (≤ 10 people) outside any
  space; shipped with the DM wire contract (`docs/DM_WIRE_CONTRACT.md` §4). Not the tool for
  spaces: one wrap per member per message and no relay-side membership.
- **MLS over Nostr** (Marmot) — forward-secret groups; stays **tracked behind an audit gate**,
  not built. `E2EE_SPACES.md` §3 compares the three and §12 says how a space would move to it.

### Smaller deferred items

- **Embedded mirror-mode sync (M9 tail)** — a mirror relay that subscribes to the set and
  re-serves content; the client fan-out/dedup half is done.
- **cloudflared checksum pinning** — `PINNED_VERSION` / `expected_sha256` in
  `client/src-tauri/src/cloudflared.rs` are unset (the download is TLS- + `codesign`-verified;
  pin a version + hashes before wide release).
- **Custom-tunnel reset UI** — the backend `reset` path exists end-to-end; there's no button yet
  (for a device that lost its keychain-held tunnel secret).
- **kind-9009 invites + pending-join** for closed native groups, and **native-space directory
  listing** — deferred from M2/M3.
