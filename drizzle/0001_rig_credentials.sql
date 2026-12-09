CREATE TABLE "rig_rate_limits" (
	"key" text PRIMARY KEY NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rigs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"token_prefix" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"rotated_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "rigs" ADD CONSTRAINT "rigs_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "rig_rate_limits_window_start_idx" ON "rig_rate_limits" USING btree ("window_start");--> statement-breakpoint
CREATE UNIQUE INDEX "rigs_token_hash_unique" ON "rigs" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "rigs_user_id_created_at_idx" ON "rigs" USING btree ("user_id","created_at");