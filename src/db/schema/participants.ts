import { pgTable, uuid, timestamp, uniqueIndex, pgEnum, boolean } from "drizzle-orm/pg-core";
import { conversations } from "./conversations.js";
import { users } from "./users.js";

export const participantRoleEnum = pgEnum("participant_role", ["member", "admin", "owner"]);

export const participants = pgTable(
  "participants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    role: participantRoleEnum("role").notNull().default("member"),
    muted: boolean("muted").notNull().default(false),
    lastReadMessageId: uuid("last_read_message_id"), // tracks unread count per user
    joinedAt: timestamp("joined_at").notNull().defaultNow(),
    leftAt: timestamp("left_at"),
  },
  (t) => ({
    convUserUniq: uniqueIndex("conv_user_uniq").on(t.conversationId, t.userId),
  })
);

export type Participant = typeof participants.$inferSelect;
export type NewParticipant = typeof participants.$inferInsert;
