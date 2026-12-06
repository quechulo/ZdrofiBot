import { setTimeout as sleep } from "node:timers/promises";
import { loginRequests, OPEN_LOGIN_REQUEST_STATES, type AnyDatabase, type LoginRequestState } from "@zdrofibot/db";
import { and, asc, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import type { Page } from "playwright";
import { describeError, type Log } from "../log.js";
import type { AssistedLogin, LoginResult } from "./assisted-login.js";
import type { Display, DisplayStarter } from "./display.js";

export interface RemoteLoginOptions {
  startDisplay: DisplayStarter;
  screen: { width: number; height: number };
  /** How often to look for a new request. */
  pollMs?: number;
  /** Tests play the human here, once the form is filled. */
  onPageReady?: (page: Page) => void | Promise<void>;
}

interface Request {
  id: string;
  accountId: string;
  expiresAt: Date;
}

const OUTCOMES: Record<LoginResult["outcome"], LoginRequestState> = {
  ok: "connected",
  timeout: "timeout",
  aborted: "failed",
  failed: "failed",
};

/**
 * Phone logins, the session worker's half. The API opens a request when the
 * phone presses Start; this picks it up, puts the login browser on a virtual
 * screen, marks the request ready once the form is filled (the screen check
 * passes from then on), and records how it ended. One login at a time, and
 * never past the request's expiry.
 */
export class RemoteLogin {
  private readonly stopping = new AbortController();
  private loop: Promise<void> | undefined;

  constructor(
    private readonly db: AnyDatabase,
    private readonly login: Pick<AssistedLogin, "run">,
    private readonly options: RemoteLoginOptions,
    private readonly log: Log,
  ) {}

  start(): void {
    this.loop ??= this.runLoop();
  }

  /** Aborts a login in progress, which closes its browser and screen. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.loop;
  }

  private async runLoop(): Promise<void> {
    while (!this.stopping.signal.aborted) {
      try {
        await this.tick();
      } catch (error) {
        this.log.error(`Phone login: ${describeError(error)}`);
      }
      await sleep(this.options.pollMs ?? 2000, undefined, { signal: this.stopping.signal }).catch(() => undefined);
    }
  }

  /** One pass: closes requests past their expiry, then serves the oldest pending one. Returns whether it served one. */
  async tick(now = new Date()): Promise<boolean> {
    await this.db
      .update(loginRequests)
      .set({ status: "timeout", finishedAt: now })
      .where(and(inArray(loginRequests.status, OPEN_LOGIN_REQUEST_STATES), lte(loginRequests.expiresAt, now)));
    const [next] = await this.db
      .select({ id: loginRequests.id })
      .from(loginRequests)
      .where(and(eq(loginRequests.status, "pending"), isNull(loginRequests.startedAt), gt(loginRequests.expiresAt, now)))
      .orderBy(asc(loginRequests.createdAt))
      .limit(1);
    if (!next) return false;
    // Conditional, so a request is only ever served once.
    const [request] = await this.db
      .update(loginRequests)
      .set({ startedAt: now })
      .where(and(eq(loginRequests.id, next.id), isNull(loginRequests.startedAt)))
      .returning({ id: loginRequests.id, accountId: loginRequests.portalAccountId, expiresAt: loginRequests.expiresAt });
    if (!request) return false;
    await this.serve(request);
    return true;
  }

  private async serve(request: Request): Promise<void> {
    this.log.log(`Phone login for account ${request.accountId}: opening the screen`);
    let display: Display | undefined;
    let outcome: LoginRequestState = "failed";
    try {
      display = await this.options.startDisplay();
      const result = await this.login.run(request.accountId, {
        trigger: "telegram",
        timeoutMs: request.expiresAt.getTime() - Date.now(),
        signal: this.stopping.signal,
        ...(display.name ? { display: { name: display.name, ...this.options.screen } } : {}),
        onPageReady: async (page) => {
          await this.db
            .update(loginRequests)
            .set({ status: "ready" })
            .where(and(eq(loginRequests.id, request.id), eq(loginRequests.status, "pending")));
          await this.options.onPageReady?.(page);
        },
      });
      outcome = OUTCOMES[result.outcome];
      this.log.log(
        `Phone login for account ${request.accountId}: ${result.outcome} after ${Math.round(result.durationMs / 1000)} s` +
          `${result.challengeShown ? ", with a challenge" : ""}${result.check ? `, session check ${result.check}` : ""}`,
      );
    } catch (error) {
      this.log.error(`Phone login for account ${request.accountId} failed: ${describeError(error)}`);
    } finally {
      // The screen goes first, so nothing is reachable once the request is closed.
      await display?.stop().catch((error: unknown) => this.log.warn(`Phone login: stopping the screen failed: ${describeError(error)}`));
      await this.db.update(loginRequests).set({ status: outcome, finishedAt: new Date() }).where(eq(loginRequests.id, request.id));
    }
  }
}
