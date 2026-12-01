/**
 * Meridian — shared domain contracts.
 *
 * Every module (agents, integrations, orchestrator, UI) codes against these types.
 * Money is always integer US cents. Timestamps are ISO-8601 strings (UTC).
 * Changing a type here is a cross-module change: update all consumers.
 */

export type ISODate = string;
export type Cents = number;

/* ────────────────────────────── Actors & modes ───────────────────────────── */

export type AgentId =
  | "intake-agent"
  | "verification-agent"
  | "assayer-agent"
  | "payment-agent"
  | "crm-agent"
  | "comms-agent"
  | "compliance-agent"
  | "ops-agent";

/** How a step actually executed — recorded on every step and ledger event. */
export type ExecutionMode =
  | "llm" // Claude produced the reasoning/output
  | "simulated" // deterministic rules stood in for the LLM (no key, or LLM failure fallback)
  | "mock" // integration adapter ran against the in-process sandbox
  | "live" // integration adapter called the real external API
  | "human" // a person did it
  | "system"; // pure orchestration bookkeeping

export interface ActorRef {
  type: "agent" | "human" | "system";
  id: string; // AgentId, reviewer handle, or "orchestrator"/"cron"
  name?: string;
}

/* ─────────────────────────────── Policies ──────────────────────────────── */

export type LineOfBusiness = "auto" | "homeowners" | "renters" | "commercial_property";

export interface SpecialLimit {
  /** e.g. "jewelry_watches_furs" */
  category: string;
  /** Citation-ready description, e.g. "Special limit — theft of jewelry, watches, furs ($1,500)". */
  description: string;
  limitCents: Cents;
  /** Loss types the sub-limit applies to (e.g. ["theft"]). */
  perils: string[];
  /** Keywords identifying property in this category (matched against damaged items / narrative). */
  keywords: string[];
}

export interface Coverage {
  code: string; // e.g. "COLL", "COMP", "DWELL", "PERS_PROP"
  name: string;
  limitCents: Cents;
  deductibleCents: Cents;
  /** Loss types this coverage responds to, e.g. ["collision"], ["water_damage","fire"]. */
  perils: string[];
  /** Per-category sub-limits within the coverage limit (e.g. HO-3 Coverage C theft of jewelry). */
  specialLimits?: SpecialLimit[];
}

export interface PolicyExclusion {
  provision: string; // citation-ready id, e.g. "HO-3 Section I — Exclusion 1.c (Water Damage: flood)"
  description: string;
  /** Loss types / keywords that trigger this exclusion. */
  triggers: string[];
}

export interface Policy {
  policyNumber: string;
  holderName: string;
  holderEmail: string;
  holderPhone?: string;
  /** Two-letter US state of the risk — selects the regulatory profile. */
  state: string;
  lineOfBusiness: LineOfBusiness;
  effectiveDate: ISODate;
  expirationDate: ISODate;
  status: "in_force" | "lapsed" | "cancelled";
  coverages: Coverage[];
  exclusions: PolicyExclusion[];
  /** Prior claims by this insured — any policy term or prior carrier (e.g. from a loss-history report). Used for frequency checks. */
  priorClaims: { claimNumber: string; lossDate: ISODate; lossType: string; paidCents: Cents }[];
  insuredAsset?: string; // "2022 Honda Accord VIN …" / "12 Elm St, Austin TX"
}

/* ──────────────────────────────── FNOL input ─────────────────────────────── */

export type AttachmentKind = "photo" | "estimate" | "police_report" | "invoice" | "proof_of_loss" | "other";

export interface Attachment {
  name: string;
  kind: AttachmentKind;
  description?: string;
}

/** First Notice of Loss as received from any channel. `receivedAt` = "notification of claim" (MDL-902 §6A clock start). */
export interface FnolSubmission {
  channel: "web" | "email" | "phone" | "agent" | "api";
  receivedAt: ISODate;
  narrative: string;
  claimantName?: string;
  claimantEmail?: string;
  claimantPhone?: string;
  policyNumber?: string;
  lossDate?: ISODate;
  lossLocation?: string;
  estimatedLossCents?: Cents;
  attachments?: Attachment[];
  /** Optional scenario tag for demo data (e.g. "clean-auto", "suspicious-theft"). */
  scenario?: string;
}

/* ───────────────────────────── Agent outputs ─────────────────────────────── */

export interface DamagedItem {
  description: string;
  category: string;
  estimatedCents: Cents;
}

/** Produced by the intake (submission) agent. */
export interface IntakeResult {
  claimant: { name: string; email?: string; phone?: string; role: "insured" | "third_party" };
  policyNumber?: string;
  lineOfBusiness?: LineOfBusiness;
  lossDate?: ISODate;
  /** Normalized loss type, e.g. "collision", "water_damage", "theft", "fire", "wind_hail", "vandalism", "other". */
  lossType: string;
  lossLocation?: string;
  summary: string;
  damagedItems: DamagedItem[];
  estimatedLossCents: Cents;
  injuriesReported: boolean;
  policeReportNumber?: string;
  missingInformation: string[];
  /** 0..1 — how complete the FNOL is for adjudication. */
  completenessScore: number;
  /** 0..1 — agent's confidence in its own extraction. */
  confidence: number;
  extractedAt: ISODate;
  mode: ExecutionMode;
}

export interface FraudSignal {
  code: string; // e.g. "EARLY_LOSS_AFTER_INCEPTION", "NO_POLICE_REPORT_THEFT", "HIGH_FREQUENCY"
  severity: "low" | "medium" | "high";
  detail: string;
}

export interface DocumentCheck {
  check: string;
  passed: boolean;
  detail: string;
}

/** Produced by the verification agent. */
export interface VerificationResult {
  policyFound: boolean;
  policyInForceAtLoss: boolean;
  coverageMatched?: { code: string; name: string; limitCents: Cents; deductibleCents: Cents };
  covered: boolean;
  /** Exclusions that apply — any denial must cite one of these provisions (MDL-902 §7A). */
  exclusionsTriggered: { provision: string; reason: string }[];
  fraudSignals: FraudSignal[];
  /** 0..1 */
  fraudScore: number;
  duplicateOfClaimId?: string;
  documentChecks: DocumentCheck[];
  /** True when properly executed proofs of loss are on file (starts the §7A 21-day clock). */
  proofOfLossComplete: boolean;
  recommendedReserveCents: Cents;
  /** min(max(0, loss − deductible), limit) after special sub-limits; 0 when not covered. */
  recommendedPayoutCents: Cents;
  /** Special sub-limits that capped part of the loss (e.g. theft of jewelry). */
  specialLimitsApplied?: { category: string; description: string; limitCents: Cents; subjectLossCents: Cents }[];
  recommendation: "approve" | "deny" | "investigate";
  rationale: string;
  /** 0..1 */
  confidence: number;
  verifiedAt: ISODate;
  mode: ExecutionMode;
}

/* ─────────────────────── Assayer: Process Charter & grading ─────────────── */

export type StepId =
  | "intake"
  | "crm_open"
  | "acknowledge"
  | "verify"
  | "grade"
  | "human_review"
  | "decision_notice"
  | "payment"
  | "crm_settle"
  | "compliance_close";

export interface CharterControl {
  id: string; // e.g. "CTRL-ACK-15D"
  description: string;
  kind: "precondition" | "sla" | "four_eyes" | "evidence" | "segregation_of_duties";
  regulatoryRef?: string; // e.g. "NAIC MDL-902 §6A"
}

export interface CharterNode {
  id: StepId;
  label: string;
  agent: AgentId | "human";
  lane: "Intake" | "Adjudication" | "Governance" | "Settlement" | "Communications" | "Systems of Record";
  description: string;
  controls: CharterControl[];
  /** Target cycle time for the step, used by the timeliness dimension. */
  expectedDurationMins: number;
}

export interface CharterEdge {
  from: StepId;
  to: StepId;
  /** Human-readable guard, e.g. "decision ∈ {approve, adjust}". */
  condition?: string;
}

/** The governed "Process Charter": the declared process that every claim run is graded against. */
export interface ProcessCharter {
  id: string;
  version: string; // semver; bumped when a proposal is accepted
  name: string;
  description: string;
  nodes: CharterNode[];
  edges: CharterEdge[];
  updatedAt: ISODate;
  changelog: { version: string; at: ISODate; change: string; proposalId?: string }[];
}

export type GradeDimensionKey =
  | "conformance"
  | "timeliness"
  | "data_quality"
  | "decision_quality"
  | "compliance"
  | "explainability";

export interface GradeDimension {
  key: GradeDimensionKey;
  label: string;
  /** 0..100 */
  score: number;
  /** Weights across dimensions sum to 1. */
  weight: number;
  findings: string[];
}

export interface ConformanceDeviation {
  type: "missing_step" | "out_of_order" | "unexpected_step" | "control_violation" | "sla_breach" | "rework";
  step?: StepId;
  control?: string;
  detail: string;
  severity: "info" | "warning" | "critical";
}

export type LetterGrade = "A" | "B" | "C" | "D" | "F";

export interface GradeReport {
  id: string;
  stage: "pre_decision" | "final";
  gradedAt: ISODate;
  charterVersion: string;
  /** 0..100 weighted */
  overallScore: number;
  letter: LetterGrade;
  dimensions: GradeDimension[];
  deviations: ConformanceDeviation[];
  agentScores: { agent: AgentId; score: number; notes: string }[];
  /** Only meaningful for stage = pre_decision. */
  routing: { decision: "straight_through" | "human_review"; reasons: string[] };
  recommendations: string[];
  narrative: string;
  mode: ExecutionMode;
}

/** A human correction of an agent recommendation — the feedback loop into the Process Charter. */
export interface CalibrationEntry {
  id: string;
  claimId: string;
  at: ISODate;
  reviewer: string;
  agentRecommendation: { recommendation: VerificationResult["recommendation"]; payoutCents: Cents; gradeLetter?: LetterGrade };
  humanDecision: { decision: HumanDecision; payoutCents: Cents };
  agreed: boolean;
  delta: string; // human-readable description of the disagreement
  reasonCode?: string;
  proposalId?: string;
}

/**
 * Where a charter amendment came from: reviewer corrections merged by the Calibration Log, a conformance pattern,
 * a proving run filed as an impact study, or a verified finding drafted from a Sourcebook document.
 */
export type AmendmentSource = "human_correction" | "conformance_pattern" | "impact_study" | "sourcebook";

/** Sourcebook amendments only: the document, drafting run and verified quotation the amendment was filed from. */
export interface AmendmentProvenance {
  sourceId: string;
  sourceTitle: string;
  sourceSha256: string;
  draftingRunId: string;
  findingId: string;
  quote: string;
  /** Verified offsets of `quote` in SourceDocument.text. */
  start: number;
  end: number;
}

export interface CharterAmendment {
  id: string;
  createdAt: ISODate;
  source: AmendmentSource;
  title: string;
  description: string;
  targetNode?: StepId;
  /** Proposed concrete change, e.g. { addControl: {...} } or { thresholdChange: {...} }. */
  change: Record<string, unknown>;
  evidenceClaimIds: string[];
  status: "proposed" | "accepted" | "rejected";
  resolvedAt?: ISODate;
  resolvedBy?: string;
  /** Set on impact_study amendments: the proving run filed with the proposal. */
  provingRunId?: string;
  /** Set on sourcebook amendments. */
  provenance?: AmendmentProvenance;
}

/* ──────────────────────────── Human-in-the-loop ─────────────────────────── */

export type HumanDecision = "approve" | "adjust" | "deny" | "request_info";

export interface HumanReviewInput {
  reviewer: string;
  decision: HumanDecision;
  /** Required for "adjust"; optional for "approve" (defaults to recommended payout). */
  approvedPayoutCents?: Cents;
  /** Required for "deny": the specific policy provision relied on (MDL-902 §7A). */
  denialProvision?: string;
  /** Required for "request_info": what the claimant must provide. */
  infoRequested?: string[];
  notes?: string;
  reasonCode?: string;
}

export interface HumanReview {
  requestedAt: ISODate;
  reasons: string[];
  /** Historical decisions (request_info can happen before a final decision). */
  history: (HumanReviewInput & { decidedAt: ISODate })[];
  /** The final decision, once made (approve | adjust | deny). */
  final?: HumanReviewInput & { decidedAt: ISODate };
  /** Set when the review was bypassed by the straight-through policy. */
  straightThrough?: { at: ISODate; reasons: string[] };
}

/* ───────────────────────────────── Payment ──────────────────────────────── */

export type PayoutStatus = "processing" | "posted" | "failed" | "returned" | "canceled";

export interface PaymentRecord {
  rail: "stripe_global_payouts";
  mode: ExecutionMode; // "mock" | "live"
  recipientId: string;
  payoutMethodId?: string;
  outboundPaymentId: string;
  amountCents: Cents;
  currency: "usd";
  status: PayoutStatus;
  idempotencyKey: string;
  createdAt: ISODate;
  updatedAt: ISODate;
  failureReason?: string;
  statementDescriptor?: string;
  /** 1 for the first payout; incremented when a failed/returned payout is re-issued (new idempotency-key version). */
  attempt?: number;
  /** Earlier attempts that failed, were returned, or were canceled. */
  previousAttempts?: { outboundPaymentId: string; status: PayoutStatus; failureReason?: string; idempotencyKey: string; updatedAt: ISODate }[];
}

/* ─────────────────────────────── CRM (FSC) ──────────────────────────────── */

export interface CrmLinks {
  mode?: ExecutionMode; // "mock" | "live"
  accountId?: string;
  policyId?: string;
  claimId?: string;
  participantIds: string[];
  claimItemIds: string[];
  claimCoverageIds: string[];
  paymentSummaryId?: string;
  caseId?: string;
  lastSyncAt?: ISODate;
  /** Field-level warnings from describe-driven mapping (unknown fields dropped, etc.). */
  warnings: string[];
}

/* ───────────────────────────── Communications ───────────────────────────── */

export type CommunicationKind =
  | "acknowledgment"
  | "status_update"
  | "decision_acceptance"
  | "decision_denial"
  | "info_request"
  | "payment_confirmation";

export interface CommunicationRecord {
  id: string;
  claimId: string;
  kind: CommunicationKind;
  to: string;
  from: string;
  subject: string;
  bodyText: string;
  bodyHtml: string;
  sentAt: ISODate;
  provider: string; // "outbox" | "resend"
  providerMessageId: string;
  mode: ExecutionMode;
  /** e.g. ["NAIC MDL-902 §6A", "NAIC MDL-902 §6D"] */
  regulatoryRefs: string[];
  generatedBy: ExecutionMode; // "llm" | "simulated" (template)
}

/* ─────────────────────────────── Compliance ─────────────────────────────── */

export type SlaClockKey = "ack_15d" | "decision_21d" | "status_45d";

export interface SlaClock {
  key: SlaClockKey;
  label: string;
  regulatoryRef: string;
  startedAt: ISODate;
  dueAt: ISODate;
  satisfiedAt?: ISODate;
  status: "open" | "met" | "breached" | "not_applicable";
  /** For recurring clocks (status_45d): how many cycles have been satisfied. */
  cycle?: number;
  /**
   * decision_21d only: when a timely §7B "more time needed" notice (with reasons) was sent before the due date.
   * An extended clock is not breached by the 21-day deadline; the 45-day status-letter cadence governs instead.
   */
  extendedAt?: ISODate;
}

export interface ComplianceFinding {
  code: string;
  severity: "info" | "warning" | "critical";
  detail: string;
  ref?: string;
  at: ISODate;
}

export interface ComplianceState {
  jurisdiction: string; // state code
  regime: "NAIC_MDL_902";
  profileId: string; // regulatory profile used (e.g. "NAIC-MODEL")
  clocks: SlaClock[];
  proofOfLossReceivedAt?: ISODate;
  findings: ComplianceFinding[];
  attestation?: { at: ISODate; by: string; ledgerHeadHash: string; eventCount: number; passed: boolean };
}

/* ───────────────────────────── Workflow run ─────────────────────────────── */

export type StepStatus = "pending" | "running" | "waiting" | "completed" | "skipped" | "failed";

export interface StepState {
  id: StepId;
  agent: AgentId | "human";
  status: StepStatus;
  attempts: number;
  startedAt?: ISODate;
  endedAt?: ISODate;
  mode?: ExecutionMode;
  summary?: string;
  error?: string;
}

export interface WorkflowRun {
  charterVersion: string;
  steps: StepState[];
  /** Order in which steps actually executed (for conformance checking; repeats = rework). */
  trace: { step: StepId; status: StepStatus; at: ISODate }[];
}

export type ClaimStatus =
  | "received"
  | "in_progress"
  | "awaiting_human"
  | "info_requested"
  | "approved"
  | "denied"
  | "paid"
  | "closed"
  | "failed";

/** The claim file — a reconstructable record of everything that happened (MDL-902 §4). */
export interface ClaimRecord {
  id: string; // "CLM-2026-000123"
  createdAt: ISODate;
  updatedAt: ISODate;
  status: ClaimStatus;
  submission: FnolSubmission;
  intake?: IntakeResult;
  verification?: VerificationResult;
  grades: GradeReport[];
  review?: HumanReview;
  /** Final adjudication outcome, set after human_review (or straight-through). */
  decision?: { outcome: "approved" | "denied"; payoutCents: Cents; provision?: string; decidedAt: ISODate; decidedBy: ActorRef };
  payment?: PaymentRecord;
  crm: CrmLinks;
  communications: CommunicationRecord[];
  compliance: ComplianceState;
  run: WorkflowRun;
}

/* ─────────────────────────────── Audit ledger ───────────────────────────── */

export type AuditCategory =
  | "workflow"
  | "decision"
  | "communication"
  | "payment"
  | "crm"
  | "compliance"
  | "grading"
  | "llm"
  | "security"
  | "ops";

/** Append-only, SHA-256 hash-chained event. hash = sha256(prevHash + canonicalJSON(event without hash)). */
export interface AuditEvent {
  seq: number;
  id: string;
  ts: ISODate;
  claimId?: string;
  actor: ActorRef;
  action: string; // dotted verb, e.g. "step.completed", "payment.created", "email.sent"
  category: AuditCategory;
  step?: StepId;
  mode?: ExecutionMode;
  /** PII-minimized details. Never store full narratives, emails bodies, or bank details here. */
  detail: Record<string, unknown>;
  regulatoryRefs?: string[];
  prevHash: string;
  hash: string;
}

export type AuditEventInput = Omit<AuditEvent, "seq" | "id" | "ts" | "prevHash" | "hash"> & { ts?: ISODate };

export interface LedgerVerification {
  ok: boolean;
  count: number;
  headHash: string;
  brokenAtSeq?: number;
  reason?: string;
}

/* ─────────────────────────────── Ops (Vercel) ───────────────────────────── */

export interface DeploymentRecord {
  id: string;
  url: string;
  target: "preview" | "production";
  state: "QUEUED" | "BUILDING" | "READY" | "ERROR" | "CANCELED";
  createdAt: ISODate;
  readyAt?: ISODate;
  mode: ExecutionMode;
  ref?: string;
  inspectorUrl?: string;
}

export interface OpsReport {
  id: string;
  at: ISODate;
  checks: { name: string; status: "pass" | "warn" | "fail"; detail: string }[];
  deployment?: DeploymentRecord;
  summary: string;
  mode: ExecutionMode;
}

/* ─────────────────────────────── Misc views ─────────────────────────────── */

export interface IntegrationStatus {
  id: "anthropic" | "stripe" | "salesforce" | "email" | "vercel";
  label: string;
  mode: ExecutionMode; // "llm"/"simulated" for anthropic; "live"/"mock" otherwise
  configured: boolean;
  detail: string;
  missingEnv: string[];
}

export interface SlaSweepResult {
  asOf: ISODate;
  examined: number;
  statusLettersSent: { claimId: string; communicationId: string }[];
  breaches: { claimId: string; clock: SlaClockKey; dueAt: ISODate }[];
}

export interface DashboardMetrics {
  totalClaims: number;
  byStatus: Record<ClaimStatus, number>;
  straightThroughRate: number; // 0..1: straightThroughClaims / decidedClaims (0 when nothing is decided)
  straightThroughClaims: number; // decided claims the straight-through policy decided
  decidedClaims: number; // claims with a decision
  avgGradeScore: number | null;
  humanAgreementRate: number | null; // share of calibration-log entries where human agreed with agent
  slaMetRate: number | null; // met / (met + breached)
  openSlaClocks: number;
  totalPaidCents: Cents;
  ledgerOk: boolean;
}

/* ───────────── Process insights: derived read models, never authoritative ───────────── */

/** Must stay equal to THRESHOLD_KEYS in src/agents/assayer/charter.ts (asserted in tests/insights/proving-run.test.ts). */
export type RoutingThresholdKey = "routing.autoApproveLimitCents" | "routing.minGradeScore" | "routing.maxFraudScore";

/** Structurally identical to AppConfig["routing"]. */
export interface RoutingPolicy {
  mode: "always_human" | "risk_based";
  autoApproveLimitCents: Cents;
  minGradeScore: number;
  maxFraudScore: number;
}

/** A rate as counts. UI prints "hits of n"; a percentage only when n >= MIN_RATE_N (src/insights/format.ts). */
export interface Share {
  hits: number;
  n: number;
}

export interface DurationStat {
  n: number;
  medianMs: number;
  p90Ms: number;
  maxMs: number;
}

/* Proving Cohort */

export interface CohortOptions {
  seed?: number;
  waves?: 1 | 2;
  /** First N builders per wave (tests). */
  sample?: number;
}

export interface CohortStatus {
  loaded: boolean;
  /** e.g. "proving-cohort/1" */
  generator?: string;
  seed?: number;
  waves?: number;
  claims?: number;
  /** Simulated clock range. */
  dayZero?: ISODate;
  endsAt?: ISODate;
  charterVersions?: string[];
  /** Human-readable list shown in the banner. */
  plantedEffects?: string[];
  /** Duplicate / split indicators caused by shared synthetic policies. */
  crossClaimSignals?: number;
  /** Routing forced during seeding. */
  routing?: RoutingPolicy;
  notes?: string[];
}

export interface CohortResult {
  status: CohortStatus;
  claims: number;
  reviews: number;
  sweeps: number;
  payoutReversals: number;
  ledgerOk: boolean;
  elapsedMs: number;
}

/* Trace Register */

export type TraceLifecycle = "start" | "complete" | "suspend" | "skip" | "fail" | "reopen" | "info_request";

export interface TraceEvent {
  caseId: string;
  /** Ledger sequence: the only ordering key (timestamps tie on a frozen clock). */
  seq: number;
  at: ISODate;
  activity: StepId;
  lifecycle: TraceLifecycle;
  resource: string;
  resourceType: ActorRef["type"];
  mode?: ExecutionMode;
  attempt?: number;
  durationMs?: number;
}

export interface CaseAttributes {
  channel: FnolSubmission["channel"];
  /** "unknown" when absent. */
  lossType: string;
  lineOfBusiness: string;
  jurisdiction: string;
  routing: "straight_through" | "human_review" | "not_graded";
  outcome: "approved" | "denied" | "open";
  /** 0 | <=0.25 | <=0.5 | >0.5 */
  fraudBand: "none" | "low" | "elevated" | "high" | "unknown";
  payoutBand: "none" | "under_1k" | "1k_to_5k" | "over_5k";
  /** submission.scenario starts with "cohort:". */
  synthetic: boolean;
}

export interface TraceCase {
  caseId: string;
  charterVersion: string;
  closed: boolean;
  ledgerBacked: boolean;
  attributes: CaseAttributes;
}

export interface EventLog {
  cases: TraceCase[];
  events: TraceEvent[];
  degradedCaseIds: string[];
}

/* Worked Paths */

export interface PathVariant {
  /** Tokens joined with ">". */
  key: string;
  /** StepId, "human_review:auto", "human_review:human", suffix "+info" (an information request; "human_review+info" when not yet decided), suffix "~" for skipped, and a final "(open)" on a case that has not closed. */
  tokens: string[];
  cases: number;
  caseIds: string[];
  closedCases: number;
  medianCycleMs: number | null;
  outcomes: { approved: number; denied: number; open: number };
  reworkCases: number;
  /** Every directly-follows pair is a charter edge. */
  declared: boolean;
}

export interface FlowEdge {
  from: StepId;
  to: StepId;
  count: number;
  declared: boolean;
}

export interface PathsReport {
  caseCount: number;
  closedCaseCount: number;
  variants: PathVariant[];
  edges: FlowEdge[];
  untraversed: { from: StepId; to: StepId }[];
}

/* Dwell and Rework */

export interface StepDwell {
  step: StepId;
  agent: AgentId | "human";
  executions: number;
  /** null = not measured (frozen clock). */
  processing: DurationStat | null;
  waitBefore: DurationStat | null;
  expectedMins: number;
  selfLoops: number;
  loops: number;
  reworkCases: number;
}

export interface DwellReport {
  clock: "measured" | "frozen";
  steps: StepDwell[];
  gate: { decided: number; open: number; dwell: DurationStat | null; infoLoops: number };
  rework: Share;
  bottleneck: { step: StepId; basis: string } | null;
}

export type DriverTarget = "any_deviation" | "sent_to_human" | "reviewer_override" | "sla_breach" | "rework";

export interface DriverRow {
  attribute: keyof CaseAttributes;
  value: string;
  inGroup: Share;
  rest: Share;
  differencePts: number;
  support: "anecdotal" | "indicative";
}

/* Proving Run */

export type ProvingScenario = { kind: "amendment"; amendmentId: string } | { kind: "what_if"; key: RoutingThresholdKey; to: number };

export interface ProvingFlip {
  claimId: string;
  charterVersion: string;
  addedReasons: string[];
  payoutCents: Cents;
  fraudScore: number;
  gradeScore: number;
}

export interface ProvingRun {
  /** "PRV-<nnn>" */
  id: string;
  at: ISODate;
  requestedBy: string;
  scenario: ProvingScenario;
  /** Active version the run was computed against. */
  charterVersion: string;
  /** Parsed CharterChange. */
  change: Record<string, unknown>;
  measurable: boolean;
  notMeasurableReason?: string;
  population: { claims: number; replayed: number; notReplayable: number; baselineMismatch: number };
  straightThrough: { before: Share; after: Share };
  flippedCount: number;
  /** Capped at 50. */
  flipped: ProvingFlip[];
  /** Amendment scenarios only: would the change have re-routed the claims that motivated it? */
  evidence?: { claims: number; flipped: number; alreadyGated: number };
  /** Synthetic claims among those replayed. */
  synthetic: Share;
  notes: string[];
}

/* Charter Redline and Version Cohorts */

export interface CharterVersionRef {
  version: string;
  publishedAt: ISODate;
  active: boolean;
  change?: string;
  proposalId?: string;
}

export interface CharterDelta {
  kind: "control_added" | "control_changed" | "control_removed" | "threshold_changed" | "edge_added" | "edge_removed" | "node_changed";
  node?: StepId;
  controlId?: string;
  thresholdKey?: RoutingThresholdKey;
  before?: string;
  after?: string;
  attributedTo?: { version: string; proposalId?: string; resolvedBy?: string };
}

export interface CharterRedline {
  from: string;
  to: string;
  deltas: CharterDelta[];
  unattributed: CharterDelta[];
}

export interface VersionCohort {
  version: string;
  gradedClaims: number;
  straightThrough: Share;
  agreement: Share;
  gateDwell: DurationStat | null;
  deviationsPerClaim: number | null;
  topPath: Share;
}

export interface VersionComparison {
  from: VersionCohort;
  to: VersionCohort;
  verdict: "insufficient_data" | "compared";
  minCohort: number;
  /** Total variation distance, 0..1. */
  variantDistance: number | null;
  predicted?: { provingRunId: string; flipped: Share };
  caveats: string[];
}

/* Charter Dossier, Fineness Check, Hallmarks, Step Warrants */

export type DossierFormat = "md" | "bpmn" | "json";

export interface DossierManifest {
  charterVersion: string;
  canonicalSha256: string;
  stamp: "draft" | "final";
  files: { format: DossierFormat; sha256: string; bytes: number }[];
}

export type ControlEnforcement = "replayed" | "declared_only";

export interface Hallmark {
  controlId: string;
  node: StepId;
  origin: "baseline" | "amendment";
  amendmentId?: string;
  /** The originating amendment's source, when origin is "amendment". */
  amendmentSource?: AmendmentSource;
  /** Sourcebook document the control was drafted from (amendmentSource "sourcebook"). */
  sourceId?: string;
  /** "unknown" when a snapshot is missing. */
  sinceVersion: string;
  /** resolvedBy; null = unattested (seeded baseline). */
  verifier: string | null;
  authority?: { ref: string; sourceUrl?: string; verification?: string };
  evidenceClaims: number;
  enforcement: ControlEnforcement;
}

export type StepWarrant = "rule_automated" | "agent" | "agent_under_gate" | "human";

export interface FinenessCheck {
  id: string;
  group: "structure" | "controls" | "provenance" | "integrity";
  status: "pass" | "warn" | "fail";
  subjects: string[];
  detail: string;
}

export interface FinenessReport {
  charterVersion: string;
  checks: FinenessCheck[];
  failed: number;
  warned: number;
  stamp: "draft" | "final";
}

/* Sourcebook */

export type SourceKind = "procedure" | "interview_notes" | "policy_memo" | "regulation_excerpt";

export interface SourceDocument {
  /** "SRC-<nnn>" */
  id: string;
  title: string;
  kind: SourceKind;
  text: string;
  chars: number;
  sha256: string;
  addedBy: string;
  addedAt: ISODate;
  synthetic: boolean;
}

export type FindingKind = "control" | "exception_path" | "open_question";
export type FindingStatus = "new" | "already_covered" | "filed";

export interface SourceFinding {
  /** "F-<n>" within the run. */
  id: string;
  kind: FindingKind;
  step: StepId | null;
  statement: string;
  quote: string;
  /** Verified offsets into SourceDocument.text. */
  start: number;
  end: number;
  controlKind?: CharterControl["kind"];
  /** Only from the regulatory registry, never from the model. */
  regulatoryRef?: string;
  status: FindingStatus;
  /** Control id when already_covered. */
  coveredBy?: string;
  /** When filed. */
  amendmentId?: string;
}

export type DraftRejection = "quote_not_found" | "ungrounded_number" | "unsafe_text" | "duplicate_in_run" | "over_limit" | "invalid_step";

export interface DraftingRun {
  /** "DRF-<nnn>" */
  id: string;
  sourceId: string;
  sourceSha256: string;
  at: ISODate;
  requestedBy: string;
  mode: "llm" | "simulated";
  fallbackReason?: string;
  charterVersion: string;
  findings: SourceFinding[];
  rejected: { reason: DraftRejection; count: number }[];
  injectionSuspected: boolean;
  notes: string[];
}
