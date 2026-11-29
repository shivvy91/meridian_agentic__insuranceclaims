/**
 * Calibration Log — the feedback loop from human reviewers into the Process Charter.
 *
 * Every FINAL human decision (approve | adjust | deny) is compared with the agents' recommendation (verification +
 * latest grade):
 *  - approve → the reviewer agrees when paying within 5% of the agents' payout; deny is an override;
 *  - investigate → the agents escalated without deciding. A denial confirms the escalation (agreement); paying
 *    within 5% of the "payable if substantiated" amount also agrees; a larger payout change is a correction;
 *  - deny → the reviewer agrees by denying; any approval is an override.
 * request_info is an interim step, not a decision: the review gate records it without calling recordHumanDecision
 * (which rejects it), so it never reaches the ledger.
 * A disagreement creates — or merges evidence into — an open CharterAmendment keyed by the reviewer's reason code,
 * so repeated corrections accumulate behind one proposed control or threshold change for a governance reviewer.
 * A claim is never used as evidence for a routing-threshold change it could not have been affected by (see
 * thresholdWouldNotChangeRouting).
 */
import type { AgentContext } from "@/core/agent";
import type { AppConfig } from "@/core/config";
import { MDL_902 } from "@/core/regulatory";
import type { Cents, ClaimRecord, CalibrationEntry, HumanDecision, HumanReviewInput, LetterGrade, CharterAmendment, StepId, VerificationResult } from "@/core/types";
import { formatCents, normalizeCode, plural, round2 } from "./format";
import { type CharterChange, effectiveRouting, formatThreshold, withGovernanceLock } from "./charter";

export const PAYOUT_AGREEMENT_TOLERANCE = 0.05;

/* ───────────────────────────── Comparison (pure) ───────────────────────────── */

export interface AgentPosition {
  recommendation: VerificationResult["recommendation"];
  payoutCents: Cents;
  gradeLetter?: LetterGrade;
}

export interface HumanPosition {
  decision: HumanDecision;
  payoutCents: Cents;
}

export type ComparisonKind = "agreement" | "payout_adjusted" | "denial_override" | "approval_override";

/** Final decisions the ledger compares; request_info is interim and never recorded here. */
export type FinalHumanDecision = Exclude<HumanDecision, "request_info">;

export interface DecisionComparison {
  agreed: boolean;
  kind: ComparisonKind;
  /** (human − agent) / agent payout as a fraction (−0.074 = −7.4%), when both are in the pay direction. */
  payoutDeltaRatio?: number;
  delta: string;
}

/** The agents' position at the gate: the verification recommendation and payout, with the latest pre-decision grade. */
export function agentPosition(claim: ClaimRecord): AgentPosition {
  const v = claim.verification;
  const grade = claim.grades.filter((g) => g.stage === "pre_decision").at(-1);
  return {
    recommendation: v?.recommendation ?? "investigate",
    payoutCents: v?.recommendedPayoutCents ?? 0,
    ...(grade ? { gradeLetter: grade.letter } : {}),
  };
}

/** The reviewer's position; the payout follows the HITL rules (approve defaults to the recommendation). */
export function humanPosition(claim: ClaimRecord, review: Pick<HumanReviewInput, "decision" | "approvedPayoutCents">): HumanPosition {
  if (review.decision === "deny" || review.decision === "request_info") return { decision: review.decision, payoutCents: 0 };
  const payoutCents = review.approvedPayoutCents ?? claim.decision?.payoutCents ?? claim.verification?.recommendedPayoutCents ?? 0;
  return { decision: review.decision, payoutCents };
}

function pct(n: number): string {
  const v = round2(n * 100);
  return `${v > 0 ? "+" : ""}${v.toFixed(1)}%`;
}

export function compareDecision(agent: AgentPosition, human: HumanPosition): DecisionComparison {
  const agentText = `${agent.recommendation}${agent.recommendation === "deny" ? "" : ` ${formatCents(agent.payoutCents)}`}`;
  if (human.decision === "request_info") {
    // Not reachable from recordHumanDecision (it rejects interim decisions); kept total for direct callers.
    throw new Error("compareDecision compares final decisions only (approve | adjust | deny); request_info is an interim step");
  }
  if (human.decision === "deny") {
    if (agent.recommendation === "deny") return { agreed: true, kind: "agreement", delta: "Agreed: deny" };
    // The agents escalated for investigation and the reviewer's investigation ended in a denial: escalation confirmed.
    if (agent.recommendation === "investigate") return { agreed: true, kind: "agreement", delta: "Agreed: agents referred for investigation; reviewer denied (escalation confirmed)" };
    return { agreed: false, kind: "denial_override", delta: `Reviewer denied; agents recommended ${agentText}` };
  }
  const verb = human.decision === "adjust" ? "adjusted to" : "approved";
  if (agent.recommendation === "deny") {
    return { agreed: false, kind: "approval_override", delta: `Reviewer ${verb} ${formatCents(human.payoutCents)}; agents recommended deny` };
  }
  const ratio = agent.payoutCents > 0 ? (human.payoutCents - agent.payoutCents) / agent.payoutCents : human.payoutCents > 0 ? 1 : 0;
  // A hair of tolerance so exactly 5.00% (integer-cent rounding) still counts as agreement.
  const agreed = Math.abs(ratio) <= PAYOUT_AGREEMENT_TOLERANCE + 1e-9;
  return {
    agreed,
    kind: agreed ? "agreement" : "payout_adjusted",
    payoutDeltaRatio: round2(ratio * 100) / 100,
    delta: agreed
      ? `Agreed: ${human.decision} ${formatCents(human.payoutCents)} (agents ${agentText}${ratio !== 0 ? `, ${pct(ratio)}` : ""})`
      : `Reviewer ${verb} ${formatCents(human.payoutCents)} vs agents ${agentText} (${pct(ratio)})`,
  };
}

/** Reason code used when the reviewer gave none: the kind of correction. */
const DERIVED_CODES: Record<Exclude<ComparisonKind, "agreement">, string> = {
  payout_adjusted: "PAYOUT_ADJUSTED",
  denial_override: "DENIAL_OVERRIDE",
  approval_override: "APPROVAL_OVERRIDE",
};

/* ───────────────────────────── Proposal blueprints ───────────────────────────── */

export interface ProposalBlueprint {
  title: string;
  targetNode: StepId;
  describe(evidence: number): string;
  change(routing: AppConfig["routing"]): CharterChange;
}

function addControl(node: StepId, id: string, kind: "precondition" | "evidence", description: string, regulatoryRef?: string): CharterChange {
  return { kind: "add_control", node, control: regulatoryRef ? { id, kind, description, regulatoryRef } : { id, kind, description } };
}

/** Lowers the straight-through fraud ceiling by 0.15 (floor 0.05) so a single medium-severity indicator reaches a human. */
function tightenFraudCeiling(routing: AppConfig["routing"]): CharterChange {
  const from = routing.maxFraudScore;
  const to = round2(Math.max(0.05, from - 0.15));
  if (to < from) return { kind: "adjust_threshold", key: "routing.maxFraudScore", from, to };
  return addControl("verify", "CTRL-DUTIES-AFTER-LOSS", "precondition", "Theft and vandalism claims need a police report and proof of ownership on file before a payable amount is recommended.");
}

const BLUEPRINTS: Record<string, ProposalBlueprint> = {
  BETTERMENT_REMOVED: {
    title: "Detect betterment in estimates",
    targetNode: "verify",
    describe: (n) =>
      `Adjusters removed betterment (upgrades beyond like kind and quality) from the agent-recommended payout on ${plural(n, "claim")}. Add a verification control that flags upgraded line items in repair/rebuild estimates and deducts them before a payout is recommended.`,
    change: () =>
      addControl(
        "verify",
        "CTRL-BETTERMENT-CHECK",
        "evidence",
        "Detect betterment in estimates: flag line items that upgrade beyond like kind and quality (e.g. premium fixtures or hardware) and deduct them before recommending a payout.",
      ),
  },
  DUTIES_AFTER_LOSS: {
    title: "Tighten fraud-score routing for Duties After Loss",
    targetNode: "grade",
    describe: (n) =>
      `Reviewers denied ${plural(n, "claim")} under the Duties After Loss condition (no police report for a theft, unsupported inventory) that the agents had scored as payable subject to investigation. Lower the straight-through fraud-score ceiling so claims with even one medium-severity risk indicator are decided by a human.`,
    change: tightenFraudCeiling,
  },
  NO_COVERAGE_IN_FORCE: {
    title: "Re-verify policy status before recommending payment",
    targetNode: "verify",
    describe: (n) =>
      `Reviewers found no coverage in force on ${plural(n, "claim")} the agents treated as payable. Re-check the policy status and termination date against billing before any payable amount is recommended.`,
    change: () =>
      addControl("verify", "CTRL-POL-STATUS-RECHECK", "precondition", "Re-check policy status, cancellation and reinstatement dates against billing before recommending a payable amount."),
  },
  INCOMPLETE_FNOL: {
    title: "Require minimum FNOL data before recommending",
    targetNode: "intake",
    describe: (n) =>
      `Reviewers had to request information on ${plural(n, "claim")} the agents were ready to approve. Require the policy, date of loss and loss amount to be established at intake before verification may recommend approval.`,
    change: () =>
      addControl("intake", "CTRL-FNOL-MINIMUM", "precondition", "The FNOL must establish the policy, the date of loss and the loss amount before verification may recommend approval.", MDL_902.forms),
  },
  EXCLUSION_APPLIES: {
    title: "Strengthen exclusion screening",
    targetNode: "verify",
    describe: (n) =>
      `Reviewers applied a policy exclusion the agents missed on ${plural(n, "claim")}. Screen the narrative and documents against every exclusion (including colloquial wording) and cite the provision considered.`,
    change: () =>
      addControl("verify", "CTRL-EXCLUSION-REVIEW", "evidence", "Screen the loss facts against every policy exclusion, including colloquial wording, and record the provisions considered.", MDL_902.decision),
  },
  DEPRECIATION_APPLIED: {
    title: "Apply depreciation to personal-property payouts",
    targetNode: "verify",
    describe: (n) => `Reviewers applied depreciation the agents omitted on ${plural(n, "claim")}. Apply the actual-cash-value depreciation schedule before recommending a personal-property payout.`,
    change: () => addControl("verify", "CTRL-ACV-DEPRECIATION", "evidence", "Apply the actual-cash-value depreciation schedule to personal property before recommending a payout."),
  },
  PAYOUT_ADJUSTED: {
    title: "Desk-review estimates before recommending payment",
    targetNode: "verify",
    describe: (n) =>
      `Reviewers changed the agent-recommended payout by more than ${PAYOUT_AGREEMENT_TOLERANCE * 100}% on ${plural(n, "claim")} without a reason code. Reconcile estimate scope and pricing before recommending a payout.`,
    change: () => addControl("verify", "CTRL-ESTIMATE-RECONCILIATION", "evidence", "Reconcile estimate scope, unit pricing and betterment against the loss facts before recommending a payout."),
  },
  DENIAL_OVERRIDE: {
    title: "Screen policy conditions before recommending payment",
    targetNode: "verify",
    describe: (n) =>
      `Reviewers denied ${plural(n, "claim")} the agents considered payable, without a reason code. Screen policy conditions (duties after loss, cooperation, concealment) before recommending a payable amount.`,
    change: () =>
      addControl("verify", "CTRL-POLICY-CONDITIONS-SCREEN", "precondition", "Screen policy conditions (duties after loss, cooperation, concealment or fraud) before recommending a payable amount."),
  },
  APPROVAL_OVERRIDE: {
    title: "Confirm the factual basis of recommended denials",
    targetNode: "verify",
    describe: (n) =>
      `Reviewers approved ${plural(n, "claim")} the agents recommended denying. Before recommending denial, confirm the provision relied on is supported by documented facts; uncertain grounds should route to investigate.`,
    change: () =>
      addControl("verify", "CTRL-DENIAL-BASIS-REVIEW", "evidence", "A recommended denial must rest on documented facts that meet the cited provision; uncertain grounds route to investigate.", MDL_902.decision),
  },
};

/** Blueprint for a reason code; unknown codes get a generic "codify this correction" control on verify. */
export function proposalBlueprint(code: string): ProposalBlueprint {
  return (
    BLUEPRINTS[code] ?? {
      title: `Codify reviewer correction ${code}`,
      targetNode: "verify",
      describe: (n) =>
        `Reviewers overrode the agent recommendation on ${plural(n, "claim")} with reason code ${code}. Review the corrections and codify the rule they apply as a verification control.`,
      change: () => addControl("verify", `CTRL-HUMAN-${code}`.slice(0, 64), "evidence", `Apply the reviewer guidance behind reason code ${code} (learned from human corrections) before recommending a decision.`),
    }
  );
}

const proposalPrefix = (code: string) => `AMD-${code}-`;

/** The reason code an open proposal is keyed by (from its id), or undefined for proposals of other origins. */
export function amendmentReasonCode(p: Pick<CharterAmendment, "id">): string | undefined {
  const m = /^AMD-([A-Z0-9_]+)-\d+$/.exec(p.id);
  return m?.[1];
}

/* ───────────────────────────── Recording ───────────────────────────── */

type FinalReview = HumanReviewInput & { decidedAt: string };

/**
 * A fraud-ceiling proposal learns from claims that went (or could have gone) straight-through under the current
 * ceiling. A claim whose fraud score already exceeded the ceiling was routed to a person anyway — lowering the
 * ceiling would not have changed its routing, so it is not evidence for the change.
 */
export function thresholdWouldNotChangeRouting(change: CharterChange, claim: ClaimRecord, routing: AppConfig["routing"]): boolean {
  if (change.kind !== "adjust_threshold" || change.key !== "routing.maxFraudScore") return false;
  const score = claim.verification?.fraudScore;
  return score !== undefined && score > routing.maxFraudScore;
}

function entryId(claimId: string, decidedAt: string): string {
  const ms = new Date(decidedAt).getTime();
  return `dec_${claimId}_${Number.isFinite(ms) ? ms : decidedAt.replace(/[^0-9]/g, "")}`;
}

async function upsertProposal(
  ctx: AgentContext,
  code: string,
  claimId: string,
): Promise<{ proposal?: CharterAmendment; action: "created" | "merged" | "unchanged" | "skipped"; skipReason?: string }> {
  const proposals = ctx.db.collection<CharterAmendment>("amendments");
  const blueprint = proposalBlueprint(code);
  const open = (await proposals.list())
    .filter((p) => p.status === "proposed" && p.id.startsWith(proposalPrefix(code)))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  const routing = effectiveRouting(ctx.config.routing, ctx.charter);
  const change = (open?.change as CharterChange | undefined) ?? blueprint.change(routing);
  if (thresholdWouldNotChangeRouting(change, ctx.claim, routing)) {
    return {
      action: "skipped",
      skipReason: `fraud score ${ctx.claim.verification?.fraudScore.toFixed(2)} already exceeded the ${routing.maxFraudScore.toFixed(2)} routing ceiling — a lower ceiling would not have changed this claim's routing`,
    };
  }

  if (open) {
    if (open.evidenceClaimIds.includes(claimId)) return { proposal: open, action: "unchanged" };
    const evidenceClaimIds = [...open.evidenceClaimIds, claimId];
    const merged: CharterAmendment = { ...open, evidenceClaimIds, description: blueprint.describe(evidenceClaimIds.length) };
    return { proposal: await proposals.upsert(merged), action: "merged" };
  }

  const seq = await ctx.db.nextSequence(`proposal:${code}`);
  const proposal: CharterAmendment = {
    id: `${proposalPrefix(code)}${String(seq).padStart(3, "0")}`,
    createdAt: ctx.now().toISOString(),
    source: "human_correction",
    title: blueprint.title,
    description:
      change.kind === "adjust_threshold"
        ? `${blueprint.describe(1)} Proposed: ${change.key} ${formatThreshold(change.key, change.from)} → ${formatThreshold(change.key, change.to)}.`
        : blueprint.describe(1),
    targetNode: change.kind === "add_control" ? change.node : blueprint.targetNode,
    change: { ...change },
    evidenceClaimIds: [claimId],
    status: "proposed",
  };
  return { proposal: await proposals.upsert(proposal), action: "created" };
}

/**
 * Records a reviewer's decision against the agents' recommendation in the `decisions` collection and, on
 * disagreement, creates or merges the charter amendment for its reason code. Idempotent per (claim, decidedAt).
 */
export async function recordHumanDecision(ctx: AgentContext, review: FinalReview): Promise<{ entry: CalibrationEntry; proposal?: CharterAmendment }> {
  if (review.decision === "request_info") {
    throw new Error("recordHumanDecision records final decisions only (approve | adjust | deny); request_info is recorded by the review gate as an interim step");
  }
  const claim = ctx.claim;
  const decisions = ctx.db.collection<CalibrationEntry>("calibrations");
  const proposals = ctx.db.collection<CharterAmendment>("amendments");
  const agent = agentPosition(claim);
  const human = humanPosition(claim, review);
  const comparison = compareDecision(agent, human);
  const humanCode = normalizeCode(review.reasonCode);
  const reasonCode = humanCode || (comparison.kind === "agreement" ? undefined : DERIVED_CODES[comparison.kind]);
  const id = entryId(claim.id, review.decidedAt);

  const outcome = await withGovernanceLock(ctx.db, async () => {
    const existing = await decisions.get(id);
    if (existing) {
      const proposal = existing.proposalId ? await proposals.get(existing.proposalId) : undefined;
      return { entry: existing, proposal, action: "replayed" as const };
    }
    const result = !comparison.agreed && reasonCode ? await upsertProposal(ctx, reasonCode, claim.id) : undefined;
    const upserted = result?.proposal ? { proposal: result.proposal } : undefined;
    const entry: CalibrationEntry = {
      id,
      claimId: claim.id,
      at: review.decidedAt,
      reviewer: review.reviewer,
      agentRecommendation: agent,
      humanDecision: human,
      agreed: comparison.agreed,
      delta: comparison.delta,
      ...(reasonCode ? { reasonCode } : {}),
      ...(upserted ? { proposalId: upserted.proposal.id } : {}),
    };
    await decisions.upsert(entry);
    return { entry, proposal: upserted?.proposal, action: result?.action, skipReason: result?.skipReason };
  });

  if (outcome.action === "replayed") return { entry: outcome.entry, proposal: outcome.proposal };

  if (outcome.proposal && (outcome.action === "created" || outcome.action === "merged")) {
    await ctx.audit({
      action: outcome.action === "created" ? "charter.amendment.created" : "charter.amendment.evidence_added",
      category: "workflow",
      mode: "system",
      detail: {
        proposalId: outcome.proposal.id,
        reasonCode,
        title: outcome.proposal.title,
        targetNode: outcome.proposal.targetNode,
        changeKind: outcome.proposal.change.kind,
        evidenceClaims: outcome.proposal.evidenceClaimIds.length,
      },
    });
  }
  await ctx.audit({
    action: "calibration.recorded",
    category: "decision",
    mode: "system",
    regulatoryRefs: [MDL_902.fileDocumentation],
    detail: {
      decisionId: outcome.entry.id,
      reviewer: review.reviewer,
      agreed: comparison.agreed,
      comparison: comparison.kind,
      agentRecommendation: agent.recommendation,
      agentPayoutCents: agent.payoutCents,
      agentGrade: agent.gradeLetter,
      humanDecision: human.decision,
      humanPayoutCents: human.payoutCents,
      payoutDeltaRatio: comparison.payoutDeltaRatio,
      reasonCode,
      proposalId: outcome.proposal?.id,
      ...(outcome.action === "skipped" ? { proposalSkipped: outcome.skipReason } : {}),
    },
  });
  return { entry: outcome.entry, proposal: outcome.proposal };
}
