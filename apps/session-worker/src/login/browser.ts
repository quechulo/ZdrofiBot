import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserContext } from "playwright";

export interface LoginBrowserOptions {
  headless: boolean;
  portalOrigin: string;
  /**
   * An X display shown to a phone, such as ":99". The window then fills it in
   * kiosk mode: no address bar, tabs or menus to wander off with.
   */
  display?: { name: string; width: number; height: number };
  /** Called with the host of each blocked navigation. */
  onBlocked?: (host: string) => void;
}

export class ProfileInUseError extends Error {
  override readonly name = "ProfileInUseError";
  constructor() {
    super("A login window for this account is already open. Finish or close it first.");
  }
}

/**
 * Chromium's own lock is a symlink to "<host>-<pid>". It's stale if that process
 * is gone, and Chromium clears a stale one itself.
 */
export async function profileInUse(profileDir: string): Promise<boolean> {
  let target: string;
  try {
    target = await fs.readlink(path.join(profileDir, "SingletonLock"));
  } catch {
    return false;
  }
  const separator = target.lastIndexOf("-");
  const host = target.slice(0, separator);
  const pid = Number(target.slice(separator + 1));
  if (host !== os.hostname() || !Number.isInteger(pid)) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Turns Chromium's password manager off before launch, so the pre-filled
 * password is never saved to disk. The vault's encrypted copy is the only one.
 */
export async function lockDownProfile(profileDir: string): Promise<void> {
  await fs.mkdir(path.join(profileDir, "Default"), { recursive: true, mode: 0o700 });
  await fs.chmod(profileDir, 0o700);
  const file = path.join(profileDir, "Default", "Preferences");
  let preferences: Record<string, unknown> = {};
  try {
    preferences = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
  } catch {
    // A first launch, or a file Chromium will rewrite anyway.
  }
  preferences.credentials_enable_service = false;
  preferences.profile = { ...(preferences.profile as object | undefined), password_manager_enabled: false };
  await fs.writeFile(file, JSON.stringify(preferences), { mode: 0o600 });
}

/**
 * Launch options every login browser shares. Playwright turns Chromium's sandbox
 * off by default; here it stays on, because a stranger's page runs in it.
 */
export const CHROMIUM_LAUNCH = { chromiumSandbox: true } as const;

export function isPortalUrl(url: string, portalHost: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    return parsed.hostname === portalHost || parsed.hostname.endsWith(`.${portalHost}`);
  } catch {
    return false;
  }
}

/**
 * A headed Chromium on the account's own persistent profile, using the browser's
 * real user agent. No stealth, and nothing here ticks the captcha.
 *
 * Top-level navigations may only go to the portal. reCAPTCHA runs in iframes, so
 * it isn't affected. DevTools and chrome:// URLs need a managed policy, which the
 * server image installs (deploy/chromium-policy.json); `cli browser-check` proves it.
 */
export async function launchLoginBrowser(profileDir: string, options: LoginBrowserOptions): Promise<BrowserContext> {
  if (await profileInUse(profileDir)) throw new ProfileInUseError();
  await lockDownProfile(profileDir);
  // Loaded only when a login starts, so the worker doesn't pay for it otherwise.
  const { chromium } = await import("playwright");
  const display = options.display;
  const context = await chromium.launchPersistentContext(profileDir, {
    ...CHROMIUM_LAUNCH,
    // The managed policy applies only to a headed browser, so a phone login never runs headless.
    headless: display ? false : options.headless,
    ...(display
      ? {
          env: { ...process.env, DISPLAY: display.name },
          args: ["--kiosk", `--window-size=${display.width},${display.height}`, "--window-position=0,0"],
          // The page follows the window, which is the whole screen.
          viewport: null,
        }
      : { viewport: { width: 1280, height: 900 } }),
    // The CLI handles Ctrl+C and the worker SIGTERM, so either can clear the
    // portal's cookies before the browser closes. Playwright still kills the
    // browser if the process exits without closing it.
    handleSIGINT: false,
    handleSIGTERM: false,
  });
  const portalHost = new URL(options.portalOrigin).hostname;
  await context.route("**/*", async (route) => {
    const request = route.request();
    if (request.isNavigationRequest() && request.frame().parentFrame() === null && !isPortalUrl(request.url(), portalHost)) {
      options.onBlocked?.(new URL(request.url()).host);
      return route.abort("blockedbyclient");
    }
    return route.continue();
  });
  return context;
}
