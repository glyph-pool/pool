CREATE TABLE "descent_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"identity" text NOT NULL,
	"epoch" integer NOT NULL,
	"anchor_tick" integer NOT NULL,
	"parent_tick" integer NOT NULL,
	"parent_index" integer NOT NULL,
	"design_kind" text NOT NULL,
	"design_hash" text NOT NULL,
	"moves" jsonb NOT NULL,
	"nonce" text NOT NULL,
	"claimed_score" integer NOT NULL,
	"claimed_shift" integer NOT NULL,
	"provider_reference" text,
	"provider_status" text,
	"provider_verdict" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "descent_attempts_identity_epoch_design_unique" ON "descent_attempts" USING btree ("identity","epoch","design_hash");--> statement-breakpoint
CREATE INDEX "descent_attempts_identity_epoch_created_idx" ON "descent_attempts" USING btree ("identity","epoch","created_at");