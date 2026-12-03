import { createReconnectLink, type AnyDatabase } from "@zdrofibot/db";

/** Makes a fresh one-time link to the phone login page for an account. */
export type ReconnectLinks = (portalAccountId: string, now?: Date) => Promise<string>;

/** Null without a public URL, as on the Mac, where logins happen at the desk. */
export function reconnectLinks(db: AnyDatabase, publicUrl: string | null): ReconnectLinks | null {
  if (!publicUrl) return null;
  return async (portalAccountId, now = new Date()) =>
    new URL(`/r/${await createReconnectLink(db, portalAccountId, now)}`, publicUrl).href;
}

/** Same words everywhere a link can't be offered. */
export const DESK_LOGIN = "Run pnpm cli login on your Mac to log in again.";
