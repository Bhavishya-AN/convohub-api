import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { db } from "../db/index.js";
import { messages, conversations, users, participants, messageReads, reactions, attachments } from "../db/schema/index.js";
import { eq, and, asc, isNull } from "drizzle-orm";
import { centrifugoPublish, conversationChannel } from "../lib/centrifugo.js";
import type { AuthVariables } from "../middleware/auth.js";

const router = new Hono<{ Variables: AuthVariables }>();

// ── helpers ──────────────────────────────────────────────────────────────────

async function getConversation(projectId: string, conversationId: string) {
  const [conv] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.projectId, projectId)))
    .limit(1);
  return conv ?? null;
}

async function getParticipantUser(projectId: string, conversationId: string, externalId: string) {
  const [user] = await db
    .select()
    .from(users)
    .where(and(eq(users.projectId, projectId), eq(users.externalId, externalId)))
    .limit(1);
  if (!user) return null;

  const [membership] = await db
    .select()
    .from(participants)
    .where(and(eq(participants.conversationId, conversationId), eq(participants.userId, user.id), isNull(participants.leftAt)))
    .limit(1);
  if (!membership) return null;

  return { user, membership };
}

async function publish(conversationId: string, type: string, data: unknown) {
  try {
    await centrifugoPublish({ channel: conversationChannel(conversationId), data: { type, ...data as object } });
  } catch (err) {
    console.error(`Centrifugo publish error [${type}]:`, err);
  }
}

// ── send message ─────────────────────────────────────────────────────────────

const sendSchema = z.object({
  sender_external_id: z.string(),
  content: z.string().min(1),
  content_type: z.enum(["text", "image", "file"]).default("text"),
  reply_to_id: z.string().uuid().optional(),
  attachment_id: z.string().uuid().optional(),
  metadata: z.record(z.unknown()).optional(),
});

router.post("/:conversationId/messages", zValidator("json", sendSchema), async (c) => {
  const project = c.get("project");
  const conversationId = c.req.param("conversationId");
  const body = c.req.valid("json");

  const conv = await getConversation(project.id, conversationId);
  if (!conv) return c.json({ error: "Conversation not found" }, 404);

  const ctx = await getParticipantUser(project.id, conversationId, body.sender_external_id);
  if (!ctx) return c.json({ error: "Sender is not an active participant" }, 403);

  const [message] = await db
    .insert(messages)
    .values({
      conversationId,
      senderId: ctx.user.id,
      replyToId: body.reply_to_id ?? null,
      content: body.content,
      contentType: body.content_type,
      metadata: body.metadata ? JSON.stringify(body.metadata) : null,
      status: "sent",
    })
    .returning();

  // Link attachment to this message if provided
  let attachment = null;
  if (body.attachment_id) {
    const [att] = await db
      .select()
      .from(attachments)
      .where(and(eq(attachments.id, body.attachment_id), eq(attachments.projectId, project.id)))
      .limit(1);
    if (att) {
      await db.update(attachments).set({ messageId: message.id }).where(eq(attachments.id, att.id));
      attachment = att;
    }
  }

  await publish(conversationId, "message.new", {
    message: {
      id: message.id,
      sender_external_id: body.sender_external_id,
      content: message.content,
      content_type: message.contentType,
      reply_to_id: message.replyToId,
      attachment: attachment ? { id: attachment.id, url: attachment.url, file_name: attachment.fileName, mime_type: attachment.mimeType } : null,
      sent_at: message.sentAt,
    },
  });

  await db.update(messages).set({ status: "published", publishedAt: new Date() }).where(eq(messages.id, message.id));

  return c.json({ message: { ...message, status: "published" } }, 201);
});

// ── list messages ─────────────────────────────────────────────────────────────

router.get("/:conversationId/messages", async (c) => {
  const project = c.get("project");
  const conversationId = c.req.param("conversationId");

  const conv = await getConversation(project.id, conversationId);
  if (!conv) return c.json({ error: "Conversation not found" }, 404);

  const list = await db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), isNull(messages.deletedAt)))
    .orderBy(asc(messages.sentAt));

  return c.json({ messages: list });
});

// ── edit message ──────────────────────────────────────────────────────────────

const editSchema = z.object({
  editor_external_id: z.string(),
  content: z.string().min(1),
});

router.patch("/:conversationId/messages/:messageId", zValidator("json", editSchema), async (c) => {
  const project = c.get("project");
  const { conversationId, messageId } = c.req.param();
  const body = c.req.valid("json");

  const conv = await getConversation(project.id, conversationId);
  if (!conv) return c.json({ error: "Conversation not found" }, 404);

  const ctx = await getParticipantUser(project.id, conversationId, body.editor_external_id);
  if (!ctx) return c.json({ error: "Editor is not an active participant" }, 403);

  const [message] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.conversationId, conversationId), isNull(messages.deletedAt)))
    .limit(1);

  if (!message) return c.json({ error: "Message not found" }, 404);
  if (message.senderId !== ctx.user.id) return c.json({ error: "Cannot edit another user's message" }, 403);

  const [updated] = await db
    .update(messages)
    .set({ content: body.content, isEdited: true, editedAt: new Date() })
    .where(eq(messages.id, messageId))
    .returning();

  await publish(conversationId, "message.edited", {
    message_id: messageId,
    content: body.content,
    edited_at: updated.editedAt,
    editor_external_id: body.editor_external_id,
  });

  return c.json({ message: updated });
});

// ── delete message ────────────────────────────────────────────────────────────

const deleteSchema = z.object({
  deleter_external_id: z.string(),
});

router.delete("/:conversationId/messages/:messageId", zValidator("json", deleteSchema), async (c) => {
  const project = c.get("project");
  const { conversationId, messageId } = c.req.param();
  const body = c.req.valid("json");

  const conv = await getConversation(project.id, conversationId);
  if (!conv) return c.json({ error: "Conversation not found" }, 404);

  const ctx = await getParticipantUser(project.id, conversationId, body.deleter_external_id);
  if (!ctx) return c.json({ error: "Not an active participant" }, 403);

  const [message] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.conversationId, conversationId), isNull(messages.deletedAt)))
    .limit(1);

  if (!message) return c.json({ error: "Message not found" }, 404);

  // Owner of message OR conversation admin/owner can delete
  const canDelete = message.senderId === ctx.user.id || ctx.membership.role === "admin" || ctx.membership.role === "owner";
  if (!canDelete) return c.json({ error: "Cannot delete this message" }, 403);

  await db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, messageId));

  await publish(conversationId, "message.deleted", {
    message_id: messageId,
    deleted_by: body.deleter_external_id,
  });

  return c.json({ success: true });
});

// ── read receipt ──────────────────────────────────────────────────────────────

const readSchema = z.object({
  reader_external_id: z.string(),
});

router.post("/:conversationId/messages/:messageId/read", zValidator("json", readSchema), async (c) => {
  const project = c.get("project");
  const { conversationId, messageId } = c.req.param();
  const body = c.req.valid("json");

  const ctx = await getParticipantUser(project.id, conversationId, body.reader_external_id);
  if (!ctx) return c.json({ error: "Not an active participant" }, 403);

  await db
    .insert(messageReads)
    .values({ messageId, userId: ctx.user.id })
    .onConflictDoNothing();

  await publish(conversationId, "message.read", {
    message_id: messageId,
    reader_external_id: body.reader_external_id,
    read_at: new Date(),
  });

  return c.json({ success: true });
});

// ── reactions ─────────────────────────────────────────────────────────────────

const reactionSchema = z.object({
  user_external_id: z.string(),
  emoji: z.string().min(1).max(10),
});

router.post("/:conversationId/messages/:messageId/reactions", zValidator("json", reactionSchema), async (c) => {
  const project = c.get("project");
  const { conversationId, messageId } = c.req.param();
  const body = c.req.valid("json");

  const ctx = await getParticipantUser(project.id, conversationId, body.user_external_id);
  if (!ctx) return c.json({ error: "Not an active participant" }, 403);

  await db
    .insert(reactions)
    .values({ messageId, userId: ctx.user.id, emoji: body.emoji })
    .onConflictDoNothing();

  await publish(conversationId, "reaction.added", {
    message_id: messageId,
    user_external_id: body.user_external_id,
    emoji: body.emoji,
  });

  return c.json({ success: true }, 201);
});

router.delete("/:conversationId/messages/:messageId/reactions/:emoji", async (c) => {
  const project = c.get("project");
  const { conversationId, messageId, emoji } = c.req.param();
  const userExternalId = c.req.query("user_external_id");

  if (!userExternalId) return c.json({ error: "user_external_id query param required" }, 400);

  const ctx = await getParticipantUser(project.id, conversationId, userExternalId);
  if (!ctx) return c.json({ error: "Not an active participant" }, 403);

  await db
    .delete(reactions)
    .where(and(eq(reactions.messageId, messageId), eq(reactions.userId, ctx.user.id), eq(reactions.emoji, emoji)));

  await publish(conversationId, "reaction.removed", {
    message_id: messageId,
    user_external_id: userExternalId,
    emoji,
  });

  return c.json({ success: true });
});

// ── typing indicator ──────────────────────────────────────────────────────────

const typingSchema = z.object({
  user_external_id: z.string(),
  typing: z.boolean(),
});

router.post("/:conversationId/typing", zValidator("json", typingSchema), async (c) => {
  const project = c.get("project");
  const conversationId = c.req.param("conversationId");
  const body = c.req.valid("json");

  const ctx = await getParticipantUser(project.id, conversationId, body.user_external_id);
  if (!ctx) return c.json({ error: "Not an active participant" }, 403);

  await publish(conversationId, body.typing ? "typing.start" : "typing.stop", {
    user_external_id: body.user_external_id,
  });

  return c.json({ success: true });
});

export default router;
