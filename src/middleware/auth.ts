import { createMiddleware } from "hono/factory";
import { db } from "../db/index.js";
import { projects } from "../db/schema/index.js";
import { eq } from "drizzle-orm";

export type AuthVariables = {
  project: typeof projects.$inferSelect;
};

export const projectAuth = createMiddleware<{ Variables: AuthVariables }>(async (c, next) => {
  const apiKey = c.req.header("X-API-Key");

  if (!apiKey) {
    return c.json({ error: "Missing X-API-Key header" }, 401);
  }

  const [project] = await db.select().from(projects).where(eq(projects.apiKey, apiKey)).limit(1);

  if (!project || !project.active) {
    return c.json({ error: "Invalid or inactive API key" }, 401);
  }

  c.set("project", project);
  await next();
});
