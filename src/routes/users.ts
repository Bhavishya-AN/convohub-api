import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { db } from "../db/index.js";
import { users } from "../db/schema/index.js";
import { eq, and } from "drizzle-orm";
import type { AuthVariables } from "../middleware/auth.js";

const router = new Hono<{ Variables: AuthVariables }>();

const upsertSchema = z.object({
  external_id: z.string(),
  display_name: z.string().optional(),
  avatar_url: z.string().url().optional(),
  metadata: z.record(z.unknown()).optional(),
});

router.post("/", zValidator("json", upsertSchema), async (c) => {
  const project = c.get("project");
  const body = c.req.valid("json");

  const values = {
    projectId: project.id,
    externalId: body.external_id,
    displayName: body.display_name,
    avatarUrl: body.avatar_url,
    metadata: body.metadata ? JSON.stringify(body.metadata) : null,
    updatedAt: new Date(),
  };

  const [user] = await db
    .insert(users)
    .values(values)
    .onConflictDoUpdate({
      target: [users.projectId, users.externalId],
      set: { displayName: values.displayName, avatarUrl: values.avatarUrl, metadata: values.metadata, updatedAt: values.updatedAt },
    })
    .returning();

  return c.json({ user }, 201);
});

router.get("/:externalId", async (c) => {
  const project = c.get("project");
  const [user] = await db
    .select()
    .from(users)
    .where(and(eq(users.projectId, project.id), eq(users.externalId, c.req.param("externalId"))))
    .limit(1);

  if (!user) return c.json({ error: "Not found" }, 404);
  return c.json({ user });
});

export default router;
