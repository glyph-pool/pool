CREATE TABLE "provider_assignments" (
	"identity" text NOT NULL,
	"epoch" integer NOT NULL,
	"live" boolean NOT NULL,
	"qualified" boolean NOT NULL,
	"should_mine_for" boolean NOT NULL,
	"node" text,
	"priority" integer NOT NULL,
	"effective_bc_score" bigint NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "provider_assignments_identity_epoch_pk" PRIMARY KEY("identity","epoch")
);
--> statement-breakpoint
CREATE INDEX "provider_assignments_epoch_qualified_idx" ON "provider_assignments" USING btree ("epoch","qualified");