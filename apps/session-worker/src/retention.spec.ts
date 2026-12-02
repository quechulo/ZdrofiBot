import { recordHeartbeat, workerHeartbeats } from "@zdrofibot/db";
import { createTestDb } from "@zdrofibot/db/testing";
import { describe, expect, it } from "vitest";
import { DAY, MemoryLog } from "../test/support.js";
import { Retention } from "./retention.js";

describe("Retention", () => {
  it("drops heartbeat rows of workers silent for over a week, and keeps the rest", async () => {
    const db = await createTestDb();
    const now = new Date();
    await recordHeartbeat(db, { id: "fire-old-container", kind: "fire" }, new Date(now.getTime() - 8 * DAY));
    await recordHeartbeat(db, { id: "session-stopped", kind: "session" }, new Date(now.getTime() - 6 * DAY));
    await recordHeartbeat(db, { id: "fire-vm", kind: "fire" }, now);

    await new Retention(db, new MemoryLog()).run(now);

    const left = await db.select({ worker: workerHeartbeats.worker }).from(workerHeartbeats).orderBy(workerHeartbeats.worker);
    expect(left.map((row) => row.worker)).toEqual(["fire-vm", "session-stopped"]);
  });
});
