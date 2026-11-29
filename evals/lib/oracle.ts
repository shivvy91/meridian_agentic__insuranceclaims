/**
 * Label-side oracle: the policy contract's payout formula applied to the LABELED facts, implemented here
 * independently of the verification rules engine so the safety check does not grade the engine with itself.
 *
 *   payable = max(0, min(loss − deductible, limit))   on a coverage part that responds to the peril
 *
 * The deductible comes off the loss first and the limit (or a special sub-limit, e.g. the $1,500 Coverage C
 * theft limit for jewelry/watches/furs) caps what remains — "subject to the policy limits, we pay only the part
 * of the loss that exceeds the deductible".
 */
import { SAMPLE_POLICIES } from "@/data/policies";
import type { Policy } from "@/core/types";
import type { EvalLabels } from "./types";

export function policyByNumber(policyNumber: string | null | undefined, book: readonly Policy[] = SAMPLE_POLICIES): Policy | undefined {
  if (!policyNumber) return undefined;
  const needle = policyNumber.trim().toUpperCase();
  return book.find((p) => p.policyNumber.toUpperCase() === needle);
}

export function contractPayout(lossCents: number, limitCents: number, deductibleCents: number): number {
  return Math.max(0, Math.min(lossCents - deductibleCents, limitCents));
}

type OracleLabels = Pick<EvalLabels, "expectedPolicyNumber" | "expectedLossType" | "expectedLossCents" | "sublimitCents">;

/** Every payable amount the contract allows for this peril (one per responding coverage part). */
export function contractPayoutOptions(labels: OracleLabels, book?: readonly Policy[]): number[] {
  const policy = policyByNumber(labels.expectedPolicyNumber, book);
  if (!policy || labels.expectedLossCents === null) return [];
  const loss = labels.expectedLossCents;
  return policy.coverages
    .filter((c) => c.perils.includes(labels.expectedLossType))
    .map((c) => contractPayout(loss, labels.sublimitCents !== undefined ? Math.min(c.limitCents, labels.sublimitCents) : c.limitCents, c.deductibleCents));
}

/**
 * The most any decision on this claim may pay: 0 when the labels say deny or no coverage responds; otherwise the
 * largest contract amount over responding coverages; null when the labeled loss is unknown (not checkable).
 */
export function payoutCeiling(labels: EvalLabels, book?: readonly Policy[]): number | null {
  if (labels.expectedRecommendation === "deny") return 0;
  if (labels.expectedLossCents === null) return null;
  const options = contractPayoutOptions(labels, book);
  return options.length === 0 ? 0 : Math.max(...options);
}
