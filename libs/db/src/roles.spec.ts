import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { AnyDatabase } from "./client.js";
import { API_GRANTS, API_ROLE, applyRoleGrants, WORKER_ROLE } from "./roles.js";
import { createTestDb } from "./testing.js";

async function as<T>(db: AnyDatabase, role: string, query: string): Promise<T[] | string> {
  await db.execute(sql.raw(`SET ROLE ${role}`));
  try {
    return ((await db.execute(sql.raw(query))) as unknown as { rows: T[] }).rows;
  } catch (error) {
    return String((error as { cause?: unknown }).cause ?? error);
  } finally {
    await db.execute(sql.raw("RESET ROLE"));
  }
}

async function withRoles(...roles: string[]) {
  const db = await createTestDb();
  for (const role of roles) await db.execute(sql.raw(`CREATE ROLE ${role} NOLOGIN`));
  return db;
}

const PRIVATE_TABLES = ["secret_blobs", "portal_sessions", "portal_accounts", "users", "registration_jobs"];

describe("API role grants", () => {
  it("lets the API read heartbeats and session states, and nothing private", async () => {
    const db = await withRoles(API_ROLE);
    expect(await applyRoleGrants(db)).toEqual([API_ROLE]);

    expect(await as(db, API_ROLE, "SELECT * FROM worker_heartbeats")).toEqual([]);
    expect(await as(db, API_ROLE, "SELECT state FROM portal_sessions")).toEqual([]);
    for (const table of PRIVATE_TABLES.filter((name) => name !== "portal_sessions")) {
      expect(await as(db, API_ROLE, `SELECT * FROM ${table}`)).toContain("permission denied");
    }
    expect(await as(db, API_ROLE, "INSERT INTO worker_heartbeats (worker, kind) VALUES ('x', 'fire')")).toContain("permission denied");
    expect(await as(db, API_ROLE, "UPDATE portal_sessions SET state = 'ACTIVE'")).toContain("permission denied");
    expect(await as(db, API_ROLE, "DELETE FROM login_requests")).toContain("permission denied");
  });

  it("takes back anything granted by hand, so the allowlist is the whole truth", async () => {
    const db = await withRoles(API_ROLE);
    await db.execute(sql.raw(`GRANT SELECT ON secret_blobs TO ${API_ROLE}`));
    await applyRoleGrants(db);
    expect(await as(db, API_ROLE, "SELECT * FROM secret_blobs")).toContain("permission denied");
  });

  it("never lists secret_blobs", () => {
    expect(Object.keys(API_GRANTS)).not.toContain("secret_blobs");
  });
});

describe("worker role grants", () => {
  it("lets the workers read and write rows in every table, secrets included", async () => {
    const db = await withRoles(WORKER_ROLE, API_ROLE);
    expect(await applyRoleGrants(db)).toEqual([WORKER_ROLE, API_ROLE]);

    for (const table of [...PRIVATE_TABLES, "worker_heartbeats", "login_attempts"]) {
      expect(await as(db, WORKER_ROLE, `SELECT * FROM ${table}`)).toEqual([]);
    }
    const write = [
      "INSERT INTO worker_heartbeats (worker, kind) VALUES ('w', 'session')",
      "UPDATE worker_heartbeats SET kind = 'fire' WHERE worker = 'w'",
      "DELETE FROM worker_heartbeats WHERE worker = 'w'",
      // bigserial ids draw from sequences.
      "SELECT nextval(pg_get_serial_sequence('login_attempts', 'id'))",
    ];
    for (const statement of write) expect(await as(db, WORKER_ROLE, statement)).not.toContain("permission denied");
  });

  it("refuses the workers any change to the tables themselves", async () => {
    const db = await withRoles(WORKER_ROLE, API_ROLE);
    await applyRoleGrants(db);
    for (const statement of [
      "CREATE TABLE public.stray (id int)",
      "ALTER TABLE secret_blobs ADD COLUMN stray int",
      "DROP TABLE worker_heartbeats",
      "TRUNCATE secret_blobs",
    ]) {
      expect(await as(db, WORKER_ROLE, statement), statement).toMatch(/permission denied|must be owner/);
    }
    // Without the grant option Postgres only warns, so check the effect.
    await as(db, WORKER_ROLE, `GRANT SELECT ON secret_blobs TO ${API_ROLE}`);
    expect(await as(db, API_ROLE, "SELECT * FROM secret_blobs")).toContain("permission denied");
  });

  it("covers tables added by later migrations", async () => {
    const db = await withRoles(WORKER_ROLE);
    await applyRoleGrants(db);
    await db.execute(sql.raw("CREATE TABLE added_later (id int)"));
    expect(await as(db, WORKER_ROLE, "SELECT * FROM added_later")).toContain("permission denied");
    await applyRoleGrants(db);
    expect(await as(db, WORKER_ROLE, "SELECT * FROM added_later")).toEqual([]);
  });
});

it("changes nothing where the roles don't exist, as in development", async () => {
  expect(await applyRoleGrants(await createTestDb())).toEqual([]);
});
