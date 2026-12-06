import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "./config.js";
import type { Log } from "./log.js";
import { SessionWorker } from "./session-worker.js";

const silent: Log = { log: () => {}, warn: () => {}, error: () => {} };

/** Enough of pg-boss for start and stop, with no tasks scheduled. */
function fakeBoss() {
  return {
    on: vi.fn(),
    start: vi.fn(async () => undefined),
    createQueue: vi.fn(async () => undefined),
    schedule: vi.fn(async () => undefined),
    work: vi.fn(async () => ""),
    stop: vi.fn(async () => undefined),
  } as unknown as ConstructorParameters<typeof SessionWorker>[0];
}

describe("SessionWorker heartbeat", () => {
  it("beats on start and on its own timer, and stops beating when stopped", async () => {
    vi.useFakeTimers();
    try {
      const beat = vi.fn(async () => undefined);
      const worker = new SessionWorker(fakeBoss(), [], null, { beat, intervalMs: 30_000 }, silent);

      await worker.start();
      expect(beat).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(beat).toHaveBeenCalledTimes(4);

      await worker.stop();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(beat).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps beating after a failed beat", async () => {
    vi.useFakeTimers();
    try {
      const errors: string[] = [];
      const beat = vi.fn().mockRejectedValueOnce(new Error("connection lost")).mockResolvedValue(undefined);
      const worker = new SessionWorker(fakeBoss(), [], null, { beat, intervalMs: 30_000 }, { ...silent, error: (m) => errors.push(m) });

      await worker.start();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(beat).toHaveBeenCalledTimes(2);
      expect(errors).toEqual(["Heartbeat failed: Error: connection lost"]);
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("session worker id", () => {
  it("ignores the fire worker's WORKER_ID, so the two never share a heartbeat row", () => {
    const env = { DATABASE_URL: "postgres://x", WORKER_ID: "fire-local" };
    expect(loadConfig(env).workerId).toMatch(/^session-/);
    expect(loadConfig({ ...env, SESSION_WORKER_ID: "session-vm" }).workerId).toBe("session-vm");
  });
});

describe("background loops", () => {
  it("starts them with the worker and waits for them on shutdown, before pg-boss stops", async () => {
    const order: string[] = [];
    const boss = fakeBoss();
    (boss.stop as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => void order.push("boss stopped"));
    const loop = {
      start: vi.fn(() => void order.push("loop started")),
      stop: vi.fn(async () => void order.push("loop stopped")),
    };
    const worker = new SessionWorker(boss, [], null, { beat: async () => undefined, intervalMs: 30_000 }, silent, [loop]);

    await worker.start();
    await worker.stop();

    expect(order).toEqual(["loop started", "loop stopped", "boss stopped"]);
  });
});

describe("phone login settings", () => {
  it("are off without a display, and keep the screen on localhost unless told otherwise", () => {
    const config = loadConfig({ DATABASE_URL: "postgres://x" });
    expect(config.loginDisplay).toBeNull();
    expect(config.vncListen).toBe("127.0.0.1:6080");
  });
});
