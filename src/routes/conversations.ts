import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { db } from "../db/index.js";
import { conversations, participants, users, messages, messageReads } from "../db/schema/index.js";
import { eq, and, isNull, gt, desc, sql } from "drizzle-orm";
import { centrifugoPublish, conversationChannel } from "../lib/centrifugo.js";
import type { AuthVariables } from "../middleware/auth.js";

const router = new Hono<{ Variables: AuthVariables }>();

// ── create conversation ───────────────────────────────────────────────────────

const createSchema = z.object({
  external_id: z.string().optional(),
  title: z.string().optional(),
  participant_external_ids: z.array(z.string()).min(1),
  metadata: z.record(z.unknown()).optional(),
});

router.post("/", zValidator("json", createSchema), async (c) => {
  const project = c.get("project");
  const body = c.req.valid("json");

  const [conversation] = await db
    .insert(conversations)
    .values({
      projectId: project.id,
      externalId: body.external_id,
      title: body.title,
      metadata: body.metadata ? JSON.stringify(body.metadata) : null,
    })
    .returning();

  for (const externalId of body.participant_external_ids) {
    let [user] = await db
      .select()
      .from(users)
      .where(and(eq(users.projectId, project.id), eq(users.externalId, externalId)))
      .limit(1);

    if (!user) {
      [user] = await db.insert(users).values({ projectId: project.id, externalId }).returning();
    }

    await db.insert(participants).values({ conversationId: conversation.id, userId: user.id }).onConflictDoNothing();
  }

  return c.json({ conversation }, 201);
});

// ── list conversations with unread count per user ────────────────────────────

router.get("/", async (c) => {
  const project = c.get("project");
  const userExternalId = c.req.query("user_external_id");

  const list = await db
    .select()
    .from(conversations)
    .where(eq(conversations.projectId, project.id))
    .orderBy(desc(conversations.lastMessageAt));

  if (!userExternalId) return c.json({ conversations: list });

  // Attach unread_count per conversation for this user
  const [viewer] = await db
    .select()
    .from(users)
    .where(and(eq(users.projectId, project.id), eq(users.externalId, userExternalId)))
    .limit(1);

  if (!viewer) return c.json({ conversations: list.map((c) => ({ ...c, unread_count: 0 })) });

  const enriched = await Promise.all(
    list.map(async (conv) => {
      const [membership] = await db
        .select()
        .from(participants)
        .where(and(eq(participants.conversationId, conv.id), eq(participants.userId, viewer.id), isNull(participants.leftAt)))
        .limit(1);

      if (!membership) return { ...conv, unread_count: 0 };

      // Count messages after last_read_message_id that weren't sent by viewer
      let unreadCount = 0;
      if (membership.lastReadMessageId) {
        const [lastRead] = await db
          .select({ sentAt: messages.sentAt })
          .from(messages)
          .where(eq(messages.id, membership.lastReadMessageId))
          .limit(1);

        if (lastRead) {
          const [{ count }] = await db
            .select({ count: sql<number>`count(*)::int` })
            .from(messages)
            .where(
              and(
                eq(messages.conversationId, conv.id),
                gt(messages.sentAt, lastRead.sentAt),
                isNull(messages.deletedAt),
              )
            );
          unreadCount = count;
        }
      } else {
        // Never read anything — all messages are unread
        const [{ count }] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(messages)
          .where(and(eq(messages.conversationId, conv.id), isNull(messages.deletedAt)));
        unreadCount = count;
      }

      return { ...conv, unread_count: unreadCount };
    })
  );

  return c.json({ conversations: enriched });
});

// ── get single conversation ───────────────────────────────────────────────────

router.get("/:id", async (c) => {
  const project = c.get("project");
  const [conv] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, c.req.param("id")), eq(conversations.projectId, project.id)))
    .limit(1);

  if (!conv) return c.json({ error: "Not found" }, 404);
  return c.json({ conversation: conv });
});

// ── mark entire conversation as read (like Landcare's /conversations/:id/read)

const readSchema = z.object({ user_external_id: z.string() });

router.post("/:id/read", zValidator("json", readSchema), async (c) => {
  const project = c.get("project");
  const conversationId = c.req.param("id");
  const { user_external_id } = c.req.valid("json");

  const [conv] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.projectId, project.id)))
    .limit(1);
  if (!conv) return c.json({ error: "Conversation not found" }, 404);

  const [user] = await db
    .select()
    .from(users)
    .where(and(eq(users.projectId, project.id), eq(users.externalId, user_external_id)))
    .limit(1);
  if (!user) return c.json({ error: "User not found" }, 404);

  const [membership] = await db
    .select()
    .from(participants)
    .where(and(eq(participants.conversationId, conversationId), eq(participants.userId, user.id), isNull(participants.leftAt)))
    .limit(1);
  if (!membership) return c.json({ error: "Not a participant" }, 403);

  // Get all unread messages (not sent by this user, not already read by them)
  const alreadyRead = await db
    .select({ messageId: messageReads.messageId })
    .from(messageReads)
    .where(eq(messageReads.userId, user.id));

  const readSet = new Set(alreadyRead.map((r) => r.messageId));

  const unreadMessages = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), isNull(messages.deletedAt)));

  const toMark = unreadMessages.filter((m) => !readSet.has(m.id));

  // Bulk insert read receipts
  if (toMark.length > 0) {
    await db
      .insert(messageReads)
      .values(toMark.map((m) => ({ messageId: m.id, userId: user.id })))
      .onConflictDoNothing();
  }

  // Update participant's last_read_message_id to latest message
  const [latest] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), isNull(messages.deletedAt)))
    .orderBy(desc(messages.sentAt))
    .limit(1);

  if (latest) {
    await db
      .update(participants)
      .set({ lastReadMessageId: latest.id })
      .where(and(eq(participants.conversationId, conversationId), eq(participants.userId, user.id)));
  }

  // Notify all participants in real time
  try {
    await centrifugoPublish({
      channel: conversationChannel(conversationId),
      data: {
        type: "conversation.read",
        user_external_id,
        read_count: toMark.length,
      },
    });
  } catch (err) {
    console.error("Centrifugo publish error:", err);
  }

  return c.json({ success: true, marked_read: toMark.length });
});

export default router;
