import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { db } from "../db/index.js";
import { attachments, users } from "../db/schema/index.js";
import { eq, and } from "drizzle-orm";
import { createPresignedUploadUrl, deleteObject, publicUrl, ALLOWED_MIME_TYPES } from "../lib/s3.js";
import { env } from "../config/env.js";
import type { AuthVariables } from "../middleware/auth.js";

const router = new Hono<{ Variables: AuthVariables }>();

const presignSchema = z.object({
  uploader_external_id: z.string(),
  file_name: z.string().min(1).max(255),
  mime_type: z.string(),
  size_bytes: z.number().int().positive(),
});

// Step 1 — client requests a presigned upload URL
router.post("/presign", zValidator("json", presignSchema), async (c) => {
  const project = c.get("project");
  const body = c.req.valid("json");

  if (!ALLOWED_MIME_TYPES.has(body.mime_type)) {
    return c.json({ error: `File type "${body.mime_type}" is not allowed` }, 422);
  }

  if (body.size_bytes > env.MAX_FILE_SIZE_BYTES) {
    return c.json({ error: `File exceeds max size of ${env.MAX_FILE_SIZE_BYTES} bytes` }, 422);
  }

  let [uploader] = await db
    .select()
    .from(users)
    .where(and(eq(users.projectId, project.id), eq(users.externalId, body.uploader_external_id)))
    .limit(1);

  if (!uploader) {
    [uploader] = await db.insert(users).values({ projectId: project.id, externalId: body.uploader_external_id }).returning();
  }

  // Scoped key: project/userId/timestamp-filename
  const ext = body.file_name.split(".").pop() ?? "bin";
  const storageKey = `${project.id}/${uploader.id}/${Date.now()}-${crypto.randomUUID()}.${ext}`;

  const uploadUrl = await createPresignedUploadUrl(storageKey, body.mime_type);
  const fileUrl = publicUrl(storageKey);

  // Pre-create attachment row (message_id linked later when message is sent)
  const [attachment] = await db
    .insert(attachments)
    .values({
      projectId: project.id,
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
    upload_url: uploadUrl,                        // PUT to this URL with the file
    url: fileUrl,                                 // permanent URL after upload
    expires_in: env.PRESIGN_EXPIRY_SECONDS,
  }, 201);
});

// Get attachment metadata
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

// Delete attachment (and remove from S3)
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
