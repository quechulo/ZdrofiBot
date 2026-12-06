import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { LOCKED_URLS } from "./browser-check.js";

const policy = JSON.parse(fs.readFileSync(new URL("../../../../deploy/chromium-policy.json", import.meta.url), "utf8")) as {
  DeveloperToolsAvailability: number;
  PasswordManagerEnabled: boolean;
  URLBlocklist: string[];
  TranslateEnabled: boolean;
};

/** The policy can only be proven inside the image (`cli browser-check`); these guard its intent. */
describe("deploy/chromium-policy.json", () => {
  it("never bans DevTools outright, which cuts Playwright off from its browser and hangs every login", () => {
    expect(policy.DeveloperToolsAvailability).not.toBe(2);
  });

  it("blocks every scheme browser-check probes, devtools:// included, so F12 opens nothing", () => {
    const schemes = LOCKED_URLS.map((url) => new URL(url).protocol);
    for (const scheme of schemes) expect(policy.URLBlocklist).toContain(`${scheme}//*`);
    expect(policy.URLBlocklist).toContain("javascript://*");
  });

  it("keeps the password manager off", () => {
    expect(policy.PasswordManagerEnabled).toBe(false);
  });

  it("keeps translation off: its popup covers the phone's screen and leads off the portal", () => {
    expect(policy.TranslateEnabled).toBe(false);
  });
});
