CREATE TABLE "engine_episodes" (
	"identity" text PRIMARY KEY NOT NULL,
	"cause" text NOT NULL,
	"rung" integer DEFAULT 0 NOT NULL,
	"rung_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"best_at_start" double precision
);
--> statement-breakpoint
CREATE TABLE "engine_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL,
	"identity" text,
	"text" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "engine_identities" (
	"name" text PRIMARY KEY NOT NULL,
	"provider_identity" text NOT NULL,
	"priority" integer DEFAULT 1 NOT NULL,
	"weight" double precision DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "engine_lines" (
	"id" text PRIMARY KEY NOT NULL,
	"identity" text NOT NULL,
	"kind" text NOT NULL,
	"start" text NOT NULL,
	"tip" text NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"variant" jsonb,
	"note" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_gain_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "engine_nodes" (
	"id" text PRIMARY KEY NOT NULL,
	"identity" text NOT NULL,
	"parent" text,
	"seed" text,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" double precision NOT NULL,
	"line" text,
	"depth" integer DEFAULT 0 NOT NULL,
	"payload" text NOT NULL,
	"chain_ref" text,
	"silent_walks" bigint DEFAULT 0 NOT NULL,
	"tags" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "engine_plans" (
	"id" text PRIMARY KEY NOT NULL,
	"identity" text NOT NULL,
	"start" text NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"predicted" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"final" double precision,
	"state" text DEFAULT 'stashed' NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "engine_workers" (
	"rig_id" text PRIMARY KEY NOT NULL,
	"lane" text DEFAULT 'idle' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "engine_events_at_idx" ON "engine_events" USING btree ("at");--> statement-breakpoint
CREATE INDEX "engine_lines_identity_state_idx" ON "engine_lines" USING btree ("identity","state");--> statement-breakpoint
CREATE INDEX "engine_nodes_identity_error_idx" ON "engine_nodes" USING btree ("identity","error");--> statement-breakpoint
CREATE INDEX "engine_nodes_line_idx" ON "engine_nodes" USING btree ("line");--> statement-breakpoint
CREATE INDEX "engine_plans_state_idx" ON "engine_plans" USING btree ("state");