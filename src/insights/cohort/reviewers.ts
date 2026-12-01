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
 *   verification recommends investigate  the script clears the referral (half of the scripts, and only when a payable
 *                                        amount and no high-severity indicator is on file): approve the payable amount,
 *                                        at once or (60%) after an information request and a 2-20 day wait;
 *                                        not cleared: request information under the Duties After Loss condition, then
 *                                        take no further action, so the claim waits (info_requested) for what was asked
 *   verification recommends approve      approve the recommended amount, except water or fire approvals above
 *                                        $2,500, 70% of which are reduced by 15% with reason code BETTERMENT_REMOVED
 *   no verification result on file       treated as a referral the script cannot clear
 *
 * No claim is denied for unmet duties. The condition gives the insured time to comply (on the homeowners and renters
 * forms, 60 days after the request to send a signed, sworn proof of loss) and the cohort's whole clock is shorter than
 * that, so any such denial would come before the duty could lapse: the unfair-claims-practice pattern the domain review
 * removed from the hand-built demo. Unmet duties pend a claim; they are not a reason to deny it early.
 */
import type { Cents, ClaimRecord, HumanReviewInput } from "@/core/types";
import type { Prng } from "./prng";

export const COHORT_REVIEWERS = ["cohort-reviewer-1", "cohort-reviewer-2"] as const;
/** The governance reviewer who files and accepts the day-13 threshold amendment. */
export const COHORT_OWNER = "cohort-owner";

/** Share of scripts that ask for information before approving a referral they clear (an uncleared one is always asked). */
export const REQUEST_INFO_RATE = 0.6;
/** Share of scripts that clear a referral (approve it) when a payable amount and no high-severity indicator is on file. */
export const CLEAR_AFTER_INVESTIGATION_RATE = 0.5;
/**
 * Days the homeowners and renters Duties After Loss condition gives the insured to send a signed, sworn proof of loss
 * after the insurer's request. Mirrors DUTIES_PROOF_OF_LOSS_DAYS in src/agents/compliance/evaluate.ts (which flags a
 * duties denial inside it); a test pins them equal.
 */
export const PROOF_OF_LOSS_WINDOW_DAYS = 60;
/** Share of water or fire approvals above the floor that are reduced as betterment. */
export const BETTERMENT_RATE = 0.7;
export const BETTERMENT_FLOOR_CENTS: Cents = 250_000;
/** A betterment adjustment pays this share of the recommended amount (a 15% reduction). */
export const BETTERMENT_KEEP_PERCENT = 85;
const BETTERMENT_LOSS_TYPES: ReadonlySet<string> = new Set(["water_damage", "fire"]);

export const REASON_CODES = {
  betterment: "BETTERMENT_REMOVED",
  dutiesRequest: "DUTIES_AFTER_LOSS_REQUEST",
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
  /** For an "investigate" referral the script clears: ask for information before approving it. */
  requestInfoFirst: boolean;
  /** Days from an information request to the follow-up (2-20): the approval of a cleared referral, else no action. */
  infoWaitDays: number;
  /** Clear an "investigate" referral: approve the payable amount when one, and no high-severity indicator, is on file. */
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

/** A claim the reviewer has to investigate: verification referred it, or no verification result is on file. */
function isReferral(claim: Pick<ClaimRecord, "verification">): boolean {
  return claim.verification === undefined || claim.verification.recommendation === "investigate";
}

/** The script clears a referral: it says to, a payable amount is on file, and no high-severity indicator is. */
export function clearsReferral(claim: Pick<ClaimRecord, "verification">, script: Pick<ReviewScript, "clearAfterInvestigation">): boolean {
  return script.clearAfterInvestigation && hasPayableAmount(claim) && !hasHighSeverityIndicator(claim);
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

/**
 * The reviewer's final decision (approve | adjust | deny) for a claim at the gate, or undefined for a referral the
 * script does not clear: that claim takes no decision and keeps waiting for the information requested (it is never
 * denied for unmet duties). Never request_info.
 */
export function scriptedDecision(claim: ClaimRecord, script: ReviewScript): HumanReviewInput | undefined {
  const v = claim.verification;
  if (!v || v.recommendation === "investigate") {
    if (!clearsReferral(claim, script)) return undefined;
    return {
      reviewer: script.reviewer,
      decision: "approve",
      reasonCode: REASON_CODES.cleared,
      notes: `${SCRIPTED}: the referral was reviewed and the payable amount on file was approved.`,
    };
  }

  if (v.recommendation === "deny") {
    const basis = denialBasis(claim);
    return deny(script, basis.provision, basis.reasonCode, "verification recommended denial and the reviewer confirmed it.");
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
 * The reviewer's first action on a claim at the gate: the final decision where the table has one and the script does
 * not ask first; otherwise (a referral the script asks about first, or one it does not clear) an information request
 * under the Duties After Loss condition. Always an action.
 */
export function scriptedFirstAction(claim: ClaimRecord, script: ReviewScript): HumanReviewInput {
  const askFirst = script.requestInfoFirst && isReferral(claim);
  return (
    (askFirst ? undefined : scriptedDecision(claim, script)) ?? {
      reviewer: script.reviewer,
      decision: "request_info",
      infoRequested: infoRequestItems(claim),
      reasonCode: REASON_CODES.dutiesRequest,
      notes: `${SCRIPTED}: information requested before a decision on the referral.`,
    }
  );
}
