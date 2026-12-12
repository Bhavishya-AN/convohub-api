import { pgTable, uuid, text, timestamp, pgEnum } from "drizzle-orm/pg-core";
import { conversations } from "./conversations.js";
import { users } from "./users.js";

export const messageStatusEnum = pgEnum("message_status", ["sent", "published", "delivered", "read"]);

export const messages = pgTable("messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  conversationId: uuid("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
  senderId: uuid("sender_id").notNull().references(() => users.id),
  content: text("content").notNull(),
  contentType: text("content_type").notNull().default("text"), // text | image | file
  status: messageStatusEnum("status").notNull().default("sent"),
  metadata: text("metadata"), // JSON string
  sentAt: timestamp("sent_at").notNull().defaultNow(),
  publishedAt: timestamp("published_at"),
  deliveredAt: timestamp("delivered_at"),
  readAt: timestamp("read_at"),
});

export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;
