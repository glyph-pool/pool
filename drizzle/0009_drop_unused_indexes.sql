DROP INDEX IF EXISTS "provider_identity_leases_rig_epoch_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "provider_identity_leases_expires_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "provider_job_identities_rig_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "provider_submissions_job_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "identity_bindings_user_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "ledger_accounts_owner_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "ledger_audit_events_target_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "ledger_audit_events_actor_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "ledger_transactions_epoch_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "ledger_transactions_created_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "share_credit_batches_epoch_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "share_credits_identity_epoch_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "jobs_user_epoch_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "shares_job_nonce_idx";