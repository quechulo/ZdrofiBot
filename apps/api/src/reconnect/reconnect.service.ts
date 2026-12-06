import { Inject, Injectable } from "@nestjs/common";
import {
  hashToken,
  loginRequests,
  newToken,
  OPEN_LOGIN_REQUEST_STATES,
  portalSessions,
  reconnectLinks,
  type AnyDatabase,
  type LoginRequestState,
} from "@zdrofibot/db";
import { and, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import { DATABASE, type DatabaseHandle } from "../database.js";

/** A phone login, from pressing Start to the end of the browser. The ticket lasts as long. */
export const LOGIN_REQUEST_TTL_MS = 5 * 60_000;

/** What newToken() makes. Anything else is refused without a database read. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** What a link can do, as seen before anything is used up. */
export type LinkState = "valid" | "used" | "expired" | "all-good";

export type StartResult =
  | { status: "started"; ticket: string; expiresAt: Date }
  | { status: Exclude<LinkState, "valid"> };

export interface TicketStatus {
  status: LoginRequestState | "no-ticket";
  secondsLeft: number;
}

/**
 * The API's half of phone reconnect. It never sees the bot token, a password or
 * a session: it reads link and session state and writes login requests, which
 * the session worker picks up.
 */
@Injectable()
export class ReconnectService {
  constructor(@Inject(DATABASE) private readonly database: DatabaseHandle) {}

  private get db(): AnyDatabase {
    return this.database.db;
  }

  /** For showing the page. Reads only, so link scanners and previews can't use a link up. */
  async inspectLink(token: string, now: Date): Promise<LinkState> {
    if (!TOKEN_SHAPE.test(token)) return "expired";
    const [link] = await this.db
      .select({ accountId: reconnectLinks.portalAccountId, expiresAt: reconnectLinks.expiresAt, usedAt: reconnectLinks.usedAt })
      .from(reconnectLinks)
      .where(eq(reconnectLinks.tokenHash, hashToken(token)));
    if (!link) return "expired";
    if (link.usedAt) return "used";
    if (link.expiresAt <= now) return "expired";
    return (await this.sessionIsActive(link.accountId)) ? "all-good" : "valid";
  }

  /**
   * Uses the link up and opens the account's login request, or joins the one
   * already open, so a second tap reaches the same browser. The new ticket
   * replaces the old, so only the latest phone page sees the screen.
   */
  async start(token: string, now: Date): Promise<StartResult> {
    const state = await this.inspectLink(token, now);
    if (state !== "valid") return { status: state };
    return this.db.transaction(async (tx) => {
      // Conditional, so of two taps at once only one gets through.
      const [link] = await tx
        .update(reconnectLinks)
        .set({ usedAt: now })
        .where(and(eq(reconnectLinks.tokenHash, hashToken(token)), isNull(reconnectLinks.usedAt), gt(reconnectLinks.expiresAt, now)))
        .returning({ accountId: reconnectLinks.portalAccountId });
      if (!link) return { status: "used" as const };

      // A request past its expiry is over, even if the worker never closed it.
      await tx
        .update(loginRequests)
        .set({ status: "timeout", finishedAt: now })
        .where(
          and(
            eq(loginRequests.portalAccountId, link.accountId),
            inArray(loginRequests.status, OPEN_LOGIN_REQUEST_STATES),
            lte(loginRequests.expiresAt, now),
          ),
        );

      const ticket = newToken();
      const [request] = await tx
        .insert(loginRequests)
        .values({
          portalAccountId: link.accountId,
          ticketHash: hashToken(ticket),
          createdAt: now,
          expiresAt: new Date(now.getTime() + LOGIN_REQUEST_TTL_MS),
        })
        .onConflictDoUpdate({
          target: loginRequests.portalAccountId,
          targetWhere: sql`${loginRequests.status} in ('pending', 'ready')`,
          set: { ticketHash: sql`excluded.ticket_hash` },
        })
        .returning({ expiresAt: loginRequests.expiresAt });
      return { status: "started" as const, ticket, expiresAt: request!.expiresAt };
    });
  }

  /** The login request a ticket belongs to, as the page shows it. */
  async status(ticket: string | null, now: Date): Promise<TicketStatus> {
    const request = ticket ? await this.requestFor(ticket) : null;
    if (!request) return { status: "no-ticket", secondsLeft: 0 };
    const secondsLeft = Math.max(0, Math.round((request.expiresAt.getTime() - now.getTime()) / 1000));
    const open = (OPEN_LOGIN_REQUEST_STATES as readonly string[]).includes(request.status);
    return { status: open && secondsLeft === 0 ? "timeout" : request.status, secondsLeft: open ? secondsLeft : 0 };
  }

  /** Caddy asks this before every request to the screen: only a live ticket whose browser is ready passes. */
  async authorize(ticket: string | null, now: Date): Promise<boolean> {
    const request = ticket ? await this.requestFor(ticket) : null;
    return request?.status === "ready" && request.expiresAt > now;
  }

  private async requestFor(ticket: string) {
    if (!TOKEN_SHAPE.test(ticket)) return null;
    const [request] = await this.db
      .select({ status: loginRequests.status, expiresAt: loginRequests.expiresAt })
      .from(loginRequests)
      .where(eq(loginRequests.ticketHash, hashToken(ticket)));
    return request ?? null;
  }

  private async sessionIsActive(accountId: string): Promise<boolean> {
    const [session] = await this.db
      .select({ state: portalSessions.state })
      .from(portalSessions)
      .where(eq(portalSessions.portalAccountId, accountId));
    return session?.state === "ACTIVE";
  }
}
