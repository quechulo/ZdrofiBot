import { createDb, type AnyDatabase } from "@zdrofibot/db";

export const DATABASE = Symbol("DATABASE");

/** What the API needs from the database provider. Tests pass a PGlite `db`. */
export interface DatabaseHandle {
  db: AnyDatabase;
}

export function databaseFromEnv(env: NodeJS.ProcessEnv): DatabaseHandle {
  const url = env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const database = createDb(url);
  // Nest calls this on shutdown, after the app stops taking requests.
  return Object.assign(database, { onApplicationShutdown: () => database.pool.end() });
}
