# The ranked nostr feed

Notes (kind 1) from public relays in an order other than newest first: **the
algorithm** (last two days, fresh notes first) and **top** of the last 6 hours,
24 hours and 7 days. Newest first needs no server: clients read that from the
relays themselves.

Everybody gets the same lists. The server does not know who asks, keeps nothing
about readers, and a client applies what is personal (mutes, language, hidden
warnings) to what it gets.

## For clients

`GET /feeds/nostr?order=algorithm|top&window=6h|24h|7d&limit=30&cursor=`

No sign-in. `window` is for `order=top` (default `24h`), `limit` is 1 to 100.

```json
{
  "data": {
    "builtAt": 1800000000,
    "stale": false,
    "items": [{ "event": { "id": "…", "pubkey": "…", "created_at": 0, "kind": 1, "tags": [], "content": "…", "sig": "…" }, "sensitive": false }],
    "next": "k3J9xQ2mB7aZ.30"
  }
}
```

- **Check every signature**, as with an event from any relay.
- `sensitive`: treat it like a note with a content warning.
- `next` is the `cursor` of the next page, null at the end. Pages come from one
  finished list, so a new list does not shift them. Keep the order of the items.
  A page can hold fewer than `limit` items only at the end.
- `stale`: the list is more than 45 minutes old. Show it anyway.
- **503 `FEED_UNAVAILABLE`**: switched off, or no list yet. A server from before
  this feature answers 404. In both cases offer newest first.
- **410 `FEED_ENDED`**: the list behind this cursor is not kept any more (after
  six hours). Start again without one.

## How it works

```
public relays ──> feed worker ──> app.nostr_feed_* ──> lists, every 15 min ──> GET /feeds/nostr
                  (own process)                                                (backend)
```

The worker (`src/feedWorker.ts`) is the backend's image in a container of its
own, with a memory limit. Whatever strangers' relays send can slow or end that
process and not the API. It needs the database and no other service. Only one
works at a time: a lock in the database that ends with its connection.

1. **Who counts** (`lib/nostrFeed/trust.ts`, daily). A key costs nothing, so a
   like by anybody says nothing. We read the follow lists of a few start
   accounts and of everybody two of those follow (6,000 at most). Each list is a
   vote for whom it names. With three votes an account counts for very little,
   with fifteen in full; 30,000 accounts at most. A list has 500 votes
   to give, so one that follows thousands gives each of them less. That is what
   somebody who buys a few well known accounts can hand on.
2. **What they do** (`workers/nostrFeed/`, always). Notes by people who count,
   and their likes, reposts, replies, zaps and reports. A note by anybody else
   is fetched once two people who count did something with it.
3. **The lists** (`lib/nostrFeed/rank.ts`, every 15 minutes). One person is one
   voice per note, for the strongest thing they did: a reply, then a repost or a
   zap, then a like. Anybody can write a zap receipt and fill in the amount, so
   a zap says as much as a repost and its amount nothing. To each number of a
   note (its replies, its likes) people who count only in part add at most a
   quarter of what those who count in full do, plus one. Each number has that
   limit for itself, so a crowd of keys can add a little and never take anything away. At
   most five notes an author, each lower than the one before, two about one
   link, and one place in ten for somebody nobody follows yet.
4. **Cleaning** (hourly). Notes and acts go after eight days, and follow lists
   nobody asked for in a month.

Notes of other relays are never written to `relay.events`, so they are not in
our relay, search or trending.

### What is left out

Spaces' messages, protected and expired notes; notes that are empty, machine
data, link farms or hashtag walls (`lib/nostrFeed/junk.ts`); copies of one text
(the first one *we* saw stays); authors with more than 30 notes a day; notes
that people who count report as spam or worse (weights that add up to 2.5,
from accounts that count at least half, unless over three times as many like it;
each report of somebody with more than 50 of them weighs less; here people who
count in part add as much as those who count in full do, plus three, to the
reports and to the likes, so three well known people are enough against a note
that no well known person likes); suspended accounts and notes an admin took
down. Deletions (NIP-09) and requests to vanish (NIP-62) are honoured, also by
a list that is already finished.

Reports and takedowns work as for our own posts: `remove_event` on a note that
is only in this feed hides it here, and a restore brings it back here.

## Settings

| Variable | |
| --- | --- |
| `NOSTR_FEED` | `off` (default), `collect`: the worker runs and the route answers 503, `serve` |
| `NOSTR_FEED_NOTE_RELAYS` | read for every note (`wss://nos.lol`) |
| `NOSTR_FEED_ACT_RELAYS` | read only for likes, reposts, zaps (`wss://relay.primal.net`) |
| `NOSTR_FEED_GRAPH_RELAYS` | read for follow lists |
| `NOSTR_FEED_SEEDS` | hex pubkeys to start from, instead of the built-in ones |
| `NOSTR_FEED_MODEL_KEY` | key for the optional model; empty = none |
| `NOSTR_FEED_MODEL_DAILY_USD` | the most the model may cost per UTC day (`0.25`) |

The backend and the worker both read `NOSTR_FEED`; the rest is the worker's.

### The optional model

With a key, notes that made a list are labelled once each by a small model
(`services/nostrFeed/labels.ts`): spam, bait, hostile, sensitive. A label can
hide or lower a note and never lift one, so a note that talks to the model can
at most change what is said about itself. Only the text is sent, without the
names in it. The privacy policy (`services/landing/src/pages/privacy.astro`) does
not mention this yet: add it before you set a key. Without a key, with the money used up or the model away, the rules
above decide alone.

## Running it

Turn it on in two steps: `collect`, a look at the lists after a day, `serve`.
To turn it off, `off` and restart both containers. The worker then only cleans,
so after eight days the notes are gone, and after a month the follow lists and who counted. Before you roll the image back to one
from before this feature, stop the `feed-worker` container: the old image has no
`dist/feedWorker.js`, and it would restart for ever.

`GET /admin/nostr-feed` (admins) tells when the worker last reported, which
relays are connected, how events fared, how big the lists are and what the
model cost today. The container's health check fails when the worker has not
reported for three minutes. The backend exports when the last list was finished
([METRICS.md](./METRICS.md#ranked-nostr-feed)), with an example alert.

| What goes wrong | What happens |
| --- | --- |
| A relay is down, floods, or sends false events | it is tried again later and later, up to half an hour; the others go on |
| No outside relay sends anything for 20 minutes (ours does not count) | the lists stay as they are and become `stale`; after six hours the route answers 503 |
| The worker was away | each relay is read again from where it stopped, up to a day back |
| The database restarts | the lock goes with it, so the process ends, starts again and reads what it missed |
| The feed's tables pass 5 GB (`STORE` in `lib/nostrFeed/params.ts`) | nothing new is stored, deletions still are, and the lists stay as they are and become `stale`. It goes on by itself once old notes have gone. `storeFull` in `GET /admin/nostr-feed` |
| The database refuses for a while | what is in memory waits; what does not fit is read again later |
| Follow lists cannot be read, or most are gone | the people of the day before stay, and the relays are asked again after six hours |
| A pass fails | it is recorded and tried again in 15 minutes |
| No pass finishes for two hours | the process ends, and is started again |
