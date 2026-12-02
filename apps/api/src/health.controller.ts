import { Controller, Get, Inject, Logger, ServiceUnavailableException } from "@nestjs/common";
import { DATABASE, type DatabaseHandle } from "./database.js";
import { checkWorkers, type HealthReport } from "./worker-health.js";

/** Drizzle wraps the driver's error in one that repeats the query, so log the cause. */
function reason(error: unknown): string {
  const root = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return root instanceof Error ? root.message.split("\n")[0]! : String(root);
}

export interface HealthBody {
  status: "ok" | "stale" | "database-unreachable";
  workers?: HealthReport["workers"];
}

/**
 * 200 only while both workers are beating. The uptime check watches this, so a
 * stopped worker or an unreachable database is reported as 503.
 */
@Controller()
export class HealthController {
  private readonly log = new Logger("health");

  constructor(@Inject(DATABASE) private readonly database: DatabaseHandle) {}

  @Get("healthz")
  async health(): Promise<HealthBody> {
    let report: HealthReport;
    try {
      report = await checkWorkers(this.database.db, new Date());
    } catch (error) {
      this.log.error(`Health check couldn't read the database: ${reason(error)}`);
      throw new ServiceUnavailableException({ status: "database-unreachable" } satisfies HealthBody);
    }
    const body: HealthBody = { status: report.ok ? "ok" : "stale", workers: report.workers };
    if (!report.ok) throw new ServiceUnavailableException(body);
    return body;
  }
}
