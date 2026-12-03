import crypto from "node:crypto";
import type { AnyDatabase } from "./client.js";
import { reconnectLinks } from "./schema.js";

/** How long a reconnect link works. Once used, never again. */
export const RECONNECT_LINK_TTL_MS = 15 * 60_000;

/** 32 random bytes, base64url: fits a URL path and can't be guessed. */
export function newToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/** Tokens and tickets are stored only as this hash, so a database read can't use them. */
export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/** Stores a fresh link for the account and returns its token, the only copy. */
export async function createReconnectLink(db: AnyDatabase, portalAccountId: string, now = new Date()): Promise<string> {
  const token = newToken();
  await db.insert(reconnectLinks).values({
    tokenHash: hashToken(token),
    portalAccountId,
    createdAt: now,
    expiresAt: new Date(now.getTime() + RECONNECT_LINK_TTL_MS),
  });
  return token;
}
