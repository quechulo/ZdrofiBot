import { portalAccounts, portalSessions, users, type AnyDatabase } from "@zdrofibot/db";
import { asc, eq } from "drizzle-orm";

export interface UserRow {
  id: string;
  name: string;
  /** Null for a user with no portal account yet. */
  login: string | null;
  club: string | null;
  telegramLinked: boolean;
  /** Null when no session was ever stored. */
  session: string | null;
}

/** Every user, oldest first, for `cli users`: the ids other commands take as --user. */
export async function listUsers(db: AnyDatabase): Promise<UserRow[]> {
  const rows = await db
    .select({
      id: users.id,
      name: users.displayName,
      login: portalAccounts.login,
      club: portalAccounts.homeClubSlug,
      chat: users.telegramChatId,
      session: portalSessions.state,
    })
    .from(users)
    .leftJoin(portalAccounts, eq(portalAccounts.userId, users.id))
    .leftJoin(portalSessions, eq(portalSessions.portalAccountId, portalAccounts.id))
    .orderBy(asc(users.createdAt), asc(users.id));
  return rows.map(({ chat, ...row }) => ({ ...row, telegramLinked: chat !== null }));
}
