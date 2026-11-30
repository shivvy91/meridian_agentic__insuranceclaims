/**
 * Scripted reviewers for the Proving Cohort: a code-owned decision table applied through recordHumanReview.
 *
 * Nothing here is a finding about how adjusters behave. The table is authored so the cohort contains every kind of
 * gate outcome (confirmed denials, information requests, approvals, reduced approvals), and every review it writes
 * says "Scripted cohort review" in its notes. The inputs are the claim file as the pipeline left it (verification
 * recommendation, payable amount, loss type) and a script of values drawn once from the seeded generator; the
 * functions are pure, so the same plan gives the same reviews.
 *
 *   verification recommends deny         deny, citing the exclusion on file or the policy-period / insuring-agreement provision
 *   verification recommends investigate  60%: request information first, then decide 2-20 days later;
 *                                        the decision is an approval of the payable amount (half of the scripts, and
 *                                        only when no high-severity indicator is on file) or a denial under the
 *                                        Duties After Loss condition (reason code DUTIES_AFTER_LOSS)
 *   verification recommends approve      approve the recommended amount, except water or fire approvals above
 *                                        $2,500, 70% of which are reduced by 15% with reason code BETTERMENT_REMOVED
 */
import type { Cents, ClaimRecord, HumanReviewInput } from "@/core/types";
import type { Prng } from "./prng";

export const COHORT_REVIEWERS = ["cohort-reviewer-1", "cohort-reviewer-2"] as const;
/** The governance reviewer who files and accepts the day-13 threshold amendment. */
export const COHORT_OWNER = "cohort-owner";

/** Share of "investigate" referrals where the reviewer asks for information before deciding. */
export const REQUEST_INFO_RATE = 0.6;
/** Share of investigations that end in an approval when a payable amount is on file. */
export const CLEAR_AFTER_INVESTIGATION_RATE = 0.5;
/** Share of water or fire approvals above the floor that are reduced as betterment. */
export const BETTERMENT_RATE = 0.7;
export const BETTERMENT_FLOOR_CENTS: Cents = 250_000;
/** A betterment adjustment pays this share of the recommended amount (a 15% reduction). */
export const BETTERMENT_KEEP_PERCENT = 85;
const BETTERMENT_LOSS_TYPES: ReadonlySet<string> = new Set(["water_damage", "fire"]);

export const REASON_CODES = {
  betterment: "BETTERMENT_REMOVED",
  dutiesRequest: "DUTIES_AFTER_LOSS_REQUEST",
  duties: "DUTIES_AFTER_LOSS",
  cleared: "INVESTIGATION_CLEARED",
  exclusion: "EXCLUSION_APPLIES",
  notInForce: "NO_COVERAGE_IN_FORCE",
  noCoverage: "NO_COVERAGE_FOR_PERIL",
  withinDeductible: "LOSS_WITHIN_DEDUCTIBLE",
} as const;

/** Values drawn once per planned claim; which of them are used depends on what the pipeline recommends. */
export interface ReviewScript {
  reviewer: string;
  /** Days from arrival to the reviewer's first action (0-4). */
  firstActionDelayDays: number;
  /** For an "investigate" referral: ask for information before deciding. */
  requestInfoFirst: boolean;
  /** Days from the information request to the decision (2-20). */
  infoWaitDays: number;
  /** After an investigation: approve the payable amount when one is on file (otherwise deny). */
  clearAfterInvestigation: boolean;
  /** For a water or fire approval above $2,500: remove 15% as betterment. */
  removeBetterment: boolean;
  /** For a review held past the decision date (a planted effect): days after the due date it is decided (1-4). */
  lateByDays: number;
}

/** Draws one script. The order of draws is part of the generator's contract: changing it changes every cohort. */
export function drawReviewScript(prng: Prng): ReviewScript {
  return {
    reviewer: prng.pick(COHORT_REVIEWERS),
    firstActionDelayDays: prng.int(0, 4),
    requestInfoFirst: prng.chance(REQUEST_INFO_RATE),
    infoWaitDays: prng.int(2, 20),
    clearAfterInvestigation: prng.chance(CLEAR_AFTER_INVESTIGATION_RATE),
    removeBetterment: prng.chance(BETTERMENT_RATE),
    lateByDays: prng.int(1, 4),
  };
}

/* ───────────────────────────── Provisions cited ───────────────────────────── */

const SCRIPTED = "Scripted cohort review";

const DUTIES_PROVISION: Record<string, string> = {
  auto: "Personal Auto Policy Part E — Duties After an Accident or Loss (cooperate in the investigation; submit a proof of loss when required)",
  homeowners: "HO-3 Section I — Conditions: Duties After Loss (provide the records and documents we request; submit a signed, sworn proof of loss within 60 days after our request)",
  renters: "HO-4 Section I — Conditions: Duties After Loss (provide the records and documents we request; submit a signed, sworn proof of loss within 60 days after our request)",
};
const DUTIES_PROVISION_DEFAULT = "Policy Conditions — Duties After Loss (provide the records and documents we request; submit a signed, sworn proof of loss when required)";

/** The Duties After Loss condition of the form the claim is written on. */
export function dutiesProvision(claim: Pick<ClaimRecord, "intake">): string {
  return DUTIES_PROVISION[claim.intake?.lineOfBusiness ?? ""] ?? DUTIES_PROVISION_DEFAULT;
}

/** The provision a confirmed denial cites and its reason code: the exclusion on file first, then the policy period, then the insuring agreement. */
export function denialBasis(claim: Pick<ClaimRecord, "verification">): { provision: string; reasonCode: string } {
  const v = claim.verification;
  const exclusion = v?.exclusionsTriggered[0]?.provision;
  if (exclusion) return { provision: exclusion.slice(0, 1_000), reasonCode: REASON_CODES.exclusion };
  if (v && !v.policyInForceAtLoss) {
    return { provision: "Policy Period — the loss occurred outside the policy period shown in the Declarations", reasonCode: REASON_CODES.notInForce };
  }
  return { provision: "Insuring Agreement — no coverage on the policy responds to this cause of loss", reasonCode: REASON_CODES.noCoverage };
}

/* ───────────────────────────── The decision table ───────────────────────────── */

/** A payable amount is on file: covered, in force on the date of loss, and more than $0. */
export function hasPayableAmount(claim: Pick<ClaimRecord, "verification">): boolean {
  const v = claim.verification;
  return v !== undefined && v.covered && v.policyInForceAtLoss && v.recommendedPayoutCents > 0;
}

function hasHighSeverityIndicator(claim: Pick<ClaimRecord, "verification">): boolean {
  return (claim.verification?.fraudSignals ?? []).some((s) => s.severity === "high");
}

/** Covered loss with an amount that does not exceed the deductible: the only case where approving $0.00 is valid. */
function lossWithinDeductible(claim: Pick<ClaimRecord, "verification" | "intake" | "submission">): boolean {
  const v = claim.verification;
  const deductible = v?.coverageMatched?.deductibleCents;
  const loss = claim.intake?.estimatedLossCents ?? claim.submission.estimatedLossCents ?? 0;
  return v !== undefined && v.covered && v.policyInForceAtLoss && deductible !== undefined && loss > 0 && loss <= deductible;
}

/** 85% of the recommended amount, in whole cents. */
export function bettermentAdjusted(recommendedCents: Cents): Cents {
  return Math.round((recommendedCents * BETTERMENT_KEEP_PERCENT) / 100);
}

/** True when the script's betterment adjustment applies to this claim (water or fire, approve, above $2,500). */
export function bettermentApplies(claim: Pick<ClaimRecord, "verification" | "intake">, script: Pick<ReviewScript, "removeBetterment">): boolean {
  const v = claim.verification;
  return (
    script.removeBetterment &&
    v?.recommendation === "approve" &&
    v.recommendedPayoutCents > BETTERMENT_FLOOR_CENTS &&
    v.coverageMatched !== undefined &&
    BETTERMENT_LOSS_TYPES.has(claim.intake?.lossType ?? "")
  );
}

function deny(script: ReviewScript, provision: string, reasonCode: string, why: string): HumanReviewInput {
  return { reviewer: script.reviewer, decision: "deny", denialProvision: provision, reasonCode, notes: `${SCRIPTED}: ${why}` };
}

/** The reviewer's final decision (approve | adjust | deny) for a claim at the gate. Never request_info. */
export function scriptedDecision(claim: ClaimRecord, script: ReviewScript): HumanReviewInput {
  const v = claim.verification;
  if (!v) return deny(script, dutiesProvision(claim), REASON_CODES.duties, "no verification result is on file, so the claim cannot be paid.");

  if (v.recommendation === "deny") {
    const basis = denialBasis(claim);
    return deny(script, basis.provision, basis.reasonCode, "verification recommended denial and the reviewer confirmed it.");
  }

  if (v.recommendation === "investigate") {
    if (script.clearAfterInvestigation && hasPayableAmount(claim) && !hasHighSeverityIndicator(claim)) {
      return {
        reviewer: script.reviewer,
        decision: "approve",
        reasonCode: REASON_CODES.cleared,
        notes: `${SCRIPTED}: the referral was reviewed and the payable amount on file was approved.`,
      };
    }
    return deny(script, dutiesProvision(claim), REASON_CODES.duties, "the referral was not cleared and the claim was denied under the Duties After Loss condition.");
  }

  if (bettermentApplies(claim, script)) {
    return {
      reviewer: script.reviewer,
      decision: "adjust",
      approvedPayoutCents: bettermentAdjusted(v.recommendedPayoutCents),
      reasonCode: REASON_CODES.betterment,
      notes: `${SCRIPTED}: removed 15% of the recommended amount as betterment (upgrades beyond like kind and quality).`,
    };
  }
  if (v.recommendedPayoutCents === 0 && !lossWithinDeductible(claim)) {
    const basis = denialBasis(claim);
    return deny(script, basis.provision, basis.reasonCode, "nothing payable was calculated, so the claim was denied in writing rather than approved for $0.00.");
  }
  if (v.recommendedPayoutCents === 0) {
    // The gate accepts a $0.00 approval only with the amount stated, and only for a covered loss within the deductible.
    return {
      reviewer: script.reviewer,
      decision: "approve",
      approvedPayoutCents: 0,
      reasonCode: REASON_CODES.withinDeductible,
      notes: `${SCRIPTED}: covered loss that does not exceed the deductible.`,
    };
  }
  return { reviewer: script.reviewer, decision: "approve", notes: `${SCRIPTED}: approved the recommended amount.` };
}

const DEFAULT_INFO_ITEMS = ["A signed, sworn proof of loss", "Documents that support the amount claimed (estimates, receipts or photos)"];

/** What the scripted reviewer asks for: the items intake listed as missing, else a proof of loss and supporting documents. */
export function infoRequestItems(claim: Pick<ClaimRecord, "intake">): string[] {
  const missing = (claim.intake?.missingInformation ?? []).map((item) => item.trim().slice(0, 500)).filter((item) => item.length > 0);
  return missing.length > 0 ? missing.slice(0, 10) : [...DEFAULT_INFO_ITEMS];
}

/**
 * The reviewer's first action on a claim at the gate: an information request when verification recommends
 * "investigate" and the script says to ask first, otherwise the final decision.
 */
export function scriptedFirstAction(claim: ClaimRecord, script: ReviewScript): HumanReviewInput {
  if (claim.verification?.recommendation === "investigate" && script.requestInfoFirst) {
    return {
      reviewer: script.reviewer,
      decision: "request_info",
      infoRequested: infoRequestItems(claim),
      reasonCode: REASON_CODES.dutiesRequest,
      notes: `${SCRIPTED}: information requested before a decision on the referral.`,
    };
  }
  return scriptedDecision(claim, script);
}
