import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { db } from "../db/index.js";
import { conversations, participants, users } from "../db/schema/index.js";
import { eq, and } from "drizzle-orm";
import type { AuthVariables } from "../middleware/auth.js";

const router = new Hono<{ Variables: AuthVariables }>();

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

  // Upsert participants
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

router.get("/", async (c) => {
  const project = c.get("project");
  const list = await db.select().from(conversations).where(eq(conversations.projectId, project.id));
  return c.json({ conversations: list });
});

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

export default router;
