import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { db } from "../db/index.js";
import { attachments, users, conversations } from "../db/schema/index.js";
import { eq, and, desc } from "drizzle-orm";
import { createPresignedUploadUrl, deleteObject, publicUrl, ALLOWED_MIME_TYPES } from "../lib/s3.js";
import { env } from "../config/env.js";
import type { AuthVariables } from "../middleware/auth.js";

const router = new Hono<{ Variables: AuthVariables }>();

async function getConversation(projectId: string, conversationId: string) {
  const [conv] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.projectId, projectId)))
    .limit(1);
  return conv ?? null;
}

// Step 1 — client requests a presigned upload URL scoped to a conversation
const presignSchema = z.object({
  conversation_id: z.string().uuid(),
  uploader_external_id: z.string(),
  file_name: z.string().min(1).max(255),
  mime_type: z.string(),
  size_bytes: z.number().int().positive(),
});

router.post("/presign", zValidator("json", presignSchema), async (c) => {
  const project = c.get("project");
  const body = c.req.valid("json");

  if (!ALLOWED_MIME_TYPES.has(body.mime_type)) {
    return c.json({ error: `File type "${body.mime_type}" is not allowed` }, 422);
  }

  if (body.size_bytes > env.MAX_FILE_SIZE_BYTES) {
    return c.json({ error: `File exceeds max size of ${env.MAX_FILE_SIZE_BYTES} bytes` }, 422);
  }

  const conv = await getConversation(project.id, body.conversation_id);
  if (!conv) return c.json({ error: "Conversation not found" }, 404);

  let [uploader] = await db
    .select()
    .from(users)
    .where(and(eq(users.projectId, project.id), eq(users.externalId, body.uploader_external_id)))
    .limit(1);

  if (!uploader) {
    [uploader] = await db.insert(users).values({ projectId: project.id, externalId: body.uploader_external_id }).returning();
  }

  // Key scoped: projectId/conversationId/userId/timestamp-uuid.ext
  const ext = body.file_name.split(".").pop() ?? "bin";
  const storageKey = `${project.id}/${body.conversation_id}/${uploader.id}/${Date.now()}-${crypto.randomUUID()}.${ext}`;

  const uploadUrl = await createPresignedUploadUrl(storageKey, body.mime_type);
  const fileUrl = publicUrl(storageKey);

  const [attachment] = await db
    .insert(attachments)
    .values({
      projectId: project.id,
      conversationId: body.conversation_id,
      uploaderId: uploader.id,
      fileName: body.file_name,
      mimeType: body.mime_type,
      sizeBytes: body.size_bytes,
      storageKey,
      url: fileUrl,
    })
    .returning();

  return c.json({
    attachment_id: attachment.id,
    upload_url: uploadUrl,
    url: fileUrl,
    expires_in: env.PRESIGN_EXPIRY_SECONDS,
  }, 201);
});

// List all files in a conversation (newest first)
router.get("/conversations/:conversationId", async (c) => {
  const project = c.get("project");
  const conversationId = c.req.param("conversationId");

  const conv = await getConversation(project.id, conversationId);
  if (!conv) return c.json({ error: "Conversation not found" }, 404);

  const mimeFilter = c.req.query("type"); // "image" | "file" | undefined

  let query = db
    .select()
    .from(attachments)
    .where(and(eq(attachments.conversationId, conversationId), eq(attachments.projectId, project.id)));

  const list = await db
    .select()
    .from(attachments)
    .where(and(eq(attachments.conversationId, conversationId), eq(attachments.projectId, project.id)))
    .orderBy(desc(attachments.createdAt));

  const filtered = mimeFilter === "image"
    ? list.filter((a) => a.mimeType.startsWith("image/"))
    : mimeFilter === "file"
    ? list.filter((a) => !a.mimeType.startsWith("image/"))
    : list;

  return c.json({ attachments: filtered });
});

// Get single attachment metadata
router.get("/:attachmentId", async (c) => {
  const project = c.get("project");
  const [attachment] = await db
    .select()
    .from(attachments)
    .where(and(eq(attachments.id, c.req.param("attachmentId")), eq(attachments.projectId, project.id)))
    .limit(1);

  if (!attachment) return c.json({ error: "Not found" }, 404);
  return c.json({ attachment });
});

// Delete attachment — removes from S3 and DB
router.delete("/:attachmentId", async (c) => {
  const project = c.get("project");
  const deleterExternalId = c.req.query("user_external_id");
  if (!deleterExternalId) return c.json({ error: "user_external_id query param required" }, 400);

  const [attachment] = await db
    .select()
    .from(attachments)
    .where(and(eq(attachments.id, c.req.param("attachmentId")), eq(attachments.projectId, project.id)))
    .limit(1);

  if (!attachment) return c.json({ error: "Not found" }, 404);

  const [deleter] = await db
    .select()
    .from(users)
    .where(and(eq(users.projectId, project.id), eq(users.externalId, deleterExternalId)))
    .limit(1);

  if (!deleter || deleter.id !== attachment.uploaderId) {
    return c.json({ error: "Cannot delete another user's attachment" }, 403);
  }

  await deleteObject(attachment.storageKey);
  await db.delete(attachments).where(eq(attachments.id, attachment.id));

  return c.json({ success: true });
});

export default router;
