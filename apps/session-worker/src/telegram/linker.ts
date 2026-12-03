import crypto from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { portalAccounts, telegramLinkCodes, users, type AnyDatabase } from "@zdrofibot/db";
import type { SessionVault } from "@zdrofibot/sessions";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { KeepAlive } from "../keep-alive.js";
import { describeError, type Log } from "../log.js";
import { DESK_LOGIN, type ReconnectLinks } from "../reconnect-links.js";
import type { TelegramClient, TelegramUpdate } from "./client.js";

const LINK_TTL_MS = 30 * 60_000;
const POLL_TIMEOUT_SECONDS = 25;
const ERROR_BACKOFF_MS = 5_000;

const hash = (code: string) => crypto.createHash("sha256").update(code).digest("hex");

export const REPLIES = {
  linked: "Linked. Alerts about your classes will arrive here. Send /login whenever you need to log in to zdrofit again.",
  invalid: "This link has expired or was already used. Create a new one.",
  other: "This bot sends alerts about your class registrations. Send /login to log in to zdrofit again.",
  notLinked: "This chat isn't linked to anyone yet. Open the link you were given first.",
  sessionWorks: "The portal session works, so there's nothing to do.",
  reconnect: "Tap Reconnect to log in to zdrofit again. The link works once, for 15 minutes.",
  atDesk: DESK_LOGIN,
};

/** What /login needs: a live check first, so a stale ACTIVE doesn't hide a dead session. */
export interface LoginCommand {
  keepAlive: Pick<KeepAlive, "checkAccount">;
  vault: Pick<SessionVault, "sessionStatus">;
  links: ReconnectLinks | null;
}

/**
 * The bot's commands. A bot can't message anyone first, so linking goes through
 * a one-time Start link: pressing Start sends "/start <code>", and the chat id
 * is stored. /login then answers a linked chat with a one-time Reconnect link.
 */
export class TelegramLinker {
  private username: string | undefined;

  constructor(
    private readonly db: AnyDatabase,
    private readonly telegram: TelegramClient,
    private readonly log: Log,
    private readonly login: LoginCommand,
  ) {}

  async createLink(userId: string, now = new Date()): Promise<string> {
    this.username ??= (await this.telegram.getMe()).username;
    // base64url fits Telegram's start parameter: up to 64 of A-Z, a-z, 0-9, _ and -.
    const code = crypto.randomBytes(24).toString("base64url");
    await this.db.insert(telegramLinkCodes).values({
      codeHash: hash(code),
      userId,
      expiresAt: new Date(now.getTime() + LINK_TTL_MS),
    });
    return `https://t.me/${this.username}?start=${code}`;
  }

  async handleUpdate(update: TelegramUpdate, now = new Date()): Promise<void> {
    const message = update.message;
    if (!message || message.chat.type !== "private") return;
    const chatId = String(message.chat.id);
    const text = message.text?.trim() ?? "";
    const code = /^\/start\s+([A-Za-z0-9_-]{1,64})$/.exec(text)?.[1];
    if (code) return this.link(chatId, code, now);
    // Telegram appends the bot's name when a command is picked from a menu.
    if (/^\/login(@\w+)?$/.test(text)) return this.offerLogin(chatId, now);
    await this.telegram.sendMessage(chatId, REPLIES.other);
  }

  private async link(chatId: string, code: string, now: Date): Promise<void> {
    const [used] = await this.db
      .update(telegramLinkCodes)
      .set({ usedAt: now })
      .where(
        and(
          eq(telegramLinkCodes.codeHash, hash(code)),
          isNull(telegramLinkCodes.usedAt),
          gt(telegramLinkCodes.expiresAt, now),
        ),
      )
      .returning({ userId: telegramLinkCodes.userId });
    if (!used) {
      await this.telegram.sendMessage(chatId, REPLIES.invalid);
      return;
    }
    await this.db.update(users).set({ telegramChatId: chatId }).where(eq(users.id, used.userId));
    this.log.log(`Telegram linked for user ${used.userId}`);
    await this.telegram.sendMessage(chatId, REPLIES.linked);
  }

  private async offerLogin(chatId: string, now: Date): Promise<void> {
    const [user] = await this.db.select({ id: users.id }).from(users).where(eq(users.telegramChatId, chatId));
    if (!user) {
      await this.telegram.sendMessage(chatId, REPLIES.notLinked);
      return;
    }
    const accounts = await this.db
      .select({ id: portalAccounts.id })
      .from(portalAccounts)
      .where(eq(portalAccounts.userId, user.id));
    for (const account of accounts) {
      await this.login.keepAlive.checkAccount(account.id, now);
      // The same rule the login page applies: only a session that isn't ACTIVE can be replaced.
      if ((await this.login.vault.sessionStatus(account.id))?.state === "ACTIVE") {
        await this.telegram.sendMessage(chatId, REPLIES.sessionWorks);
      } else if (!this.login.links) {
        await this.telegram.sendMessage(chatId, REPLIES.atDesk);
      } else {
        const url = await this.login.links(account.id, now);
        await this.telegram.sendMessage(chatId, REPLIES.reconnect, { text: "Reconnect", url });
      }
    }
  }

  /** Long-polls until the signal aborts. Offsets acknowledge updates, so each is handled once. */
  async poll(signal: AbortSignal): Promise<void> {
    let offset = 0;
    while (!signal.aborted) {
      try {
        const updates = await this.telegram.getUpdates(offset, POLL_TIMEOUT_SECONDS, signal);
        for (const update of updates) {
          offset = update.update_id + 1;
          await this.handleUpdate(update).catch((error: unknown) =>
            this.log.error(`Telegram update failed: ${describeError(error)}`),
          );
        }
      } catch (error) {
        if (signal.aborted) return;
        this.log.error(`Telegram polling failed: ${describeError(error)}`);
        await setTimeout(ERROR_BACKOFF_MS, undefined, { signal }).catch(() => undefined);
      }
    }
  }
}
