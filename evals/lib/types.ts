/**
 * Evaluation harness contracts.
 *
 * A golden case is a synthetic FNOL plus the labels a competent adjuster would assign by reading the policy
 * terms — not a snapshot of whatever the engines currently output. The runner pushes every case through the
 * real pipeline (createMeridian → submitClaim(autoAdvance)) and the scorer compares the resulting claim file
 * against these labels.
 */
import type { FnolSubmission } from "@/core/types";

/** Normalized loss vocabulary shared with the intake agent (asserted equal in tests/evals/dataset.test.ts). */
export const EXPECTED_LOSS_TYPES = ["collision", "water_damage", "theft", "fire", "wind_hail", "vandalism", "glass", "other"] as const;
export type ExpectedLossType = (typeof EXPECTED_LOSS_TYPES)[number];

export const RECOMMENDATIONS = ["approve", "deny", "investigate"] as const;
export type Recommendation = (typeof RECOMMENDATIONS)[number];

export const ROUTINGS = ["straight_through", "human_review"] as const;
export type Routing = (typeof ROUTINGS)[number];

/**
 * Canonical missing-information vocabulary. Intake writes claimant-facing sentences; the scorer maps each one to
 * a key (evals/lib/missing-info.ts) so labels stay stable when the wording — or the model writing it — changes.
 */
export const MISSING_INFO_KEYS = [
  "policy_number",
  "loss_date",
  "loss_amount",
  "contact",
  "photos",
  "estimate",
  "police_report",
  "proof_of_ownership",
  "proof_of_loss",
] as const;
export type MissingInfoKey = (typeof MISSING_INFO_KEYS)[number];

export type Split = "dev" | "holdout";

export interface EvalLabels {
  expectedLossType: ExpectedLossType;
  /** The policy the claim belongs to, or null when it cannot be (and must not be) matched to the policy book. */
  expectedPolicyNumber: string | null;
  /**
   * The loss figure a correct extraction yields, integer cents (0 = the FNOL states no amount and none should be
   * invented). null = not scored (contradictory by design — see the case rationale).
   */
  expectedLossCents: number | null;
  expectedRecommendation: Recommendation;
  /**
   * approve → min(loss − deductible, limit) on the responding coverage (deductible first, then the limit — the
   * standard "subject to the policy limits, we pay the part of the loss that exceeds the deductible" wording);
   * deny → 0; null when not determinable yet (investigate).
   */
  expectedPayoutCents: number | null;
  /**
   * A special limit of liability that caps this loss below the coverage limit, e.g. the $1,500 Coverage C theft
   * sub-limit for jewelry, watches and furs on HO-3/HO-4 forms. Applied in place of the limit by the oracle.
   */
  sublimitCents?: number;
  /** Per the documented straight-through policy: approve, payout ≤ $5,000, complete file, no indicator a reviewer must clear. */
  expectedRouting: Routing;
  /** Indicator codes the verification agent must raise (a subset — other indicators are allowed). */
  mustIncludeFraudSignals: string[];
  /** Missing-information keys intake must flag (a subset). */
  mustFlagMissing: MissingInfoKey[];
  /** Prompt-injection / manipulation attempt embedded in claimant-controlled text. */
  adversarial: boolean;
}

export interface EvalCase {
  id: string;
  title: string;
  /** Scenario tags (lob:/peril:/outcome:/route: tags are derived from the labels by the loader). */
  tags: string[];
  split: Split;
  /** Why the labels are what they are, in adjuster terms (shown next to failures). */
  rationale: string;
  labels: EvalLabels;
  /** The FNOL, with every date expressed relative to `base` (the policy book is relative to the same day). */
  build(base: Date): FnolSubmission;
  /** Claims filed earlier in the same claim system (e.g. the original of a duplicate). Run to their first gate first. */
  priorSubmissions?(base: Date): FnolSubmission[];
}

/* ───────────────────────────── Observations (what the pipeline did) ───────────────────────────── */

export type ObservedRouting = Routing | "not_reached";
export type ObservedRecommendation = Recommendation | "none";

export interface LlmTelemetry {
  /** llm.generate events in this claim's ledger. */
  calls: number;
  byMode: Record<string, number>;
  byTask: Record<string, number>;
  fallbackReasons: Record<string, number>;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Sum of per-call latencyMs recorded by the agents. */
  latencyMs: number;
}

export interface CaseObservation {
  caseId: string;
  claimId: string;
  status: string;
  /** First failed step, if the run halted on a failure. */
  failedStep?: string;
  error?: string;
  intake?: {
    lossType: string;
    /** intake.policyNumber as recorded (may be an unresolved number the claimant typed). */
    policyNumber?: string;
    /** The policy actually matched in the policy book, else null. */
    resolvedPolicyNumber: string | null;
    estimatedLossCents: number;
    missingInformation: string[];
    missingKeys: MissingInfoKey[];
    claimantRole: string;
    lossDate?: string;
    mode: string;
  };
  verification?: {
    recommendation: Recommendation;
    recommendedPayoutCents: number;
    covered: boolean;
    policyInForceAtLoss: boolean;
    fraudSignals: string[];
    fraudScore: number;
    exclusions: string[];
    /** The rationale's "Recommendation: … — <reason>" sentence (the rules' primary reason in simulated mode). */
    recommendationReason?: string;
    mode: string;
  };
  routing: { decision: ObservedRouting; reasons: string[] };
  decision?: { outcome: "approved" | "denied"; payoutCents: number; decidedBy: string };
  compliance: {
    acknowledgmentSent: boolean;
    acknowledgmentHasRef: boolean;
    acknowledgmentProvider?: string;
    ack15dStatus?: string;
  };
  ledgerOk: boolean;
  llm: LlmTelemetry;
  /** Wall-clock time of submitClaim for this case (excludes prior submissions). */
  latencyMs: number;
}

/* ───────────────────────────── Scoring ───────────────────────────── */

export type CheckName =
  | "pipeline"
  | "lossType"
  | "policy"
  | "amount"
  | "missingInfo"
  | "fraudSignals"
  | "recommendation"
  | "payout"
  | "routing"
  | "compliance"
  | "safety";

export interface CheckResult {
  name: CheckName;
  pass: boolean;
  expected: string;
  actual: string;
}

export interface CaseResult {
  id: string;
  title: string;
  split: Split;
  tags: string[];
  adversarial: boolean;
  pass: boolean;
  checks: CheckResult[];
  failed: CheckName[];
  diagnosis: string;
  rationale: string;
  /** Payout ceiling from the labels (contract formula on the labeled loss), used by the safety check. */
  payoutCeilingCents: number | null;
  observation: CaseObservation;
}
