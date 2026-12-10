import { portalActivities, portalAccounts, registrationJobs, type AnyDatabase } from "@zdrofibot/db";
import { FIRE_LATE_LIMIT_MS, IN_PROGRESS_STATES } from "@zdrofibot/scheduling";
import { and, asc, eq, gt, inArray, lte, or } from "drizzle-orm";

export interface DueJob {
  id: string;
  state: string;
  opensAt: Date;
  name: string;
  login: string;
}

/**
 * Jobs a restart could disturb, for every user: those the fire worker is
 * sending or checking now, and those that will fire within `withinMs`
 * (including ones found up to the late limit past T, which still fire).
 * deploy.sh refuses while any exist.
 */
export function jobsDue(db: AnyDatabase, now: Date, withinMs: number): Promise<DueJob[]> {
  const j = registrationJobs;
  return db
    .select({ id: j.id, state: j.state, opensAt: j.opensAt, name: portalActivities.name, login: portalAccounts.login })
    .from(j)
    .innerJoin(portalActivities, eq(portalActivities.id, j.portalActivityId))
    .innerJoin(portalAccounts, eq(portalAccounts.userId, j.userId))
    .where(
      or(
        inArray(j.state, [...IN_PROGRESS_STATES]),
        and(
          inArray(j.state, ["SCHEDULED", "ARMED"]),
          gt(j.opensAt, new Date(now.getTime() - FIRE_LATE_LIMIT_MS)),
          lte(j.opensAt, new Date(now.getTime() + withinMs)),
        ),
      ),
    )
    .orderBy(asc(j.opensAt));
}

/** "10m", "10" or "90s" to milliseconds; minutes when there's no unit. */
export function parseWindow(text: string): number | null {
  const match = /^(\d+)(m|s)?$/.exec(text.trim());
  if (!match) return null;
  return Number(match[1]) * (match[2] === "s" ? 1_000 : 60_000);
}
