import { pgTable, uuid, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { messages } from "./messages.js";
import { users } from "./users.js";

export const messageDeliveries = pgTable(
  "message_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    messageId: uuid("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    deliveredAt: timestamp("delivered_at").notNull().defaultNow(),
  },
  (t) => ({
    msgUserDeliveryUniq: uniqueIndex("msg_user_delivery_uniq").on(t.messageId, t.userId),
  })
);

export type MessageDelivery = typeof messageDeliveries.$inferSelect;
