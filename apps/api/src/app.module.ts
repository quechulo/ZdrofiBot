import { Module } from "@nestjs/common";
import { DATABASE, databaseFromEnv } from "./database.js";
import { HealthController } from "./health.controller.js";

@Module({
  controllers: [HealthController],
  providers: [{ provide: DATABASE, useFactory: () => databaseFromEnv(process.env) }],
})
export class AppModule {}
