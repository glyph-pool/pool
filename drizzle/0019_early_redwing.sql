ALTER TABLE "jobs" ALTER COLUMN "parent_ann" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "rig_telemetry" ADD COLUMN "lane" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "rig_telemetry" ADD COLUMN "session_id" text;--> statement-breakpoint
-- Expand/backfill: every pre-lane row belongs to lane 0 before the key changes.
UPDATE "rig_telemetry" SET "lane" = 0 WHERE "lane" IS NULL;--> statement-breakpoint
ALTER TABLE "rig_telemetry" DROP CONSTRAINT "rig_telemetry_pkey";--> statement-breakpoint
ALTER TABLE "rig_telemetry" ADD CONSTRAINT "rig_telemetry_rig_id_lane_pk" PRIMARY KEY("rig_id","lane");--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "superseded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "grace_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "rig_telemetry_updated_at_idx" ON "rig_telemetry" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "shares_received_at_idx" ON "shares" USING btree ("received_at");--> statement-breakpoint
CREATE INDEX "task_artifacts_created_at_idx" ON "task_artifacts" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "verdicts_created_at_idx" ON "verdicts" USING btree ("created_at");
