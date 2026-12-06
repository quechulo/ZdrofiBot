import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  API_ROLE,
  applyRoleGrants,
  createReconnectLink,
  hashToken,
  loginRequests,
  portalAccounts,
  portalSessions,
  reconnectLinks,
  users,
  type AnyDatabase,
} from "@zdrofibot/db";
import { createTestDb } from "@zdrofibot/db/testing";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../app.module.js";
import { DATABASE } from "../database.js";
import { TICKET_COOKIE } from "./reconnect.controller.js";
import { ReconnectService } from "./reconnect.service.js";

const MINUTE = 60_000;
let app: INestApplication;
let db: AnyDatabase;
let http: ReturnType<typeof request>;
let accountId: string;

/** Test setup runs as the owner; the API itself only ever as zb_api. */
async function asOwner<T>(work: () => Promise<T>): Promise<T> {
  await db.execute(sql.raw("RESET ROLE"));
  try {
    return await work();
  } finally {
    await db.execute(sql.raw(`SET ROLE ${API_ROLE}`));
  }
}

async function addAccount(): Promise<string> {
  const [user] = await db.insert(users).values({ displayName: "Test" }).returning();
  const [account] = await db.insert(portalAccounts).values({ userId: user!.id, login: "x", homeClubSlug: "c" }).returning();
  return account!.id;
}

const link = (account = accountId, createdAt = new Date()) => asOwner(() => createReconnectLink(db, account, createdAt));
const sessionIs = (state: "ACTIVE" | "NEEDS_USER") =>
  asOwner(() => db.insert(portalSessions).values({ portalAccountId: accountId, state }).onConflictDoUpdate({ target: portalSessions.portalAccountId, set: { state } }));
const requests = () => asOwner(() => db.select().from(loginRequests));
/** What the session worker does once the browser is up. */
const workerMarks = (status: "ready" | "connected") => asOwner(() => db.update(loginRequests).set({ status }));
const expireRequests = () => asOwner(() => db.update(loginRequests).set({ expiresAt: new Date(Date.now() - 1000) }));

/** Starts a login and returns the ticket from the cookie. */
async function startWith(token: string): Promise<string> {
  const response = await http.post("/api/reconnect/start").send({ token }).expect(200, { status: "started" });
  const cookie = ([] as string[]).concat(response.headers["set-cookie"] ?? [])[0]!;
  return /^__Host-rt=([^;]+)/.exec(cookie)![1]!;
}
const withTicket = (ticket: string) => `${TICKET_COOKIE}=${ticket}`;

beforeEach(async () => {
  db = await createTestDb();
  accountId = await addAccount();
  await db.execute(sql.raw(`CREATE ROLE ${API_ROLE} NOLOGIN`));
  await applyRoleGrants(db);
  await db.execute(sql.raw(`SET ROLE ${API_ROLE}`));
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(DATABASE).useValue({ db }).compile();
  app = moduleRef.createNestApplication({ logger: false });
  await app.init();
  http = request(app.getHttpServer());
});

afterEach(() => app.close());

describe("GET /r/:token", () => {
  it("shows the Start page without using the link up", async () => {
    const token = await link();
    const response = await http.get(`/r/${token}`).expect(200).expect("Content-Type", /text\/html/);
    expect(response.text).toContain('id="start"');
    expect(response.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(response.headers["cache-control"]).toBe("no-store");
    const [stored] = await asOwner(() => db.select().from(reconnectLinks));
    expect(stored!.usedAt).toBeNull();
    // Previews and scanners can open it again and again.
    await http.get(`/r/${token}`).expect(200);
    await startWith(token);
  });

  it("explains an expired, unknown, used or unnecessary link", async () => {
    const old = await link(accountId, new Date(Date.now() - 16 * MINUTE));
    expect((await http.get(`/r/${old}`)).text).toContain("expired");
    expect((await http.get(`/r/${"A".repeat(43)}`)).text).toContain("expired");
    expect((await http.get("/r/not-a-token")).text).toContain("expired");

    const used = await link();
    await startWith(used);
    await expireRequests();
    expect((await http.get(`/r/${used}`)).text).toContain("already used");

    await sessionIs("ACTIVE");
    expect((await http.get(`/r/${await link()}`)).text).toContain("All good");
  });

  it("brings the same phone back into its login after a reload", async () => {
    const token = await link();
    const ticket = await startWith(token);
    const page = await http.get(`/r/${token}`).set("Cookie", withTicket(ticket)).expect(200);
    expect(page.text).toContain('data-mode="resume"');
  });

  it("serves the page's script and styles", async () => {
    await http.get("/static/reconnect.js").expect(200).expect("Content-Type", /javascript/);
    await http.get("/static/reconnect.css").expect(200).expect("Content-Type", /text\/css/);
  });
});

describe("POST /api/reconnect/start", () => {
  it("uses the link up and sets a locked-down ticket cookie bound to a new request", async () => {
    const token = await link();
    const response = await http.post("/api/reconnect/start").send({ token }).expect(200, { status: "started" });
    const cookie = ([] as string[]).concat(response.headers["set-cookie"] ?? [])[0]!;
    expect(cookie).toMatch(/^__Host-rt=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=300; HttpOnly; Secure; SameSite=Strict$/);

    const [request] = await requests();
    expect(request!.status).toBe("pending");
    expect(request!.portalAccountId).toBe(accountId);
    expect(request!.ticketHash).toBe(hashToken(/^__Host-rt=([^;]+)/.exec(cookie)![1]!));
    expect(request!.expiresAt.getTime() - request!.createdAt.getTime()).toBe(5 * MINUTE);
    const [stored] = await asOwner(() => db.select().from(reconnectLinks));
    expect(stored!.usedAt).not.toBeNull();
  });

  it("works once", async () => {
    const token = await link();
    await startWith(token);
    await http.post("/api/reconnect/start").send({ token }).expect(200, { status: "used" });
    expect(await requests()).toHaveLength(1);
  });

  it("lets only one of two simultaneous taps through", async () => {
    const token = await link();
    await startWith(token);
    // The other tap read the link as unused just before this one used it up.
    vi.spyOn(app.get(ReconnectService), "inspectLink").mockResolvedValueOnce("valid");
    const late = await http.post("/api/reconnect/start").send({ token }).expect(200, { status: "used" });
    expect(late.headers["set-cookie"]).toBeUndefined();
    expect(await requests()).toHaveLength(1);
  });

  it("refuses an expired link, and leaves a working session alone without using the link", async () => {
    const old = await link(accountId, new Date(Date.now() - 16 * MINUTE));
    await http.post("/api/reconnect/start").send({ token: old }).expect(200, { status: "expired" });

    await sessionIs("ACTIVE");
    const token = await link();
    await http.post("/api/reconnect/start").send({ token }).expect(200, { status: "all-good" });
    expect((await asOwner(() => db.select().from(reconnectLinks).where(eq(reconnectLinks.tokenHash, hashToken(token)))))[0]!.usedAt).toBeNull();
    expect(await requests()).toHaveLength(0);
  });

  it("joins a second tap to the open request, and only the newest ticket sees the screen", async () => {
    const first = await startWith(await link());
    await workerMarks("ready");
    const second = await startWith(await link());

    const open = await requests();
    expect(open).toHaveLength(1);
    expect(open[0]!.status).toBe("ready");
    await http.get("/api/reconnect/auth").set("Cookie", withTicket(first)).expect(401);
    await http.get("/api/reconnect/auth").set("Cookie", withTicket(second)).expect(204);
  });

  it("starts afresh when the open request ran past its expiry", async () => {
    await startWith(await link());
    await expireRequests();
    await startWith(await link());
    const all = await requests();
    expect(all.map((row) => row.status).sort()).toEqual(["pending", "timeout"]);
  });

  it("refuses a body without a token", async () => {
    await http.post("/api/reconnect/start").send({}).expect(400);
    await http.post("/api/reconnect/start").send({ token: 7 }).expect(400);
  });
});

describe("ticket status and the screen check", () => {
  it("follows the request from pending to connected", async () => {
    await http.get("/api/reconnect/status").expect(200, { status: "no-ticket", secondsLeft: 0 });
    const ticket = await startWith(await link());

    const pending = await http.get("/api/reconnect/status").set("Cookie", withTicket(ticket)).expect(200);
    expect(pending.body.status).toBe("pending");
    expect(pending.body.secondsLeft).toBeGreaterThan(290);

    await workerMarks("ready");
    expect((await http.get("/api/reconnect/status").set("Cookie", withTicket(ticket))).body.status).toBe("ready");
    await workerMarks("connected");
    expect((await http.get("/api/reconnect/status").set("Cookie", withTicket(ticket))).body).toEqual({ status: "connected", secondsLeft: 0 });
  });

  it("lets the screen through only for a live ticket whose browser is ready", async () => {
    await http.get("/api/reconnect/auth").expect(401);
    await http.get("/api/reconnect/auth").set("Cookie", withTicket("A".repeat(43))).expect(401);
    const ticket = await startWith(await link());
    await http.get("/api/reconnect/auth").set("Cookie", withTicket(ticket)).expect(401);

    await workerMarks("ready");
    await http.get("/api/reconnect/auth").set("Cookie", `other=1; ${withTicket(ticket)}`).expect(204);

    await expireRequests();
    await http.get("/api/reconnect/auth").set("Cookie", withTicket(ticket)).expect(401);
    expect((await http.get("/api/reconnect/status").set("Cookie", withTicket(ticket))).body.status).toBe("timeout");
  });

  it("closes the screen once the login is over", async () => {
    const ticket = await startWith(await link());
    await workerMarks("ready");
    await workerMarks("connected");
    await http.get("/api/reconnect/auth").set("Cookie", withTicket(ticket)).expect(401);
  });
});
