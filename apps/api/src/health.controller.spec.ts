import { Test } from "@nestjs/testing";
import { recordHeartbeat, type AnyDatabase } from "@zdrofibot/db";
import { createTestDb } from "@zdrofibot/db/testing";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "./app.module.js";
import { DATABASE, type DatabaseHandle } from "./database.js";

const SECOND = 1000;
let app: INestApplication | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(database: DatabaseHandle) {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(DATABASE)
    .useValue(database)
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  await app.init();
  return request(app.getHttpServer());
}

const ago = (ms: number) => new Date(Date.now() - ms);
const beat = (db: AnyDatabase, id: string, kind: "fire" | "session", at: Date) => recordHeartbeat(db, { id, kind }, at);

describe("GET /healthz", () => {
  it("is 503 until both workers have beaten", async () => {
    const db = await createTestDb();
    const http = await start({ db });
    await http.get("/healthz").expect(503, {
      status: "stale",
      workers: { fire: { secondsSinceBeat: null, ok: false }, session: { secondsSinceBeat: null, ok: false } },
    });

    await beat(db, "fire-vm", "fire", ago(10 * SECOND));
    const fireOnly = await http.get("/healthz").expect(503);
    expect(fireOnly.body.workers).toMatchObject({ fire: { ok: true }, session: { ok: false } });
  });

  it("is 200 while both beat within 2 minutes", async () => {
    const db = await createTestDb();
    await beat(db, "fire-vm", "fire", ago(10 * SECOND));
    await beat(db, "session-vm", "session", ago(110 * SECOND));
    const response = await (await start({ db })).get("/healthz").expect(200);
    expect(response.body).toEqual({
      status: "ok",
      workers: { fire: { secondsSinceBeat: 10, ok: true }, session: { secondsSinceBeat: 110, ok: true } },
    });
  });

  it("is 503 when either worker goes quiet for over 2 minutes", async () => {
    const db = await createTestDb();
    await beat(db, "fire-vm", "fire", ago(5 * SECOND));
    await beat(db, "session-vm", "session", ago(130 * SECOND));
    const response = await (await start({ db })).get("/healthz").expect(503);
    expect(response.body).toMatchObject({ status: "stale", workers: { fire: { ok: true }, session: { ok: false } } });
  });

  it("goes by the newest beat of each kind, so an old container's row doesn't count", async () => {
    const db = await createTestDb();
    await beat(db, "fire-old-container", "fire", ago(3 * 24 * 3600 * SECOND));
    await beat(db, "fire-vm", "fire", ago(5 * SECOND));
    await beat(db, "session-vm", "session", ago(5 * SECOND));
    await (await start({ db })).get("/healthz").expect(200);
  });

  it("is 503 when the database can't be read, without the error in the body", async () => {
    const broken = {
      select: () => {
        throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
      },
    } as unknown as AnyDatabase;
    await (await start({ db: broken })).get("/healthz").expect(503, { status: "database-unreachable" });
  });
});
