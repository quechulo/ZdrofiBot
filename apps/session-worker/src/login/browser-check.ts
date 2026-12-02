import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CHROMIUM_LAUNCH } from "./browser.js";

/** Pages the managed policy must refuse. DevTools windows load from devtools://. */
export const LOCKED_URLS = [
  "file:///etc/passwd",
  "chrome://settings",
  "chrome://password-manager/passwords",
  "devtools://devtools/bundled/inspector.html",
];

export interface BrowserCheck {
  /** Null where it can't be told (only Linux has /proc). */
  sandboxed: boolean | null;
  /** Each locked URL, and whether the policy blocked it. */
  pages: Array<{ url: string; blocked: boolean; detail: string }>;
}

const seccompFilters = (status: string) => Number(/^Seccomp_filters:\s+(\d+)/m.exec(status)?.[1] ?? NaN);

/**
 * Linux only: every renderer runs under more seccomp filters than this process
 * does. Docker gives the whole container one filter; Chromium's sandbox adds its
 * own to each renderer, and --no-sandbox would skip that.
 */
async function renderersSandboxed(): Promise<boolean | null> {
  if (process.platform !== "linux") return null;
  const own = seccompFilters(await fs.readFile("/proc/self/status", "utf8"));
  const renderers: number[] = [];
  for (const pid of await fs.readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const cmdline = await fs.readFile(`/proc/${pid}/cmdline`, "utf8");
      if (!cmdline.includes("--type=renderer")) continue;
      if (cmdline.includes("--no-sandbox")) return false;
      renderers.push(seccompFilters(await fs.readFile(`/proc/${pid}/status`, "utf8")));
    } catch {
      // The process ended while we looked.
    }
  }
  return renderers.length > 0 && renderers.every((filters) => filters > own);
}

/**
 * Starts Chromium headed, as a login does, and tries the pages the managed policy
 * must refuse, each in a fresh tab. Headless Chromium ignores managed policy, so
 * a headless pass would prove nothing. Passes only in the server image.
 */
export async function checkBrowser(): Promise<BrowserCheck> {
  const { chromium } = await import("playwright");
  // A throwaway persistent profile, as a login uses: some chrome:// pages exist only there.
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "browser-check-"));
  const context = await chromium.launchPersistentContext(profile, { ...CHROMIUM_LAUNCH, headless: false });
  try {
    const first = context.pages()[0] ?? (await context.newPage());
    await first.setContent("<p>sandbox check</p>");
    const sandboxed = await renderersSandboxed();
    const pages: BrowserCheck["pages"] = [];
    for (const url of LOCKED_URLS) {
      // A blocked chrome:// page can close the tab it was opened in.
      const page = await context.newPage();
      try {
        await page.goto(url, { timeout: 10_000 });
        pages.push({ url, blocked: false, detail: "opened" });
      } catch (error) {
        const detail = /net::(ERR_[A-Z_]+)/.exec(String(error))?.[1] ?? String(error).split("\n")[0]!;
        pages.push({ url, blocked: detail === "ERR_BLOCKED_BY_ADMINISTRATOR", detail });
      }
    }
    return { sandboxed, pages };
  } finally {
    await context.close();
    await fs.rm(profile, { recursive: true, force: true });
  }
}
