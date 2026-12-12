import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { db } from "../db/index.js";
import { messages, conversations, users, participants } from "../db/schema/index.js";
import { eq, and, asc } from "drizzle-orm";
import { centrifugoPublish, conversationChannel } from "../lib/centrifugo.js";
import type { AuthVariables } from "../middleware/auth.js";

const router = new Hono<{ Variables: AuthVariables }>();

const sendSchema = z.object({
  sender_external_id: z.string(),
  content: z.string().min(1),
  content_type: z.enum(["text", "image", "file"]).default("text"),
  metadata: z.record(z.unknown()).optional(),
});

router.post("/:conversationId/messages", zValidator("json", sendSchema), async (c) => {
  const project = c.get("project");
  const conversationId = c.req.param("conversationId");
  const body = c.req.valid("json");

  const [conv] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.projectId, project.id)))
    .limit(1);

  if (!conv) return c.json({ error: "Conversation not found" }, 404);

  const [sender] = await db
    .select()
    .from(users)
    .where(and(eq(users.projectId, project.id), eq(users.externalId, body.sender_external_id)))
    .limit(1);

  if (!sender) return c.json({ error: "Sender not found in this project" }, 404);

  // Verify sender is a participant
  const [membership] = await db
    .select()
    .from(participants)
    .where(and(eq(participants.conversationId, conversationId), eq(participants.userId, sender.id)))
    .limit(1);

  if (!membership) return c.json({ error: "Sender is not a participant" }, 403);

  const [message] = await db
    .insert(messages)
    .values({
      conversationId,
      senderId: sender.id,
      content: body.content,
      contentType: body.content_type,
      metadata: body.metadata ? JSON.stringify(body.metadata) : null,
      status: "sent",
    })
    .returning();

  // Publish to Centrifugo then update status to published
  try {
    await centrifugoPublish({
      channel: conversationChannel(conversationId),
      data: {
        type: "message.new",
        message: {
          id: message.id,
          sender_external_id: body.sender_external_id,
          content: message.content,
          content_type: message.contentType,
          sent_at: message.sentAt,
        },
      },
    });

    await db
      .update(messages)
      .set({ status: "published", publishedAt: new Date() })
      .where(eq(messages.id, message.id));

    message.status = "published";
  } catch (err) {
    console.error("Centrifugo publish error:", err);
  }

  return c.json({ message }, 201);
});

router.get("/:conversationId/messages", async (c) => {
  const project = c.get("project");
  const conversationId = c.req.param("conversationId");

  const [conv] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.projectId, project.id)))
    .limit(1);

  if (!conv) return c.json({ error: "Conversation not found" }, 404);

  const list = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.sentAt));

  return c.json({ messages: list });
});

export default router;
