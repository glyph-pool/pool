CREATE TABLE "account_modes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"mode" text NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_modes_subject_type_check" CHECK ("account_modes"."subject_type" in ('user', 'rig')),
	CONSTRAINT "account_modes_mode_check" CHECK ("account_modes"."mode" in ('solo', 'pplns'))
);
--> statement-breakpoint
CREATE TABLE "epoch_allocations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"revenue_epoch" integer NOT NULL,
	"work_epoch" integer NOT NULL,
	"user_id" text NOT NULL,
	"mode" text NOT NULL,
	"weight" numeric(78, 0) DEFAULT '0' NOT NULL,
	"gross_amount" numeric(38, 0) NOT NULL,
	"fee_amount" numeric(38, 0) NOT NULL,
	"net_amount" numeric(38, 0) NOT NULL,
	"ledger_txn_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "epoch_allocations_mode_check" CHECK ("epoch_allocations"."mode" in ('solo', 'pplns')),
	CONSTRAINT "epoch_allocations_net_check" CHECK ("epoch_allocations"."net_amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "identity_bindings" (
	"identity" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"rig_id" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ledger_accounts" (
	"code" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"owner_type" text,
	"owner_id" text,
	"currency" text DEFAULT 'QU' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_accounts_kind_check" CHECK ("ledger_accounts"."kind" in ('asset', 'liability', 'income', 'expense', 'equity'))
);
--> statement-breakpoint
CREATE TABLE "ledger_audit_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"request_id" text,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"txn_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"account_code" text NOT NULL,
	"debit" numeric(38, 0) DEFAULT '0' NOT NULL,
	"credit" numeric(38, 0) DEFAULT '0' NOT NULL,
	"currency" text DEFAULT 'QU' NOT NULL,
	"memo" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_entries_one_side_check" CHECK ("ledger_entries"."debit" >= 0 and "ledger_entries"."credit" >= 0 and ("ledger_entries"."debit" = 0) <> ("ledger_entries"."credit" = 0))
);
--> statement-breakpoint
CREATE TABLE "ledger_epoch_windows" (
	"revenue_epoch" integer PRIMARY KEY NOT NULL,
	"work_epoch" integer NOT NULL,
	"window_epochs" integer DEFAULT 1 NOT NULL,
	"fee_bps" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"weights_hash" text,
	"config" jsonb,
	"frozen_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_epoch_windows_status_check" CHECK ("ledger_epoch_windows"."status" in ('open', 'frozen', 'settled')),
	CONSTRAINT "ledger_epoch_windows_fee_check" CHECK ("ledger_epoch_windows"."fee_bps" between 0 and 10000),
	CONSTRAINT "ledger_epoch_windows_window_check" CHECK ("ledger_epoch_windows"."window_epochs" >= 1),
	CONSTRAINT "ledger_epoch_windows_epoch_order_check" CHECK ("ledger_epoch_windows"."revenue_epoch" > "ledger_epoch_windows"."work_epoch")
);
--> statement-breakpoint
CREATE TABLE "ledger_transactions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"epoch" integer,
	"ref_type" text,
	"ref_id" text,
	"memo" text,
	"entry_count" integer NOT NULL,
	"total" numeric(38, 0) NOT NULL,
	"reverses_txn_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payout_destinations" (
	"user_id" text PRIMARY KEY NOT NULL,
	"address" text NOT NULL,
	"status" text DEFAULT 'unverified' NOT NULL,
	"verified_by" text,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payout_destinations_status_check" CHECK ("payout_destinations"."status" in ('unverified', 'verified')),
	CONSTRAINT "payout_destinations_address_check" CHECK ("payout_destinations"."address" ~ '^[A-Z]{60}$')
);
--> statement-breakpoint
CREATE TABLE "payout_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"amount" numeric(38, 0) NOT NULL,
	"address" text NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"idempotency_key" text NOT NULL,
	"reserve_txn_id" uuid NOT NULL,
	"settle_txn_id" uuid,
	"tx_reference" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"paid_by" text,
	"paid_at" timestamp with time zone,
	"cancelled_by" text,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payout_requests_status_check" CHECK ("payout_requests"."status" in ('requested', 'approved', 'paid', 'cancelled')),
	CONSTRAINT "payout_requests_amount_check" CHECK ("payout_requests"."amount" > 0),
	CONSTRAINT "payout_requests_address_check" CHECK ("payout_requests"."address" ~ '^[A-Z]{60}$')
);
--> statement-breakpoint
CREATE TABLE "provider_parent_states" (
	"identity" text NOT NULL,
	"epoch" integer NOT NULL,
	"tick" bigint NOT NULL,
	"index" bigint NOT NULL,
	"score" numeric(78, 0),
	"shift" integer,
	"depth" integer,
	"child_count" integer,
	"anchor_tick" bigint,
	"ann_sha256" "bytea",
	"issued_children" integer DEFAULT 0 NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "provider_parent_states_identity_epoch_tick_index_pk" PRIMARY KEY("identity","epoch","tick","index")
);
--> statement-breakpoint
CREATE TABLE "revenue_settlements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"revenue_epoch" integer NOT NULL,
	"work_epoch" integer NOT NULL,
	"scope" text NOT NULL,
	"identity" text DEFAULT '' NOT NULL,
	"amount" numeric(38, 0) NOT NULL,
	"fee_bps" integer DEFAULT 0 NOT NULL,
	"source" text NOT NULL,
	"reference" text NOT NULL,
	"evidence_hash" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text DEFAULT 'recorded' NOT NULL,
	"imported_by" text,
	"ledger_txn_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "revenue_settlements_scope_check" CHECK ("revenue_settlements"."scope" in ('identity', 'epoch')),
	CONSTRAINT "revenue_settlements_status_check" CHECK ("revenue_settlements"."status" in ('recorded', 'distributed')),
	CONSTRAINT "revenue_settlements_amount_check" CHECK ("revenue_settlements"."amount" > 0),
	CONSTRAINT "revenue_settlements_fee_check" CHECK ("revenue_settlements"."fee_bps" between 0 and 10000),
	CONSTRAINT "revenue_settlements_identity_check" CHECK (("revenue_settlements"."scope" = 'epoch' and "revenue_settlements"."identity" = '') or ("revenue_settlements"."scope" = 'identity' and "revenue_settlements"."identity" <> ''))
);
--> statement-breakpoint
CREATE TABLE "share_credit_batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"work_epoch" integer NOT NULL,
	"evidence" text NOT NULL,
	"evidence_ref" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"share_set_hash" text NOT NULL,
	"share_count" integer NOT NULL,
	"credited_count" integer NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "share_credit_batches_evidence_check" CHECK ("share_credit_batches"."evidence" in ('onchain', 'epoch_close'))
);
--> statement-breakpoint
CREATE TABLE "share_credits" (
	"id" uuid PRIMARY KEY NOT NULL,
	"share_id" uuid NOT NULL,
	"job_id" text NOT NULL,
	"user_id" text NOT NULL,
	"rig_id" text,
	"identity" text NOT NULL,
	"mode" text NOT NULL,
	"work_epoch" integer NOT NULL,
	"provider_reference" text NOT NULL,
	"provider_score" numeric(78, 0) NOT NULL,
	"provider_shift" integer DEFAULT 0 NOT NULL,
	"weight" numeric(78, 0) NOT NULL,
	"formula" text NOT NULL,
	"evidence" text NOT NULL,
	"evidence_ref" text NOT NULL,
	"onchain_tick" bigint,
	"onchain_index" bigint,
	"status" text DEFAULT 'final' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "share_credits_status_check" CHECK ("share_credits"."status" in ('final', 'reversed')),
	CONSTRAINT "share_credits_evidence_check" CHECK ("share_credits"."evidence" in ('onchain', 'epoch_close')),
	CONSTRAINT "share_credits_mode_check" CHECK ("share_credits"."mode" in ('solo', 'pplns')),
	CONSTRAINT "share_credits_weight_check" CHECK ("share_credits"."weight" > 0)
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "parent_shift" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_job_identities" ADD COLUMN "parent_tick" bigint;--> statement-breakpoint
ALTER TABLE "provider_job_identities" ADD COLUMN "parent_index" bigint;--> statement-breakpoint
ALTER TABLE "provider_job_identities" ADD COLUMN "parent_shift" integer;--> statement-breakpoint
ALTER TABLE "provider_job_identities" ADD COLUMN "parent_depth" integer;--> statement-breakpoint
ALTER TABLE "provider_job_identities" ADD COLUMN "task_shift_limit" integer;--> statement-breakpoint
ALTER TABLE "provider_job_identities" ADD COLUMN "parent_ann_sha256" "bytea";--> statement-breakpoint
ALTER TABLE "shares" ADD COLUMN "shift" integer;--> statement-breakpoint
ALTER TABLE "shares" ADD COLUMN "parent_score" numeric(78, 0);--> statement-breakpoint
ALTER TABLE "shares" ADD COLUMN "parent_shift" integer;--> statement-breakpoint
ALTER TABLE "verdicts" ADD COLUMN "shift" integer;--> statement-breakpoint
ALTER TABLE "epoch_allocations" ADD CONSTRAINT "epoch_allocations_ledger_txn_id_ledger_transactions_id_fk" FOREIGN KEY ("ledger_txn_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_txn_id_ledger_transactions_id_fk" FOREIGN KEY ("txn_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_account_code_ledger_accounts_code_fk" FOREIGN KEY ("account_code") REFERENCES "public"."ledger_accounts"("code") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_requests" ADD CONSTRAINT "payout_requests_reserve_txn_id_ledger_transactions_id_fk" FOREIGN KEY ("reserve_txn_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_requests" ADD CONSTRAINT "payout_requests_settle_txn_id_ledger_transactions_id_fk" FOREIGN KEY ("settle_txn_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "revenue_settlements" ADD CONSTRAINT "revenue_settlements_ledger_txn_id_ledger_transactions_id_fk" FOREIGN KEY ("ledger_txn_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "share_credits" ADD CONSTRAINT "share_credits_share_id_shares_id_fk" FOREIGN KEY ("share_id") REFERENCES "public"."shares"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "account_modes_subject_unique" ON "account_modes" USING btree ("subject_type","subject_id");--> statement-breakpoint
CREATE UNIQUE INDEX "epoch_allocations_epoch_user_unique" ON "epoch_allocations" USING btree ("revenue_epoch","user_id");--> statement-breakpoint
CREATE INDEX "epoch_allocations_user_idx" ON "epoch_allocations" USING btree ("user_id","revenue_epoch");--> statement-breakpoint
CREATE INDEX "identity_bindings_user_idx" ON "identity_bindings" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "ledger_accounts_owner_idx" ON "ledger_accounts" USING btree ("owner_type","owner_id");--> statement-breakpoint
CREATE INDEX "ledger_audit_events_target_idx" ON "ledger_audit_events" USING btree ("target_type","target_id","created_at");--> statement-breakpoint
CREATE INDEX "ledger_audit_events_actor_idx" ON "ledger_audit_events" USING btree ("actor_id","created_at");--> statement-breakpoint
CREATE INDEX "ledger_audit_events_action_idx" ON "ledger_audit_events" USING btree ("action","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_entries_txn_seq_unique" ON "ledger_entries" USING btree ("txn_id","seq");--> statement-breakpoint
CREATE INDEX "ledger_entries_account_idx" ON "ledger_entries" USING btree ("account_code","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_transactions_idempotency_key_unique" ON "ledger_transactions" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "ledger_transactions_epoch_idx" ON "ledger_transactions" USING btree ("epoch");--> statement-breakpoint
CREATE INDEX "ledger_transactions_created_idx" ON "ledger_transactions" USING btree ("created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "payout_requests_user_idempotency_unique" ON "payout_requests" USING btree ("user_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "payout_requests_user_created_idx" ON "payout_requests" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "payout_requests_status_idx" ON "payout_requests" USING btree ("status");--> statement-breakpoint
CREATE INDEX "provider_parent_states_identity_epoch_shift_idx" ON "provider_parent_states" USING btree ("identity","epoch","shift");--> statement-breakpoint
CREATE UNIQUE INDEX "revenue_settlements_epoch_identity_unique" ON "revenue_settlements" USING btree ("revenue_epoch","identity");--> statement-breakpoint
CREATE UNIQUE INDEX "revenue_settlements_idempotency_unique" ON "revenue_settlements" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "revenue_settlements_epoch_idx" ON "revenue_settlements" USING btree ("revenue_epoch");--> statement-breakpoint
CREATE UNIQUE INDEX "share_credit_batches_idempotency_unique" ON "share_credit_batches" USING btree ("idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "share_credit_batches_evidence_unique" ON "share_credit_batches" USING btree ("work_epoch","evidence","evidence_ref");--> statement-breakpoint
CREATE INDEX "share_credit_batches_epoch_idx" ON "share_credit_batches" USING btree ("work_epoch");--> statement-breakpoint
CREATE UNIQUE INDEX "share_credits_share_unique" ON "share_credits" USING btree ("share_id");--> statement-breakpoint
CREATE INDEX "share_credits_epoch_user_idx" ON "share_credits" USING btree ("work_epoch","user_id");--> statement-breakpoint
CREATE INDEX "share_credits_identity_epoch_idx" ON "share_credits" USING btree ("identity","work_epoch");