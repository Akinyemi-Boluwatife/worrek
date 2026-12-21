import { sql } from "drizzle-orm";
import { Hono } from "hono";

import { closeDb, createDb } from "../db";

type Bindings = {
  HYPERDRIVE: Hyperdrive;
};

export const databaseHealthRoute = new Hono<{ Bindings: Bindings }>();

databaseHealthRoute.get("/", async (c) => {
  let db: Awaited<ReturnType<typeof createDb>> | undefined;
  try {
    db = await createDb(c.env.HYPERDRIVE);

    await db.execute(sql`SELECT 1`);

    return c.json({
      status: "ok",
      database: "connected",
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "Database health check failed",
        error: error instanceof Error ? error.message : "Unknown error",
      }),
    );

    return c.json(
      {
        status: "error",
        database: "unavailable",
      },
      503,
    );
  } finally {
    await closeDb(db);
  }
});
