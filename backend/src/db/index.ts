import { Client } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";

import { relations } from "./relations";

type HyperdriveBinding = CloudflareBindings["HYPERDRIVE"];

export async function createDb(hyperdrive: HyperdriveBinding) {
  const client = new Client({
    connectionString: hyperdrive.connectionString,
  });

  await client.connect();

  return drizzle({ client, relations });
}

export type Database = Awaited<ReturnType<typeof createDb>>;

const closedClients = new WeakSet<object>();

export async function closeDb(db: Database | undefined): Promise<void> {
  if (!db || closedClients.has(db.$client)) return;
  closedClients.add(db.$client);
  await db.$client.end().catch(() => {});
}
