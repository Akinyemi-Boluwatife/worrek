import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";

import { closeDb, createDb } from "../db";
import { waitlist } from "../db/schema";
import { joinWaitlistSchema } from "../validators/waitlist.validator";
import {
  requireAuth,
  type AuthVariables,
} from "../middleware/requireAuth.middleware";

type Bindings = {
  HYPERDRIVE: Hyperdrive;
};

export const waitlistRoute = new Hono<{
  Bindings: Bindings;
  Variables: AuthVariables;
}>();

waitlistRoute.get("/", requireAuth, async (c) => {
  try {
    const db = c.get("db");

    const allWaitlist = await db.select().from(waitlist);

    return c.json({
      data: allWaitlist,
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "GET /api/waitlist failed",
        error: error instanceof Error ? error.message : "Unknown error",
      }),
    );

    return c.json(
      {
        message: "Failed to fetch waitlist",
      },
      500,
    );
  }
});

waitlistRoute.post("/", zValidator("json", joinWaitlistSchema), async (c) => {
  let db: Awaited<ReturnType<typeof createDb>> | undefined;
  try {
    db = await createDb(c.env.HYPERDRIVE);

    const data = c.req.valid("json");

    const [person] = await db
      .insert(waitlist)
      .values(data)
      .onConflictDoNothing()
      .returning();

    if (!person) {
      return c.json(
        {
          success: false,
          message: "This email is already on the waitlist.",
        },
        409,
      );
    }

    return c.json(
      {
        success: true,
        message: "You've joined the waitlist.",
      },
      201,
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "POST /api/waitlist failed",
        error: error instanceof Error ? error.message : "Unknown error",
      }),
    );

    return c.json(
      {
        success: false,
        message: "Failed to create waitlist",
      },
      500,
    );
  } finally {
    await closeDb(db);
  }
});
