import { pgTable, uuid, text, timestamp, pgEnum, boolean } from "drizzle-orm/pg-core";
import { conversations } from "./conversations.js";
import { users } from "./users.js";

export const messageStatusEnum = pgEnum("message_status", ["sent", "published", "delivered", "read"]);

export const messages = pgTable("messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  conversationId: uuid("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
  senderId: uuid("sender_id").notNull().references(() => users.id),
  replyToId: uuid("reply_to_id"), // set after table creation to avoid circular ref
  content: text("content").notNull(),
  contentType: text("content_type").notNull().default("text"),
  status: messageStatusEnum("status").notNull().default("sent"),
  isEdited: boolean("is_edited").notNull().default(false),
  editedAt: timestamp("edited_at"),
  deletedAt: timestamp("deleted_at"), // soft delete
  metadata: text("metadata"),
  sentAt: timestamp("sent_at").notNull().defaultNow(),
  publishedAt: timestamp("published_at"),
  deliveredAt: timestamp("delivered_at"),
});

export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;
