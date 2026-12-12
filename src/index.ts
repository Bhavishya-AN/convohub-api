import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { logger } from "hono/logger";
import { env } from "./config/env.js";
import { projectAuth } from "./middleware/auth.js";
import conversationsRouter from "./routes/conversations.js";
import messagesRouter from "./routes/messages.js";
import participantsRouter from "./routes/participants.js";
import filesRouter from "./routes/files.js";
import authRouter from "./routes/auth.js";
import usersRouter from "./routes/users.js";

const app = new Hono();

app.use("*", logger());

app.get("/health", (c) => c.json({ status: "ok" }));

const api = new Hono();
api.use("*", projectAuth);

api.route("/auth", authRouter);
api.route("/users", usersRouter);
api.route("/conversations", conversationsRouter);
api.route("/conversations", messagesRouter);
api.route("/conversations", participantsRouter);
api.route("/files", filesRouter);
api.route("/conversations", filesRouter); // GET /conversations/:id/files via files router

app.route("/api/v1", api);

serve({ fetch: app.fetch, port: env.PORT }, () => {
  console.log(`ConvoHub API running on port ${env.PORT}`);
});
