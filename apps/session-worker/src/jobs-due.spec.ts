import { registrationJobs } from "@zdrofibot/db";
import { FIRE_LATE_LIMIT_MS, JOB_STATES, type JobState } from "@zdrofibot/scheduling";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { addActivity, addJob, addUser, createWorld, MINUTE, type TestWorld } from "../test/support.js";
import { jobsDue, parseWindow } from "./jobs-due.js";

describe("jobsDue (deploy.sh's busy check)", () => {
  const now = new Date("2026-12-10T10:00:00Z");
  const at = (minutes: number) => new Date(now.getTime() + minutes * MINUTE);

  /** Each job gets its own class, so any number fit in one database. */
  let nextActivity = 1;
  async function jobWith(world: TestWorld, userId: string, state: JobState, opensInMinutes: number) {
    const activityId = nextActivity++;
    await addActivity(world, activityId, at(opensInMinutes));
    const id = await addJob(world, userId, activityId, at(opensInMinutes));
    await world.db.update(registrationJobs).set({ state }).where(eq(registrationJobs.id, id));
    return id;
  }
  async function dueIds(world: TestWorld) {
    return new Set((await jobsDue(world.db, now, 10 * MINUTE)).map((job) => job.id));
  }

  it("counts a scheduled or armed job due within the window, up to its end, and not after it", async () => {
    const world = await createWorld();
    const { userId } = await addUser(world, null);
    const inside: string[] = [];
    for (const state of ["SCHEDULED", "ARMED"] as const) {
      for (const minutes of [0.5, 9, 10]) inside.push(await jobWith(world, userId, state, minutes));
    }
    const after = await jobWith(world, userId, "SCHEDULED", 10.5);
    const due = await dueIds(world);
    for (const id of inside) expect(due.has(id)).toBe(true);
    expect(due.has(after)).toBe(false);
  });

  it("counts one just past T, which the fire worker still fires, but not one past the late limit", async () => {
    const world = await createWorld();
    const { userId } = await addUser(world, null);
    const late = await jobWith(world, userId, "ARMED", -1);
    const missed = await jobWith(world, userId, "SCHEDULED", -(FIRE_LATE_LIMIT_MS / MINUTE) - 0.5);
    expect(await dueIds(world)).toEqual(new Set([late]));
    expect(missed).toBeDefined();
  });

  it("always counts a job being sent or checked, however long ago it opened", async () => {
    const world = await createWorld();
    const { userId } = await addUser(world, null);
    const firing = await jobWith(world, userId, "FIRING", -30);
    const verifying = await jobWith(world, userId, "VERIFYING", -30);
    expect(await dueIds(world)).toEqual(new Set([firing, verifying]));
  });

  it("ignores finished jobs, even ones due within the window", async () => {
    const finished = JOB_STATES.filter((state) => !["SCHEDULED", "ARMED", "FIRING", "VERIFYING"].includes(state));
    expect(finished).toEqual(["BOOKED", "WAITLISTED", "FULL", "FAILED", "MISSED", "CANCELLED"]);
    const world = await createWorld();
    const { userId } = await addUser(world, null);
    for (const state of finished) await jobWith(world, userId, state, 5);
    expect(await dueIds(world)).toEqual(new Set());
  });

  it("covers every user and names the class and account", async () => {
    const world = await createWorld();
    const first = await addUser(world, null);
    const second = await addUser(world, null);
    await addActivity(world, 1, at(3), "Joga");
    await addActivity(world, 2, at(7), "Pilates");
    await addJob(world, second.userId, 2, at(7));
    await addJob(world, first.userId, 1, at(3), "ARMED");
    const due = await jobsDue(world.db, now, 10 * MINUTE);
    expect(due.map((job) => [job.name, job.state, job.login])).toEqual([
      ["Joga", "ARMED", "x"],
      ["Pilates", "SCHEDULED", "x"],
    ]);
  });
});

describe("parseWindow", () => {
  it("reads minutes, with or without m, and seconds", () => {
    expect(parseWindow("10m")).toBe(10 * MINUTE);
    expect(parseWindow("30")).toBe(30 * MINUTE);
    expect(parseWindow("90s")).toBe(90_000);
  });

  it("rejects anything else", () => {
    for (const text of ["", "m", "-5", "1h", "10 min", "1.5m"]) expect(parseWindow(text), text).toBeNull();
  });
});
