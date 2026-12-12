import { pgTable, uuid, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { messages } from "./messages.js";
import { users } from "./users.js";

export const messageReads = pgTable(
  "message_reads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    messageId: uuid("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    readAt: timestamp("read_at").notNull().defaultNow(),
  },
  (t) => ({
    msgUserUniq: uniqueIndex("msg_user_read_uniq").on(t.messageId, t.userId),
  })
);

export type MessageRead = typeof messageReads.$inferSelect;
