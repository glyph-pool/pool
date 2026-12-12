CREATE TABLE IF NOT EXISTS "identity_records" (
	"identity" text NOT NULL,
	"epoch" integer NOT NULL,
	"shift" integer NOT NULL,
	"error" numeric(78, 0) NOT NULL,
	"tick" bigint NOT NULL,
	"index" bigint NOT NULL,
	"source" text NOT NULL,
	"onchain_tick" bigint,
	"onchain_index" bigint,
	"onchain_committed_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "identity_records_identity_epoch_pk" PRIMARY KEY("identity","epoch")
);
--> statement-breakpoint
-- A pre-release local database may carry an `observed_at` column instead of
-- `updated_at`; fold it in before enforcing the current shape.
ALTER TABLE "identity_records" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "identity_records" ADD COLUMN IF NOT EXISTS "onchain_tick" bigint;--> statement-breakpoint
ALTER TABLE "identity_records" ADD COLUMN IF NOT EXISTS "onchain_index" bigint;--> statement-breakpoint
ALTER TABLE "identity_records" ADD COLUMN IF NOT EXISTS "onchain_committed_at" timestamp with time zone;--> statement-breakpoint
DO $record_shape$
BEGIN
	IF EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_schema = 'public' AND table_name = 'identity_records' AND column_name = 'observed_at'
	) THEN
		EXECUTE 'UPDATE "identity_records" SET "updated_at" = "observed_at" WHERE "updated_at" IS NULL';
		EXECUTE 'ALTER TABLE "identity_records" DROP COLUMN "observed_at"';
	END IF;
	EXECUTE 'ALTER TABLE "identity_records" ALTER COLUMN "updated_at" SET NOT NULL';
END
$record_shape$;
--> statement-breakpoint
-- A pre-release database keyed the table by tick/index; the record authority is
-- one row per identity and epoch.
DO $record_pk$
DECLARE
	pk_name text;
BEGIN
	SELECT conname INTO pk_name
	FROM pg_constraint
	WHERE conrelid = 'public.identity_records'::regclass AND contype = 'p';
	IF pk_name IS NULL THEN
		EXECUTE 'ALTER TABLE "identity_records" ADD CONSTRAINT "identity_records_identity_epoch_pk" PRIMARY KEY ("identity", "epoch")';
	ELSIF pk_name <> 'identity_records_identity_epoch_pk' THEN
		EXECUTE format('ALTER TABLE "identity_records" DROP CONSTRAINT %I', pk_name);
		EXECUTE 'ALTER TABLE "identity_records" ADD CONSTRAINT "identity_records_identity_epoch_pk" PRIMARY KEY ("identity", "epoch")';
	END IF;
END
$record_pk$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "identity_record_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"identity" text NOT NULL,
	"epoch" integer NOT NULL,
	"shift" integer NOT NULL,
	"error" numeric(78, 0) NOT NULL,
	"tick" bigint NOT NULL,
	"index" bigint NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "identity_record_events_tuple_unique" ON "identity_record_events" USING btree ("identity","epoch","shift","error","tick","index");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "identity_record_events_created_at_idx" ON "identity_record_events" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "provider_submissions" ADD COLUMN IF NOT EXISTS "onchain_tick" bigint;--> statement-breakpoint
ALTER TABLE "provider_submissions" ADD COLUMN IF NOT EXISTS "onchain_index" bigint;--> statement-breakpoint
ALTER TABLE "provider_submissions" ADD COLUMN IF NOT EXISTS "onchain_committed_at" timestamp with time zone;
