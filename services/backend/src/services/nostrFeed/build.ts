/**
 * One pass over what was collected: count what people did with each note, leave
 * out what should not be shown, and write the lists. The rules are in
 * lib/nostrFeed/rank.ts.
 */
import { sql } from "drizzle-orm";
import { db } from "../../db/connection.js";
import { nanoid } from "../../lib/id.js";
import { FEED, LIST_NAMES, type ListName } from "../../lib/nostrFeed/params.js";
import { buildList, hiddenReason, type Candidate, type Labels } from "../../lib/nostrFeed/rank.js";
import { suspensionService } from "../suspensionService.js";

interface Row {
  id: string;
  pubkey: string;
  created_at: string;
  text_key: string | null;
  link_key: string | null;
  labels: Labels | null;
  known: boolean;
  v_comment: number;
  v_repost: number;
  v_reaction: number;
  people: number;
  support: number;
  approvals: number;
  commenters: number;
  reports: number;
}

/** Notes of the longest window that trusted people did something with. */
async function readCandidates(now: number): Promise<Candidate[]> {
  const since = now - Math.max(...LIST_NAMES.map((name) => FEED.lists[name].windowSec));
  const sum = (which: string) => `COALESCE(SUM(v.weight) FILTER (WHERE ${which}), 0)::float8`;
  // By those who count in full and by those who count in part: of the second,
  // as much as may follow the first on this note is taken. Of each number by
  // itself. With one limit for all of them, a crowd of keys that replies would
  // leave less room for the likes, and so push a note down.
  const weight = (name: string, which: string) =>
    sql.raw(`${sum(`(${which}) AND v.weight >= 1`)} AS ${name}_full, ${sum(`(${which}) AND v.weight < 1`)} AS ${name}_part`);
  const total = (name: string, full = "support_full", { share, free }: { share: number; free: number } = FEED.partly) =>
    sql.raw(`${name}_full + LEAST(${name}_part, ${full} * ${share} + ${free}) AS ${name}`);
  const { reporterWeight, perReporter, lead } = FEED.reports;
  // The likes that are weighed against reports have the limit of the reports.
  const argued = { share: 1, free: lead };
  const rows = await db.transaction(async (tx) => {
    // Long plan, few rows: compiling it would take longer than running it.
    await tx.execute(sql`SET LOCAL jit = off`);
    return (await tx.execute(sql`
      WITH reporting AS (
        SELECT pubkey, LEAST(1, ${perReporter}::float8 / COUNT(*)) AS share
        FROM app.nostr_feed_acts WHERE act = 'report' GROUP BY pubkey
      ), voices AS (
        -- One row per note and person.
        SELECT a.post_id, a.pubkey, MAX(w.weight) AS weight,
               BOOL_OR(a.act = 'comment') AS comment, BOOL_OR(a.act IN ('repost', 'zap')) AS repost,
               BOOL_OR(a.act = 'reaction') AS reaction, BOOL_OR(a.act = 'report') AS report
        FROM app.nostr_feed_acts a JOIN app.nostr_feed_people w ON w.pubkey = a.pubkey
        GROUP BY a.post_id, a.pubkey
      ), sums AS (
        SELECT p.id, p.pubkey, p.created_at, p.text_key, p.link_key, p.labels, (author.pubkey IS NOT NULL) AS known,
               ${weight("v_comment", "v.comment")},
               ${weight("v_repost", "v.repost AND NOT v.comment")},
               ${weight("v_reaction", "v.reaction AND NOT v.repost AND NOT v.comment")},
               COUNT(*) FILTER (WHERE v.comment OR v.repost OR v.reaction)::int AS people,
               ${weight("support", "v.comment OR v.repost OR v.reaction")},
               ${weight("approvals", "v.repost OR v.reaction")},
               COALESCE(SUM(v.weight * r.share) FILTER (WHERE v.report AND v.weight >= 1), 0)::float8 AS reports_full,
               COALESCE(SUM(v.weight * r.share)
                 FILTER (WHERE v.report AND v.weight < 1 AND v.weight >= ${reporterWeight}), 0)::float8 AS reports_part
        FROM app.nostr_feed_posts p
        JOIN voices v ON v.post_id = p.id AND v.pubkey <> p.pubkey
        LEFT JOIN reporting r ON r.pubkey = v.pubkey
        LEFT JOIN app.nostr_feed_people author ON author.pubkey = p.pubkey
        WHERE p.created_at BETWEEN ${since} AND ${now + FEED.futureSec}
          AND (p.expires_at IS NULL OR p.expires_at > ${now})
          AND NOT EXISTS (SELECT 1 FROM relay.tombstones t WHERE t.event_id = p.id AND t.restored_at IS NULL)
        GROUP BY p.id, author.pubkey
      )
      SELECT id, pubkey, created_at, text_key, link_key, labels, known, people, v_comment_full AS commenters,
             ${total("v_comment")}, ${total("v_repost")}, ${total("v_reaction")}, ${total("support")},
             ${total("approvals", "approvals_full", argued)}, ${total("reports", "reports_full", argued)}
      FROM sums`)) as unknown as Row[];
  });
  const suspended = await suspensionService.suspendedSet();
  return rows.filter((r) => !suspended.has(r.pubkey)).map((r) => ({
    id: r.id,
    pubkey: r.pubkey,
    createdAt: Number(r.created_at),
    textKey: r.text_key,
    storyKey: r.link_key,
    labels: r.labels,
    voices: { comment: r.v_comment, repost: r.v_repost, reaction: r.v_reaction },
    people: r.people,
    support: r.support,
    approvals: r.approvals,
    commenters: r.commenters,
    reports: r.reports,
    known: r.known,
  }));
}

/** The note seen first, for each text that too many notes share. By when it
 *  came in (store.ts): a copy can claim to be the older one. */
async function firstOfText(): Promise<Map<string, string>> {
  const rows = (await db.execute(sql`
    SELECT text_key, (ARRAY_AGG(id ORDER BY stored_at, created_at, id))[1] AS first
    FROM app.nostr_feed_posts WHERE text_key IS NOT NULL
    GROUP BY text_key HAVING COUNT(*) >= ${FEED.sameText}`)) as unknown as { text_key: string; first: string }[];
  return new Map(rows.map((r) => [r.text_key, r.first]));
}

async function flooders(now: number): Promise<Set<string>> {
  const rows = (await db.execute(sql`
    SELECT pubkey FROM app.nostr_feed_posts WHERE created_at > ${now - 86_400}
    GROUP BY pubkey HAVING COUNT(*) > ${FEED.notesPerDay}`)) as unknown as { pubkey: string }[];
  return new Set(rows.map((r) => r.pubkey));
}

export interface BuildResult {
  candidates: number;
  hidden: Record<string, number>;
  lists: Record<ListName, number>;
  /** What the lists hold, for the model to read next. */
  shown: string[];
  tookMs: number;
}

/** How long a finished list can still be paged. */
const KEEP_LISTS_HOURS = 6;

export async function buildLists(now = Math.floor(Date.now() / 1000)): Promise<BuildResult> {
  const startedAt = performance.now();
  const [all, first, busy] = [await readCandidates(now), await firstOfText(), await flooders(now)];
  const hidden: Record<string, number> = {};
  const candidates = all.filter((c) => {
    const reason = hiddenReason(c, { firstOfText: first, flooders: busy });
    if (reason) hidden[reason] = (hidden[reason] ?? 0) + 1;
    return !reason;
  });

  const lists = Object.fromEntries(LIST_NAMES.map((name) => [name, buildList(name, candidates, now)])) as
    Record<ListName, string[]>;
  const result: BuildResult = {
    candidates: all.length,
    hidden,
    lists: Object.fromEntries(LIST_NAMES.map((name) => [name, lists[name].length])) as Record<ListName, number>,
    shown: [...new Set(LIST_NAMES.flatMap((name) => lists[name]))],
    tookMs: Math.round(performance.now() - startedAt),
  };
  await db.transaction(async (tx) => {
    for (const name of LIST_NAMES) {
      // An empty list is a quiet relay or a broken connection. The last one
      // stays, and its age tells readers what it is.
      if (lists[name].length === 0) continue;
      await tx.execute(sql`
        INSERT INTO app.nostr_feed_lists (id, name, post_ids)
        VALUES (${nanoid(12)}, ${name}, ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(lists[name])}::jsonb)))`);
    }
    // All but the newest of each, which stays however old it is.
    await tx.execute(sql`
      DELETE FROM app.nostr_feed_lists l
      WHERE l.built_at < NOW() - ${KEEP_LISTS_HOURS} * INTERVAL '1 hour'
        AND EXISTS (SELECT 1 FROM app.nostr_feed_lists n WHERE n.name = l.name AND n.built_at > l.built_at)`);
    const { shown: _shown, ...stats } = result;
    await tx.execute(sql`INSERT INTO app.nostr_feed_builds (ok, stats) VALUES (TRUE, ${JSON.stringify(stats)}::jsonb)`);
  });
  return result;
}

export async function recordFailedBuild(reason: string): Promise<void> {
  await db.execute(sql`INSERT INTO app.nostr_feed_builds (ok, stats) VALUES (FALSE, ${JSON.stringify({ reason })}::jsonb)`);
}
