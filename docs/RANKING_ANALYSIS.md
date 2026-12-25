# Ranking & Recommendation — analysis of `xai-org/x-algorithm` against The Wired

Status: §1 describes how the rankings work now. What §3 calls *built* is in the code, the rest is
analysis.
Source reviewed: [`xai-org/x-algorithm`](https://github.com/xai-org/x-algorithm) (Apache-2.0), the
open-sourced X "For You" feed stack.

---

## 0. Read this part first

X's architecture assumes the ranker sees the whole corpus. **Ours cannot.**

`services/backend/src/workers/relayConnectionManager.ts` subscribes to the broad kind set
**only on our own relay**:

```ts
if (isOwn(url)) {
  ws.send(JSON.stringify(["REQ", "ingester", { kinds: OWN_RELAY_INGEST_KINDS, since }]));
  ...
}
// External relay: subscribe ONLY to the registered spaces' chat + metadata.
ws.send(JSON.stringify(["REQ", "ext-chat", { kinds: [9, 7], "#h": ids, since }]));
ws.send(JSON.stringify(["REQ", "ext-meta", { kinds: [39000, 39002], "#d": ids }]));
```

So `relay.events` **is `relay.thewired.app` and nothing more**. The backend cannot see a kind:1 that
someone you follow posted to `damus.io` or `nos.lol`. It does not subscribe to kind:3 at all, so it
has no follow graph beyond what happens to land on our relay.

The client's corpus is the opposite shape — `groupSubscriptions.ts:380-411` subscribes
`{ authors: follows, kinds }` across *every* read relay the user has.

**Consequence: for social content, the client's Friends Feed is structurally better-informed than
any backend ranker could be.** Any backend-side social ranking inherits a small, non-representative
slice of the network. This single fact removes most of what looks borrowable from the X repo on a
first read, and it is the reason this document exists — otherwise it gets re-litigated every time
someone opens that repo.

The transferable value is concentrated where **we own the corpus**: music and space discovery.

---

## 1. What we have today

Three ranking systems, all in the backend.

| System | Where | Order | Cadence |
|---|---|---|---|
| What trends, one list per kind of post | `workers/trendingComputer.ts`, `services/engagement.ts`, `lib/ranking/trending.ts` | points for what people did in the last 24 h, less with the age of the post | 30 min |
| Listed spaces | `workers/discoveryScoreComputer.ts`, `lib/ranking/spaces.ts` | members, active members, messages, people who zapped, sats, and how new the space is | 15 min |
| "Personalized" feed | `services/feedService.ts` | trending top-200 → drop mutes → `score * 6` if followed | 1 h Redis TTL |

Every number is in `lib/ranking/params.ts`. The rules behind them:

- **People count, not events.** One person adds to a post once for each kind of thing they did (zap,
  comment, repost, reaction, play), and n people give √n times the points of one. Sats add a
  logarithm, up to a limit per person. The limit is for the points only: what a space is said to
  have received is all of it.
- **Who counts:** nobody who is suspended, and in a space's numbers nobody who is banned there. For
  what trends and for zaps, only accounts our relay has known for 72 hours, by the time it stored
  something of theirs, and never the author.
- **A zap is what its payer signed**: the zap request inside the receipt names the payer and the post,
  its signature is checked, and it counts once, however many receipts carry it. A pass reads up to
  5,000 receipts of accounts that count, at most 200 with the same payer, a page at a time.
- **Nobody fills a list.** An author has at most five posts in one. Their second post keeps 62% of
  its points, the third 44%, and none less than 25%. A post that is not public, or a release its
  artist keeps out of lists, takes none of these places. On the music rails, which are ordered by
  date, what one person has beyond three goes to the end (`lib/ranking/rail.ts`).
- **New posts fill up, and say so.** Below what people engaged with come the newest posts, marked
  `engaged: false`. The client puts those under "Recent", never under "Trending".
- **Every pass reads what happened again** from `relay.events` and `app.music_play_listeners`. There
  are no running counters, so an event that arrives twice, or is deleted, needs no bookkeeping.

Age is a soft power law, `1 / (1 + age / scale) ^ 1.5`, with a scale of a day for posts and of a week
for spaces.

**The client has no ranking of its own.** Discover shows the lists above, and can sort the listed
spaces by one of their numbers. Every feed is one line of reverse-chronological sort
(`features/spaces/spaceSelectors.ts:68-79`, `MediaFeed.tsx:778-780`, `LongFormView.tsx:39`).
Reactions and zaps *are* collected client-side but only ever render a count on a card — they never
enter an ordering decision. Client-side personalization is entirely *subtractive*: mutes, local
hides, muted words (`features/friends/feedVisibility.ts:27-36`).

**`/feeds/personalized` has no caller.** And its candidate generation is inverted — it *filters* the
global trending 200 rather than generating from the follow graph, so a post from someone you follow
that isn't globally trending is unreachable:

```ts
// feedService.ts
let boost = 1;
if (follows.has(author)) boost = 6;
scored.push({ eventId: item.eventId, score: item.score * boost });
```

---

## 2. How X does it

Two pipelines. The **Post Pipeline** finds, ranks and filters; the **Blending Pipeline** adds ads,
Who-to-Follow and prompts. Stages: query hydration → candidate sources (parallel) → candidate
hydration → pre-scoring filters → scoring → top-K selection → post-selection filters.

Candidate sources: `thunder/` (in-network, recent posts from follows, held in memory),
`phoenix/` retrieval (embedding similarity, out-of-network), `simclusters/` (community clustering).

Scoring, `home-mixer/scorers/ranking_scorer.rs`:

```
Final Score = Σ (weight_i × P(action_i))
```

`phoenix/` predicts a probability per action — favourite, reply, repost, quote, share, clicks, dwell,
follow-author, and negatives (not-interested, mute, block, report, not-dwelled). Production defaults
from `home-mixer/params/param.rs`:

| Positive | | Negative | |
|---|---|---|---|
| `reply` | 5.0 | `report` | −234.0 |
| `quote` | 5.0 | `mute_author` | −58.8 |
| `share_via_dm` | 5.0 | `not_interested` | −43.2 |
| `share_via_copy_link` | 20.0 | `block_author` | −31.2 |
| `follow_author` | 4.0 | `not_dwelled` | −0.02 |
| `share` | 2.0 | | |
| `retweet` | 1.0 | | |
| `favorite` | 0.5 | | |
| `click` | 0.4 | | |
| `dwell` | 0.05 | | |

Plus `bidirectional_follow_reply_weight_boost = 15.0` for replies between mutual follows.

Three post-hoc adjustments (`ranking_scorer.rs:561-563`, `:592-614`):

```rust
fn diversity_multiplier(decay_factor: f64, floor: f64, exponent: f64) -> f64 {
    (1.0 - floor) * decay_factor.powf(exponent) + floor
}
```

- **Author diversity** — `decay = 0.5`, `floor = 0.25`, exponent `k` = the author's rank-order
  occurrence index. Gives 1.0, 0.625, 0.4375, 0.34 … → 0.25.
- **Out-of-network discount** — `OonWeightFactor = 0.75` (`0.5` in topic feeds).
- **New-author boost** — `author_cold_start.rs`, Thompson sampling on a Beta posterior, bounded by
  follower cap, impression threshold, and post age.

Ranking and *visibility* are deliberately separate systems (their design decision #4): a labelling
path (`grox/`, `agatha/`, `bdsm/`, `user-cred-v2/` PageRank, `scarecrow/`) writes labels
asynchronously, and `visibility-filtering/` answers `ALLOW | INTERSTITIAL | DROP` per post/viewer
after ranking has already fixed the order.

---

## 3. Verdict on each idea

### 3.1 Survives

**Author diversity decay** — *built*, with X's decay and floor and a hard limit of five posts on top
(`selectTrending`). The obvious objection — "at our scale nothing has engagement anyway, so the list
is ordered by date" — cuts the *other* way: a small corpus makes single-author domination **more**
likely, not less. So the newest posts that fill a list up count towards the same limit.

**Music co-listen recommendation.** The strongest item here, and it comes from reading our own code
rather than X's. We already collect the exact input:

- `redis listening_history:<pubkey>` — last 500 tracks per user, written on every play
  (`services/musicService.ts:532`). **Read by nothing.**
- `app.music_play_listeners` — a full user×track matrix. **Read by no ranker.**

And we have two dead output surfaces waiting for it:

- `routes/music.ts:314-322` — `/music/underground` and `/music/recommended` both `return { data: [] }`
  with `TODO: Phase 4` / `Phase 5`; the client wrappers (`client/src/lib/api/music.ts:303-311`) are
  stubs too.
- `musicSlice.discovery.undergroundTrackIds` / `recommendedTrackIds` — setters and cleanup, **no
  readers**.

Item-item co-listen CF is a small, well-understood batch job in the existing worker style. The
corpus problem does not apply: **we host the music.**

**2nd-degree follow suggestions.** X's "Who to Follow". Already specified in
`docs/DISCOVER_REMAINING_PHASES.md` §5.5 — collect `p` tags from your follows' kind:3 events, count
occurrences, drop already-followed, sort. Pure client-side, no backend, no privacy cost, no corpus
problem. Fills the People tab, currently a "Coming soon" placeholder (`DiscoverPage.tsx:98-100`).

**Named constants** — *built*: `lib/ranking/params.ts`. A module with named defaults is the only part
of X's `param.rs` idea that transfers at our size.

**Space discovery refinements** — *built*. Ours end-to-end, so improvements land: newness fades along
the curve trending uses instead of dropping in two steps, and n people or messages count √n.

### 3.2 Cut

**A backend "For You" feed.** §0 kills it. The client already generates in-network candidates from
the full relay set; the backend can only see our relay. Even a correctly-written
`getPersonalized` — generating from follows instead of filtering trending — would be *worse* than
the Friends Feed the user already has. The open question on `/feeds/*` is whether it should exist,
not how to improve it.

**PageRank credibility (`user-cred-v2/`).** Tempting, and wrong on three counts: (1) the backend has
no follow graph — kind:3 isn't subscribed — so this needs a cross-relay k3 crawler first, a real
project in its own right; (2) a *global* credibility score computed by our backend is a centralized
reputation authority, against the point of the product; (3) the version that actually suits Nostr is
trust **rooted at the individual user**, computed client-side from their own graph — a different
algorithm with different properties, not a PageRank port.

**Cold-start Thompson sampling (`author_cold_start.rs`).** Thompson sampling updates a Beta posterior
from impressions. We have no impressions and won't by default. No impressions, no bandit. Also
over-engineered for our size: with a small item pool you reserve slots rather than solving
explore/exploit optimally — and filling a list up with the newest posts already does a crude version
of that.

**The `Source / Filter / Scorer / Selector` pipeline framework** (`candidate-pipeline/`). X has ~17
filters, three candidate sources, several scorers, and continuous A/B. We have two formulas and no
A/B framework. Building the abstraction for two formulas is premature. Revisit at five candidate
sources.

**Report-weighted negative signals.** X's `report = −234` works because reports are high-volume and
model-predicted. NIP-56 kind:1984 on Nostr is low-volume and unreliable. The negative signals that
*are* real for us are decisions people made, and those are *built* in: a suspended account is in no
ranking and lifts none, and a ban from a space takes an account out of what is counted for that
space. There is no global reputation term, and the `spamService` stub that stood for one is gone.

**Opt-in engagement telemetry.** Telemetry that a small fraction of users enable yields a dataset too
sparse to rank on, while costing a full consent, settings, ingest and retention surface. Build the
consent mechanism when something concrete needs it; nothing on the surviving list does.

**"Under the Hood" transparency.** Good idea and on-ethos, but there is nothing to be transparent
about until a ranker exists.

**`phoenix/`, `vm-ranker/`, `simclusters/`, `grox/` + `clip/` + `media-model-proxy/`, ads blending.**
Wrong order of magnitude — a JAX transformer with a Kafka-fed retrieval index, DPP reranking over
embeddings, Scalding-scale Louvain clustering, a classifier fleet, and ad slotting we have no use
for. Worth keeping a *pluggable label interface* in mind so classifiers can be added later; not worth
building one now.

### 3.3 The one thing that must not be copied

X's weights multiply **predicted probabilities** from a trained model. Ours multiply **raw counts**.
Their README is emphatic about this, because the "one report cancels 468 likes" reading is wrong —
the weight scales *your predicted probability* of reporting, and the base rate of a report is ~1000×
lower than a like, which is the entire reason its weight is large.

Pasting X's numbers into our formulas would be a category error. They are usable only as evidence of
**relative ordering**: reply ≫ favourite, and negatives ≫ positives by roughly 100×.

---

## 4. Defects found during this review

These outranked every algorithm change above. The first seven are fixed.

| # | Issue | Now |
|---|---|---|
| 1 | A replayed kind:9735 receipt raised a trending score for good | Fixed: zaps are read again for each pass, and a zap request counts once |
| 2 | Workers had no distributed lock | Fixed: `lib/workerLock.ts` |
| 3 | `searchService` put `genre` / `hashtag` into a Meilisearch filter as typed | Fixed: `lib/meiliFilter.ts` |
| 4 | `reactionsReceived` had two disagreeing writers | Fixed: the daily pass of `analyticsAggregator` has the last word |
| 5 | `getTrending` ignored the `kind` param the route accepts | Fixed |
| 6 | `trendingComputer` only ever computed the `24h` period, though four were defined | Fixed: there is one window, a day |
| 7 | Kind:6 reposts and kind:1 replies were counted by nothing | Fixed |
| 8 | Friends Feed indexes **only while it is the active space**, so nothing accumulates in the background. | Open: `indexEventIntoSpaceFeeds` in `lib/nostr/pipeline/spaceFeeds.ts` |
| 9 | `FEED_INDEX_CAP = 500` retains the newest 500 *by insertion order* — a score-ordered feed cannot use this retention rule as-is. | Open: `store/slices/eventsSlice.ts` |
| 10 | Dead surfaces | `/feeds/trending` is Discover's Posts view now, and `app.spam_reports` is dropped. Still without use: `/feeds/personalized`, the empty table `app.reputation`, and `undergroundTrackIds` / `recommendedTrackIds` in `musicSlice.discovery` |

---

## 5. Suggested sequence

1. **Correctness** — done, #1 through #7 above.
2. **Decide the dead surfaces** — for what is left of #10: wire it or delete it.
3. **Music recommendation** — item-item co-listen CF over `music_play_listeners` / `listening_history`,
   filling `/music/underground` and `/music/recommended`. Author/artist diversity decay on the
   result.
4. **Small ranking improvements where we own the corpus** — done: author diversity, decay instead of
   the step bonus in the discovery score, bans left out, named params.
5. **People tab** — 2nd-degree follow suggestions per `DISCOVER_REMAINING_PHASES.md` §5.5.

Scorers and selectors stay **pure functions with unit tests** (`lib/ranking/`,
`services/backend/test/lib/ranking/`) — no DB in scoring tests.

---

## 6. The prior question

The interesting question is not "how much per-user signal should we collect" — it is **whether the
backend should ingest social content from the wider relay network at all**. Today it does not, which
caps backend social ranking regardless of how rich the signals get. That is a product and
decentralisation decision, not a ranking one, and it should be settled before anyone builds a feed
ranker on top of `relay.events`.
