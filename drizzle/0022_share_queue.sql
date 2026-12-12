-- The ported engine is gone from the schema; its seven tables are empty in
-- production and have no foreign-key dependants.
DROP TABLE IF EXISTS "engine_episodes";--> statement-breakpoint
DROP TABLE IF EXISTS "engine_events";--> statement-breakpoint
DROP TABLE IF EXISTS "engine_identities";--> statement-breakpoint
DROP TABLE IF EXISTS "engine_lines";--> statement-breakpoint
DROP TABLE IF EXISTS "engine_nodes";--> statement-breakpoint
DROP TABLE IF EXISTS "engine_plans";--> statement-breakpoint
DROP TABLE IF EXISTS "engine_workers";--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "share_queue" (
	"id" uuid PRIMARY KEY NOT NULL,
	"task" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"claim_token" uuid,
	"dead_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "share_queue_claim_idx" ON "share_queue" USING btree ("available_at") WHERE "share_queue"."dead_at" is null;
