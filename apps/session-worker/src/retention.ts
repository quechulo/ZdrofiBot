import {
  loginRequests,
  portalActivities,
  reconnectLinks,
  registrationJobs,
  telegramLinkCodes,
  workerHeartbeats,
  type AnyDatabase,
} from "@zdrofibot/db";
import { and, lt, notExists, or, eq, isNotNull } from "drizzle-orm";
import type { Log } from "./log.js";

const DAY = 24 * 60 * 60_000;

/** Nightly: drops what nothing needs any more. Jobs and their history are kept. */
export class Retention {
  constructor(
    private readonly db: AnyDatabase,
    private readonly log: Log,
  ) {}

  async run(now = new Date()): Promise<void> {
    const codes = await this.db
      .delete(telegramLinkCodes)
      .where(
        or(
          lt(telegramLinkCodes.expiresAt, new Date(now.getTime() - DAY)),
          and(isNotNull(telegramLinkCodes.usedAt), lt(telegramLinkCodes.usedAt, new Date(now.getTime() - DAY))),
        ),
      )
      .returning({ codeHash: telegramLinkCodes.codeHash });
    // Expiry alone decides: a used link stops working anyway, and its expiry is at most 15 minutes later.
    const links = await this.db
      .delete(reconnectLinks)
      .where(lt(reconnectLinks.expiresAt, new Date(now.getTime() - DAY)))
      .returning({ tokenHash: reconnectLinks.tokenHash });
    // login_attempts keeps the history; these are only the handshake.
    const requests = await this.db
      .delete(loginRequests)
      .where(lt(loginRequests.expiresAt, new Date(now.getTime() - 7 * DAY)))
      .returning({ id: loginRequests.id });
    const classes = await this.db
      .delete(portalActivities)
      .where(
        and(
          lt(portalActivities.startsAt, new Date(now.getTime() - 30 * DAY)),
          notExists(
            this.db
              .select({ id: registrationJobs.id })
              .from(registrationJobs)
              .where(eq(registrationJobs.portalActivityId, portalActivities.id)),
          ),
        ),
      )
      .returning({ id: portalActivities.id });
    // A recreated container gets a new hostname, so its old row would stay forever.
    const workers = await this.db
      .delete(workerHeartbeats)
      .where(lt(workerHeartbeats.beatAt, new Date(now.getTime() - 7 * DAY)))
      .returning({ worker: workerHeartbeats.worker });
    this.log.log(
      `Retention: removed ${codes.length} link code(s), ${links.length} reconnect link(s), ${requests.length} login request(s), ${classes.length} old class(es) and ${workers.length} silent worker(s)`,
    );
  }
}
