import { sql } from "drizzle-orm";
import type { AnyDatabase } from "./client.js";

/**
 * Production roles, created once by deploy/postgres-init, never by migrations.
 * Development uses a single superuser, where none of them exist.
 *
 *   zb_migrator  owns the database and every table; only `cli migrate` uses it
 *   zb_worker    both workers and the admin CLI: rows in every table, no DDL,
 *                plus its own pgboss schema for the job queue
 *   zb_api       the API: exactly API_GRANTS, never secrets
 *   zb_readonly  backups and inspection: reads everything, no password, so it
 *                logs in only inside the postgres container
 */
export const WORKER_ROLE = "zb_worker";
export const API_ROLE = "zb_api";

/** The schema pg-boss keeps its queue in, owned by WORKER_ROLE in production. */
export const PGBOSS_SCHEMA = "pgboss";

type Privilege = "SELECT" | "INSERT" | "UPDATE" | "DELETE";

/**
 * Everything the API may touch. An allowlist, so a table added later stays out
 * of reach until it's listed here; secret_blobs never is.
 */
export const API_GRANTS: Readonly<Record<string, readonly Privilege[]>> = {
  worker_heartbeats: ["SELECT"],
  // Phone reconnect: whether a session works (no secrets live in this table),
  // using a link up, and opening the login request the worker picks up.
  portal_sessions: ["SELECT"],
  reconnect_links: ["SELECT", "UPDATE"],
  login_requests: ["SELECT", "INSERT", "UPDATE"],
};

type Rows<T> = { rows: T[] };

async function roleExists(db: AnyDatabase, role: string): Promise<boolean> {
  const found = (await db.execute(sql`select 1 from pg_roles where rolname = ${role}`)) as unknown as Rows<unknown>;
  return found.rows.length > 0;
}

export async function schemaExists(db: AnyDatabase, schema: string): Promise<boolean> {
  const found = (await db.execute(sql`select 1 from pg_namespace where nspname = ${schema}`)) as unknown as Rows<unknown>;
  return found.rows.length > 0;
}

/**
 * Resets the app roles' privileges on the public schema: the worker gets rows
 * in every table, the API exactly API_GRANTS. Runs after every migration, as
 * the tables' owner, so new tables are covered and anything granted by hand is
 * taken back. Returns the roles it reset; none in development.
 */
export async function applyRoleGrants(db: AnyDatabase): Promise<string[]> {
  const roles: string[] = [];
  for (const role of [WORKER_ROLE, API_ROLE]) if (await roleExists(db, role)) roles.push(role);
  if (roles.length === 0) return roles;
  await db.transaction(async (tx) => {
    const run = (statement: string) => tx.execute(sql.raw(statement));
    for (const role of roles) {
      await run(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`);
      await run(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${role}`);
      await run(`GRANT USAGE ON SCHEMA public TO ${role}`);
    }
    if (roles.includes(WORKER_ROLE)) {
      await run(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${WORKER_ROLE}`);
      await run(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${WORKER_ROLE}`);
    }
    if (roles.includes(API_ROLE)) {
      for (const [table, privileges] of Object.entries(API_GRANTS)) {
        await run(`GRANT ${privileges.join(", ")} ON "${table}" TO ${API_ROLE}`);
      }
    }
  });
  return roles;
}
