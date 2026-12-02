import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDb, type AnyDatabase } from "./client.js";
import { applyRoleGrants } from "./roles.js";

/**
 * Applies every pending migration, then resets the app roles' privileges.
 * Works from src and from dist, which sit beside migrations/. Returns the roles
 * it reset (none in development).
 */
export async function migrateDatabase(connectionString: string): Promise<{ roles: string[] }> {
  const { db, pool } = createDb(connectionString);
  try {
    await migrate(db, { migrationsFolder: fileURLToPath(new URL("../migrations", import.meta.url)) });
    return { roles: await applyRoleGrants(db as unknown as AnyDatabase) };
  } finally {
    await pool.end();
  }
}
