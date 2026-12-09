CREATE TABLE "jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"epoch" bigint NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"anchor_tick" bigint NOT NULL,
	"anchor_digest" "bytea" NOT NULL,
	"seed" "bytea" NOT NULL,
	"parent_tick" bigint NOT NULL,
	"parent_index" integer NOT NULL,
	"parent_score" numeric(78, 0) NOT NULL,
	"parent_ann" "bytea" NOT NULL,
	"ann_sha256" "bytea" NOT NULL,
	"task_topology_hash" "bytea" NOT NULL,
	"task_data_hash" "bytea" NOT NULL,
	"artifact_url" text NOT NULL,
	"artifact_sha256" "bytea" NOT NULL,
	"artifact_size" bigint NOT NULL,
	"threshold_pool" numeric(78, 0) NOT NULL,
	"threshold_network" numeric(78, 0) NOT NULL,
	"nonce_min" numeric(20, 0) NOT NULL,
	"nonce_max" numeric(20, 0) NOT NULL,
	"algorithm_id" text NOT NULL,
	"algorithm_version" text NOT NULL,
	"epoch_phase" text NOT NULL,
	"epoch_starts_at" timestamp with time zone NOT NULL,
	"epoch_ends_at" timestamp with time zone NOT NULL,
	"payload_hash" "bytea" NOT NULL,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shares" (
	"id" uuid PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"user_id" text NOT NULL,
	"client_share_id" uuid NOT NULL,
	"nonce" numeric(20, 0) NOT NULL,
	"solution" "bytea" NOT NULL,
	"solution_hash" "bytea" NOT NULL,
	"score" numeric(78, 0),
	"status" text NOT NULL,
	"final" boolean DEFAULT false NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_artifacts" (
	"sha256" text PRIMARY KEY NOT NULL,
	"size_bytes" bigint NOT NULL,
	"content" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verdicts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"share_id" uuid NOT NULL,
	"stage" text NOT NULL,
	"status" text NOT NULL,
	"final" boolean NOT NULL,
	"reason_code" text,
	"score" numeric(78, 0),
	"credit" numeric(78, 0),
	"provider_status" text,
	"provider_reference" text,
	"duplicate" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shares" ADD CONSTRAINT "shares_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verdicts" ADD CONSTRAINT "verdicts_share_id_shares_id_fk" FOREIGN KEY ("share_id") REFERENCES "public"."shares"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "jobs_user_epoch_idx" ON "jobs" USING btree ("user_id","epoch");--> statement-breakpoint
CREATE INDEX "jobs_deadline_idx" ON "jobs" USING btree ("deadline_at");--> statement-breakpoint
CREATE UNIQUE INDEX "shares_user_client_share_unique" ON "shares" USING btree ("user_id","client_share_id");--> statement-breakpoint
CREATE UNIQUE INDEX "shares_job_nonce_unique" ON "shares" USING btree ("job_id","nonce");--> statement-breakpoint
CREATE INDEX "shares_user_received_idx" ON "shares" USING btree ("user_id","received_at");--> statement-breakpoint
CREATE INDEX "shares_job_idx" ON "shares" USING btree ("job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "verdicts_share_stage_revision_unique" ON "verdicts" USING btree ("share_id","stage","revision");--> statement-breakpoint
CREATE INDEX "verdicts_share_created_idx" ON "verdicts" USING btree ("share_id","created_at");