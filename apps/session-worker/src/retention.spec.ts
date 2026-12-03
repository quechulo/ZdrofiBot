import { createReconnectLink, hashToken, loginRequests, portalAccounts, reconnectLinks, recordHeartbeat, users, workerHeartbeats } from "@zdrofibot/db";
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

  it("drops reconnect links a day past expiry and login requests a week past it", async () => {
    const db = await createTestDb();
    const now = new Date();
    const ago = (days: number) => new Date(now.getTime() - days * DAY);
    const [user] = await db.insert(users).values({ displayName: "Test" }).returning();
    const [account] = await db.insert(portalAccounts).values({ userId: user!.id, login: "x", homeClubSlug: "c" }).returning();
    await createReconnectLink(db, account!.id, ago(2));
    const fresh = await createReconnectLink(db, account!.id, ago(0.5));
    await db.insert(loginRequests).values([
      { portalAccountId: account!.id, status: "timeout", ticketHash: "old", expiresAt: ago(8) },
      { portalAccountId: account!.id, status: "connected", ticketHash: "recent", expiresAt: ago(6) },
    ]);

    await new Retention(db, new MemoryLog()).run(now);

    expect(await db.select({ tokenHash: reconnectLinks.tokenHash }).from(reconnectLinks)).toEqual([{ tokenHash: hashToken(fresh) }]);
    expect((await db.select({ ticketHash: loginRequests.ticketHash }).from(loginRequests)).map((row) => row.ticketHash)).toEqual(["recent"]);
  });
});
