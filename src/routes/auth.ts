import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { SignJWT } from "jose";
import { db } from "../db/index.js";
import { users } from "../db/schema/index.js";
import { eq, and } from "drizzle-orm";
import { env } from "../config/env.js";
import type { AuthVariables } from "../middleware/auth.js";

const router = new Hono<{ Variables: AuthVariables }>();

const tokenSchema = z.object({
  external_user_id: z.string(),
});

// Issues a Centrifugo connection token for the given user
router.post("/token", zValidator("json", tokenSchema), async (c) => {
  const project = c.get("project");
  const { external_user_id } = c.req.valid("json");

  let [user] = await db
    .select()
    .from(users)
    .where(and(eq(users.projectId, project.id), eq(users.externalId, external_user_id)))
    .limit(1);

  if (!user) {
    [user] = await db.insert(users).values({ projectId: project.id, externalId: external_user_id }).returning();
  }

  const secret = new TextEncoder().encode(env.CENTRIFUGO_TOKEN_SECRET);

  const token = await new SignJWT({ sub: external_user_id })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(secret);

  return c.json({ token, user_id: user.id });
});

export default router;
