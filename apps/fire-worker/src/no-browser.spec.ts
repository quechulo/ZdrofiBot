import fs from "node:fs";
import { describe, expect, it } from "vitest";

const here = (path: string) => new URL(path, import.meta.url);

/** Files under a directory, recursively. */
function files(dir: URL): URL[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const url = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir);
    return entry.isDirectory() ? files(url) : [url];
  });
}

/**
 * Nothing may block the fire worker's event loop at T, and a browser is the
 * likeliest thing to. Playwright belongs to the session-worker only.
 */
describe("fire-worker", () => {
  it("depends on no browser", () => {
    const manifest = JSON.parse(fs.readFileSync(here("../package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
    expect(Object.keys(dependencies).filter((name) => /playwright|puppeteer/.test(name))).toEqual([]);

    const importing = files(here("./"))
      .filter((file) => file.pathname.endsWith(".ts") && !file.pathname.endsWith("no-browser.spec.ts"))
      .filter((file) => /from\s+["'](playwright|puppeteer)|import\(\s*["'](playwright|puppeteer)/.test(fs.readFileSync(file, "utf8")));
    expect(importing.map((file) => file.pathname)).toEqual([]);
  });
});
