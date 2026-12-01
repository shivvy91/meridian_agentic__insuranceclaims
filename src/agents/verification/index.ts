/**
 * Verification agent — owns the `verify` step of the Process Charter.
 *
 * Independently checks the intake result against the policy: in force at the date of loss, the coverage part that
 * responds, limit/deductible math, exclusions, documents, duplicate and fraud indicators — then recommends
 * approve / deny / investigate with a payable amount. The rules engine (./rules) computes every fact and number;
 * the LLM contributes judgment and may only make the outcome more cautious:
 *   - rules deny        → deny (a non-covered claim cannot be approved by the model)
 *   - rules investigate → investigate
 *   - rules approve     → approve, unless the model (or an indicator it adds) calls for a closer look → investigate
 * A model "deny" on a claim the rules find covered becomes "investigate": a denial needs a provision the rules established.
 */
import { formatUsd } from "@/agents/intake/format";
import { isLossType, LOSS_TYPE_LABELS } from "@/agents/intake/extract";
import type { StepHandler } from "@/core/agent";
import { markProofOfLoss, MDL_902, rebaseJurisdiction } from "@/core/regulatory";
import type { ExecutionMode, FraudSignal, IntakeResult, Policy, VerificationResult } from "@/core/types";
import { buildVerificationPrompt, VERIFICATION_SYSTEM_PROMPT, type VerificationJudgment, VerificationJudgmentSchema } from "./prompt";
import { evaluateClaim, findRelatedClaims, fraudScore, type Recommendation, requiresInvestigation, RULE_SIGNAL_CODES, type RuleFindings } from "./rules";

export { VERIFICATION_SYSTEM_PROMPT, VerificationJudgmentSchema, type VerificationJudgment } from "./prompt";
export * from "./rules";

const MAX_EXTRA_SIGNALS = 5;
const MAX_RATIONALE_CHARS = 2000;
/** How far the model may move confidence away from the rules' own estimate. */
const CONFIDENCE_DOWN_WINDOW = 0.2;
const CONFIDENCE_UP_WINDOW = 0.1;

const LOB_LABELS: Record<NonNullable<IntakeResult["lineOfBusiness"]>, string> = {
  auto: "personal auto",
  homeowners: "homeowners",
  renters: "renters",
  commercial_property: "commercial property",
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

function sentence(text: string): string {
  const t = text.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

function perilLabel(lossType: string): string {
  return isLossType(lossType) ? LOSS_TYPE_LABELS[lossType].toLowerCase() : lossType;
}

/* ───────────────────────────── Deterministic rationale ───────────────────────────── */

/** Claim-file rationale built from the rule findings (the simulated agent's voice, and the LLM fallback). */
export function buildRuleRationale(findings: RuleFindings, intake: IntakeResult, policy?: Policy): string {
  const out: string[] = [];
  const peril = perilLabel(intake.lossType);
  if (!policy) {
    out.push(intake.policyNumber ? `Policy ${intake.policyNumber} was not found in the policy book.` : "No policy could be matched to this claim.");
  } else {
    const detail = findings.inForce.detail.charAt(0).toLowerCase() + findings.inForce.detail.slice(1);
    out.push(sentence(`Policy ${policy.policyNumber} (${LOB_LABELS[policy.lineOfBusiness]}, ${policy.state}, status ${policy.status}): ${detail}`));
    if (findings.coverage && findings.payout) {
      const p = findings.payout;
      // A third-party claimant's figure is explained by the paymentWithheld sentence that follows.
      const payable = findings.covered ? "" : " (not payable on these facts)";
      const basis = findings.lossBasis.supported
        ? ` (computed on the documented ${formatUsd(p.lossCents)}, the lower of the conflicting figures — ${formatUsd(findings.lossBasis.claimedCents)} was claimed)`
        : "";
      let cap: string;
      if (p.specialLimitsApplied.length > 0) {
        const limits = p.specialLimitsApplied.map((a) => `${a.description} applies to ${formatUsd(a.subjectLossCents)} of the loss`).join("; ");
        cap = `; ${limits}, so the limit of liability is ${formatUsd(p.limitOfLiabilityCents)} (within the ${formatUsd(p.limitCents)} coverage limit) and the payable amount is ${formatUsd(p.payoutCents)}`;
      } else if (p.limitApplied) cap = `, capped at the ${formatUsd(p.limitCents)} limit = ${formatUsd(p.payoutCents)}`;
      else cap = `, within the ${formatUsd(p.limitCents)} limit`;
      out.push(
        `The ${peril} peril falls under ${findings.coverage.name} (${findings.coverage.code}): loss ${formatUsd(p.lossCents)}${basis} less the ${formatUsd(p.deductibleCents)} deductible = ${formatUsd(p.netOfDeductibleCents)}${cap}${payable}.`,
      );
      if (findings.paymentWithheld) out.push(sentence(findings.paymentWithheld));
    } else {
      out.push(`No coverage part on the policy responds to the ${peril} peril.`);
    }
  }
  for (const e of findings.exclusionsTriggered) out.push(sentence(`${e.provision}: ${e.reason}`));
  for (const note of findings.exclusionNotes) out.push(sentence(note));
  out.push(
    findings.fraudSignals.length
      ? sentence(`Risk indicators (score ${findings.fraudScore.toFixed(2)}): ${findings.fraudSignals.map((s) => `${s.detail} [${s.severity}]`).join("; ")}`)
      : "No risk indicators identified.",
  );
  const failed = findings.documentChecks.filter((d) => !d.passed).map((d) => d.check);
  if (failed.length) out.push(`Outstanding documentation: ${failed.join(", ")}.`);
  out.push(
    findings.proofOfLossComplete
      ? "Proofs of loss were received with the notice of loss, which starts the 21-day decision period (MDL-902 §7A)."
      : "Proofs of loss are not yet complete.",
  );
  out.push(sentence(`Recommendation: ${findings.recommendation} — ${findings.reasons[0] ?? "per coverage rules"}`));
  return out.join(" ");
}

/** The simulated agent's judgment: the rules' recommendation, rationale and confidence, no extra signals. */
export function simulateJudgment(findings: RuleFindings, intake: IntakeResult, policy?: Policy): VerificationJudgment {
  return {
    recommendation: findings.recommendation,
    rationale: buildRuleRationale(findings, intake, policy),
    confidence: findings.confidence,
    additionalSignals: [],
    exclusionConcerns: [],
  };
}

/* ───────────────────────────── Reconciliation ───────────────────────────── */

/** Model indicators: normalized UPPER_SNAKE codes, deduplicated, never a rules-owned code (those are computed, not judged). */
function sanitizeAdditionalSignals(raw: VerificationJudgment["additionalSignals"], existing: readonly FraudSignal[]): FraudSignal[] {
  const codes = new Set([...RULE_SIGNAL_CODES, "POSSIBLE_EXCLUSION", ...existing.map((s) => s.code)]);
  const out: FraudSignal[] = [];
  for (const s of raw) {
    const code = s.code.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
    const detail = s.detail.trim().replace(/\s+/g, " ").slice(0, 300);
    if (!code || !detail || codes.has(code)) continue;
    codes.add(code);
    out.push({ code, severity: s.severity, detail });
    if (out.length >= MAX_EXTRA_SIGNALS) break;
  }
  return out;
}

/**
 * Model-raised exclusion concerns become a medium "POSSIBLE_EXCLUSION" indicator — never a denial — and only when
 * the provision is quoted verbatim from this policy and was not already triggered by the rules.
 */
function exclusionConcernSignals(concerns: VerificationJudgment["exclusionConcerns"], policy: Policy | undefined, findings: RuleFindings): FraudSignal[] {
  if (!policy) return [];
  const norm = (s: string) => s.trim().toLowerCase();
  const triggered = new Set(findings.exclusionsTriggered.map((e) => norm(e.provision)));
  const out: FraudSignal[] = [];
  for (const c of concerns) {
    const match = policy.exclusions.find((e) => norm(e.provision) === norm(c.provision));
    if (!match || triggered.has(norm(match.provision))) continue;
    triggered.add(norm(match.provision));
    out.push({ code: "POSSIBLE_EXCLUSION", severity: "medium", detail: sentence(`${match.provision} may apply: ${c.reason.trim().slice(0, 240)}`) });
  }
  return out;
}

/** The final recommendation is always consistent with the rules; the model can only escalate approve → investigate. */
export function finalRecommendation(rule: Recommendation, model: Recommendation, signals: readonly FraudSignal[], score: number): Recommendation {
  if (rule === "deny" || rule === "investigate") return rule;
  if (requiresInvestigation(signals, score) || model !== "approve") return "investigate";
  return "approve";
}

export interface ReconcileInput {
  findings: RuleFindings;
  judgment: VerificationJudgment;
  mode: ExecutionMode;
  intake: IntakeResult;
  policy?: Policy;
  verifiedAt: string;
}

export function reconcileVerification(input: ReconcileInput): VerificationResult {
  const { findings, judgment, mode, intake, policy } = input;
  const fromModel = mode === "llm";
  const extra = fromModel
    ? [...sanitizeAdditionalSignals(judgment.additionalSignals, findings.fraudSignals), ...exclusionConcernSignals(judgment.exclusionConcerns, policy, findings)]
    : [];
  const signals = [...findings.fraudSignals, ...extra];
  const score = fraudScore(signals);
  const recommendation = finalRecommendation(findings.recommendation, judgment.recommendation, signals, score);

  const modelConfidence = Number.isFinite(judgment.confidence) ? judgment.confidence : findings.confidence;
  const confidence = fromModel
    ? round2(clamp(modelConfidence, Math.max(0, findings.confidence - CONFIDENCE_DOWN_WINDOW), Math.min(1, findings.confidence + CONFIDENCE_UP_WINDOW)))
    : findings.confidence;

  let rationale = (fromModel ? judgment.rationale.trim().replace(/\s+/g, " ") : judgment.rationale) || buildRuleRationale(findings, intake, policy);
  if (fromModel && recommendation !== judgment.recommendation) {
    const why =
      findings.recommendation !== "approve"
        ? `the coverage rules require ${recommendation}: ${findings.reasons.join("; ")}`
        : judgment.recommendation === "deny"
          ? "a denial must rest on a policy provision the coverage rules did not establish, so the claim is referred for investigation"
          : "risk indicators require investigation";
    rationale = `${sentence(rationale)} Final recommendation set to ${recommendation} — ${sentence(why)}`;
  }
  // The model's prose may quote the insured's arithmetic as payable; the claim file always says why it is not.
  const withheld = fromModel && findings.paymentWithheld && !rationale.includes(findings.paymentWithheld) ? ` ${sentence(findings.paymentWithheld)}` : "";
  rationale = `${(withheld ? sentence(rationale) : rationale).slice(0, MAX_RATIONALE_CHARS - withheld.length)}${withheld}`;

  return {
    policyFound: findings.policyFound,
    policyInForceAtLoss: findings.inForce.inForce,
    coverageMatched: findings.coverage
      ? { code: findings.coverage.code, name: findings.coverage.name, limitCents: findings.coverage.limitCents, deductibleCents: findings.coverage.deductibleCents }
      : undefined,
    covered: findings.covered,
    exclusionsTriggered: findings.exclusionsTriggered,
    fraudSignals: signals,
    fraudScore: score,
    duplicateOfClaimId: findings.duplicateOfClaimId,
    documentChecks: findings.documentChecks,
    proofOfLossComplete: findings.proofOfLossComplete,
    recommendedReserveCents: findings.recommendedReserveCents,
    recommendedPayoutCents: findings.recommendedPayoutCents,
    ...(findings.covered && findings.payout && findings.payout.specialLimitsApplied.length > 0 ? { specialLimitsApplied: findings.payout.specialLimitsApplied } : {}),
    recommendation,
    rationale,
    confidence,
    verifiedAt: input.verifiedAt,
    mode,
  };
}

function outcomeSummary(v: VerificationResult, paymentWithheld: boolean): string {
  const score = `fraud score ${v.fraudScore.toFixed(2)}`;
  if (v.recommendation === "deny") return `Recommend deny — ${v.exclusionsTriggered[0]?.provision ?? "no coverage"}; ${score}`;
  const coverage = v.coverageMatched ? ` under ${v.coverageMatched.name} (${v.coverageMatched.code})` : "";
  const amount = paymentWithheld ? "no first-party amount payable to a third-party claimant" : `payable ${formatUsd(v.recommendedPayoutCents)}${coverage}`;
  if (v.recommendation === "approve") return `Recommend approve — ${amount}; ${score}`;
  const indicators = v.fraudSignals.length ? `; indicators ${v.fraudSignals.map((s) => s.code).join(", ")}` : "";
  return `Recommend investigate — ${amount}; ${score}${indicators}`;
}

/* ───────────────────────────── Step ───────────────────────────── */

export const verifyStep: StepHandler = {
  step: "verify",
  agent: "verification-agent",
  async run(ctx) {
    const intake = ctx.claim.intake;
    if (!intake) {
      return { status: "failed", summary: "Verification needs the intake result, which is missing", mode: "system", error: "intake result missing — the intake step must complete first" };
    }
    const submission = ctx.claim.submission;
    const policy = intake.policyNumber ? await ctx.policies.get(intake.policyNumber) : undefined;
    // Idempotent: a no-op when intake already re-pointed the clocks at this state.
    if (policy) ctx.claim.compliance = rebaseJurisdiction(ctx.claim.compliance, policy.state);

    const relatedClaims = await findRelatedClaims(ctx.db, ctx.claim);
    const findings = evaluateClaim({ policy, submission, intake, relatedClaims });

    const result = await ctx.llm.generate({
      agent: "verification-agent",
      task: "claim.verify",
      system: VERIFICATION_SYSTEM_PROMPT,
      prompt: buildVerificationPrompt({ submission, intake, policy, findings }),
      schema: VerificationJudgmentSchema,
      simulate: () => simulateJudgment(findings, intake, policy),
      effort: "high",
    });
    await ctx.audit({
      action: "llm.generate",
      category: "llm",
      mode: result.mode,
      detail: { task: "claim.verify", model: result.model, fallbackReason: result.fallbackReason, usage: result.usage, latencyMs: result.latencyMs },
    });

    const verifiedAt = ctx.now().toISOString();
    const verification = reconcileVerification({ findings, judgment: result.data, mode: result.mode, intake, policy, verifiedAt });
    ctx.claim.verification = verification;

    if (verification.proofOfLossComplete) {
      // The qualifying documents (signed proof of loss, or estimate + photos) are the FNOL's attachments, which
      // arrive with the notice of loss — so proofs of loss were received at receivedAt, not when this step ran.
      // §7A's 21 days run from receipt; starting them at verification would hand the insurer the processing lag.
      const alreadyOpen = ctx.claim.compliance.clocks.some((c) => c.key === "decision_21d");
      const clock = markProofOfLoss(ctx.claim.compliance, submission.receivedAt);
      if (!alreadyOpen) {
        await ctx.audit({
          action: "compliance.proof_of_loss.received",
          category: "compliance",
          mode: "system",
          detail: { clock: clock.key, startedAt: clock.startedAt, dueAt: clock.dueAt, profileId: ctx.claim.compliance.profileId, receivedWith: "fnol", recognizedAt: verifiedAt },
          regulatoryRefs: [MDL_902.decision],
        });
      }
    }

    await ctx.audit({
      action: "verification.completed",
      category: "decision",
      mode: result.mode,
      detail: {
        recommendation: verification.recommendation,
        rulesRecommendation: findings.recommendation,
        modelRecommendation: result.mode === "llm" ? result.data.recommendation : undefined,
        policyFound: verification.policyFound,
        policyInForceAtLoss: verification.policyInForceAtLoss,
        coverage: verification.coverageMatched?.code,
        covered: verification.covered,
        recommendedPayoutCents: verification.recommendedPayoutCents,
        recommendedReserveCents: verification.recommendedReserveCents,
        fraudScore: verification.fraudScore,
        fraudSignals: verification.fraudSignals.map((s) => `${s.code}:${s.severity}`),
        exclusions: verification.exclusionsTriggered.map((e) => e.provision),
        duplicateOfClaimId: verification.duplicateOfClaimId,
        relatedClaims: findings.relatedClaims.map((c) => `${c.claimId}:${c.kind}`),
        specialLimitsApplied: verification.specialLimitsApplied?.map((a) => a.category),
        proofOfLossComplete: verification.proofOfLossComplete,
        confidence: verification.confidence,
      },
      regulatoryRefs: verification.recommendation === "deny" ? [MDL_902.decision] : undefined,
    });

    return { status: "completed", summary: outcomeSummary(verification, findings.paymentWithheld !== undefined), mode: result.mode };
  },
};
