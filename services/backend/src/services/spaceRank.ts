import { sql, type SQL } from "drizzle-orm";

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
