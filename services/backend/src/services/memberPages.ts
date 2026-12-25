import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { memberRoles } from "../db/schema/members.js";
import { spaceRoles } from "../db/schema/permissions.js";
import { notBanned } from "./spaceStanding.js";

export interface MemberPage {
  members: Array<{ pubkey: string; roles: Array<typeof spaceRoles.$inferSelect>; joinedAt: number }>;
  /** Asks for the next page; null on the last one. */
  nextCursor: string | null;
}

/** `<rank>.<joinedAt>.<pubkey>` of the last member sent. All three, not only
 *  the pubkey: that member may have left by the next page. */
const CURSOR = /^(\d{1,10})\.(\d{1,16})\.([0-9a-f]{64})$/;

/**
 * One page of a space's members with their roles, in the order a member list
 * shows them: by highest role, then by when they joined. Whoever holds no role
 * ranks with the default role, the creator with the admin role.
 *
 * Null for a cursor this function did not give out.
 */
export async function memberPage(spaceId: string, limit: number, cursor?: string): Promise<MemberPage | null> {
  const after = cursor === undefined ? null : CURSOR.exec(cursor);
  if (cursor !== undefined && !after) return null;

  const position = (flag: "is_admin" | "is_default") =>
    sql`(SELECT min(r.position) FROM app.space_roles r WHERE r.space_id = s.id AND r.${sql.raw(flag)})`;
  const rows = (await db.execute(sql`
    WITH roster AS (
      SELECT m.pubkey,
             floor(extract(epoch FROM coalesce(m.joined_at, 'epoch')) * 1000)::bigint AS joined,
             coalesce(
               held.position,
               CASE WHEN m.pubkey = s.creator_pubkey THEN ${position("is_admin")} END,
               ${position("is_default")},
               2147483647
             )::bigint AS rank
        FROM app.space_members m
        JOIN app.spaces s ON s.id = m.space_id
        LEFT JOIN (
          SELECT mr.pubkey, min(r.position) AS position
            FROM app.member_roles mr
            JOIN app.space_roles r ON r.id = mr.role_id AND r.space_id = mr.space_id
           WHERE mr.space_id = ${spaceId}
           GROUP BY mr.pubkey
        ) held ON held.pubkey = m.pubkey
       WHERE m.space_id = ${spaceId} AND ${notBanned(spaceId, sql`m.pubkey`)}
    )
    SELECT pubkey, joined::text AS joined, rank::text AS rank
      FROM roster
     ${after ? sql`WHERE (rank, joined, pubkey) > (${after[1]}::bigint, ${after[2]}::bigint, ${after[3]})` : sql``}
     ORDER BY roster.rank, roster.joined, roster.pubkey
     LIMIT ${limit + 1}
  `)) as unknown as Array<{ pubkey: string; joined: string; rank: string }>;

  const page = rows.slice(0, limit);
  if (page.length === 0) return { members: [], nextCursor: null };

  const held = await db
    .select({ pubkey: memberRoles.pubkey, role: spaceRoles })
    .from(memberRoles)
    .innerJoin(spaceRoles, and(eq(spaceRoles.id, memberRoles.roleId), eq(spaceRoles.spaceId, memberRoles.spaceId)))
    .where(
      and(
        eq(memberRoles.spaceId, spaceId),
        inArray(
          memberRoles.pubkey,
          page.map((m) => m.pubkey),
        ),
      ),
    )
    .orderBy(asc(spaceRoles.position));
  const rolesOf = new Map<string, MemberPage["members"][number]["roles"]>();
  for (const { pubkey, role } of held) {
    const roles = rolesOf.get(pubkey);
    if (roles) roles.push(role);
    else rolesOf.set(pubkey, [role]);
  }

  const last = page[page.length - 1];
  return {
    members: page.map((m) => ({
      pubkey: m.pubkey,
      roles: rolesOf.get(m.pubkey) ?? [],
      joinedAt: Number(m.joined),
    })),
    nextCursor: rows.length > limit ? `${last.rank}.${last.joined}.${last.pubkey}` : null,
  };
}
