import type { AnyDatabase } from "./client.js";
import { workerHeartbeats, type WorkerKind } from "./schema.js";

/** Records that a worker is alive. Each worker owns one row, keyed by its id. */
export async function recordHeartbeat(db: AnyDatabase, worker: { id: string; kind: WorkerKind }, now: Date): Promise<void> {
  await db
    .insert(workerHeartbeats)
    .values({ worker: worker.id, kind: worker.kind, beatAt: now })
    .onConflictDoUpdate({ target: workerHeartbeats.worker, set: { kind: worker.kind, beatAt: now } });
}
