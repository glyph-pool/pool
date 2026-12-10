ALTER TABLE "provider_identity_leases" ADD COLUMN "lane" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_job_identities" ADD COLUMN "lane" integer DEFAULT 0 NOT NULL;