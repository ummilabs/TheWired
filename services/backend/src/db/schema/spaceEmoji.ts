import { primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { blobs } from "./blobs.js";
import { appSchema, spaces } from "./spaces.js";

/** A space's own emoji (0072): a name for an image stored on this server. */
export const spaceEmoji = appSchema.table(
  "space_emoji",
  {
    spaceId: text("space_id").notNull().references(() => spaces.id, { onDelete: "cascade" }),
    shortcode: text("shortcode").notNull(),
    sha256: text("sha256").notNull().references(() => blobs.sha256, { onDelete: "cascade" }),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.spaceId, t.shortcode] })],
);
