import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loginAttempts, portalAccounts } from "@zdrofibot/db";
import { LOGIN_FIELDS } from "@zdrofibot/portal";
import { eq } from "drizzle-orm";
import { chromium, type Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addUser, createWorld, type TestWorld } from "../../test/support.js";
import { KeepAlive } from "../keep-alive.js";
import { AssistedLogin } from "./assisted-login.js";
import { isPortalUrl, lockDownProfile, ProfileInUseError, profileInUse } from "./browser.js";

const EMAIL = "member@example.com";
const PASSWORD = "tajne-hasło-123";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let world: TestWorld;
let profiles: string;
let accountId: string;
let login: AssistedLogin;

beforeEach(async () => {
  world = await createWorld();
  profiles = await fs.mkdtemp(path.join(os.tmpdir(), "zdrofibot-login-"));
  ({ accountId } = await addUser(world, null));
  // The form's email field validates, so "x" from addUser wouldn't submit.
  await world.db.update(portalAccounts).set({ login: EMAIL }).where(eq(portalAccounts.id, accountId));
  world.portal.allowLogin(EMAIL, PASSWORD);
  const keepAlive = new KeepAlive(world.db, world.vault, world.portalOptions, world.log);
  login = new AssistedLogin(
    world.db,
    world.vault,
    keepAlive,
    { portalOrigin: world.portal.url, profilesDir: profiles, headless: true, pollMs: 100 },
    world.log,
  );
});

afterEach(async () => {
  await world.portal.stop();
  await fs.rm(profiles, { recursive: true, force: true });
});

/** The human: ticks the box and submits, a little later, while the login polls. */
function humanLogsIn(page: Page, afterMs = 500): void {
  void (async () => {
    await sleep(afterMs);
    await page.check("#mock-captcha");
    await page.click("#member_login_form_submit");
  })().catch(() => undefined);
}

async function attempts() {
  return world.db.select().from(loginAttempts);
}

async function cookiesLeftInProfile(): Promise<string[]> {
  const context = await chromium.launchPersistentContext(login.profileDir(accountId), { headless: true });
  try {
    return (await context.cookies()).filter((cookie) => cookie.domain.includes("127.0.0.1")).map((cookie) => cookie.name);
  } finally {
    await context.close();
  }
}

describe("AssistedLogin", { timeout: 60_000 }, () => {
  it("pre-fills the form, waits for the human, then stores a session that works over HTTP", async () => {
    await world.vault.savePassword(accountId, PASSWORD);
    let postsBeforeHuman = -1;

    const result = await login.run(accountId, {
      trigger: "cli",
      timeoutMs: 30_000,
      onPageReady: async (page) => {
        expect(await page.inputValue(LOGIN_FIELDS.email)).toBe(EMAIL);
        expect(await page.inputValue(LOGIN_FIELDS.password)).toBe(PASSWORD);
        void sleep(400).then(() => (postsBeforeHuman = world.portal.posts().length));
        humanLogsIn(page, 600);
      },
    });

    expect(postsBeforeHuman).toBe(0);
    expect(result).toMatchObject({ outcome: "ok", check: "alive", passwordFilled: true, challengeShown: false });
    expect((await world.vault.sessionStatus(accountId))!.state).toBe("ACTIVE");
    const stored = (await world.vault.loadStorageState(accountId))!;
    expect(stored.cookies.find((cookie) => cookie.name === "SULUSESSID")!.value).toMatch(/^login-/);
    expect(await attempts()).toMatchObject([{ outcome: "ok", trigger: "cli", challengeShown: false }]);
    expect(world.log.lines.join("\n")).not.toContain(PASSWORD);
  });

  it("leaves no portal cookies in the profile, and keeps the password manager off", async () => {
    await world.vault.savePassword(accountId, PASSWORD);
    const result = await login.run(accountId, { trigger: "cli", timeoutMs: 30_000, onPageReady: (page) => humanLogsIn(page) });
    expect(result.outcome).toBe("ok");

    const preferences = JSON.parse(await fs.readFile(path.join(login.profileDir(accountId), "Default", "Preferences"), "utf8"));
    expect(preferences.credentials_enable_service).toBe(false);
    expect(preferences.profile.password_manager_enabled).toBe(false);
    expect(await cookiesLeftInProfile()).toEqual([]);
  });

  it("stores nothing until the page is logged in, and records a timeout", async () => {
    const result = await login.run(accountId, { trigger: "cli", timeoutMs: 1_500 });

    expect(result).toMatchObject({ outcome: "timeout", passwordFilled: false });
    expect(await world.vault.loadSession(accountId)).toBeNull();
    expect(await attempts()).toMatchObject([{ outcome: "timeout" }]);
    expect(await profileInUse(login.profileDir(accountId))).toBe(false);
  });

  it("fills only the email when no password is stored", async () => {
    await login.run(accountId, {
      trigger: "cli",
      timeoutMs: 1_000,
      onPageReady: async (page) => {
        expect(await page.inputValue(LOGIN_FIELDS.email)).toBe(EMAIL);
        expect(await page.inputValue(LOGIN_FIELDS.password)).toBe("");
      },
    });
  });

  it("stops when cancelled, and records it", async () => {
    const controller = new AbortController();
    const result = await login.run(accountId, {
      trigger: "cli",
      timeoutMs: 30_000,
      signal: controller.signal,
      onPageReady: () => void sleep(300).then(() => controller.abort()),
    });
    expect(result.outcome).toBe("aborted");
    expect(result.durationMs).toBeLessThan(10_000);
    expect(await attempts()).toMatchObject([{ outcome: "aborted" }]);
  });

  it("blocks navigating the window away from the portal", async () => {
    let blocked: unknown;
    await login.run(accountId, {
      trigger: "cli",
      timeoutMs: 1_000,
      onPageReady: async (page) => {
        blocked = await page.goto("https://example.com/").catch((error: Error) => error);
      },
    });
    expect(String(blocked)).toContain("ERR_BLOCKED_BY_CLIENT");
    expect(world.log.lines).toContain("Login browser: blocked a navigation to example.com");
  });

  it("refuses a second window on the same profile, without recording an attempt", async () => {
    const dir = login.profileDir(accountId);
    await fs.mkdir(dir, { recursive: true });
    await fs.symlink(`${os.hostname()}-${process.pid}`, path.join(dir, "SingletonLock"));

    await expect(login.run(accountId, { trigger: "cli" })).rejects.toBeInstanceOf(ProfileInUseError);
    expect(await attempts()).toEqual([]);
  });
});

describe("login browser helpers", () => {
  it("allows the portal and its subdomains only", () => {
    expect(isPortalUrl("https://zdrofit.pl/zajecia", "zdrofit.pl")).toBe(true);
    expect(isPortalUrl("https://www.zdrofit.pl/", "zdrofit.pl")).toBe(true);
    expect(isPortalUrl("https://zdrofit.pl.evil.example/", "zdrofit.pl")).toBe(false);
    expect(isPortalUrl("https://accounts.google.com/", "zdrofit.pl")).toBe(false);
    expect(isPortalUrl("file:///etc/passwd", "zdrofit.pl")).toBe(false);
  });

  it("treats a lock left by a dead process as stale", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zdrofibot-lock-"));
    await fs.symlink(`${os.hostname()}-999999999`, path.join(dir, "SingletonLock"));
    expect(await profileInUse(dir)).toBe(false);
    await fs.rm(dir, { recursive: true });
  });

  it("keeps the profile's other preferences when locking it down", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zdrofibot-prefs-"));
    await fs.mkdir(path.join(dir, "Default"));
    await fs.writeFile(path.join(dir, "Default", "Preferences"), JSON.stringify({ intl: { accept_languages: "pl" }, profile: { name: "x" } }));
    await lockDownProfile(dir);
    const preferences = JSON.parse(await fs.readFile(path.join(dir, "Default", "Preferences"), "utf8"));
    expect(preferences).toEqual({
      intl: { accept_languages: "pl" },
      profile: { name: "x", password_manager_enabled: false },
      credentials_enable_service: false,
    });
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    await fs.rm(dir, { recursive: true });
  });
});
