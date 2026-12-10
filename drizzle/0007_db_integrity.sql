CREATE INDEX "jobs_epoch_idx" ON "jobs" USING btree ("epoch");--> statement-breakpoint
CREATE INDEX "shares_unresolved_received_idx" ON "shares" USING btree ("received_at") WHERE "shares"."final" = false;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_deadline_check" CHECK ("jobs"."deadline_at" > "jobs"."issued_at");--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_nonce_range_check" CHECK ("jobs"."nonce_max" >= "jobs"."nonce_min");--> statement-breakpoint
ALTER TABLE "shares" ADD CONSTRAINT "shares_solution_size_check" CHECK (octet_length("shares"."solution") = 32);