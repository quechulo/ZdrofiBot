-- Rows written before this column existed all came from fire workers.
ALTER TABLE "worker_heartbeats" ADD COLUMN "kind" text DEFAULT 'fire' NOT NULL;--> statement-breakpoint
ALTER TABLE "worker_heartbeats" ALTER COLUMN "kind" DROP DEFAULT;
