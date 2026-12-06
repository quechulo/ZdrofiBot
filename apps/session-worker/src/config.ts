import os from "node:os";
import { keyWrapperSettings, type KeyWrapperSettings } from "@zdrofibot/crypto";
import { DEFAULT_USER_AGENT, PORTAL_ORIGIN } from "@zdrofibot/portal";

export interface SessionWorkerConfig {
  /**
   * Names this worker's heartbeat row. Not WORKER_ID: locally both workers read
   * the same .env, and sharing a row would hide one of them.
   */
  workerId: string;
  databaseUrl: string;
  /** Cloud KMS in production, a local key in development. */
  keys: KeyWrapperSettings;
  portalOrigin: string;
  userAgent: string;
  /** Without it, alerts are only logged. */
  telegramToken: string | null;
  telegramApiBase: string;
  /**
   * Where phones reach the login page, such as https://34-118-1-2.sslip.io.
   * With it, alerts and /login carry a one-time Reconnect link
   */
  publicUrl: string | null;
  /** Clubs to keep in the schedule copy besides the accounts' home clubs. */
  extraClubs: string[];
  /** One Chromium profile per account for assisted login. Outside the repo. */
  profilesDir: string;
  /** Tests only: a human can't log in to a window nobody can see. */
  loginHeadless: boolean;
  /**
   * The virtual screen for phone logins, such as ":99", set in the server image.
   * Without it, no phone logins are served.
   */
  loginDisplay: string | null;
  /** Where the phone's screen is served (noVNC and its websocket). Caddy proxies to it. */
  vncListen: string;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** The login page's cookie only works over HTTPS, and links carry no path of their own. */
function httpsOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`PUBLIC_URL is not a URL: ${value}`);
  }
  if (url.protocol !== "https:") throw new Error("PUBLIC_URL must start with https://");
  return url.origin;
}

export function loadConfig(env: NodeJS.ProcessEnv): SessionWorkerConfig {
  return {
    workerId: env.SESSION_WORKER_ID || `session-${os.hostname()}`,
    databaseUrl: required(env, "DATABASE_URL"),
    keys: keyWrapperSettings(env),
    portalOrigin: env.ZDROFIT_BASE_URL ?? PORTAL_ORIGIN,
    userAgent: env.PORTAL_USER_AGENT ?? DEFAULT_USER_AGENT,
    telegramToken: env.TELEGRAM_BOT_TOKEN || null,
    telegramApiBase: env.TELEGRAM_API_BASE ?? "https://api.telegram.org",
    publicUrl: env.PUBLIC_URL ? httpsOrigin(env.PUBLIC_URL) : null,
    extraClubs: (env.DISCOVERY_CLUBS ?? "")
      .split(",")
      .map((club) => club.trim())
      .filter(Boolean),
    // .env values aren't shell-expanded, so a leading ~ is handled here.
    profilesDir: (env.BROWSER_PROFILES_DIR || "~/.zdrofibot/profiles").replace(/^~(?=\/|$)/, os.homedir()),
    loginHeadless: env.LOGIN_HEADLESS === "1",
    loginDisplay: env.LOGIN_DISPLAY || null,
    // Localhost unless told otherwise, so nothing outside the container sees the screen by accident.
    vncListen: env.VNC_LISTEN || "127.0.0.1:6080",
  };
}
