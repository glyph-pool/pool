ALTER TABLE "rig_telemetry" ADD COLUMN "backend" text;--> statement-breakpoint
ALTER TABLE "rig_telemetry" ADD COLUMN "threads" integer;--> statement-breakpoint
ALTER TABLE "rig_telemetry" ADD COLUMN "job_id" text;--> statement-breakpoint
ALTER TABLE "rig_telemetry" ADD COLUMN "shares_submitted" bigint;--> statement-breakpoint
ALTER TABLE "rig_telemetry" ADD COLUMN "shares_accepted" bigint;--> statement-breakpoint
ALTER TABLE "rig_telemetry" ADD COLUMN "shares_rejected" bigint;