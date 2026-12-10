import { users } from "@zdrofibot/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { addUser, createWorld } from "../test/support.js";
import { listUsers } from "./users.js";

describe("listUsers (cli users)", () => {
  it("lists every user with their id, login, Telegram link and session, oldest first", async () => {
    const world = await createWorld();
    const first = await addUser(world, "cookie-1");
    await world.db.update(users).set({ telegramChatId: "42", createdAt: new Date("2026-11-01T00:00:00Z") }).where(eq(users.id, first.userId));
    const second = await addUser(world, null);
    await world.db.update(users).set({ createdAt: new Date("2026-11-02T00:00:00Z") }).where(eq(users.id, second.userId));
    const [bare] = await world.db.insert(users).values({ displayName: "No account", createdAt: new Date("2026-11-03T00:00:00Z") }).returning();

    const rows = await listUsers(world.db);

    expect(rows.map((row) => row.id)).toEqual([first.userId, second.userId, bare!.id]);
    expect(rows[0]).toMatchObject({ login: "x", telegramLinked: true, session: "ACTIVE" });
    expect(rows[1]).toMatchObject({ login: "x", telegramLinked: false, session: null });
    expect(rows[2]).toMatchObject({ name: "No account", login: null, club: null, session: null });
  });
});
