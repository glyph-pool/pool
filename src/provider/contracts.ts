import { z } from "zod";

const int = z.number().int();
const nonNegativeInt = int.nonnegative();
const hex64 = z.string().regex(/^[0-9a-fA-F]{64}$/);
const identity = z.string().length(60);
const timestamp = z.string();

/**
 * Provider solution reference. The provider assigns it; the format is opaque,
 * so only bounded length is enforced here. `solutionVerdictSchema.dedupId`,
 * `solutionReceiptSchema.dedupId` and lookup inputs must agree or the receipt
 * lookup for a verdict reference could fail locally.
 */
export const solutionDedupIdSchema = z.string().min(1).max(128);
export type SolutionDedupId = z.infer<typeof solutionDedupIdSchema>;

export const serviceStatusSchema = z.object({
  mode: z.enum(["live", "standalone"]),
  epoch: int.optional(),
  tick: int.optional(),
  nodesConfigured: int.optional(),
  nodesHealthy: int.optional(),
  snapshotTakenAt: timestamp.optional(),
  $schema: z.string().optional(),
});
export type ServiceStatus = z.infer<typeof serviceStatusSchema>;

export const tenantSchema = z.object({
  tenant: z.string(),
  float: nonNegativeInt,
  source: z.enum(["tenant", "default"]),
  $schema: z.string().optional(),
});
export type Tenant = z.infer<typeof tenantSchema>;

export const partnerIdentitySchema = z.object({
  identity,
  pool: z.string(),
  stage: z.string(),
  node: z.string().nullable(),
  live: z.boolean(),
  qualified: z.boolean(),
  inscribedThisEpoch: nonNegativeInt,
  issuedAt: z.string().nullable(),
});
export type PartnerIdentity = z.infer<typeof partnerIdentitySchema>;

export const computorsMineSchema = z.object({
  partner: z.string(),
  pools: z.array(z.string()).nullable(),
  epoch: nonNegativeInt,
  qualifiedIndexed: z.boolean(),
  count: nonNegativeInt,
  identities: z.array(partnerIdentitySchema).nullable(),
  note: z.string(),
  $schema: z.string().optional(),
});
export type ComputorsMine = z.infer<typeof computorsMineSchema>;

export const poolAssignmentSeedSchema = z.object({
  id: identity,
  alias: z.string(),
  tenant: z.string(),
  identity,
  publicKey: z.string(),
  shouldMineFor: z.boolean(),
  live: z.boolean(),
  node: z.string(),
  priority: nonNegativeInt,
  qualified: z.boolean(),
  effectiveBcScore: int,
});
export type PoolAssignmentSeed = z.infer<typeof poolAssignmentSeedSchema>;

export const assignmentsSchema = z.object({
  epoch: nonNegativeInt,
  qualifiedIndexed: z.boolean(),
  miningLimit: nonNegativeInt,
  tenant: z.string(),
  wallets: z.array(z.string()).nullable(),
  seeds: z.array(poolAssignmentSeedSchema).nullable(),
  $schema: z.string().optional(),
});
export type Assignments = z.infer<typeof assignmentsSchema>;

export const antNonceRulesSchema = z.object({
  modeMin: nonNegativeInt,
  modeMax: nonNegativeInt,
  lMask: nonNegativeInt,
  algoByte: nonNegativeInt,
  lMin: nonNegativeInt,
  lMax: nonNegativeInt,
  kMin: nonNegativeInt,
  kMax: nonNegativeInt,
});
export type AntNonceRules = z.infer<typeof antNonceRulesSchema>;

export const antPhaseSchema = z.object({
  name: z.enum(["preparing", "awaiting_anchor", "mining"]),
  epoch: nonNegativeInt,
  missing: z.array(z.string()).nullable(),
  seedsDisagree: z.boolean(),
  prepare: z.string(),
  initialTick: nonNegativeInt.optional(),
  firstAnchorTick: nonNegativeInt.optional(),
  latestAnchorTick: nonNegativeInt.optional(),
  firstAnchorAt: timestamp.optional(),
  taskAt: timestamp.optional(),
  seedConfirmedAt: timestamp.optional(),
  haltedSince: timestamp.optional(),
  tickingSince: timestamp.optional(),
});
export type AntPhase = z.infer<typeof antPhaseSchema>;

export const antContextSchema = z.object({
  mode: z.literal("live"),
  networkEpoch: nonNegativeInt,
  activatesAtEpoch: nonNegativeInt,
  epoch: nonNegativeInt,
  tick: nonNegativeInt,
  initialTick: nonNegativeInt.optional(),
  spectrumDigest: hex64,
  topologyHash: hex64,
  dataHash: hex64,
  threshold: nonNegativeInt,
  freshnessWindowTicks: nonNegativeInt,
  solutionCount: nonNegativeInt,
  freeAnnSlots: nonNegativeInt,
  maxChildrenPerParent: nonNegativeInt,
  nonceRules: antNonceRulesSchema,
  advanceThreshold: nonNegativeInt,
  populationThreshold: nonNegativeInt,
  phase: antPhaseSchema.optional(),
  $schema: z.string().optional(),
});
export type AntContext = z.infer<typeof antContextSchema>;

export const antAnchorSchema = z
  .object({
    mode: z.literal("live"),
    epoch: nonNegativeInt,
    status: z.enum(["ok", "not_found", "awaiting_first_anchor", "other_epoch"]),
    tick: nonNegativeInt.optional(),
    digest: hex64.optional(),
    $schema: z.string().optional(),
  })
  .superRefine((value, context) => {
    if (value.status !== "ok") {
      return;
    }
    if (value.tick === undefined) {
      context.addIssue({ code: "custom", path: ["tick"], message: "required when status is ok" });
    }
    if (value.digest === undefined) {
      context.addIssue({
        code: "custom",
        path: ["digest"],
        message: "required when status is ok",
      });
    }
  });
export type AntAnchor = z.infer<typeof antAnchorSchema>;

export const antTaskDataSchema = z
  .object({
    mode: z.literal("live"),
    epoch: nonNegativeInt,
    tick: nonNegativeInt,
    anchorTick: nonNegativeInt,
    valid: z.boolean(),
    baseHour: nonNegativeInt.optional(),
    shiftLimit: nonNegativeInt.optional(),
    targets: z.string().optional(),
    reason: z.literal("anchor_before_epoch").optional(),
    $schema: z.string().optional(),
  })
  .superRefine((value, context) => {
    if (!value.valid) {
      return;
    }
    if (value.shiftLimit === undefined) {
      context.addIssue({ code: "custom", path: ["shiftLimit"], message: "required when valid" });
    }
    if (value.baseHour === undefined) {
      context.addIssue({ code: "custom", path: ["baseHour"], message: "required when valid" });
    }
    if (value.targets === undefined) {
      context.addIssue({ code: "custom", path: ["targets"], message: "required when valid" });
      return;
    }
    if (!/^[01]*$/.test(value.targets)) {
      context.addIssue({ code: "custom", path: ["targets"], message: "must contain only 0 and 1" });
    }
    if (value.shiftLimit !== undefined && value.targets.length !== 8_760 + value.shiftLimit) {
      context.addIssue({
        code: "custom",
        path: ["targets"],
        message: "length must equal 8760 + shiftLimit",
      });
    }
  });
export type AntTaskData = z.infer<typeof antTaskDataSchema>;

export const antRootAnnSchema = z
  .object({
    mode: z.literal("live"),
    identity,
    epoch: nonNegativeInt,
    status: z.literal("ok"),
    annBytes: nonNegativeInt,
    annHex: z.string(),
    rootRecordScore: nonNegativeInt,
    rootRecordShift: nonNegativeInt,
    $schema: z.string().optional(),
  })
  .superRefine((value, context) => {
    if (!/^[0-9a-fA-F]*$/.test(value.annHex)) {
      context.addIssue({ code: "custom", path: ["annHex"], message: "must be hexadecimal" });
    }
    if (value.annHex.length !== value.annBytes * 2) {
      context.addIssue({
        code: "custom",
        path: ["annHex"],
        message: "length must equal annBytes * 2",
      });
    }
  });
export type AntRootAnn = z.infer<typeof antRootAnnSchema>;

export const antParentAnnSchema = z
  .object({
    mode: z.literal("live"),
    parentTick: nonNegativeInt,
    parentIndex: nonNegativeInt,
    epoch: nonNegativeInt,
    status: z.enum(["ok", "not_found", "is_root"]),
    annBytes: nonNegativeInt.optional(),
    annHex: z.string().optional(),
    $schema: z.string().optional(),
  })
  .superRefine((value, context) => {
    if (value.status !== "ok") {
      return;
    }
    if (value.annBytes === undefined) {
      context.addIssue({ code: "custom", path: ["annBytes"], message: "required when ok" });
    }
    if (value.annHex === undefined) {
      context.addIssue({ code: "custom", path: ["annHex"], message: "required when ok" });
      return;
    }
    if (!/^[0-9a-fA-F]*$/.test(value.annHex)) {
      context.addIssue({ code: "custom", path: ["annHex"], message: "must be hexadecimal" });
    }
    if (value.annBytes !== undefined && value.annHex.length !== value.annBytes * 2) {
      context.addIssue({
        code: "custom",
        path: ["annHex"],
        message: "length must equal annBytes * 2",
      });
    }
  });
export type AntParentAnn = z.infer<typeof antParentAnnSchema>;

export const antTreeNodeSchema = z.object({
  selfTick: nonNegativeInt,
  selfIndex: nonNegativeInt,
  parentTick: nonNegativeInt,
  parentIndex: nonNegativeInt,
  score: nonNegativeInt,
  shift: nonNegativeInt,
  childCount: nonNegativeInt,
  anchorTick: nonNegativeInt,
  depth: nonNegativeInt,
  nonce: z.string().refine((value) => value === "" || /^[0-9a-fA-F]{64}$/.test(value), {
    message: "must be empty or 64 hexadecimal characters",
  }),
});
export type AntTreeNode = z.infer<typeof antTreeNodeSchema>;

export const antTreeSchema = z.object({
  mode: z.literal("live"),
  identity,
  epoch: nonNegativeInt,
  tick: nonNegativeInt,
  count: nonNegativeInt,
  nextCursor: nonNegativeInt.nullable(),
  nodes: z.array(antTreeNodeSchema).nullable(),
  $schema: z.string().optional(),
});
export type AntTree = z.infer<typeof antTreeSchema>;

export const predictionRulesSchema = z.object({
  threshold: nonNegativeInt,
  switchComputors: nonNegativeInt,
  switchCloseHours: nonNegativeInt,
  deadlineSeconds: nonNegativeInt,
  minCorrect: nonNegativeInt,
  maxHours: nonNegativeInt,
  accuracyOne: nonNegativeInt,
  epochEndHour: nonNegativeInt,
  coreVersion: z.string().optional(),
});
export type PredictionRules = z.infer<typeof predictionRulesSchema>;

export const predictionSchema = z.object({
  epoch: nonNegativeInt,
  observedTick: nonNegativeInt,
  observedAt: timestamp,
  networkTick: nonNegativeInt,
  baseHour: nonNegativeInt,
  nextHour: nonNegativeInt,
  switched: z.boolean(),
  switchTick: nonNegativeInt.nullable(),
  switchFirstHour: nonNegativeInt.nullable(),
  firstOpenHour: nonNegativeInt,
  computorsQualified: nonNegativeInt,
  qualified: nonNegativeInt,
  rules: predictionRulesSchema.nullable(),
  $schema: z.string().optional(),
});
export type AntPrediction = z.infer<typeof predictionSchema>;

export const predictionIdentityStateSchema = z.object({
  identity,
  qualified: z.boolean(),
  nextEpochPosition: nonNegativeInt.nullable(),
  answers: z.string().optional(),
  baseHour: nonNegativeInt.optional(),
  bestError: nonNegativeInt.optional(),
  bestShift: nonNegativeInt.optional(),
  bestTick: nonNegativeInt.optional(),
  correct: nonNegativeInt.optional(),
  firstHour: nonNegativeInt.optional(),
  hours: nonNegativeInt.optional(),
  observedTick: nonNegativeInt.optional(),
  predictionKey: nonNegativeInt.optional(),
  solutionIndexInTick: nonNegativeInt.optional(),
  solutionTick: nonNegativeInt.optional(),
  updatedAt: timestamp.optional(),
});
export type PredictionIdentityState = z.infer<typeof predictionIdentityStateSchema>;

export const predictionNextEpochSchema = z.object({
  observedTick: nonNegativeInt,
  observedAt: timestamp,
});
export type PredictionNextEpoch = z.infer<typeof predictionNextEpochSchema>;

export const predictionIdentitiesSchema = z.object({
  partner: z.string(),
  epoch: nonNegativeInt,
  networkTick: nonNegativeInt,
  nextEpoch: predictionNextEpochSchema.nullable(),
  count: nonNegativeInt,
  identities: z.array(predictionIdentityStateSchema).nullable(),
  $schema: z.string().optional(),
});
export type PredictionIdentities = z.infer<typeof predictionIdentitiesSchema>;

export const predictionHourSchema = z.object({
  hours: nonNegativeInt,
  correct: nonNegativeInt,
  observedTick: nonNegativeInt,
  observedAt: timestamp,
  predictionKey: nonNegativeInt.optional(),
});
export type PredictionHour = z.infer<typeof predictionHourSchema>;

export const predictionIdentitySchema = z.object({
  epoch: nonNegativeInt,
  networkTick: nonNegativeInt,
  nextEpoch: predictionNextEpochSchema.nullable(),
  state: predictionIdentityStateSchema,
  history: z.array(predictionHourSchema).nullable(),
  $schema: z.string().optional(),
});
export type PredictionIdentity = z.infer<typeof predictionIdentitySchema>;

export const idsBatchSchema = z.object({
  label: z.string(),
  addedAt: timestamp,
  ids: nonNegativeInt,
  issued: nonNegativeInt,
  entered: nonNegativeInt,
  archived: nonNegativeInt,
});
export type IdsBatch = z.infer<typeof idsBatchSchema>;

export const idsBatchesSchema = z.object({
  partner: z.string(),
  epoch: nonNegativeInt,
  batches: z.array(idsBatchSchema).nullable(),
  $schema: z.string().optional(),
});
export type IdsBatches = z.infer<typeof idsBatchesSchema>;

export const idsBatchDetailSchema = z.object({
  partner: z.string(),
  label: z.string(),
  count: nonNegativeInt,
  identities: z.array(identity).nullable(),
  $schema: z.string().optional(),
});
export type IdsBatchDetail = z.infer<typeof idsBatchDetailSchema>;

export const balanceSchema = z.object({
  identity,
  epoch: nonNegativeInt,
  tick: nonNegativeInt,
  balance: nonNegativeInt,
  found: z.boolean(),
  $schema: z.string().optional(),
});
export type Balance = z.infer<typeof balanceSchema>;

export const antSubmitSchema = z.object({
  epoch: int.min(228),
  identity,
  parentTick: nonNegativeInt,
  parentIndex: nonNegativeInt.max(4_294_967_295),
  anchorTick: nonNegativeInt,
  claimedScore: nonNegativeInt,
  nonce: z.string().regex(/^[0-9a-fA-F]{64}$/),
});
export type AntSubmit = z.infer<typeof antSubmitSchema>;

export const solutionOnchainSchema = z.object({
  tick: nonNegativeInt,
  index: nonNegativeInt,
  depth: nonNegativeInt,
  committedSeenAt: timestamp,
});
export type SolutionOnchain = z.infer<typeof solutionOnchainSchema>;

export const solutionPublishingSchema = z.object({
  broadcasts: nonNegativeInt.nullable(),
  emptyTargets: nonNegativeInt.nullable(),
  nonemptyMisses: nonNegativeInt.nullable(),
  lastTargetTick: nonNegativeInt.nullable(),
  balanceQu: nonNegativeInt.nullable(),
  balanceTick: nonNegativeInt.nullable(),
});
export type SolutionPublishing = z.infer<typeof solutionPublishingSchema>;

export const solutionVerdictSchema = z.object({
  mode: z.literal("live"),
  dedupId: solutionDedupIdSchema,
  status: z.enum(["accepted", "rejected", "expired", "pending"]),
  verdict: z.enum([
    "accepted",
    "non_canonical",
    "duplicate",
    "bad_anchor",
    "parent_unknown",
    "unscorable",
    "claim_mismatch",
    "unacceptable",
    "expired",
    "publish_failed",
    "parent_gone",
    "publish_rejected",
    "pending",
    "unknown",
    "epoch_not_mining",
    "anchor_before_epoch",
    "parent_before_epoch",
  ]),
  verdictCode: int,
  epoch: nonNegativeInt,
  receivedTick: nonNegativeInt,
  hosted: z.boolean(),
  reason: z.string().optional(),
  retry: z.string().optional(),
  $schema: z.string().optional(),
});
export type SolutionVerdict = z.infer<typeof solutionVerdictSchema>;

export const solutionReceiptSchema = z.object({
  dedupId: solutionDedupIdSchema,
  epoch: nonNegativeInt,
  identity,
  source: z.enum(["ant-bus", "ant-direct"]),
  seed: z.string(),
  nonce: z.string().regex(/^[0-9a-fA-F]{64}$/),
  status: z.enum(["queued", "scored", "rejected", "expired"]),
  stagedAt: timestamp,
  onchain: solutionOnchainSchema.nullable(),
  computedScore: nonNegativeInt.optional(),
  computedShift: nonNegativeInt.optional(),
  postedBy: z.string().optional(),
  publishing: solutionPublishingSchema.optional(),
  rejectReason: z.string().optional(),
  scoredAt: timestamp.optional(),
  scoredBy: z.string().optional(),
  $schema: z.string().optional(),
});
export type SolutionReceipt = z.infer<typeof solutionReceiptSchema>;

export const solutionLookupInputSchema = z.object({
  dedupIds: z.array(solutionDedupIdSchema).min(1).max(256),
  withPostedBy: z.boolean().optional(),
  withPublishing: z.boolean().optional(),
});
export type SolutionLookupInput = z.infer<typeof solutionLookupInputSchema>;

export const solutionLookupSchema = z.object({
  count: nonNegativeInt,
  solutions: z.array(solutionReceiptSchema).nullable(),
  $schema: z.string().optional(),
});
export type SolutionLookup = z.infer<typeof solutionLookupSchema>;

export const metricAttestationObservationSchema = z.object({
  tenant: z.string(),
  producer: z.string(),
  id: z.string(),
});

export const metricAttestationSchema = z.object({
  observation: metricAttestationObservationSchema,
  kind: z.enum(["replay", "receipt"]),
  verifierVersion: z.string().min(1).max(200),
  result: z.enum(["pass", "fail"]),
  evidence: z.record(z.string(), z.unknown()),
});
export type MetricAttestation = z.infer<typeof metricAttestationSchema>;

export const rigAlertInputSchema = z.object({
  rig: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)?$/),
  kind: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9_]*$/),
  state: z.enum(["raise", "clear"]),
  detail: z.string().max(2_000).optional(),
});
export type RigAlertInput = z.infer<typeof rigAlertInputSchema>;

export const rigAlertSchema = z.object({
  partner: z.string(),
  rig: z.string(),
  kind: z.string(),
  state: z.string(),
  alertKey: z.string(),
  $schema: z.string().optional(),
});
export type RigAlert = z.infer<typeof rigAlertSchema>;

export const rigErrorSchema = z.object({
  rig: z.string(),
  kind: z.string(),
  detail: z.string(),
  reportedAt: timestamp,
  open: z.boolean(),
  count: nonNegativeInt,
  release: z.string().optional(),
  resolvedAt: timestamp.optional(),
});
export type RigError = z.infer<typeof rigErrorSchema>;

export const rigErrorsSchema = z.object({
  tenant: z.string(),
  rows: z.array(rigErrorSchema).nullable(),
  $schema: z.string().optional(),
});
export type RigErrors = z.infer<typeof rigErrorsSchema>;

export const rigWhoamiSchema = z.object({
  tenant: z.string(),
  scope: z.string(),
  keyId: z.string(),
  wallets: z.array(z.string()).nullable(),
  pools: z.array(z.string()).nullable(),
  $schema: z.string().optional(),
});
export type RigWhoami = z.infer<typeof rigWhoamiSchema>;

export const claimInputSchema = z.object({
  count: int.min(1).max(500),
  label: z.string().max(120).optional(),
  pool: z.string().optional(),
});
export type ClaimInput = z.infer<typeof claimInputSchema>;

export const claimSchema = z.object({
  partner: z.string(),
  pool: z.string(),
  identities: z.array(identity).nullable(),
  note: z.string(),
  $schema: z.string().optional(),
});
export type Claim = z.infer<typeof claimSchema>;

export const releaseInputSchema = z.object({
  ids: z.array(identity).min(1).max(2_000),
});
export type ReleaseInput = z.infer<typeof releaseInputSchema>;

export const releaseSchema = z.object({
  partner: z.string(),
  released: nonNegativeInt,
  workflow: z.string(),
  note: z.string(),
  $schema: z.string().optional(),
});
export type Release = z.infer<typeof releaseSchema>;

export const antEventAnchorSchema = z.object({
  epoch: nonNegativeInt,
  tick: nonNegativeInt,
  digest: hex64,
});
export type AntAnchorEvent = z.infer<typeof antEventAnchorSchema>;
