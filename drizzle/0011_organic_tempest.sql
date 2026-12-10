CREATE TABLE "rig_telemetry" (
	"rig_id" uuid PRIMARY KEY NOT NULL,
	"epoch" integer NOT NULL,
	"sampled_at" timestamp with time zone NOT NULL,
	"window_ms" integer NOT NULL,
	"hashes_per_second" text NOT NULL,
	"devices" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "rig_telemetry" ADD CONSTRAINT "rig_telemetry_rig_id_rigs_id_fk" FOREIGN KEY ("rig_id") REFERENCES "public"."rigs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "rig_telemetry_epoch_idx" ON "rig_telemetry" USING btree ("epoch");