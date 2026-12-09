CREATE TABLE "provider_identity_leases" (
	"identity" text NOT NULL,
	"epoch" integer NOT NULL,
	"rig_id" text NOT NULL,
	"user_id" text NOT NULL,
	"leased_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "provider_identity_leases_identity_epoch_pk" PRIMARY KEY("identity","epoch")
);
--> statement-breakpoint
CREATE TABLE "provider_job_identities" (
	"job_id" text PRIMARY KEY NOT NULL,
	"identity" text NOT NULL,
	"epoch" integer NOT NULL,
	"rig_id" text NOT NULL,
	"user_id" text NOT NULL,
	"anchor_tick" bigint NOT NULL,
	"pool_threshold" numeric(78, 0) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_submissions" (
	"share_id" uuid PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"identity" text NOT NULL,
	"epoch" integer NOT NULL,
	"solution_hash" "bytea" NOT NULL,
	"idempotency_key" text NOT NULL,
	"state" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"locked_until" timestamp with time zone,
	"last_error" text,
	"provider_status" text,
	"provider_verdict" text,
	"provider_reference" text,
	"provider_score" numeric(78, 0),
	"submitted_at" timestamp with time zone,
	"finalized_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "provider_job_identities" ADD CONSTRAINT "provider_job_identities_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_submissions" ADD CONSTRAINT "provider_submissions_share_id_shares_id_fk" FOREIGN KEY ("share_id") REFERENCES "public"."shares"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "provider_identity_leases_rig_epoch_idx" ON "provider_identity_leases" USING btree ("rig_id","epoch");--> statement-breakpoint
CREATE INDEX "provider_identity_leases_expires_idx" ON "provider_identity_leases" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "provider_job_identities_identity_epoch_idx" ON "provider_job_identities" USING btree ("identity","epoch");--> statement-breakpoint
CREATE INDEX "provider_job_identities_rig_idx" ON "provider_job_identities" USING btree ("rig_id");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_submissions_idempotency_key_unique" ON "provider_submissions" USING btree ("idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_submissions_solution_hash_unique" ON "provider_submissions" USING btree ("solution_hash");--> statement-breakpoint
CREATE INDEX "provider_submissions_state_next_attempt_idx" ON "provider_submissions" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "provider_submissions_job_idx" ON "provider_submissions" USING btree ("job_id");