import { WORKER_KINDS, workerHeartbeats, type AnyDatabase, type WorkerKind } from "@zdrofibot/db";
import { max } from "drizzle-orm";

/** The fire worker beats every 15 s and the session worker every 30 s. */
export const STALE_AFTER_MS = 2 * 60_000;

export interface WorkerHealth {
  /** Null when no worker of this kind has ever beaten. */
  secondsSinceBeat: number | null;
  ok: boolean;
}

export interface HealthReport {
  ok: boolean;
  workers: Record<WorkerKind, WorkerHealth>;
}

/**
 * Healthy only when the newest beat of every kind is recent. Worker ids are
 * left out of the report, since this endpoint is public.
 */
export async function checkWorkers(db: AnyDatabase, now: Date): Promise<HealthReport> {
  const rows = await db
    .select({ kind: workerHeartbeats.kind, beatAt: max(workerHeartbeats.beatAt) })
    .from(workerHeartbeats)
    .groupBy(workerHeartbeats.kind);
  const newest = new Map(rows.map((row) => [row.kind, row.beatAt]));
  const workers = Object.fromEntries(
    WORKER_KINDS.map((kind) => {
      const beatAt = newest.get(kind);
      if (!beatAt) return [kind, { secondsSinceBeat: null, ok: false }];
      // A beat from a clock slightly ahead counts as fresh.
      const age = Math.max(0, now.getTime() - beatAt.getTime());
      return [kind, { secondsSinceBeat: Math.round(age / 1000), ok: age <= STALE_AFTER_MS }];
    }),
  ) as Record<WorkerKind, WorkerHealth>;
  return { ok: Object.values(workers).every((worker) => worker.ok), workers };
}
