/**
 * Human-in-the-loop review gate — the `human_review` step and the API for recording a reviewer's decision.
 *
 * Routing comes from the assayer's latest pre-decision grade. The gate re-checks the hard
 * straight-through conditions itself (defense in depth for CTRL-FOUR-EYES-HIGH-VALUE): if any fails,
 * the claim waits for a person even when the grade said straight-through.
 *
 * Import discipline: src/agents/registry.ts imports this module, so it must not load the agent graph
 * or the orchestrator at evaluation time. The orchestrator arrives through `HitlDeps` (type-only import)
 * and the comms/assayer agents are loaded lazily inside applyHumanReview().
 */
import { z } from "zod";
import type { AgentContext, StepHandler, StepOutcome } from "./agent";
import type { AppConfig } from "./config";
import { ConflictError, ValidationError, toValidationIssues, type ValidationIssue } from "./errors";
import type { Orchestrator } from "./orchestrator";
import { MDL_902 } from "./regulatory";
import type { ActorRef, ClaimRecord, GradeReport, HumanReviewInput, Policy } from "./types";

export const STRAIGHT_THROUGH_ACTOR: ActorRef = { type: "system", id: "straight-through-policy" };

type ReviewEntry = HumanReviewInput & { decidedAt: string };

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const formatCents = (cents: number) => usd.format(cents / 100);

/* ───────────────────────────── Routing ───────────────────────────── */

export function latestPreDecisionGrade(claim: ClaimRecord): GradeReport | undefined {
  return claim.grades.filter((g) => g.stage === "pre_decision").at(-1);
}

/** The verification agent's document check comparing the claimant with the named insured (see verification/rules.ts). */
const NAMED_INSURED_CHECK = /named insured/i;

const normalizedEmail = (email: string | undefined) => (typeof email === "string" && email.trim() !== "" ? email.trim().toLowerCase() : undefined);

/** Claimant emails on the claim (intake extraction, then the FNOL) — where a payout and its letters would go. */
function claimantEmails(claim: ClaimRecord): string[] {
  const emails = [claim.intake?.claimant.email, claim.submission.claimantEmail].map(normalizedEmail).filter((e): e is string => e !== undefined);
  return [...new Set(emails)];
}

/**
 * Conditions under which the gate refuses straight-through processing regardless of the grade's routing.
 * Returns human-readable reasons (empty = straight-through allowed).
 *
 * `policy` is the policy on file for the claim (looked up by the step). The payee checks fail closed: a claimant
 * email that cannot be matched to the policyholder's email on file — including when no policy is supplied —
 * blocks straight-through, because the payout recipient is set up from the claimant's details.
 */
export function straightThroughBlockers(claim: ClaimRecord, routing: AppConfig["routing"], policy?: Pick<Policy, "holderEmail">): string[] {
  const v = claim.verification;
  const blockers: string[] = [];
  if (routing.mode === "always_human") blockers.push("Routing policy requires human review of every claim (always_human)");
  if (!v) return [...blockers, "No verification result on file"];
  if (v.recommendation !== "approve") blockers.push(`Verification recommends "${v.recommendation}", not approve`);
  if (!v.covered || !v.policyInForceAtLoss) blockers.push("Coverage is not confirmed in force for the date of loss");
  if (v.recommendedPayoutCents > routing.autoApproveLimitCents) {
    blockers.push(`Payout ${formatCents(v.recommendedPayoutCents)} exceeds the straight-through limit of ${formatCents(routing.autoApproveLimitCents)}`);
  }
  if (v.fraudScore > routing.maxFraudScore) blockers.push(`Fraud score ${v.fraudScore.toFixed(2)} exceeds the straight-through maximum of ${routing.maxFraudScore.toFixed(2)}`);
  if ((claim.intake?.missingInformation.length ?? 0) > 0) blockers.push(`Missing information: ${claim.intake?.missingInformation.join(", ")}`);
  // Payee verification: money must not move to an unverified recipient without a person looking at it.
  if (claim.intake?.claimant.role === "third_party") blockers.push("Claimant is a third party, not the named insured — the payee must be verified by a person");
  for (const check of v.documentChecks.filter((d) => !d.passed && NAMED_INSURED_CHECK.test(d.check))) blockers.push(`Named-insured check failed: ${check.detail}`);
  const emails = claimantEmails(claim);
  const holderEmail = normalizedEmail(policy?.holderEmail);
  if (emails.length > 0 && !holderEmail) blockers.push("No policyholder email on file to verify the claimant's email against — payee unverified");
  else if (holderEmail && emails.some((e) => e !== holderEmail)) blockers.push("Claimant email differs from the policyholder email on file — payee unverified");
  return blockers;
}

export function routeClaim(claim: ClaimRecord, routing: AppConfig["routing"], policy?: Pick<Policy, "holderEmail">): { straightThrough: boolean; reasons: string[] } {
  const grade = latestPreDecisionGrade(claim);
  if (!grade) return { straightThrough: false, reasons: ["No pre-decision grade from the assayer on file"] };
  if (grade.routing.decision !== "straight_through") {
    return { straightThrough: false, reasons: grade.routing.reasons.length > 0 ? grade.routing.reasons : ["Assayer routed the claim to human review"] };
  }
  const blockers = straightThroughBlockers(claim, routing, policy);
  if (blockers.length > 0) return { straightThrough: false, reasons: blockers.map((b) => `Review gate override: ${b}`) };
  return { straightThrough: true, reasons: grade.routing.reasons };
}

/* ───────────────────────────── Decisions ───────────────────────────── */

export function decisionFromReview(claim: ClaimRecord, review: ReviewEntry): NonNullable<ClaimRecord["decision"]> {
  const decidedBy: ActorRef = { type: "human", id: review.reviewer };
  if (review.decision === "deny") {
    return { outcome: "denied", payoutCents: 0, provision: review.denialProvision, decidedAt: review.decidedAt, decidedBy };
  }
  const payoutCents = review.approvedPayoutCents ?? claim.verification?.recommendedPayoutCents ?? 0;
  // A reduced approval may cite the provision it relies on (kept only for reductions — see validateReviewAgainstClaim).
  return { outcome: "approved", payoutCents, ...(review.denialProvision ? { provision: review.denialProvision } : {}), decidedAt: review.decidedAt, decidedBy };
}

function decisionSummary(review: ReviewEntry, decision: NonNullable<ClaimRecord["decision"]>): string {
  if (decision.outcome === "denied") return `Denied by ${review.reviewer} citing "${decision.provision ?? ""}"`;
  const verb = review.decision === "adjust" ? "Adjusted and approved" : "Approved";
  return `${verb} by ${review.reviewer}: ${formatCents(decision.payoutCents)}`;
}

/* ───────────────────────────── The step ───────────────────────────── */

export const humanReviewStep: StepHandler = {
  step: "human_review",
  agent: "human",
  async run(ctx: AgentContext): Promise<StepOutcome> {
    const claim = ctx.claim;
    const final = claim.review?.final;
    if (final) {
      // Resume: a reviewer's decision is already on file (applyHumanReview normally closes the step itself).
      claim.decision ??= decisionFromReview(claim, final);
      claim.status = claim.decision.outcome;
      return { status: "completed", summary: decisionSummary(final, claim.decision), mode: "human" };
    }
    if (claim.decision && claim.review?.straightThrough) {
      return { status: "completed", summary: "Straight-through decision already on file", mode: "system" };
    }

    const at = ctx.now().toISOString();
    const policyNumber = claim.intake?.policyNumber ?? claim.submission.policyNumber;
    const policy = policyNumber ? await ctx.policies.get(policyNumber) : undefined;
    const route = routeClaim(claim, ctx.config.routing, policy);
    if (route.straightThrough && claim.verification) {
      const payoutCents = claim.verification.recommendedPayoutCents;
      const grade = latestPreDecisionGrade(claim);
      claim.review = { requestedAt: at, reasons: [], history: claim.review?.history ?? [], straightThrough: { at, reasons: route.reasons } };
      claim.decision = { outcome: "approved", payoutCents, decidedAt: at, decidedBy: STRAIGHT_THROUGH_ACTOR };
      claim.status = "approved";
      await ctx.ledger.append({
        ts: at,
        claimId: claim.id,
        step: ctx.step,
        actor: STRAIGHT_THROUGH_ACTOR,
        action: "review.straight_through",
        category: "decision",
        mode: "system",
        detail: { payoutCents, gradeScore: grade?.overallScore, gradeLetter: grade?.letter, reasons: route.reasons },
        regulatoryRefs: [MDL_902.decision],
      });
      return { status: "completed", summary: `Straight-through approval: ${formatCents(payoutCents)} (grade ${grade?.letter ?? "?"})`, mode: "system" };
    }

    if (claim.review) claim.review.reasons = route.reasons;
    else claim.review = { requestedAt: at, reasons: route.reasons, history: [] };
    return { status: "waiting", summary: `Awaiting human review: ${route.reasons.join("; ")}`, mode: "human" };
  },
};

/* ───────────────────────────── Recording a human decision ───────────────────────────── */

export interface HitlDeps {
  orchestrator: Orchestrator;
  now: () => Date;
}

const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const optionalText = (max: number) => z.preprocess(blankToUndefined, z.string().trim().max(max).optional());

const reviewInputSchema = z
  .object({
    reviewer: z.string().trim().min(1, "reviewer is required").max(120),
    decision: z.enum(["approve", "adjust", "deny", "request_info"]),
    approvedPayoutCents: z.number().int("approvedPayoutCents must be integer cents").min(0, "approvedPayoutCents must be ≥ 0").optional(),
    denialProvision: optionalText(1_000),
    infoRequested: z.array(z.string().trim().max(500)).max(50).optional(),
    notes: optionalText(4_000),
    reasonCode: optionalText(64),
  })
  .superRefine((r, ctx) => {
    if (r.decision === "deny" && !r.denialProvision) {
      ctx.addIssue({ code: "custom", path: ["denialProvision"], message: "a denial must cite the specific policy provision relied on (MDL-902 §7A)" });
    }
    if (r.decision === "adjust" && r.approvedPayoutCents === undefined) {
      ctx.addIssue({ code: "custom", path: ["approvedPayoutCents"], message: "an adjustment requires approvedPayoutCents" });
    }
    if (r.decision === "request_info" && !(r.infoRequested ?? []).some((item) => item.length > 0)) {
      ctx.addIssue({ code: "custom", path: ["infoRequested"], message: "request_info requires at least one item the claimant must provide" });
    }
  });

/** Validates reviewer input in isolation and keeps only the fields relevant to the decision. */
export function parseHumanReviewInput(input: unknown): HumanReviewInput {
  const parsed = reviewInputSchema.safeParse(input);
  if (!parsed.success) {
    const issues = toValidationIssues(parsed.error.issues);
    throw new ValidationError(`Invalid review: ${issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ")}`, issues);
  }
  const r = parsed.data;
  const base: HumanReviewInput = { reviewer: r.reviewer, decision: r.decision };
  if (r.notes) base.notes = r.notes;
  if (r.reasonCode) base.reasonCode = r.reasonCode;
  switch (r.decision) {
    case "deny":
      return { ...base, denialProvision: r.denialProvision };
    case "request_info":
      return { ...base, infoRequested: (r.infoRequested ?? []).filter((item) => item.length > 0) };
    case "adjust":
    case "approve": {
      const withAmount = r.approvedPayoutCents === undefined ? base : { ...base, approvedPayoutCents: r.approvedPayoutCents };
      // A reduction may cite the provision it relies on; kept only if the amount turns out to be a reduction.
      return r.denialProvision ? { ...withAmount, denialProvision: r.denialProvision } : withAmount;
    }
  }
}

function assertReviewable(claim: ClaimRecord): void {
  if (claim.status !== "awaiting_human" && claim.status !== "info_requested") {
    throw new ConflictError(`Claim ${claim.id} is ${claim.status}; only claims awaiting human review can be decided`);
  }
}

/** A reviewer-entered amount must fit within the matched coverage limit. */
function assertWithinCoverage(claim: ClaimRecord, review: HumanReviewInput): void {
  if (review.approvedPayoutCents === undefined || review.decision === "deny" || review.decision === "request_info") return;
  const coverage = claim.verification?.coverageMatched;
  if (!coverage) {
    throw new ValidationError("approvedPayoutCents cannot be validated: no coverage was matched for this claim", [
      { path: "approvedPayoutCents", message: "no matched coverage limit on file" },
    ]);
  }
  if (review.approvedPayoutCents > coverage.limitCents) {
    throw new ValidationError(`approvedPayoutCents exceeds the ${coverage.name} limit of ${formatCents(coverage.limitCents)}`, [
      { path: "approvedPayoutCents", message: `must be ≤ ${coverage.limitCents}` },
    ]);
  }
}

/**
 * Why the gate refuses approve/adjust on a third-party claim. Mirrored verbatim in src/components/claim/review-form.ts
 * (client-safe, no server imports); a test pins them equal.
 */
export const THIRD_PARTY_PAYMENT_REFUSAL =
  "The claimant is a third party, not the insured. A third-party claim is decided under the insured's liability coverage once liability is established; this proof of concept models first-party coverage only, so it cannot be approved or paid here. Deny it citing the basis relied on, or request information.";

/** The claimant is a third party claiming against our insured (intake's claimant role). */
export function isThirdPartyClaim(claim: Pick<ClaimRecord, "intake">): boolean {
  return claim.intake?.claimant.role === "third_party";
}

/** Coverage is not confirmed in force for the date of loss: approving anyway overrides the verification. */
export function isCoverageOverride(claim: ClaimRecord): boolean {
  const v = claim.verification;
  return !v?.covered || !v.policyInForceAtLoss;
}

/** A $0.00 approval is legitimate only for a covered loss (amount stated) that does not exceed the deductible. */
function zeroPayoutIsLegitimate(claim: ClaimRecord): boolean {
  const v = claim.verification;
  const deductible = v?.coverageMatched?.deductibleCents;
  const loss = claim.intake?.estimatedLossCents ?? claim.submission.estimatedLossCents ?? 0;
  return !isCoverageOverride(claim) && deductible !== undefined && loss > 0 && loss <= deductible;
}

/**
 * Checks an approve/adjust against the claim's verification and returns the review as it will be recorded.
 *  - A third-party claim cannot be approved or adjusted at all (THIRD_PARTY_PAYMENT_REFUSAL): the only coverage
 *    modelled is the insured's first-party coverage, which does not pay a third party. Deny or request information.
 *  - No "$0 approval" as a denial in disguise: `approve` with no amount when nothing payable was calculated is
 *    rejected, and any approval that pays $0.00 is rejected unless the loss is covered and within the deductible
 *    (otherwise the reviewer must deny in writing citing the provision relied on — MDL-902 §7A).
 *  - Approving a claim whose coverage is not confirmed in force is a coverage override: reasonCode AND notes required.
 *  - Paying less than the recommended amount requires a reasonCode or notes; a cited provision (`denialProvision`)
 *    is kept as the basis for the reduction, and dropped otherwise.
 * Throws ValidationError listing every problem.
 */
export function validateReviewAgainstClaim(claim: ClaimRecord, review: HumanReviewInput): HumanReviewInput {
  if (review.decision !== "approve" && review.decision !== "adjust") return review;
  if (isThirdPartyClaim(claim)) {
    throw new ValidationError(`Invalid review: decision: ${THIRD_PARTY_PAYMENT_REFUSAL}`, [{ path: "decision", message: THIRD_PARTY_PAYMENT_REFUSAL }]);
  }
  assertWithinCoverage(claim, review);
  const recommended = claim.verification?.recommendedPayoutCents ?? 0;
  const payout = review.approvedPayoutCents ?? recommended;
  const issues: ValidationIssue[] = [];

  if (review.decision === "approve" && review.approvedPayoutCents === undefined && recommended === 0) {
    issues.push({ path: "approvedPayoutCents", message: "Nothing payable was calculated — use adjust with an amount, or deny citing a provision" });
  } else if (payout === 0 && !zeroPayoutIsLegitimate(claim)) {
    issues.push({
      path: "approvedPayoutCents",
      message: "An approval of $0.00 is only valid for a covered loss that does not exceed the deductible — otherwise deny in writing, citing the provision relied on (MDL-902 §7A)",
    });
  }
  if (isCoverageOverride(claim)) {
    const why = "coverage is not confirmed in force for the date of loss, so approving is a coverage override";
    if (!review.reasonCode) issues.push({ path: "reasonCode", message: `${why} and requires a reasonCode` });
    if (!review.notes) issues.push({ path: "notes", message: `${why} and requires notes explaining it` });
  }
  const reduction = review.approvedPayoutCents !== undefined && review.approvedPayoutCents < recommended;
  if (reduction && !review.reasonCode && !review.notes) {
    issues.push({ path: "notes", message: `paying less than the recommended ${formatCents(recommended)} requires a reasonCode or notes explaining the reduction` });
  }
  if (issues.length > 0) {
    throw new ValidationError(`Invalid review: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`, issues);
  }
  if (!reduction && review.denialProvision) {
    const kept: HumanReviewInput = { ...review };
    delete kept.denialProvision;
    return kept;
  }
  return review;
}

/**
 * Records a reviewer's decision on a claim awaiting review (used by MeridianService.recordHumanReview).
 *  - request_info → info-request letter (MDL-902 §6D/§7B), status `info_requested`, the gate keeps waiting.
 *  - approve | adjust | deny → final decision, Calibration Log entry (agent vs human), `review.decided`
 *    audit, human_review step completed, then the run resumes.
 * Throws ValidationError (bad input) or ConflictError (claim not awaiting review).
 */
export async function applyHumanReview(deps: HitlDeps, claim: ClaimRecord, input: HumanReviewInput): Promise<ClaimRecord> {
  const parsed = parseHumanReviewInput(input);
  const { orchestrator } = deps;
  const saved = await orchestrator.withClaimLock(claim.id, async () => {
    const current = await orchestrator.loadClaim(claim.id);
    assertReviewable(current);
    const review = validateReviewAgainstClaim(current, parsed);
    const entry: ReviewEntry = { ...review, decidedAt: deps.now().toISOString() };
    current.review ??= { requestedAt: entry.decidedAt, reasons: [], history: [] };
    current.review.history.push(entry);
    const reviewer: ActorRef = { type: "human", id: entry.reviewer };
    const reviewerCtx = await orchestrator.createContext(current, "human_review", "human", { actor: reviewer });
    if (entry.decision === "request_info") await requestInformation(orchestrator, current, entry, reviewerCtx);
    else await finalizeDecision(orchestrator, current, entry, reviewerCtx);
    return orchestrator.saveClaim(current);
  });
  return parsed.decision === "request_info" ? saved : orchestrator.advance(claim.id);
}

async function requestInformation(orchestrator: Orchestrator, claim: ClaimRecord, entry: ReviewEntry, reviewerCtx: AgentContext): Promise<void> {
  const { sendCommunication } = await import("@/agents/comms");
  const commsCtx = await orchestrator.createContext(claim, "human_review", "comms-agent", { charter: reviewerCtx.charter });
  const letter = await sendCommunication(commsCtx, "info_request", { infoRequested: entry.infoRequested });
  claim.status = "info_requested";
  await reviewerCtx.audit({
    action: "review.info_requested",
    category: "decision",
    mode: "human",
    regulatoryRefs: [MDL_902.forms, MDL_902.moreTime],
    detail: { items: entry.infoRequested?.length ?? 0, communicationId: letter.id, reasonCode: entry.reasonCode },
  });
}

async function finalizeDecision(orchestrator: Orchestrator, claim: ClaimRecord, entry: ReviewEntry, reviewerCtx: AgentContext): Promise<void> {
  if (!claim.review) throw new Error("invariant: review must exist before finalizing");
  claim.review.final = entry;
  const decision = decisionFromReview(claim, entry);
  claim.decision = decision;
  claim.status = decision.outcome;

  if (isCoverageOverride(claim)) {
    const v = claim.verification;
    await reviewerCtx.audit({
      action: "review.coverage_override",
      category: "decision",
      mode: "human",
      regulatoryRefs: [MDL_902.decision],
      detail: {
        decision: entry.decision,
        payoutCents: decision.payoutCents,
        covered: v?.covered ?? false,
        policyInForceAtLoss: v?.policyInForceAtLoss ?? false,
        agentRecommendation: v?.recommendation,
        reasonCode: entry.reasonCode,
      },
    });
  }

  const { recordHumanDecision } = await import("@/agents/assayer");
  const assayerCtx = await orchestrator.createContext(claim, "human_review", "assayer-agent", { charter: reviewerCtx.charter });
  const { entry: ledgerEntry, proposal } = await recordHumanDecision(assayerCtx, entry);

  await reviewerCtx.audit({
    action: "review.decided",
    category: "decision",
    mode: "human",
    regulatoryRefs: [MDL_902.decision],
    detail: {
      decision: entry.decision,
      outcome: decision.outcome,
      payoutCents: decision.payoutCents,
      provision: decision.provision,
      recommendedPayoutCents: claim.verification?.recommendedPayoutCents,
      agentRecommendation: claim.verification?.recommendation,
      agreed: ledgerEntry.agreed,
      reasonCode: entry.reasonCode,
      calibrationEntryId: ledgerEntry.id,
      proposalId: proposal?.id,
    },
  });
  const reviewer: ActorRef = { type: "human", id: entry.reviewer };
  await orchestrator.recordStepOutcome(claim, "human_review", { status: "completed", summary: decisionSummary(entry, decision), mode: "human" }, reviewer);
}
