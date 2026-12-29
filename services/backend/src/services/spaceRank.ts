import { sql, type SQL } from "drizzle-orm";
import type { Executor } from "./membershipService.js";

/** Ranks after every role, as holding none does. */
const NO_ROLE = 2147483647;

/**
 * SQL: does `actor` outrank `target` in `spaceId` (columns or values)?
 * permissionService.checkHierarchy for queries that ask it about many people
 * at once: nobody outranks themselves or the space's creator, the creator
 * everyone else, nobody but an admin an admin, and between the rest the best
 * role each holds decides. test/services/spaceRank.test.ts holds the two
 * together.
 */
export function outranks(spaceId: unknown, actor: unknown, target: unknown): SQL {
  const held = (who: unknown) => sql`FROM app.member_roles held
    JOIN app.space_roles role ON role.id = held.role_id AND role.space_id = held.space_id
    WHERE held.space_id = ${spaceId}::text AND held.pubkey = ${who}::text`;
  const best = (who: unknown) => sql`COALESCE((SELECT MIN(role.position) ${held(who)}), ${sql.raw(String(NO_ROLE))})`;
  const admin = (who: unknown) => sql`EXISTS (SELECT 1 ${held(who)} AND role.is_admin)`;
  const creator = sql`(SELECT s.creator_pubkey FROM app.spaces s WHERE s.id = ${spaceId}::text)`;
  return sql`(${actor}::text <> ${target}::text
    AND ${target}::text IS DISTINCT FROM ${creator}
    AND (${actor}::text IS NOT DISTINCT FROM ${creator}
      OR ((${admin(actor)} OR NOT ${admin(target)}) AND ${best(actor)} < ${best(target)})))`;
}

/**
 * What {@link outranks} goes by for one person, as it was at one moment. Kept
 * with a log entry, it still says who ranked above them then once their roles
 * are gone: a ban, a kick and leaving all take them away.
 */
export interface RankHeld {
  /** Their best role, the one highest up; null for someone who held none. */
  role: string | null;
  /** One of their roles was an admin role. */
  admin: boolean;
}

/** The rank `pubkey` holds in the space right now. */
export async function rankHeld(exec: Executor, spaceId: string, pubkey: string): Promise<RankHeld> {
  const roles = (await exec.execute(
    sql`SELECT role.id, role.is_admin FROM app.member_roles held
        JOIN app.space_roles role ON role.id = held.role_id AND role.space_id = held.space_id
        WHERE held.space_id = ${spaceId} AND held.pubkey = ${pubkey}
        ORDER BY role.position, role.id`,
  )) as unknown as Array<{ id: string; is_admin: boolean }>;
  return { role: roles[0]?.id ?? null, admin: roles.some((r) => r.is_admin) };
}

/**
 * SQL: does `actor`, by the roles of today, outrank whoever held `rank` (a
 * jsonb {@link RankHeld}, or SQL null where none was kept)? As
 * {@link outranks} answers for someone who holds those roles, except that it
 * can't tell the creator or the actor themself apart: ask `outranks` for that
 * as well.
 *
 * It errs towards no. Only the creator ranks above where no rank was kept, or
 * not in this form, and where the role has been deleted since: nobody knows
 * where it stood.
 */
export function outranksHeld(spaceId: unknown, actor: unknown, rank: SQL): SQL {
  const held = sql`FROM app.member_roles held
    JOIN app.space_roles role ON role.id = held.role_id AND role.space_id = held.space_id
    WHERE held.space_id = ${spaceId}::text AND held.pubkey = ${actor}::text`;
  const best = sql`COALESCE((SELECT MIN(role.position) ${held}), ${sql.raw(String(NO_ROLE))})`;
  const admin = sql`EXISTS (SELECT 1 ${held} AND role.is_admin)`;
  const creator = sql`(SELECT s.creator_pubkey FROM app.spaces s WHERE s.id = ${spaceId}::text)`;
  const stood = sql`CASE WHEN ${rank} ->> 'role' IS NULL THEN ${sql.raw(String(NO_ROLE))}
    ELSE COALESCE((SELECT then_role.position FROM app.space_roles then_role
                   WHERE then_role.space_id = ${spaceId}::text AND then_role.id = ${rank} ->> 'role'), -1) END`;
  return sql`(${actor}::text IS NOT DISTINCT FROM ${creator}
    OR COALESCE(jsonb_typeof(${rank}) = 'object'
      AND jsonb_typeof(${rank} -> 'role') IN ('string', 'null')
      AND jsonb_typeof(${rank} -> 'admin') = 'boolean'
      AND (${admin} OR ${rank} -> 'admin' = 'false'::jsonb)
      AND ${best} < ${stood}, FALSE))`;
}
