import { Module } from "@nestjs/common";
import { DATABASE, databaseFromEnv } from "./database.js";
import { HealthController } from "./health.controller.js";
import { ReconnectController } from "./reconnect/reconnect.controller.js";
import { ReconnectService } from "./reconnect/reconnect.service.js";

@Module({
  controllers: [HealthController, ReconnectController],
  providers: [{ provide: DATABASE, useFactory: () => databaseFromEnv(process.env) }, ReconnectService],
})
export class AppModule {}
