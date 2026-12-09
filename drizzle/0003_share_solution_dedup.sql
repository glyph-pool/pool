DROP INDEX "shares_job_nonce_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "shares_job_solution_unique" ON "shares" USING btree ("job_id","solution_hash");--> statement-breakpoint
CREATE INDEX "shares_job_nonce_idx" ON "shares" USING btree ("job_id","nonce");