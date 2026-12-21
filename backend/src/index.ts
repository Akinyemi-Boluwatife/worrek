import { Hono } from "hono";
import { cors } from "hono/cors";

import { waitlistRoute } from "./routes/waitlist.route";
import { documentRoute } from "./routes/document.route";
import { chatRoute } from "./routes/chat.route";
import { databaseHealthRoute } from "./routes/databaseHealth.route";
import { closeDb, createDb } from "./db";
import { createAuth } from "./lib/better-auth";
import { trustedOrigins } from "./lib/better-auth/options";

export { DocumentChatDO } from "./durable-objects/documentChat.do";

export const app = new Hono<{ Bindings: CloudflareBindings }>();

app.use(
  "/api/auth/*",
  cors({
    origin: trustedOrigins,
    credentials: true,
  }),
);

app.all("/api/auth/*", async (c) => {
  const db = await createDb(c.env.HYPERDRIVE);
  try {
    const auth = await createAuth(c.env, db);

    return await auth.handler(c.req.raw);
  } finally {
    await closeDb(db);
  }
});

app.use(
  "/api/*",
  cors({
    origin: [...trustedOrigins, "http://localhost:3000"],
    credentials: true,
  }),
);

app.get("/", (c) => {
  return c.text("Hello Hono!, this is for testing");
});

app.route("/api/waitlist", waitlistRoute);
app.route("/api/documents", documentRoute);
app.route("/api/documents", chatRoute);
app.route("/api/health/database", databaseHealthRoute);

export default app;
