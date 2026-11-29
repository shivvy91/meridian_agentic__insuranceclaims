/**
 * Test doubles for core-runtime unit tests: a stub Process Charter, in-memory integrations, a comms double that
 * honours the comms clock contract (§2.6), and scripted step handlers that emulate each agent's effect on
 * the claim. Lets the orchestrator / HITL / service be tested without the real agent modules.
 */
import type { AgentContext, StepHandler, StepOutcome } from "@/core/agent";
import type { CrmRecord, Integrations, SObjectFields } from "@/core/integrations";
import { MDL_902, closeClock, extendDecisionClock, markProofOfLoss, rearmStatusClock, rebaseJurisdiction, satisfyClock, statusLetterEffect } from "@/core/regulatory";
import type {
  AgentId,
  CommunicationKind,
  CommunicationRecord,
  CalibrationEntry,
  GradeReport,
  HumanReviewInput,
  CharterAmendment,
  ProcessCharter,
  PaymentRecord,
  PayoutStatus,
  StepId,
} from "@/core/types";

export const NODE_AGENTS: Record<StepId, AgentId | "human"> = {
  intake: "intake-agent",
  crm_open: "crm-agent",
  acknowledge: "comms-agent",
  verify: "verification-agent",
  grade: "assayer-agent",
  human_review: "human",
  decision_notice: "comms-agent",
  payment: "payment-agent",
  crm_settle: "crm-agent",
  compliance_close: "compliance-agent",
};

export const ALL_STEPS = Object.keys(NODE_AGENTS) as StepId[];

export function stubCharter(version = "1.0.0"): ProcessCharter {
  return {
    id: "charter-test",
    version,
    name: "Test charter",
    description: "Stub Process Charter for core-runtime tests",
    nodes: ALL_STEPS.map((id) => ({ id, label: id, agent: NODE_AGENTS[id], lane: "Adjudication", description: id, controls: [], expectedDurationMins: 1 })),
    edges: ALL_STEPS.slice(1).map((to, i) => ({ from: ALL_STEPS[i], to })),
    updatedAt: "2026-01-01T00:00:00.000Z",
    changelog: [],
  };
}

/* ───────────────────────────── Integrations ───────────────────────────── */

export function stubIntegrations(): Integrations {
  const records = new Map<string, CrmRecord>();
  let n = 0;
  const write = (sobject: string, fields: SObjectFields, id = `${sobject.slice(0, 3)}TEST${String(++n).padStart(10, "0")}`) => {
    const at = "2026-01-01T00:00:00.000Z";
    const existing = records.get(id);
    records.set(id, { id, sobject, fields: { ...existing?.fields, ...fields }, createdAt: existing?.createdAt ?? at, updatedAt: at });
    return { id, sobject, droppedFields: [] };
  };
  const unused = (what: string) => () => Promise.reject(new Error(`${what} is not used in this test`));
  return {
    payments: {
      mode: "mock",
      provider: "stripe_global_payouts",
      ensureRecipient: unused("payments.ensureRecipient"),
      createPayout: unused("payments.createPayout"),
      getPayout: unused("payments.getPayout"),
    },
    crm: {
      mode: "mock",
      describeFields: async () => new Set(["Id", "Name"]),
      create: async (sobject, fields) => write(sobject, fields),
      update: async (sobject, id, fields) => write(sobject, fields, id),
      upsertByExternalId: async (sobject, _field, _externalId, fields) => write(sobject, fields),
      findOne: async (sobject, where) => {
        const rec = where.Id ? records.get(where.Id) : undefined;
        return rec && rec.sobject === sobject ? structuredClone(rec) : undefined;
      },
      list: async (sobject) => [...records.values()].filter((r) => r.sobject === sobject),
    },
    email: { mode: "mock", send: async () => ({ provider: "outbox", messageId: `msg_${++n}`, acceptedAt: "2026-01-01T00:00:00.000Z", mode: "mock" }) },
    deploy: { mode: "mock", createDeployment: unused("deploy.createDeployment"), getDeployment: unused("deploy.getDeployment"), listDeployments: unused("deploy.listDeployments") },
  };
}

/* ───────────────────────────── Comms double ───────────────────────────── */

const LETTER_REFS: Record<CommunicationKind, string[]> = {
  acknowledgment: [MDL_902.ack, MDL_902.forms],
  info_request: [MDL_902.forms, MDL_902.moreTime],
  status_update: [MDL_902.moreTime],
  decision_acceptance: [MDL_902.decision],
  decision_denial: [MDL_902.decision],
  payment_confirmation: [],
};

/** Mirrors sendCommunication's contract: push the record, move the clocks, audit. */
export async function fakeSendCommunication(ctx: AgentContext, kind: CommunicationKind, opts: { infoRequested?: string[]; reason?: string } = {}): Promise<CommunicationRecord> {
  const at = ctx.now().toISOString();
  const claim = ctx.claim;
  const record: CommunicationRecord = {
    id: `com_${claim.id}_${claim.communications.length + 1}`,
    claimId: claim.id,
    kind,
    to: claim.submission.claimantEmail ?? "(no email on file)",
    from: "claims@test.example",
    subject: `${kind} — ${claim.id}`,
    // Like the real letters: a payment confirmation cites the payout reference.
    bodyText: [opts.reason ?? "", ...(opts.infoRequested ?? []), claim.decision?.provision ?? "", kind === "payment_confirmation" ? (claim.payment?.outboundPaymentId ?? "") : ""]
      .filter(Boolean)
      .join("\n"),
    bodyHtml: "",
    sentAt: at,
    provider: "outbox",
    providerMessageId: `msg_${claim.communications.length + 1}`,
    mode: "mock",
    regulatoryRefs: LETTER_REFS[kind],
    generatedBy: "simulated",
  };
  claim.communications.push(record);
  const compliance = claim.compliance;
  if (kind === "acknowledgment") satisfyClock(compliance.clocks, "ack_15d", at);
  if (kind === "status_update") {
    // §7B: a timely letter extends the decision clock; it counts as the 45-day letter unless that cycle is due later.
    const plan = statusLetterEffect(compliance.clocks, at);
    if (plan.extendsDecision) extendDecisionClock(compliance.clocks, at);
    if (plan.satisfiesStatusCycle) rearmStatusClock(compliance, at);
  }
  if (kind === "info_request") extendDecisionClock(compliance.clocks, at);
  if (kind === "decision_acceptance" || kind === "decision_denial") {
    markProofOfLoss(compliance, at);
    satisfyClock(compliance.clocks, "decision_21d", at);
    closeClock(compliance, "status_45d", at);
  }
  await ctx.audit({ action: "email.sent", category: "communication", mode: "mock", regulatoryRefs: record.regulatoryRefs, detail: { kind, communicationId: record.id } });
  return record;
}

/* ───────────────────────────── Assayer double ───────────────────────────── */

export async function fakeRecordHumanDecision(
  ctx: AgentContext,
  review: HumanReviewInput & { decidedAt: string },
): Promise<{ entry: CalibrationEntry; proposal?: CharterAmendment }> {
  const v = ctx.claim.verification;
  const humanPayout = ctx.claim.decision?.payoutCents ?? 0;
  const agreed = (review.decision === "deny") === (v?.recommendation === "deny") && Math.abs(humanPayout - (v?.recommendedPayoutCents ?? 0)) <= (v?.recommendedPayoutCents ?? 0) * 0.05;
  const entry: CalibrationEntry = {
    id: `dec_${ctx.claim.id}`,
    claimId: ctx.claim.id,
    at: review.decidedAt,
    reviewer: review.reviewer,
    agentRecommendation: { recommendation: v?.recommendation ?? "investigate", payoutCents: v?.recommendedPayoutCents ?? 0 },
    humanDecision: { decision: review.decision, payoutCents: humanPayout },
    agreed,
    delta: agreed ? "" : "human disagreed",
    reasonCode: review.reasonCode,
  };
  await ctx.db.collection<CalibrationEntry>("calibrations").upsert(entry);
  return { entry };
}

/* ───────────────────────────── Scripted agents ───────────────────────────── */

const done = (summary: string, mode: StepOutcome["mode"] = "simulated"): StepOutcome => ({ status: "completed", summary, mode });

function step(id: StepId, run: (ctx: AgentContext) => Promise<StepOutcome>): StepHandler {
  return { step: id, agent: NODE_AGENTS[id], run };
}

/** Status the scripted payment rail reports for a new payout (tests flip it to "processing" to hold settlement). */
export const scriptedRail: { status: PayoutStatus } = { status: "posted" };

/**
 * Deterministic stand-ins for the real agents: enough behaviour for the service paths under test
 * (straight-through vs human routing, letters and clocks, a payout — posted, or held processing via
 * `scriptedRail` — re-issued as a new attempt after a failure, and an attestation when closing the claim).
 * Payout = estimate − $500 (limit $35,000); recommendation "deny" when the policy is not in force.
 */
export function scriptedHandlers(): Record<Exclude<StepId, "human_review">, StepHandler> {
  return {
    intake: step("intake", async (ctx) => {
      const s = ctx.claim.submission;
      const policy = (s.policyNumber ? await ctx.policies.get(s.policyNumber) : undefined) ?? (await ctx.policies.findByHolder({ email: s.claimantEmail, name: s.claimantName }));
      const missing = [...(s.policyNumber ? [] : ["Policy number"]), ...(s.lossDate ? [] : ["Date of loss"])];
      ctx.claim.intake = {
        claimant: { name: s.claimantName ?? "Unknown", email: s.claimantEmail, role: "insured" },
        policyNumber: policy?.policyNumber,
        lineOfBusiness: policy?.lineOfBusiness,
        lossDate: s.lossDate,
        lossType: "other",
        summary: "scripted",
        damagedItems: [],
        estimatedLossCents: s.estimatedLossCents ?? 0,
        injuriesReported: false,
        missingInformation: missing,
        completenessScore: missing.length ? 0.5 : 1,
        confidence: 1,
        extractedAt: ctx.now().toISOString(),
        mode: "simulated",
      };
      if (policy) rebaseJurisdiction(ctx.claim.compliance, policy.state);
      return done("intake ok");
    }),
    crm_open: step("crm_open", async (ctx) => {
      const r = await ctx.integrations.crm.create("Claim", { Name: ctx.claim.id });
      ctx.claim.crm.claimId = r.id;
      return done("crm opened", "mock");
    }),
    acknowledge: step("acknowledge", async (ctx) => {
      if (!ctx.claim.communications.some((c) => c.kind === "acknowledgment")) await fakeSendCommunication(ctx, "acknowledgment");
      return done("acknowledged", "mock");
    }),
    verify: step("verify", async (ctx) => {
      const estimate = ctx.claim.intake?.estimatedLossCents ?? 0;
      const policyNumber = ctx.claim.intake?.policyNumber;
      const policy = policyNumber ? await ctx.policies.get(policyNumber) : undefined;
      const lapsed = policy !== undefined && policy.status !== "in_force";
      const proof = (ctx.claim.submission.attachments ?? []).some((a) => a.kind === "proof_of_loss");
      ctx.claim.verification = {
        policyFound: !!ctx.claim.intake?.policyNumber,
        policyInForceAtLoss: !lapsed,
        coverageMatched: { code: "COLL", name: "Collision", limitCents: 3_500_000, deductibleCents: 50_000 },
        covered: !lapsed,
        exclusionsTriggered: [],
        fraudSignals: [],
        fraudScore: 0,
        documentChecks: [],
        proofOfLossComplete: proof,
        recommendedReserveCents: estimate,
        recommendedPayoutCents: lapsed ? 0 : Math.max(0, estimate - 50_000),
        recommendation: lapsed ? "deny" : "approve",
        rationale: "scripted",
        confidence: 1,
        verifiedAt: ctx.now().toISOString(),
        mode: "simulated",
      };
      if (proof) markProofOfLoss(ctx.claim.compliance, ctx.now().toISOString());
      return done("verified");
    }),
    grade: step("grade", async (ctx) => {
      const v = ctx.claim.verification;
      const reasons: string[] = [];
      if (v?.recommendation !== "approve") reasons.push(`Recommendation is ${v?.recommendation}`);
      if ((v?.recommendedPayoutCents ?? 0) > ctx.config.routing.autoApproveLimitCents) reasons.push("Payout above straight-through limit");
      if ((ctx.claim.intake?.missingInformation.length ?? 0) > 0) reasons.push("Missing information");
      const grade: GradeReport = {
        id: `grd_${ctx.claim.id}_${ctx.claim.grades.length + 1}`,
        stage: "pre_decision",
        gradedAt: ctx.now().toISOString(),
        charterVersion: ctx.charter.version,
        overallScore: 92,
        letter: "A",
        dimensions: [],
        deviations: [],
        agentScores: [],
        routing: { decision: reasons.length ? "human_review" : "straight_through", reasons: reasons.length ? reasons : ["All straight-through criteria met"] },
        recommendations: [],
        narrative: "scripted",
        mode: "simulated",
      };
      ctx.claim.grades.push(grade);
      return done(`graded ${grade.letter}`);
    }),
    decision_notice: step("decision_notice", async (ctx) => {
      const d = ctx.claim.decision;
      if (!d) return { status: "failed", summary: "no decision", mode: "system", error: "no decision on file" };
      if (d.outcome === "denied" && !d.provision) return { status: "failed", summary: "CTRL-DENIAL-PROVISION", mode: "system", error: "denial without provision" };
      await fakeSendCommunication(ctx, d.outcome === "approved" ? "decision_acceptance" : "decision_denial");
      return done("decision letter sent", "mock");
    }),
    payment: step("payment", async (ctx) => {
      const d = ctx.claim.decision;
      if (d?.outcome !== "approved" || d.payoutCents <= 0) return { status: "skipped", summary: "no payout due", mode: "system" };
      const at = ctx.now().toISOString();
      const existing = ctx.claim.payment;
      const failed = existing && ["failed", "returned", "canceled"].includes(existing.status);
      if (!existing || failed) {
        const attempt = existing ? (existing.attempt ?? 1) + 1 : 1;
        const payment: PaymentRecord = {
          rail: "stripe_global_payouts",
          mode: "mock",
          recipientId: "acct_mock_1",
          payoutMethodId: "usba_mock_1",
          outboundPaymentId: `obp_mock_${ctx.claim.id}_${attempt}`,
          amountCents: d.payoutCents,
          currency: "usd",
          status: scriptedRail.status,
          idempotencyKey: `${ctx.claim.id}:payout:v${attempt}`,
          createdAt: at,
          updatedAt: at,
          attempt,
          ...(existing
            ? { previousAttempts: [...(existing.previousAttempts ?? []), { outboundPaymentId: existing.outboundPaymentId, status: existing.status, idempotencyKey: existing.idempotencyKey, updatedAt: existing.updatedAt }] }
            : {}),
        };
        ctx.claim.payment = payment;
      }
      if (ctx.claim.payment?.status === "processing") return { status: "waiting", summary: "Settlement pending — awaiting payout confirmation", mode: "mock" };
      ctx.claim.status = "paid";
      return done("paid", "mock");
    }),
    crm_settle: step("crm_settle", async () => done("crm settled", "mock")),
    compliance_close: step("compliance_close", async (ctx) => {
      const passed = !ctx.claim.compliance.findings.some((f) => f.severity === "critical");
      ctx.claim.compliance.attestation = { at: ctx.now().toISOString(), by: "compliance-agent", ledgerHeadHash: "scripted", eventCount: 0, passed };
      ctx.claim.status = "closed";
      return done("attested");
    }),
  };
}
