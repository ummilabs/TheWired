import { eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import type { ReportRow } from "../db/schema/reports.js";
import { spaces } from "../db/schema/spaces.js";
import { spaceChannels } from "../db/schema/channels.js";
import type { ReportInput } from "../lib/reports/reportInput.js";

/**
 * Where a report happened, by name. A report of a space or a voice room
 * carries ids and nothing a reviewer could look at, so the names, and who runs
 * the space, come from this server's own tables.
 */

export interface ReportSpaceDTO {
  id: string;
  name: string;
  picture?: string;
}

export interface ReportPlaceDTO extends ReportSpaceDTO {
  creatorPubkey?: string;
  members: number;
  /** The voice room's label, for a report of what happened in one. */
  room?: string;
}

type Target = Pick<ReportRow | ReportInput, "targetType" | "targetContext">;

/** A space reported as a whole travels as a voice target that names a space
 *  and no room. */
export function isSpaceReport({ targetType, targetContext }: Target): boolean {
  return targetType === "voice" && !!targetContext?.spaceId && !targetContext.roomId;
}

/** The spaces a page of reports names, by id; the ones this server doesn't
 *  hold are missing. */
export async function reportSpaces(rows: ReadonlyArray<Pick<ReportRow, "targetContext">>): Promise<Map<string, ReportSpaceDTO>> {
  const ids = [...new Set(rows.map((r) => r.targetContext?.spaceId).filter((id): id is string => !!id))];
  if (ids.length === 0) return new Map();
  const found = await db
    .select({ id: spaces.id, name: spaces.name, picture: spaces.picture })
    .from(spaces)
    .where(inArray(spaces.id, ids));
  return new Map(found.map(({ id, name, picture }) => [id, { id, name, ...(picture ? { picture } : {}) }]));
}

/** The space a report names, or the one the reported event was sent to. */
export async function reportPlace(
  row: Pick<ReportRow, "targetContext">,
  event: { tags: string[][] } | null,
): Promise<ReportPlaceDTO | undefined> {
  const id = row.targetContext?.spaceId ?? event?.tags.find((t) => t[0] === "h")?.[1];
  if (!id) return undefined;
  const [space] = await db
    .select({
      id: spaces.id,
      name: spaces.name,
      picture: spaces.picture,
      creatorPubkey: spaces.creatorPubkey,
      mirrored: spaces.mirroredMemberCount,
      joined: sql<number>`(SELECT COUNT(*)::int FROM app.space_members m WHERE m.space_id = ${id})`,
    })
    .from(spaces)
    .where(eq(spaces.id, id))
    .limit(1);
  if (!space) return undefined;
  const room = await roomLabel(id, row.targetContext?.roomId);
  return {
    id: space.id,
    name: space.name,
    ...(space.picture ? { picture: space.picture } : {}),
    ...(space.creatorPubkey ? { creatorPubkey: space.creatorPubkey } : {}),
    members: Math.max(space.joined, space.mirrored),
    ...(room ? { room } : {}),
  };
}

/** A room is its channel's id, on its own or as LiveKit names it
 *  (`<space>:<channel>`). */
async function roomLabel(spaceId: string, roomId: string | undefined): Promise<string | null> {
  if (!roomId) return null;
  const [channel] = await db
    .select({ label: spaceChannels.label, spaceId: spaceChannels.spaceId })
    .from(spaceChannels)
    .where(eq(spaceChannels.id, roomId.slice(roomId.lastIndexOf(":") + 1)))
    .limit(1);
  return channel && channel.spaceId === spaceId ? channel.label : null;
}

/**
 * A report of a space is about whoever runs it, and acting on a report acts on
 * the account it names. So that account is the one on record here, never the
 * reporter's word for it.
 */
export async function nameSpaceOwner(input: ReportInput): Promise<ReportInput> {
  if (!isSpaceReport(input)) return input;
  const [space] = await db
    .select({ creatorPubkey: spaces.creatorPubkey })
    .from(spaces)
    .where(eq(spaces.id, input.targetContext!.spaceId!))
    .limit(1);
  return space?.creatorPubkey ? { ...input, targetPubkey: space.creatorPubkey } : input;
}
