import fs from "node:fs";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../../", import.meta.url);
const WORKSPACE = "@zdrofibot/";
const BROWSER = /^(playwright|playwright-core|puppeteer|puppeteer-core)$/;
const BROWSER_IMPORT = /from\s+["'](playwright|puppeteer)|import\(\s*["'](playwright|puppeteer)|require\(\s*["'](playwright|puppeteer)/;

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const manifest = (path: string): Manifest =>
  JSON.parse(fs.readFileSync(new URL(`${path}/package.json`, ROOT), "utf8")) as Manifest;

/** Runtime dependencies, following workspace packages into the libs. */
function allDependencies(path: string, seen = new Set<string>()): Set<string> {
  for (const name of Object.keys(manifest(path).dependencies ?? {})) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (name.startsWith(WORKSPACE)) allDependencies(`libs/${name.slice(WORKSPACE.length)}`, seen);
  }
  return seen;
}

/** TypeScript files under a directory, recursively. */
function sourceFiles(dir: URL): URL[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return sourceFiles(new URL(`${entry.name}/`, dir));
    return entry.name.endsWith(".ts") ? [new URL(entry.name, dir)] : [];
  });
}

/**
 * Nothing may block the fire worker's event loop at T, and a browser is the
 * likeliest thing to. Playwright belongs to the session-worker only.
 */
describe("fire-worker", () => {
  it("can't reach a browser through its dependencies or the libs they pull in", () => {
    const direct = { ...manifest("apps/fire-worker").devDependencies };
    const reachable = [...allDependencies("apps/fire-worker"), ...Object.keys(direct)];
    expect(reachable.filter((name) => BROWSER.test(name))).toEqual([]);
  });

  it("imports no browser in its source", () => {
    const importing = sourceFiles(new URL("apps/fire-worker/src/", ROOT))
      .filter((file) => !file.pathname.endsWith("isolation.spec.ts"))
      .filter((file) => BROWSER_IMPORT.test(fs.readFileSync(file, "utf8")));
    expect(importing.map((file) => file.pathname)).toEqual([]);
  });
});
