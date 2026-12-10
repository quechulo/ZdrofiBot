import path from "node:path";
import { loginAttempts, portalAccounts, type AnyDatabase, type LoginOutcome } from "@zdrofibot/db";
import { classifySession, isPortalCookie, LOGIN_FIELDS, portalCookiesOnly, portalPaths } from "@zdrofibot/portal";
import type { SessionVault } from "@zdrofibot/sessions";
import { eq } from "drizzle-orm";
import type { BrowserContext, Page } from "playwright";
import type { CheckOutcome, KeepAlive } from "../keep-alive.js";
import type { Log } from "../log.js";
import { launchLoginBrowser, profileInUse, ProfileInUseError, type LoginBrowserOptions } from "./browser.js";

export interface AssistedLoginOptions {
  portalOrigin: string;
  profilesDir: string;
  headless: boolean;
  /** How often the page is checked for a finished login. */
  pollMs?: number;
}

export interface LoginRunOptions {
  trigger: "cli" | "telegram";
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Called once the form is filled. Phone logins open the screen then; tests play the human. */
  onPageReady?: (page: Page) => void | Promise<void>;
  /** Draw on this X display instead of a window here (phone logins). */
  display?: LoginBrowserOptions["display"];
}

export interface LoginResult {
  outcome: LoginOutcome;
  durationMs: number;
  challengeShown: boolean;
  passwordFilled: boolean;
  /** How plain HTTP, the fire worker's path, saw the stored session. Only after "ok". */
  check?: CheckOutcome;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const FILL_TIMEOUT_MS = 15_000;

/**
 * True while reCAPTCHA's image challenge is on screen. Copied from recon/login.mjs.
 * A string, because it runs in the page, where the DOM exists.
 */
const CHALLENGE_VISIBLE = `[...document.querySelectorAll('iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"]')]
  .some((frame) => {
    const box = frame.getBoundingClientRect();
    return box.width > 100 && box.height > 100 && getComputedStyle(frame).visibility !== "hidden";
  })`;

const firstLine = (error: unknown) =>
  (error instanceof Error ? `${error.name}: ${error.message}` : "unknown error").split("\n")[0];

/**
 * A login with a human in the loop. Opens the account's browser on the login
 * page and fills in the email and password. The human ticks the captcha, solves
 * any challenge and submits: this code never does either.
 *
 * Once the page shows a logged-in portal, the session goes straight into the
 * encrypted vault. The portal's cookies are then removed from the profile, so
 * the live session exists only in the database. Google's stay, which may mean
 * fewer challenges next time.
 */
export class AssistedLogin {
  constructor(
    private readonly db: AnyDatabase,
    private readonly vault: SessionVault,
    private readonly keepAlive: KeepAlive,
    private readonly options: AssistedLoginOptions,
    private readonly log: Log,
  ) {}

  profileDir(accountId: string): string {
    return path.join(this.options.profilesDir, accountId);
  }

  async run(accountId: string, run: LoginRunOptions): Promise<LoginResult> {
    const [account] = await this.db
      .select({ login: portalAccounts.login })
      .from(portalAccounts)
      .where(eq(portalAccounts.id, accountId));
    if (!account) throw new Error(`No portal account ${accountId}`);
    const password = await this.vault.loadPassword(accountId);
    const portalHost = new URL(this.options.portalOrigin).hostname;
    // Checked before anything is recorded: a second window isn't an attempt.
    if (await profileInUse(this.profileDir(accountId))) throw new ProfileInUseError();

    const startedAt = new Date();
    const result: LoginResult = { outcome: "failed", durationMs: 0, challengeShown: false, passwordFilled: false };
    let context: BrowserContext | undefined;
    try {
      context = await launchLoginBrowser(this.profileDir(accountId), {
        headless: this.options.headless,
        portalOrigin: this.options.portalOrigin,
        ...(run.display ? { display: run.display } : {}),
        onBlocked: (host) => this.log.warn(`Login browser: blocked a navigation to ${host}`),
      });
      let closed = false;
      context.on("close", () => (closed = true));

      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(new URL(portalPaths.loginPage, this.options.portalOrigin).href, { waitUntil: "domcontentloaded" });
      result.passwordFilled = await this.prefill(page, account.login, password);
      await run.onPageReady?.(page);

      const deadline = startedAt.getTime() + (run.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      result.outcome = "timeout";
      while (Date.now() < deadline) {
        if (run.signal?.aborted || closed || page.isClosed()) {
          result.outcome = "aborted";
          break;
        }
        try {
          result.challengeShown ||= await page.evaluate<boolean>(CHALLENGE_VISIBLE);
          const html = await page.content();
          if (classifySession({ status: 200, url: page.url(), html }) === "authenticated") {
            result.outcome = await this.store(accountId, context, portalHost, result);
            break;
          }
        } catch {
          // Navigating, or the window was just closed. The next round tells.
        }
        await new Promise((resolve) => setTimeout(resolve, this.options.pollMs ?? 1000));
      }
    } catch (error) {
      this.log.error(`Login for account ${accountId} failed: ${firstLine(error)}`);
      result.outcome = "failed";
    } finally {
      if (context) await this.closeBrowser(context, portalHost);
      result.durationMs = Date.now() - startedAt.getTime();
      await this.db.insert(loginAttempts).values({
        portalAccountId: accountId,
        trigger: run.trigger,
        startedAt,
        finishedAt: new Date(),
        outcome: result.outcome,
        challengeShown: result.challengeShown,
      });
    }
    return result;
  }

  /**
   * Sets the values on the inputs rather than typing them. The portal's dialog
   * moves focus to the email field on "load" and on every DOM change, so typing
   * (Playwright's fill) can land the password at the end of the email.
   * Errors here never include the values, only that filling failed.
   */
  private async prefill(page: Page, login: string, password: string | null): Promise<boolean> {
    try {
      await this.setField(page, LOGIN_FIELDS.email, login);
      if (!password) return false;
      await this.setField(page, LOGIN_FIELDS.password, password);
      return true;
    } catch {
      this.log.warn("Could not pre-fill the login form. Type the email and password in the window.");
      return false;
    }
  }

  /** Sets the value and fires the events typing would, then checks it stuck. */
  private async setField(page: Page, selector: string, value: string): Promise<void> {
    const field = page.locator(selector).filter({ visible: true }).first();
    await field.waitFor({ timeout: FILL_TIMEOUT_MS });
    // Runs in the page. This package has no DOM types, hence the shape spelled out.
    await field.evaluate((element, text) => {
      const input = element as unknown as { value: string; dispatchEvent(event: Event): boolean };
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }, value);
    if ((await field.inputValue()) !== value) throw new Error("The field didn't keep its value");
  }

  private async store(accountId: string, context: BrowserContext, portalHost: string, result: LoginResult): Promise<LoginOutcome> {
    const state = portalCookiesOnly(await context.storageState(), portalHost);
    if (!state) {
      this.log.error(`Login for account ${accountId}: the page looks logged in, but there's no session cookie`);
      return "failed";
    }
    await this.vault.storeLogin(accountId, state, new Date());
    result.check = await this.keepAlive.checkAccount(accountId);
    return "ok";
  }

  /** Clears the portal's cookies first, whatever happened, so no live session is left on disk. */
  private async closeBrowser(context: BrowserContext, portalHost: string): Promise<void> {
    try {
      for (const cookie of (await context.cookies()).filter((candidate) => isPortalCookie(candidate, portalHost))) {
        await context.clearCookies({ name: cookie.name, domain: cookie.domain, path: cookie.path });
      }
    } catch (error) {
      this.log.warn(`Login browser: could not clear the portal's cookies: ${firstLine(error)}`);
    }
    await context.close().catch(() => undefined);
  }
}
