import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashToken, loginAttempts, loginRequests, newToken, portalAccounts } from "@zdrofibot/db";
import { eq } from "drizzle-orm";
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addUser, createWorld, type TestWorld } from "../../test/support.js";
import { KeepAlive } from "../keep-alive.js";
import { AssistedLogin } from "./assisted-login.js";
import type { Display } from "./display.js";
import { PHONE_SCREEN, splitListen } from "./display.js";
import { RemoteLogin } from "./remote-login.js";

const EMAIL = "member@example.com";
const PASSWORD = "tajne-hasło-123";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let world: TestWorld;
let profiles: string;
let accountId: string;
let login: AssistedLogin;

/** Stands in for Xvfb and friends, and remembers what the request looked like while it ran. */
class FakeDisplay {
  starts = 0;
  stops = 0;
  statusAtStop: string | undefined;
  failToStart = false;
  start = async (): Promise<Display> => {
    if (this.failToStart) throw new Error("Xvfb exited (1)");
    this.starts++;
    return {
      name: null,
      stop: async () => {
        this.stops++;
        this.statusAtStop = (await requestRow())?.status;
      },
    };
  };
}

async function openRequest(expiresInMs = 60_000, createdAt = new Date()) {
  const [request] = await world.db
    .insert(loginRequests)
    .values({ portalAccountId: accountId, ticketHash: hashToken(newToken()), createdAt, expiresAt: new Date(createdAt.getTime() + expiresInMs) })
    .returning();
  return request!;
}

async function requestRow() {
  return (await world.db.select().from(loginRequests))[0];
}

/** The status when the browser starts: the screen check must not pass before the form is filled. */
let statusAtLaunch: string | undefined;
const watchedLogin = {
  run: async (...args: Parameters<AssistedLogin["run"]>) => {
    statusAtLaunch = (await requestRow())?.status;
    return login.run(...args);
  },
};

function remote(display: FakeDisplay, onPageReady?: (page: Page) => void | Promise<void>) {
  return new RemoteLogin(world.db, watchedLogin, { startDisplay: display.start, screen: PHONE_SCREEN, pollMs: 50, ...(onPageReady ? { onPageReady } : {}) }, world.log);
}

/** The human on the phone: ticks the box and submits a moment after the screen appears. */
const human = (page: Page) =>
  void (async () => {
    await sleep(300);
    await page.check("#mock-captcha");
    await page.click("#member_login_form_submit");
  })().catch(() => undefined);

beforeEach(async () => {
  world = await createWorld();
  profiles = await fs.mkdtemp(path.join(os.tmpdir(), "zdrofibot-remote-"));
  ({ accountId } = await addUser(world, null));
  await world.db.update(portalAccounts).set({ login: EMAIL }).where(eq(portalAccounts.id, accountId));
  await world.vault.savePassword(accountId, PASSWORD);
  world.portal.allowLogin(EMAIL, PASSWORD);
  const keepAlive = new KeepAlive(world.db, world.vault, world.portalOptions, world.log);
  login = new AssistedLogin(world.db, world.vault, keepAlive, { portalOrigin: world.portal.url, profilesDir: profiles, headless: true, pollMs: 100 }, world.log);
});

afterEach(async () => {
  await world.portal.stop();
  await fs.rm(profiles, { recursive: true, force: true });
});

describe("RemoteLogin", { timeout: 60_000 }, () => {
  it("opens the screen, is ready once the form is filled, and records a phone login as connected", async () => {
    await openRequest();
    const display = new FakeDisplay();
    let statusWhenShown: string | undefined;

    const served = await remote(display, async (page) => {
      statusWhenShown = (await requestRow())!.status;
      human(page);
    }).tick();

    expect(served).toBe(true);
    expect(statusAtLaunch).toBe("pending");
    expect(statusWhenShown).toBe("ready");
    const request = (await requestRow())!;
    expect(request.status).toBe("connected");
    expect(request.startedAt).not.toBeNull();
    expect(request.finishedAt).not.toBeNull();
    expect((await world.vault.sessionStatus(accountId))!.state).toBe("ACTIVE");
    const [attempt] = await world.db.select().from(loginAttempts);
    expect(attempt).toMatchObject({ trigger: "telegram", outcome: "ok" });
    // The screen closes before the request does, so the screen check can't outlive it.
    expect(display).toMatchObject({ starts: 1, stops: 1, statusAtStop: "ready" });
  });

  it("serves a request once, even with two workers looking at the same moment", async () => {
    await openRequest();
    const display = new FakeDisplay();
    const served = await Promise.all([remote(display, human).tick(), remote(display, human).tick()]);
    expect(served.sort()).toEqual([false, true]);
    expect(display.starts).toBe(1);
  });

  it("ends at the request's expiry when nobody logs in", async () => {
    await openRequest(2_000);
    const display = new FakeDisplay();
    const started = Date.now();

    await remote(display).tick();

    expect(Date.now() - started).toBeLessThan(8_000);
    expect((await requestRow())!.status).toBe("timeout");
    expect(display.stops).toBe(1);
    expect(await world.vault.sessionStatus(accountId)).toBeNull();
  });

  it("closes a request that expired while nobody served it, without opening a screen", async () => {
    await openRequest(60_000, new Date(Date.now() - 2 * 60_000));
    const display = new FakeDisplay();

    expect(await remote(display).tick()).toBe(false);

    expect((await requestRow())!.status).toBe("timeout");
    expect(display.starts).toBe(0);
  });

  it("records a screen that won't start as failed, and opens no browser", async () => {
    await openRequest();
    const display = new FakeDisplay();
    display.failToStart = true;

    await remote(display).tick();

    expect((await requestRow())!.status).toBe("failed");
    expect(await world.db.select().from(loginAttempts)).toHaveLength(0);
  });

  it("closes the browser and screen on shutdown, mid-login", async () => {
    await openRequest();
    const display = new FakeDisplay();
    let shown!: () => void;
    const onScreen = new Promise<void>((resolve) => (shown = resolve));
    const worker = remote(display, () => shown());

    worker.start();
    await onScreen;
    await worker.stop();

    expect((await requestRow())!.status).toBe("failed");
    expect(display.stops).toBe(1);
    const [attempt] = await world.db.select().from(loginAttempts);
    expect(attempt!.outcome).toBe("aborted");
  });
});

describe("splitListen", () => {
  it("reads host and port", () => {
    expect(splitListen("0.0.0.0:6080")).toEqual(["0.0.0.0", 6080]);
    expect(() => splitListen("6080")).toThrow();
  });
});
