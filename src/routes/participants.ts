import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { db } from "../db/index.js";
import { participants, users, conversations } from "../db/schema/index.js";
import { eq, and, isNull } from "drizzle-orm";
import { centrifugoPublish, conversationChannel } from "../lib/centrifugo.js";
import type { AuthVariables } from "../middleware/auth.js";

const router = new Hono<{ Variables: AuthVariables }>();

async function requireAdmin(projectId: string, conversationId: string, externalId: string) {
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
  if (!membership || membership.role === "member") return null;

  return { user, membership };
}

// List active participants
router.get("/:conversationId/participants", async (c) => {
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
    .from(participants)
    .where(and(eq(participants.conversationId, conversationId), isNull(participants.leftAt)));

  return c.json({ participants: list });
});

// Add participant
const addSchema = z.object({
  actor_external_id: z.string(),
  external_id: z.string(),
  role: z.enum(["member", "admin"]).default("member"),
});

router.post("/:conversationId/participants", zValidator("json", addSchema), async (c) => {
  const project = c.get("project");
  const conversationId = c.req.param("conversationId");
  const body = c.req.valid("json");

  const actor = await requireAdmin(project.id, conversationId, body.actor_external_id);
  if (!actor) return c.json({ error: "Only admins/owners can add participants" }, 403);

  let [user] = await db
    .select()
    .from(users)
    .where(and(eq(users.projectId, project.id), eq(users.externalId, body.external_id)))
    .limit(1);

  if (!user) {
    [user] = await db.insert(users).values({ projectId: project.id, externalId: body.external_id }).returning();
  }

  const [participant] = await db
    .insert(participants)
    .values({ conversationId, userId: user.id, role: body.role })
    .onConflictDoUpdate({
      target: [participants.conversationId, participants.userId],
      set: { leftAt: null, role: body.role },
    })
    .returning();

  try {
    await centrifugoPublish({
      channel: conversationChannel(conversationId),
      data: { type: "participant.added", external_id: body.external_id, role: body.role },
    });
  } catch (err) {
    console.error("Centrifugo publish error:", err);
  }

  return c.json({ participant }, 201);
});

// Remove participant (leave or kick)
const removeSchema = z.object({
  actor_external_id: z.string(),
});

router.delete("/:conversationId/participants/:externalId", zValidator("json", removeSchema), async (c) => {
  const project = c.get("project");
  const { conversationId, externalId } = c.req.param();
  const body = c.req.valid("json");

  const [target] = await db
    .select()
    .from(users)
    .where(and(eq(users.projectId, project.id), eq(users.externalId, externalId)))
    .limit(1);
  if (!target) return c.json({ error: "User not found" }, 404);

  const [actor] = await db
    .select()
    .from(users)
    .where(and(eq(users.projectId, project.id), eq(users.externalId, body.actor_external_id)))
    .limit(1);
  if (!actor) return c.json({ error: "Actor not found" }, 404);

  const [actorMembership] = await db
    .select()
    .from(participants)
    .where(and(eq(participants.conversationId, conversationId), eq(participants.userId, actor.id), isNull(participants.leftAt)))
    .limit(1);

  // Can leave yourself, or admin/owner can remove others
  const isSelf = actor.id === target.id;
  const isAdmin = actorMembership?.role === "admin" || actorMembership?.role === "owner";
  if (!isSelf && !isAdmin) return c.json({ error: "Cannot remove another participant" }, 403);

  await db
    .update(participants)
    .set({ leftAt: new Date() })
    .where(and(eq(participants.conversationId, conversationId), eq(participants.userId, target.id)));

  try {
    await centrifugoPublish({
      channel: conversationChannel(conversationId),
      data: { type: "participant.removed", external_id: externalId, by: body.actor_external_id },
    });
  } catch (err) {
    console.error("Centrifugo publish error:", err);
  }

  return c.json({ success: true });
});

// Mute / unmute
const muteSchema = z.object({
  user_external_id: z.string(),
  muted: z.boolean(),
});

router.patch("/:conversationId/participants/mute", zValidator("json", muteSchema), async (c) => {
  const project = c.get("project");
  const conversationId = c.req.param("conversationId");
  const body = c.req.valid("json");

  const [user] = await db
    .select()
    .from(users)
    .where(and(eq(users.projectId, project.id), eq(users.externalId, body.user_external_id)))
    .limit(1);
  if (!user) return c.json({ error: "User not found" }, 404);

  await db
    .update(participants)
    .set({ muted: body.muted })
    .where(and(eq(participants.conversationId, conversationId), eq(participants.userId, user.id)));

  return c.json({ success: true });
});

export default router;
