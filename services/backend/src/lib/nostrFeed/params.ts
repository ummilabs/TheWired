/**
 * Every number of the ranked nostr feed (docs/NOSTR_FEED.md), except the
 * points people give a note, which it shares with the other rankings
 * (lib/ranking/params.ts).
 *
 * Whoever writes to a public relay is a stranger. So each number here is also
 * a limit on what a stranger can make this service store, compute or show.
 */
const HOUR = 3600;
const DAY = 24 * HOUR;

/** Names of the lists, as `GET /feeds/nostr` asks for them. */
export const LIST_NAMES = ["algorithm", "top-6h", "top-24h", "top-7d"] as const;
export type ListName = (typeof LIST_NAMES)[number];

export const FEED = {
  /** Seconds a note and what people did with it are kept: the longest list
   *  plus a day. */
  keepSec: 8 * DAY,
  /** A date further ahead than this is made up, not a clock that runs fast. */
  futureSec: 10 * 60,
  listSize: 300,
  /** Seconds back each list looks, and whether age costs points in it. */
  lists: {
    algorithm: { windowSec: 2 * DAY, decay: true },
    "top-6h": { windowSec: 6 * HOUR, decay: false },
    "top-24h": { windowSec: DAY, decay: false },
    "top-7d": { windowSec: 7 * DAY, decay: false },
  } satisfies Record<ListName, { windowSec: number; decay: boolean }>,
  /** One list in this many places may go to somebody nobody trusts yet, for a
   *  note that this many trusted people did something with. */
  newcomer: { onePer: 10, minPeople: 2 },
  /** The same people have to weigh this much together (trust.ts): two keys
   *  that hardly anybody vouches for are not enough. */
  newcomerWeight: 0.5,
  /** What people who count in part add to a number of a note (its replies, its
   *  reposts, its likes) is at most this share of all who count in full there,
   *  plus `free`. Under one real note in a hundred comes to it. Keys that a few
   *  bought accounts vouch for bring nobody well known with them. */
  partly: { share: 0.25, free: 1 },
  /** Notes about one link or one quoted note, per list. */
  perStory: 2,
  /** An author with more notes than this in a day is a feed of their own. */
  notesPerDay: 30,
  /** Same words from this many notes: only the one seen first stays. */
  sameText: 3,
  /** With commenters of this weight, more of them than twice those who liked,
   *  reposted or zapped is an argument, and costs points in proportion. */
  argument: { minCommenters: 8, perApproval: 2 },
  /**
   * Reports that weigh this much hide a note, unless those who liked, reposted
   * or zapped it weigh more than `perApproval` times as much. Only people who
   * are well known can report, and a person's reports share what
   * `perReporter` of them would weigh: whoever reports everything says
   * nothing. Of reporters who count in part, and of those who like what is
   * reported, as much is taken as of those who count in full, plus `lead`.
   */
  reports: { minWeight: 2.5, perApproval: 3, reporterWeight: 0.5, perReporter: 50, lead: 3 },
  /** What the model's labels cost. Nothing it says can lift a note. */
  labels: { bait: 0.3, hostile: 0.5 },
} as const;

/** What is read from one event, before anything is computed from it. */
export const LIMITS = {
  /** Bytes of a frame. Longer ones are dropped unparsed. */
  frame: 128 * 1024,
  /** The same where follow lists are read: some carry a name and a relay for
   *  everybody. */
  listFrame: 2 * 1024 * 1024,
  /** Characters of a note. */
  content: 20_000,
  tags: 2_000,
  /** Characters of one tag value, and of all tags of a note together. */
  tagValue: 4_096,
  tagChars: 32_000,
  /** People named in one note. */
  mentions: 25,
  hashtags: 15,
} as const;

/** Who counts, from who follows whom (trust.ts). */
export const TRUST = {
  /** Lists read: the seeds' and of the accounts they follow. */
  maxLists: 6_000,
  /** Seeds that have to follow somebody before that list is read. With fewer
   *  than `bigCircle` seeds one is enough. */
  ringSeeds: 2,
  bigCircle: 5,
  /** A list with more follows than this says nothing about any of them. */
  maxFollows: 5_000,
  /** A list gives one vote to each account on it, and this many in all: a
   *  longer one gives each a smaller part. */
  votesPerList: 500,
  /** Votes an account needs, and how many make it count in full. In between
   *  it is that share to this power: a third of the votes is a ninth of a
   *  person. Most real people have them all, and what a few bought accounts can
   *  hand on to keys of their own is a third of what it would be. */
  minVotes: 3,
  fullVotes: 15,
  power: 2,
  /** At most this many accounts are trusted, those with the most votes. */
  maxPeople: 30_000,
  /** A result with fewer accounts, or this much smaller than the one in use,
   *  is a failed read and not a change. */
  minPeople: 300,
  maxShrink: 0.5,
} as const;

export const COLLECT = {
  /** Ids remembered so that a second relay's copy costs nothing. */
  seenIds: 200_000,
  /** Events waiting for a signature check or to be stored. */
  queue: 5_000,
  queueChars: 24 * 1024 * 1024,
  /** Signatures checked before other work gets a turn. */
  checksPerTurn: 10,
  batch: 200,
  flushMs: 2_000,
  /** What one account can have stored per day. */
  notesPerAuthor: 60,
  charsPerAuthor: 250_000,
  actsPerPerson: 2_000,
  /** Deletions that are remembered. All of them are carried out. */
  deletionsPerPerson: 5_000,
  /** The part of the queue that one relay can fill. */
  queueShare: 0.5,
  /** A zap receipt has a second signature in it that no relay checks. With
   *  this many false ones from a relay, its receipts are left unread for the
   *  rest of `falseZapsMs`. */
  falseZaps: 100,
  falseZapsMs: 5 * 60_000,
  /** How far a new or returning collector reads back. */
  backfillSec: DAY,
  pageSize: 500,
  maxPages: 200,
  /** A page takes at least this long, or reading back would look like a flood
   *  (RelayTiming.maxFrames). */
  pageMs: 800,
  /** Read again from this much before the cursor: clocks differ. */
  overlapSec: 10 * 60,
  /** Events by others that are looked up because people did something with
   *  them: how many per pass, and how often one is tried. */
  lookups: { perPass: 300, tries: 3, everyMs: 120_000 },
} as const;

/**
 * Room in the database, which is the backend's own. The limits per person above
 * still add up to far more than a disk has, so this is the one that holds:
 * beyond it nothing new is stored until old notes have gone.
 */
export const STORE = {
  maxBytes: 5 * 1024 ** 3,
  /** It goes on again below this part of it. */
  resumeAt: 0.9,
  /** Bytes of a row with its indexes; of a note, without its text and tags. */
  postRow: 700,
  actRow: 500,
  deletedRow: 350,
} as const;

/** Work in the background, in seconds. */
export const SCHEDULE = {
  /** Rebuilding more often changes about one note in fifty. */
  buildSec: 15 * 60,
  peopleSec: 24 * 3600,
  peopleRetrySec: 10 * 60,
  /** After a result that was not believed: it took thousands of questions. */
  peopleDoubtSec: 6 * 3600,
  pruneSec: 3600,
  roomSec: 5 * 60,
  reportSec: 30,
  /** Without any relay for this long the lists are left as they are. */
  deafSec: 20 * 60,
  /** Without a finished pass for this long the process gives up, and is
   *  started again with a clean state. */
  giveUpSec: 2 * 3600,
  /** A reader is told that a list is old, and after that gets none. */
  staleSec: 45 * 60,
  goneSec: 6 * 3600,
} as const;

/** The optional model (labels.ts). Prices in dollars per million tokens. */
export const MODEL = {
  name: "claude-haiku-5-5",
  input: 0.1,
  output: 0.5,
  maxOutput: 1_024,
  /** Characters of a note it is shown. */
  chars: 2_000,
  perPass: 200,
  atOnce: 4,
  timeoutMs: 30_000,
  /** Failures in a row, and how long it is left alone then. */
  breakAfter: 5,
  breakMs: 3600_000,
} as const;

/**
 * Where trust starts: accounts with long public histories, from different
 * corners of the network. Nobody is trusted for being famous; these only
 * decide whose follow lists are read first. `NOSTR_FEED_SEEDS` replaces them.
 */
export const DEFAULT_SEEDS: readonly string[] = [
  "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d", // fiatjaf
  "32e1827635450ebb3c5a7d12c1f8e7b2b514439ac10a67eef3d9fd9c5c68e245", // jb55
  "82341f882b6eabcd2ba7f1ef90aad961cf074af15b9ef44a09f9d2a8fbfbe6a2", // jack
  "fa984bd7dbb282f07e16e7ae87b26a2a7b9b90b7246a44771f0cf5ae58018f52", // PABLOF7z
  "97c70a44366a6535c145b333f973ea86dfdc2d7a99da618c40c64705ad98e322", // hodlbod
  "460c25e682fda7832b52d1f22d3d22b3176d972f60dcdc3212ed8c92ef85065c", // VitorPamplona
  "04c915daefee38317fa734444acee390a8269fe5810b2241e5e6dd343dfbecc9", // ODELL
  "6e468422dfb74a5738702a8823b9b28168abab8655faacb6853cd0ee15deee93", // Gigi
  "eab0e756d32b80bcd464f3d844b8040303075a13eabc3599a762c9ac7ab91f4f", // LynAlden
  "63fe6318dc58583cfe16810f86dd09e18bfd76aabc24a0081ce2856f330504ed", // Kieran
  "76c71aae3a491f1d9eec47cba17e229cda4113a0bbb6e6ae1776d7643e29cafa", // rabble
  "d61f3bc5b3eb4400efdae6169a5c17cabf3246b514361de939ce4a1a0da6ef4a", // miljan
  "1bc70a0148b3f316da33fe3c89f23e3e71ac4ff998027ec712b905cd24f6a411", // karnage
  "58c741aa630c2da35a56a77c1d05381908bd10504fdd2d8b43f725efa6d23196", // gladstein
  "1739d937dc8c0c7370aa27585938c119e25c41f6c441a5d34c6d38503e3136ef", // jeffg
  "e88a691e98d9987c964521dff60025f60700378a4879180dcbbb4a5027850411", // NVK
  "c48e29f04b482cc01ca1f9ef8c86ef8318c059e0e9353235162f080f26e14c11", // walker
  "f8e6c64342f1e052480630e27e1016dce35fc3a614e60434fef4aa2503328ca9", // corndalorian
];
