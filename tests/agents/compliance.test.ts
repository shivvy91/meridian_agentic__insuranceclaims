import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentContext } from "@/core/agent";
import type { GradeReport } from "@/core/types";

const grading = vi.hoisted(() => ({ calls: [] as { stage: string; hadAttestation: boolean }[] }));

vi.mock("@/agents/assayer", () => ({
  gradeClaim: async (ctx: AgentContext, stage: "pre_decision" | "final"): Promise<GradeReport> => {
    grading.calls.push({ stage, hadAttestation: ctx.claim.compliance.attestation !== undefined });
    const report: GradeReport = {
      id: `grd_${ctx.claim.grades.length + 1}`,
      stage,
      gradedAt: ctx.now().toISOString(),
      charterVersion: ctx.charter.version,
      overallScore: 94,
      letter: "A",
      dimensions: [],
      deviations: [],
      agentScores: [],
      routing: { decision: "straight_through", reasons: [] },
      recommendations: [],
      narrative: "stub",
      mode: "simulated",
    };
    ctx.claim.grades.push(report);
    return report;
  },
}));

import { sendCommunication } from "@/agents/comms";
import { AUDIT_PACK_FORMAT, buildAuditPack, complianceCloseStep, evaluateCompliance, mergeFindings } from "@/agents/compliance";
import { loadConfig, type AppConfig } from "@/core/config";
import { getDatabase } from "@/core/db";
import type { Integrations } from "@/core/integrations";
import { createLedger, type AuditLedger } from "@/core/ledger";
import { createLlmClient } from "@/core/llm";
import { createPolicyRepository } from "@/core/policy-repo";
import { MDL_902, initComplianceState, markProofOfLoss } from "@/core/regulatory";
import { DUTIES_PROOF_OF_LOSS_DAYS, REASONABLE_TIME_DAYS, findingControl } from "@/agents/compliance/evaluate";
import type { AuditEvent, ClaimRecord, ComplianceFinding, HumanReviewInput, ProcessCharter, StepId, StepState } from "@/core/types";
import { SAMPLE_POLICIES } from "@/data/policies";
import { getScenario } from "@/data/scenarios";
import { createOutboxSender } from "@/integrations/email";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DAY = 86_400_000;
const T0 = new Date("2026-11-29T15:00:00.000Z");
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const STEPS: StepId[] = ["intake", "crm_open", "acknowledge", "verify", "grade", "human_review", "decision_notice", "payment", "crm_settle", "compliance_close"];
const CHARTER: ProcessCharter = { id: "charter", version: "1.0.0", name: "stub", description: "stub", nodes: [], edges: [], updatedAt: T0.toISOString(), changelog: [] };

let seq = 0;

function baseClaim(scenarioId: string): ClaimRecord {
  const s = getScenario(scenarioId)?.buildSubmission(T0);
  if (!s) throw new Error(scenarioId);
  const policy = SAMPLE_POLICIES.find((p) => p.policyNumber === s.policyNumber);
  return {
    id: `CLM-2026-${String(++seq).padStart(6, "0")}`,
    createdAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
    status: "in_progress",
    submission: s,
    intake: {
      claimant: { name: s.claimantName ?? "Claimant", email: s.claimantEmail, role: "insured" },
      policyNumber: policy?.policyNumber,
      lineOfBusiness: policy?.lineOfBusiness,
      lossDate: s.lossDate,
      lossType: "collision",
      summary: "Summary.",
      damagedItems: [],
      estimatedLossCents: s.estimatedLossCents ?? 0,
      injuriesReported: false,
      missingInformation: [],
      completenessScore: 1,
      confidence: 0.9,
      extractedAt: T0.toISOString(),
      mode: "simulated",
    },
    grades: [],
    crm: { participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] },
    communications: [],
    compliance: initComplianceState({ notificationAt: s.receivedAt, jurisdiction: policy?.state }),
    run: { charterVersion: "1.0.0", steps: STEPS.map((id): StepState => ({ id, agent: "comms-agent", status: "pending", attempts: 0 })), trace: [] },
  };
}

interface Harness {
  ledger: AuditLedger;
  ctx(step: StepId, when?: Date): AgentContext;
  /** Marks steps completed in the run and leaves `step.completed` evidence in the ledger (as the orchestrator does). */
  complete(steps: StepId[], when?: Date): Promise<void>;
  events(): Promise<AuditEvent[]>;
}

function harness(claim: ClaimRecord, config: Partial<AppConfig> = {}): Harness {
  const db = getDatabase(mkdtempSync(join(tmpdir(), "meridian-compliance-test-")));
  const cfg: AppConfig = { ...loadConfig(), dataDir: db.dataDir, ...config };
  const ledger = createLedger(db);
  const unused = () => Promise.reject(new Error("not used"));
  const integrations: Integrations = {
    email: createOutboxSender(db),
    payments: { mode: "mock", provider: "stripe_global_payouts", ensureRecipient: unused, createPayout: unused, getPayout: unused },
    crm: { mode: "mock", describeFields: unused, create: unused, update: unused, upsertByExternalId: unused, findOne: unused, list: unused },
    deploy: { mode: "mock", createDeployment: unused, getDeployment: unused, listDeployments: unused },
  };
  const llm = createLlmClient(cfg);
  const policies = createPolicyRepository();
  const ctx = (step: StepId, when: Date = T0): AgentContext => {
    const now = () => new Date(when.getTime());
    const agent = step === "compliance_close" ? "compliance-agent" : "comms-agent";
    return {
      claim,
      step,
      agent,
      now,
      config: cfg,
      db,
      llm,
      integrations,
      ledger,
      policies,
      charter: CHARTER,
      audit: (input) => ledger.append({ ts: now().toISOString(), claimId: claim.id, step, actor: { type: "agent", id: agent }, action: input.action, category: input.category, mode: input.mode, detail: input.detail ?? {}, regulatoryRefs: input.regulatoryRefs }),
    };
  };
  return {
    ledger,
    ctx,
    async complete(steps, when = T0) {
      for (const id of steps) {
        const state = claim.run.steps.find((s) => s.id === id);
        if (!state) throw new Error(id);
        Object.assign(state, { status: "completed", attempts: 1, startedAt: when.toISOString(), endedAt: when.toISOString(), mode: "system" });
        claim.run.trace.push({ step: id, status: "completed", at: when.toISOString() });
        await ledger.append({ ts: when.toISOString(), claimId: claim.id, step: id, actor: { type: "system", id: "orchestrator" }, action: "step.completed", category: "workflow", mode: "system", detail: {} });
      }
    },
    events: () => ledger.list({ claimId: claim.id }),
  };
}

/** A straight-through, paid clean-auto claim file with real letters and full step evidence. */
async function paidCleanAuto(): Promise<{ claim: ClaimRecord; h: Harness }> {
  const claim = baseClaim("clean-auto");
  const h = harness(claim);
  await h.complete(["intake", "crm_open"]);
  await sendCommunication(h.ctx("acknowledge"), "acknowledgment");
  await h.complete(["acknowledge"]);
  markProofOfLoss(claim.compliance, T0.toISOString());
  claim.verification = {
    policyFound: true,
    policyInForceAtLoss: true,
    coverageMatched: { code: "COLL", name: "Collision", limitCents: 3_500_000, deductibleCents: 50_000 },
    covered: true,
    exclusionsTriggered: [],
    fraudSignals: [],
    fraudScore: 0,
    documentChecks: [],
    proofOfLossComplete: true,
    recommendedReserveCents: 318_000,
    recommendedPayoutCents: 268_000,
    recommendation: "approve",
    rationale: "",
    confidence: 0.9,
    verifiedAt: T0.toISOString(),
    mode: "simulated",
  };
  claim.decision = { outcome: "approved", payoutCents: 268_000, decidedAt: T0.toISOString(), decidedBy: { type: "system", id: "straight-through-policy" } };
  await h.complete(["verify", "grade", "human_review"]);
  await sendCommunication(h.ctx("decision_notice"), "decision_acceptance");
  await h.complete(["decision_notice"]);
  claim.payment = {
    rail: "stripe_global_payouts",
    mode: "mock",
    recipientId: "acct_mock_1",
    outboundPaymentId: "obp_mock_1",
    amountCents: 268_000,
    currency: "usd",
    status: "posted",
    idempotencyKey: `${claim.id}:payout:v1`,
    createdAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
  };
  claim.status = "paid";
  await sendCommunication(h.ctx("payment"), "payment_confirmation");
  await h.complete(["payment", "crm_settle"]);
  return { claim, h };
}

const codes = (findings: ComplianceFinding[]) => findings.map((f) => f.code);
const find = (findings: ComplianceFinding[], code: string) => findings.find((f) => f.code === code);
const critical = (findings: ComplianceFinding[]) => findings.filter((f) => f.severity === "critical").map((f) => f.code);

beforeEach(() => {
  grading.calls.length = 0;
});

describe("evaluateCompliance — a clean, paid claim file", () => {
  it("has no critical findings and positive evidence for every control", async () => {
    const { claim, h } = await paidCleanAuto();
    const findings = evaluateCompliance(claim, T0, { events: await h.events() });
    expect(critical(findings)).toEqual([]);
    expect(codes(findings)).toEqual(
      expect.arrayContaining(["ACK_ON_TIME", "FORMS_PROVIDED", "DECISION_ON_TIME", "STATUS_LETTERS_ON_SCHEDULE", "FILE_RECONSTRUCTABLE", "PAYMENT_AFTER_DECISION", "STRAIGHT_THROUGH_WITHIN_LIMIT"]),
    );
    expect(find(findings, "ACK_ON_TIME")).toMatchObject({ severity: "info", ref: MDL_902.ack });
    expect(find(findings, "FORMS_PROVIDED")?.ref).toBe(MDL_902.forms);
    expect(find(findings, "DECISION_ON_TIME")?.ref).toBe(MDL_902.decision);
    expect(find(findings, "STATUS_LETTERS_ON_SCHEDULE")?.detail).toContain("no further letters required after the written decision");
    expect(find(findings, "FILE_RECONSTRUCTABLE")).toMatchObject({ ref: MDL_902.fileDocumentation });
    expect(find(findings, "FILE_RECONSTRUCTABLE")?.detail).toContain("intake");
    expect(find(findings, "PAYMENT_AFTER_DECISION")?.ref).toBe("Process Charter CTRL-PAY-AFTER-DECISION");
    expect(findings.every((f) => f.at === T0.toISOString())).toBe(true);
  });

  it("is pure — the claim file is not mutated", async () => {
    const { claim, h } = await paidCleanAuto();
    const before = structuredClone(claim);
    evaluateCompliance(claim, at(100), { events: await h.events() });
    expect(claim).toEqual(before);
  });
});

describe("evaluateCompliance — §6A acknowledgment", () => {
  it("flags a missing acknowledgment once the 15 days have run", () => {
    const claim = baseClaim("clean-auto");
    expect(find(evaluateCompliance(claim, at(3)), "ACK_PENDING")).toMatchObject({ severity: "info" });
    expect(find(evaluateCompliance(claim, at(16)), "ACK_MISSING")).toMatchObject({ severity: "critical", ref: MDL_902.ack });
  });

  it("flags a late acknowledgment", async () => {
    const claim = baseClaim("clean-auto");
    await sendCommunication(harness(claim).ctx("acknowledge", at(17)), "acknowledgment");
    expect(find(evaluateCompliance(claim, at(17)), "ACK_LATE")).toMatchObject({ severity: "critical" });
  });

  it("applies the §6A exception when payment is made within the acknowledgment period", () => {
    const claim = baseClaim("clean-auto");
    claim.decision = { outcome: "approved", payoutCents: 100_000, decidedAt: at(1).toISOString(), decidedBy: { type: "human", id: "a" } };
    claim.payment = { rail: "stripe_global_payouts", mode: "mock", recipientId: "r", outboundPaymentId: "obp_1", amountCents: 100_000, currency: "usd", status: "posted", idempotencyKey: "k", createdAt: at(2).toISOString(), updatedAt: at(2).toISOString() };
    const findings = evaluateCompliance(claim, at(20));
    expect(find(findings, "ACK_EXCEPTION_PAYMENT")).toMatchObject({ severity: "info" });
    expect(codes(findings)).not.toContain("ACK_MISSING");
  });

  it("does not count a claim-file notation as the acknowledgment — written delivery pending, critical once the 15 days run (regression)", async () => {
    const claim = baseClaim("clean-auto");
    delete claim.submission.claimantEmail;
    delete claim.submission.policyNumber;
    if (claim.intake) claim.intake = { ...claim.intake, claimant: { name: "Walk-in", role: "insured" }, policyNumber: undefined };
    const note = await sendCommunication(harness(claim).ctx("acknowledge"), "acknowledgment");

    const now = evaluateCompliance(claim, T0);
    expect(codes(now)).not.toContain("ACK_ON_TIME");
    expect(codes(now)).not.toContain("FORMS_PROVIDED");
    expect(find(now, "ACK_PENDING")?.detail).toContain(`notation ${note.id} is awaiting written delivery`);
    expect(find(now, "WRITTEN_DELIVERY_PENDING")).toMatchObject({ severity: "warning", ref: MDL_902.ack });
    expect(find(now, "WRITTEN_DELIVERY_PENDING")?.detail).toMatch(/Acknowledge the claim by phone or mail and record the date/);
    expect(critical(now)).toEqual([]);

    const later = evaluateCompliance(claim, at(16));
    expect(find(later, "WRITTEN_DELIVERY_PENDING")).toMatchObject({ severity: "critical" });
    expect(find(later, "WRITTEN_DELIVERY_PENDING")?.detail).toContain("has passed");
    expect(critical(later)).toEqual(expect.arrayContaining(["ACK_MISSING", "WRITTEN_DELIVERY_PENDING"]));
  });

  it("an emailed acknowledgment after the notation supersedes it", async () => {
    const claim = baseClaim("clean-auto");
    const email = claim.submission.claimantEmail;
    delete claim.submission.claimantEmail;
    delete claim.submission.policyNumber;
    if (claim.intake) claim.intake = { ...claim.intake, claimant: { name: "Walk-in", role: "insured" }, policyNumber: undefined };
    await sendCommunication(harness(claim).ctx("acknowledge"), "acknowledgment");
    claim.submission.claimantEmail = email;
    await sendCommunication(harness(claim).ctx("acknowledge", at(2)), "acknowledgment");
    const findings = evaluateCompliance(claim, at(3));
    expect(codes(findings)).toEqual(expect.arrayContaining(["ACK_ON_TIME", "FORMS_PROVIDED"]));
    expect(codes(findings)).not.toContain("WRITTEN_DELIVERY_PENDING");
  });
});

describe("evaluateCompliance — §7A decisions and denials", () => {
  it("flags a decision letter sent after the 21-day clock", async () => {
    const claim = baseClaim("clean-auto");
    markProofOfLoss(claim.compliance, T0.toISOString());
    claim.decision = { outcome: "approved", payoutCents: 100, decidedAt: at(25).toISOString(), decidedBy: { type: "human", id: "a" } };
    await sendCommunication(harness(claim).ctx("decision_notice", at(25)), "decision_acceptance");
    expect(find(evaluateCompliance(claim, at(25)), "DECISION_LATE")).toMatchObject({ severity: "critical", ref: MDL_902.decision });
  });

  it("flags a decision with no written notice", () => {
    const claim = baseClaim("clean-auto");
    claim.decision = { outcome: "approved", payoutCents: 100, decidedAt: T0.toISOString(), decidedBy: { type: "human", id: "a" } };
    expect(critical(evaluateCompliance(claim, T0))).toContain("DECISION_NOT_COMMUNICATED");
  });

  it("flags an overdue decision unless a §7B more-time notice went out within the 21 days", async () => {
    const claim = baseClaim("clean-auto");
    markProofOfLoss(claim.compliance, T0.toISOString());
    expect(find(evaluateCompliance(claim, at(10)), "DECISION_PENDING")).toBeDefined();
    expect(find(evaluateCompliance(claim, at(22)), "DECISION_OVERDUE")).toMatchObject({ severity: "critical" });
    await sendCommunication(harness(claim).ctx("human_review", at(15)), "info_request", { infoRequested: ["Repair invoice"] });
    const findings = evaluateCompliance(claim, at(22));
    expect(find(findings, "DECISION_EXTENDED")).toMatchObject({ severity: "info", ref: MDL_902.moreTime });
    expect(codes(findings)).not.toContain("DECISION_OVERDUE");
  });

  it("credits a §7B extension after a late decision when the status letters were on schedule (regression: DECISION_LATE)", async () => {
    const claim = baseClaim("water-damage-home");
    markProofOfLoss(claim.compliance, T0.toISOString());
    const notice = await sendCommunication(harness(claim).ctx("human_review", at(2)), "info_request", { infoRequested: ["Plumber's invoice"] });
    expect(find(evaluateCompliance(claim, at(30)), "DECISION_EXTENDED")).toMatchObject({ severity: "info", ref: MDL_902.moreTime });

    claim.decision = { outcome: "approved", payoutCents: 1_620_000, decidedAt: at(30).toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } };
    await sendCommunication(harness(claim).ctx("decision_notice", at(30)), "decision_acceptance");
    const findings = evaluateCompliance(claim, at(30));
    expect(find(findings, "DECISION_EXTENDED")).toMatchObject({ severity: "info", ref: MDL_902.moreTime });
    expect(find(findings, "DECISION_EXTENDED")?.detail).toContain(notice.id);
    expect(codes(findings)).not.toContain("DECISION_LATE");
    expect(critical(findings).filter((c) => /DECISION|STATUS/.test(c))).toEqual([]);
  });

  it("voids the extension when a 45-day status letter was missed before the decision", async () => {
    const claim = baseClaim("water-damage-home");
    markProofOfLoss(claim.compliance, T0.toISOString());
    await sendCommunication(harness(claim).ctx("human_review", at(2)), "info_request", { infoRequested: ["Plumber's invoice"] });
    expect(find(evaluateCompliance(claim, at(50)), "DECISION_OVERDUE")?.detail).toContain("extension lapsed");

    claim.decision = { outcome: "approved", payoutCents: 1_620_000, decidedAt: at(60).toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } };
    await sendCommunication(harness(claim).ctx("decision_notice", at(60)), "decision_acceptance");
    const findings = evaluateCompliance(claim, at(60));
    expect(find(findings, "DECISION_LATE")).toMatchObject({ severity: "critical" });
    expect(find(findings, "DECISION_LATE")?.detail).toContain("extension lapsed: status letter cycle 1");
    expect(codes(findings)).not.toContain("DECISION_EXTENDED");
  });

  it("reports when proofs of loss were never complete", () => {
    expect(find(evaluateCompliance(baseClaim("clean-auto"), T0), "AWAITING_PROOF_OF_LOSS")).toBeDefined();
  });

  it("requires a denial to cite a provision, and the letter to quote it", async () => {
    const claim = baseClaim("lapsed-policy");
    claim.decision = { outcome: "denied", payoutCents: 0, decidedAt: T0.toISOString(), decidedBy: { type: "human", id: "a" } };
    expect(critical(evaluateCompliance(claim, T0))).toContain("DENIAL_WITHOUT_PROVISION");

    const provision = "Personal Auto Policy — Policy Period and Territory";
    claim.decision.provision = provision;
    await sendCommunication(harness(claim).ctx("decision_notice"), "decision_denial");
    expect(find(evaluateCompliance(claim, T0), "DENIAL_CITES_PROVISION")?.detail).toContain(provision);

    claim.communications[0] = { ...claim.communications[0], bodyText: "We deny your claim." };
    expect(critical(evaluateCompliance(claim, T0))).toContain("DENIAL_LETTER_MISSING_PROVISION");
  });

  it("notes a decision communicated before proofs of loss were complete", async () => {
    const claim = baseClaim("suspicious-theft");
    claim.verification = { ...(await paidCleanAuto()).claim.verification!, proofOfLossComplete: false, recommendation: "investigate" };
    claim.decision = { outcome: "denied", payoutCents: 0, provision: "Duties After Loss", decidedAt: T0.toISOString(), decidedBy: { type: "human", id: "siu" } };
    await sendCommunication(harness(claim).ctx("decision_notice"), "decision_denial");
    const findings = evaluateCompliance(claim, T0);
    expect(find(findings, "DECISION_BEFORE_PROOF_OF_LOSS")).toMatchObject({ severity: "info" });
    expect(critical(findings)).toEqual([]);
  });
});

describe("evaluateCompliance — a denial under Duties After Loss before the duty could lapse (DENIAL_BEFORE_DUTY_LAPSED)", () => {
  const siu = getScenario("suspicious-theft");
  const REQUEST = siu?.preliminaryReviews?.[0]?.review as HumanReviewInput;
  const DENIAL = siu?.scriptedReview as HumanReviewInput;
  const LAPSED = "DENIAL_BEFORE_DUTY_LAPSED";

  const POLICE_ONLY = ["Police report number (if you have not yet reported the theft to the police, please do so now)"];
  const PHOTOS_ONLY = ["Photos of the damage"];
  const PROOF_OF_LOSS = ["A signed, sworn proof of loss within 60 days of our request"];
  const PAP_PROVISION = "Personal Auto Policy Part E — Duties After an Accident or Loss";

  interface DutiesOptions {
    provision?: string;
    reasonCode?: string;
    noEmail?: boolean;
    /** The claim file to start from (default: the hand-built suspicious-theft HO-3 claim). */
    scenario?: string;
    /** Written requests (day, items listed), in place of the scenario's day-`requestOn` request. */
    requests?: { on: number; items: string[] }[];
    /** Intake's missing-information list (what the acknowledgment letter lists). */
    missing?: string[];
    /** Send the acknowledgment letter on this day. */
    ackOn?: number;
    role?: "insured" | "third_party";
    proofOfLossOnFile?: boolean;
  }

  /**
   * The hand-built suspicious-theft claim file: the reviewer's written request on `requestOn` (none when undefined),
   * then the scenario's Duties After Loss denial on `deniedOn`, with its written denial letter.
   */
  async function dutiesDenial(deniedOn: number, requestOn: number | undefined, opts: DutiesOptions = {}): Promise<ClaimRecord> {
    const claim = baseClaim(opts.scenario ?? "suspicious-theft");
    if (opts.noEmail) {
      // No email on file and no policy to find the holder's: letters are filed as claim-file notations.
      delete claim.submission.claimantEmail;
      delete claim.submission.policyNumber;
      if (claim.intake) claim.intake = { ...claim.intake, claimant: { name: "Walk-in", role: "insured" }, policyNumber: undefined };
    }
    if (claim.intake && opts.role) claim.intake = { ...claim.intake, claimant: { ...claim.intake.claimant, role: opts.role } };
    if (claim.intake && opts.missing) claim.intake = { ...claim.intake, missingInformation: opts.missing };
    if (opts.proofOfLossOnFile) claim.submission.attachments = [...(claim.submission.attachments ?? []), { name: "sworn-proof-of-loss.pdf", kind: "proof_of_loss" }];
    if (opts.ackOn !== undefined) await sendCommunication(harness(claim).ctx("acknowledge", at(opts.ackOn)), "acknowledgment");
    claim.review = { requestedAt: T0.toISOString(), reasons: [], history: [] };
    const requests = opts.requests ?? (requestOn !== undefined ? [{ on: requestOn, items: REQUEST.infoRequested ?? [] }] : []);
    for (const r of requests) {
      claim.review.history.push({ ...REQUEST, infoRequested: r.items, decidedAt: at(r.on).toISOString() });
      await sendCommunication(harness(claim).ctx("human_review", at(r.on)), "info_request", { infoRequested: r.items });
    }
    const provision = opts.provision ?? (DENIAL.denialProvision as string);
    const final = { ...DENIAL, denialProvision: provision, reasonCode: opts.reasonCode ?? DENIAL.reasonCode, decidedAt: at(deniedOn).toISOString() };
    claim.review.history.push(final);
    claim.review.final = final;
    claim.decision = { outcome: "denied", payoutCents: 0, provision, decidedAt: at(deniedOn).toISOString(), decidedBy: { type: "human", id: DENIAL.reviewer } };
    await sendCommunication(harness(claim).ctx("decision_notice", at(deniedOn)), "decision_denial");
    return claim;
  }

  it("the hand-built scenario (requested on day 0, denied on day 61) raises no finding", async () => {
    expect(DENIAL).toMatchObject({ decision: "deny", reasonCode: "DUTIES_AFTER_LOSS" });
    expect(siu?.scriptedReviewAfterDays).toBe(61);
    const findings = evaluateCompliance(await dutiesDenial(61, 0), at(61));
    expect(codes(findings)).toContain("DENIAL_CITES_PROVISION");
    expect(codes(findings)).not.toContain(LAPSED);
  });

  it("flags a duties denial with no written request before it, as a warning under CTRL-DENIAL-PROVISION", async () => {
    const findings = evaluateCompliance(await dutiesDenial(0, undefined), at(0));
    const finding = find(findings, LAPSED);
    expect(finding).toMatchObject({ severity: "warning", ref: "Process Charter CTRL-DENIAL-PROVISION" });
    expect(finding && findingControl(finding)).toBe("CTRL-DENIAL-PROVISION");
    expect(finding?.detail).toContain("no written request for information reached the claimant before it");
    expect(finding?.detail).toContain("60 days after a written request to send a signed, sworn proof of loss");
    // A warning to follow up, not a control violation: it does not fail the attestation on its own.
    expect(critical(findings)).not.toContain(LAPSED);
  });

  it("flags a denial inside the 60 days after the first request (the same day, a week later, day 60) and not from day 61", async () => {
    for (const [requestOn, deniedOn] of [
      [0, 0],
      [0, 7],
      [3, 63],
    ]) {
      const finding = find(evaluateCompliance(await dutiesDenial(deniedOn, requestOn), at(deniedOn)), LAPSED);
      expect(finding, `requested day ${requestOn}, denied day ${deniedOn}`).toMatchObject({ severity: "warning" });
      expect(finding?.detail).toContain(`${deniedOn - requestOn} day(s) after the first written request`);
      expect(finding?.detail).toContain(`wait until ${at(requestOn + 61).toISOString().slice(0, 10)}`);
    }
    for (const deniedOn of [61, 75]) expect(codes(evaluateCompliance(await dutiesDenial(deniedOn, 0), at(deniedOn)))).not.toContain(LAPSED);
  });

  it("recognises the condition by the review's reason code or by the provision, and ignores other denials", async () => {
    const byCode = await dutiesDenial(0, undefined, { provision: "HO-3 Section I — Conditions", reasonCode: "DUTIES_AFTER_LOSS" });
    expect(codes(evaluateCompliance(byCode, at(0)))).toContain(LAPSED);
    const auto = await dutiesDenial(0, undefined, { provision: "Personal Auto Policy Part E — Duties After an Accident or Loss", reasonCode: "OTHER" });
    expect(codes(evaluateCompliance(auto, at(0)))).toContain(LAPSED);
    const exclusion = await dutiesDenial(0, undefined, { provision: "HO-3 Section I — Exclusions (Water: flood, surface water)", reasonCode: "EXCLUSION_APPLIES" });
    expect(codes(evaluateCompliance(exclusion, at(0)))).not.toContain(LAPSED);
    // An approval is never a duties denial.
    const { claim: paid } = await paidCleanAuto();
    expect(codes(evaluateCompliance(paid, T0))).not.toContain(LAPSED);
  });

  it("a request filed only as a claim-file notation has not reached the claimant, so it does not start the period", async () => {
    const claim = await dutiesDenial(61, 0, { noEmail: true });
    const notation = claim.communications.find((c) => c.kind === "info_request");
    expect(notation?.provider).toBe("claim-file-notation");
    const finding = find(evaluateCompliance(claim, at(61)), LAPSED);
    expect(finding?.detail).toContain(`notation ${notation?.id} is awaiting written delivery`);
  });

  it("runs the 60 days from the request that named the sworn proof of loss, not from an earlier request for something else", async () => {
    // Photos asked for on day 0; the proof of loss first asked for on day 40; denied on day 65 (65 days after the first request).
    const claim = await dutiesDenial(65, undefined, { requests: [{ on: 0, items: PHOTOS_ONLY }, { on: 40, items: PROOF_OF_LOSS }] });
    const proofRequest = claim.communications.filter((c) => c.kind === "info_request")[1];
    const finding = find(evaluateCompliance(claim, at(65)), LAPSED);
    expect(finding).toMatchObject({ severity: "warning", ref: "Process Charter CTRL-DENIAL-PROVISION" });
    expect(finding?.detail).toContain(`25 day(s) after the first written request for a signed, sworn proof of loss (${proofRequest.id}, ${at(40).toISOString().slice(0, 10)})`);
    expect(finding?.detail).toContain(`wait until ${at(101).toISOString().slice(0, 10)}`);
    // Day 101 is the first day after that request's 60 days.
    expect(codes(evaluateCompliance(await dutiesDenial(101, undefined, { requests: [{ on: 0, items: PHOTOS_ONLY }, { on: 40, items: PROOF_OF_LOSS }] }), at(101)))).not.toContain(LAPSED);
  });

  it("an acknowledgment that lists the proof of loss form is the request that starts the 60 days", async () => {
    const opts: DutiesOptions = { missing: ["Signed proof of loss form"], ackOn: 0, requests: [{ on: 30, items: POLICE_ONLY }] };
    const early = await dutiesDenial(50, undefined, opts);
    const ack = early.communications.find((c) => c.kind === "acknowledgment");
    expect(find(evaluateCompliance(early, at(50)), LAPSED)?.detail).toContain(`50 day(s) after the first written request for a signed, sworn proof of loss (${ack?.id},`);
    expect(codes(evaluateCompliance(await dutiesDenial(61, undefined, opts), at(61)))).not.toContain(LAPSED);
    // An acknowledgment that lists nothing to send is not a request.
    const nothingAsked = await dutiesDenial(61, undefined, { missing: [], ackOn: 0 });
    expect(find(evaluateCompliance(nothingAsked, at(61)), LAPSED)?.detail).toContain("no written request for information reached the claimant before it");
  });

  it("when no request named a proof of loss, says the 60-day duty does not apply and applies the reasonable-time control", async () => {
    const policeOnly = await dutiesDenial(61, undefined, { requests: [{ on: 0, items: POLICE_ONLY }] });
    const request = policeOnly.communications.find((c) => c.kind === "info_request");
    const finding = find(evaluateCompliance(policeOnly, at(61)), LAPSED);
    expect(finding).toMatchObject({ severity: "warning", ref: "Process Charter CTRL-DENIAL-PROVISION" });
    expect(finding?.detail).toContain("no written request that reached the claimant named a signed, sworn proof of loss");
    expect(finding?.detail).toContain(`the first (${request?.id}, ${at(0).toISOString().slice(0, 10)}) asked for "Police report number`);
    expect(finding?.detail).toContain(`The ${DUTIES_PROOF_OF_LOSS_DAYS}-day proof-of-loss duty does not apply and cannot be the basis of this denial`);
    expect(finding?.detail).toContain(`Meridian allows ${REASONABLE_TIME_DAYS} days as a reasonable time to comply with a written request (a Meridian control setting, not policy text)`);
    expect(finding?.detail).toContain("61 day(s) before the denial, so that time had run");

    // Ten days after the request, that time had not run either.
    const tooSoon = find(evaluateCompliance(await dutiesDenial(10, undefined, { requests: [{ on: 0, items: POLICE_ONLY }] }), at(10)), LAPSED);
    expect(tooSoon?.detail).toContain(`The denial came 10 day(s) after the first written request`);
    expect(tooSoon?.detail).toContain(`so that time had not run: wait until ${at(REASONABLE_TIME_DAYS + 1).toISOString().slice(0, 10)}`);
  });

  it("when a signed proof of loss is on file, says the insured performed that duty, even if a later request asked for another", async () => {
    const claim = await dutiesDenial(61, 0, { proofOfLossOnFile: true });
    const finding = find(evaluateCompliance(claim, at(61)), LAPSED);
    expect(finding?.detail).toContain(`a signed proof of loss is on file (sworn-proof-of-loss.pdf, sent with the notice of claim on ${T0.toISOString().slice(0, 10)}), so the insured performed that duty`);
    expect(finding?.detail).toContain(`The ${DUTIES_PROOF_OF_LOSS_DAYS}-day proof-of-loss duty does not apply`);
  });

  it("does not apply the 60-day proof-of-loss period to a Personal Auto Policy denial: no fixed period, a written request and a reasonable time", async () => {
    const pap = (deniedOn: number, requests?: DutiesOptions["requests"]) =>
      dutiesDenial(deniedOn, undefined, { scenario: "clean-auto", provision: PAP_PROVISION, reasonCode: "DUTIES_AFTER_LOSS", requests });
    const asked = [{ on: 0, items: [...POLICE_ONLY, "A signed proof of loss"] }];

    const ran = await pap(61, asked);
    expect(ran.intake?.lineOfBusiness).toBe("auto");
    const finding = find(evaluateCompliance(ran, at(61)), LAPSED);
    expect(finding).toMatchObject({ severity: "warning", ref: "Process Charter CTRL-DENIAL-PROVISION" });
    expect(finding?.detail).toContain("rests on the Personal Auto Policy's Duties After an Accident or Loss condition");
    expect(finding?.detail).toContain("That condition sets no fixed period");
    expect(finding?.detail).toContain("a written request and a reasonable time to comply must come before a denial for not cooperating or not submitting a proof of loss");
    expect(finding?.detail).toContain(`Meridian allows ${REASONABLE_TIME_DAYS} days as a reasonable time to comply with a written request (a Meridian control setting, not policy text)`);
    expect(finding?.detail).toContain("61 day(s) before the denial, so that time had run");
    expect(finding?.detail).not.toMatch(/60[- ]day|60 days|sworn proof of loss/);

    const soon = find(evaluateCompliance(await pap(20, asked), at(20)), LAPSED);
    expect(soon?.detail).toContain(`so that time had not run: wait until ${at(REASONABLE_TIME_DAYS + 1).toISOString().slice(0, 10)}`);
    expect(soon?.detail).not.toMatch(/60[- ]day|60 days/);

    const unasked = find(evaluateCompliance(await pap(61), at(61)), LAPSED);
    expect(unasked?.detail).toContain("no written request for information reached the claimant before it");
    expect(unasked?.detail).toContain("that condition sets no fixed period");
    expect(unasked?.detail).not.toMatch(/60[- ]day|60 days/);
  });

  it("flags a duties denial of a third-party claimant: the insured's duties do not bind them", async () => {
    // Even after a written request for a proof of loss and the full 60 days.
    const thirdParty = await dutiesDenial(61, 0, { role: "third_party" });
    const finding = find(evaluateCompliance(thirdParty, at(61)), LAPSED);
    expect(finding).toMatchObject({ severity: "warning", ref: "Process Charter CTRL-DENIAL-PROVISION" });
    expect(finding?.detail).toContain("the claimant is a third party, not the insured");
    expect(finding?.detail).toContain("it does not bind someone claiming against the insured");
    expect(finding?.detail).toContain("Decide the claim on liability and damages");
    // The same file for the insured clears.
    expect(codes(evaluateCompliance(await dutiesDenial(61, 0), at(61)))).not.toContain(LAPSED);

    const autoThirdParty = await dutiesDenial(61, 0, { scenario: "clean-auto", provision: PAP_PROVISION, reasonCode: "DUTIES_AFTER_LOSS", role: "third_party" });
    expect(find(evaluateCompliance(autoThirdParty, at(61)), LAPSED)?.detail).toContain("a person seeking coverage under the policy");
  });
});

describe("evaluateCompliance — §7B status letters", () => {
  it("flags a status letter not sent by the 45-day mark", () => {
    const claim = baseClaim("clean-auto");
    expect(find(evaluateCompliance(claim, at(46)), "STATUS_LETTER_OVERDUE")).toMatchObject({ severity: "critical", ref: MDL_902.moreTime });
  });

  it("accepts an on-time status letter and reports the next due date", async () => {
    const claim = baseClaim("clean-auto");
    await sendCommunication(harness(claim).ctx("human_review", at(44)), "status_update", { reason: "Investigating." });
    const f = find(evaluateCompliance(claim, at(46)), "STATUS_LETTERS_ON_SCHEDULE");
    expect(f?.detail).toContain("1 §7B status letter(s) sent on time");
    expect(f?.detail).toContain(`next letter due ${at(90).toISOString().slice(0, 10)}`);
  });

  it("a late decision letter does not erase a missed status letter (regression)", async () => {
    const claim = baseClaim("water-damage-home");
    markProofOfLoss(claim.compliance, T0.toISOString());
    claim.decision = { outcome: "approved", payoutCents: 1_620_000, decidedAt: at(60).toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } };
    await sendCommunication(harness(claim).ctx("decision_notice", at(60)), "decision_acceptance");
    const findings = evaluateCompliance(claim, at(60));
    expect(find(findings, "STATUS_LETTER_OVERDUE")).toMatchObject({ severity: "critical", ref: MDL_902.moreTime });
    expect(find(findings, "STATUS_LETTER_OVERDUE")?.detail).toContain("none was sent before the written decision");
    expect(codes(findings)).not.toContain("STATUS_LETTERS_ON_SCHEDULE");
  });

  it("still catches a missed cycle on files closed as not_applicable before the fix", async () => {
    const claim = baseClaim("water-damage-home");
    markProofOfLoss(claim.compliance, T0.toISOString());
    claim.decision = { outcome: "approved", payoutCents: 1_620_000, decidedAt: at(60).toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } };
    await sendCommunication(harness(claim).ctx("decision_notice", at(60)), "decision_acceptance");
    for (const c of claim.compliance.clocks) if (c.key === "status_45d") c.status = "not_applicable";
    expect(critical(evaluateCompliance(claim, at(60)))).toContain("STATUS_LETTER_OVERDUE");
  });

  it("flags a late status letter", async () => {
    const claim = baseClaim("clean-auto");
    await sendCommunication(harness(claim).ctx("human_review", at(50)), "status_update", { reason: "Investigating." });
    expect(critical(evaluateCompliance(claim, at(50)))).toContain("STATUS_LETTER_LATE");
  });
});

describe("evaluateCompliance — §4 evidence, segregation of duties, four-eyes", () => {
  it("flags completed steps and letters with no audit evidence", async () => {
    const { claim, h } = await paidCleanAuto();
    const events = (await h.events()).filter((e) => !(e.action === "step.completed" && e.step === "verify") && e.action !== "email.sent");
    const findings = evaluateCompliance(claim, T0, { events });
    expect(find(findings, "FILE_EVIDENCE_MISSING")?.detail).toContain("verify");
    expect(find(findings, "COMM_EVIDENCE_MISSING")?.detail).toContain(claim.communications[0].id);
  });

  it("falls back to the run trace when no events are passed", async () => {
    const { claim } = await paidCleanAuto();
    expect(find(evaluateCompliance(claim, T0), "FILE_RECONSTRUCTABLE")?.detail).toContain("run trace");
    claim.run.trace = claim.run.trace.filter((t) => t.step !== "grade");
    expect(find(evaluateCompliance(claim, T0), "FILE_TRACE_GAP")?.detail).toContain("grade");
  });

  it("flags payment before the decision, on a denial, and for the wrong amount", async () => {
    const { claim } = await paidCleanAuto();
    const early = structuredClone(claim);
    early.payment = { ...early.payment!, createdAt: new Date(T0.getTime() - 60_000).toISOString() };
    expect(critical(evaluateCompliance(early, T0))).toContain("PAYMENT_BEFORE_DECISION");

    const wrong = structuredClone(claim);
    wrong.payment = { ...wrong.payment!, amountCents: 999_999 };
    expect(critical(evaluateCompliance(wrong, T0))).toContain("PAYMENT_AMOUNT_MISMATCH");

    const denied = structuredClone(claim);
    denied.decision = { ...denied.decision!, outcome: "denied", provision: "x" };
    expect(critical(evaluateCompliance(denied, T0))).toContain("PAYMENT_ON_DENIAL");

    const orphan = structuredClone(claim);
    delete orphan.decision;
    expect(critical(evaluateCompliance(orphan, T0))).toContain("PAYMENT_WITHOUT_DECISION");
  });

  it("requires a human on approvals above the straight-through limit", async () => {
    const { claim } = await paidCleanAuto();
    const big = structuredClone(claim);
    big.decision = { ...big.decision!, payoutCents: 1_750_000 };
    big.payment = { ...big.payment!, amountCents: 1_750_000 };
    expect(find(evaluateCompliance(big, T0), "FOUR_EYES_VIOLATION")).toMatchObject({ severity: "critical", ref: "Process Charter CTRL-FOUR-EYES-HIGH-VALUE" });
    big.decision.decidedBy = { type: "human", id: "adjuster.lee" };
    expect(find(evaluateCompliance(big, T0), "FOUR_EYES_HUMAN_APPROVAL")?.detail).toContain("adjuster.lee");
    // The configured limit is honored.
    expect(codes(evaluateCompliance(claim, T0, { autoApproveLimitCents: 100_000 }))).toContain("FOUR_EYES_VIOLATION");
  });

  it("fails an approval while the policy was not in force unless the reviewer documented a coverage override", async () => {
    const { claim } = await paidCleanAuto();
    const lapsed = structuredClone(claim);
    lapsed.verification = { ...lapsed.verification!, policyInForceAtLoss: false, covered: false };
    expect(find(evaluateCompliance(lapsed, T0), "APPROVAL_POLICY_NOT_IN_FORCE")).toMatchObject({ severity: "critical", ref: "Process Charter CTRL-POL-INFORCE" });

    const reasonOnly = structuredClone(lapsed);
    reasonOnly.decision = { ...reasonOnly.decision!, decidedBy: { type: "human", id: "adjuster.lee" } };
    reasonOnly.review = { requestedAt: T0.toISOString(), reasons: [], history: [], final: { reviewer: "adjuster.lee", decision: "approve", reasonCode: "OTHER", decidedAt: T0.toISOString() } };
    expect(critical(evaluateCompliance(reasonOnly, T0))).toContain("APPROVAL_POLICY_NOT_IN_FORCE");

    const documented = structuredClone(reasonOnly);
    documented.review!.final!.notes = "Reinstatement with no lapse confirmed by underwriting.";
    const findings = evaluateCompliance(documented, T0);
    expect(find(findings, "COVERAGE_OVERRIDE_DOCUMENTED")).toMatchObject({ severity: "warning", ref: "Process Charter CTRL-POL-INFORCE" });
    expect(find(findings, "COVERAGE_OVERRIDE_DOCUMENTED")?.detail).toContain("override documented");
    expect(find(findings, "COVERAGE_OVERRIDE_DOCUMENTED")?.detail).not.toContain("Reinstatement");
    expect(critical(findings)).toEqual([]);
    expect(codes(evaluateCompliance(claim, T0))).not.toContain("APPROVAL_POLICY_NOT_IN_FORCE");
  });

  it("surfaces other critical Assayer deviations on the latest grade as warnings", async () => {
    const { claim } = await paidCleanAuto();
    const grade = (stage: "pre_decision" | "final", gradedAt: string, deviations: GradeReport["deviations"]): GradeReport => ({
      id: `grd_${stage}`,
      stage,
      gradedAt,
      charterVersion: "1.0.0",
      overallScore: 70,
      letter: "C",
      dimensions: [],
      deviations,
      agentScores: [],
      routing: { decision: "human_review", reasons: [] },
      recommendations: [],
      narrative: "",
      mode: "simulated",
    });
    claim.grades = [
      grade("pre_decision", T0.toISOString(), [
        { type: "control_violation", control: "CTRL-RISK-ROUTING", step: "grade", severity: "critical", detail: "Routed straight-through with a high fraud signal" },
        { type: "control_violation", control: "CTRL-POL-INFORCE", step: "verify", severity: "critical", detail: "covered by its own check" },
        { type: "sla_breach", control: "CTRL-ACK-15D", step: "acknowledge", severity: "warning", detail: "late" },
      ]),
    ];
    const findings = evaluateCompliance(claim, T0).filter((f) => f.code === "CRITICAL_DEVIATION_ON_FILE");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ severity: "warning", ref: "Process Charter CTRL-RISK-ROUTING" });
    expect(findings[0].detail).toContain("Routed straight-through with a high fraud signal");
    expect(findingControl(findings[0])).toBe("CTRL-RISK-ROUTING");
  });

  it("notes illustrative state profiles and an unresolved jurisdiction", () => {
    const de = baseClaim("clean-auto");
    de.compliance = initComplianceState({ notificationAt: T0.toISOString(), jurisdiction: "DE" });
    expect(find(evaluateCompliance(de, T0), "PROFILE_NEEDS_LEGAL_REVIEW")?.detail).toContain("DE-18-902");
    const unknown = baseClaim("clean-auto");
    unknown.compliance = initComplianceState({ notificationAt: T0.toISOString() });
    expect(find(evaluateCompliance(unknown, T0), "JURISDICTION_UNRESOLVED")).toMatchObject({ severity: "warning" });
  });
});

describe("complianceCloseStep", () => {
  it("attests, grades final, closes, and audits compliance.attested under §4", async () => {
    const { claim, h } = await paidCleanAuto();
    const out = await complianceCloseStep.run(h.ctx("compliance_close"));

    expect(out).toMatchObject({ status: "completed", mode: "system" });
    expect(out.summary).toContain("Attestation PASSED");
    expect(claim.status).toBe("closed");
    expect(grading.calls).toEqual([{ stage: "final", hadAttestation: true }]);
    expect(claim.grades.filter((g) => g.stage === "final")).toHaveLength(1);

    const attested = (await h.events()).find((e) => e.action === "compliance.attested");
    expect(attested).toMatchObject({ category: "compliance", regulatoryRefs: [MDL_902.fileDocumentation], detail: { passed: true, ledgerOk: true } });
    const verification = await h.ledger.verify();
    // The attestation commits to the ledger as it stood before the attestation event itself.
    expect(claim.compliance.attestation).toMatchObject({ by: "compliance-agent", passed: true, at: T0.toISOString(), eventCount: verification.count - 1 });
    expect(claim.compliance.attestation?.ledgerHeadHash).toBe(attested?.prevHash);
    expect(codes(claim.compliance.findings)).toContain("LEDGER_VERIFIED");
    expect(complianceCloseStep).toMatchObject({ step: "compliance_close", agent: "compliance-agent" });
  });

  it("keeps findings raised by other modules and replaces its own on re-run (no duplicate final grade)", async () => {
    const { claim, h } = await paidCleanAuto();
    const external: ComplianceFinding = { code: "PAYOUT_RETURNED", severity: "warning", detail: "returned by bank", at: T0.toISOString() };
    claim.compliance.findings.push(external);
    await complianceCloseStep.run(h.ctx("compliance_close"));
    const firstCount = claim.compliance.findings.length;
    await complianceCloseStep.run(h.ctx("compliance_close", at(1)));
    expect(claim.compliance.findings).toHaveLength(firstCount);
    expect(claim.compliance.findings).toContainEqual(external);
    expect(grading.calls).toHaveLength(1);
    expect(mergeFindings([external, { ...external, code: "ACK_ON_TIME" }], [])).toEqual([external]);
  });

  it("fails the attestation when the ledger has been tampered with", async () => {
    const { claim, h } = await paidCleanAuto();
    const audit = h.ctx("compliance_close").db.collection<AuditEvent>("audit");
    const victim = (await audit.list()).find((e) => e.action === "email.sent");
    if (!victim) throw new Error("no event");
    await audit.upsert({ ...victim, detail: { ...victim.detail, kind: "forged" } });

    const out = await complianceCloseStep.run(h.ctx("compliance_close"));
    expect(out.summary).toContain("Attestation FAILED");
    expect(claim.compliance.attestation?.passed).toBe(false);
    expect(find(claim.compliance.findings, "LEDGER_BROKEN")).toMatchObject({ severity: "critical", ref: MDL_902.fileDocumentation });
  });

  it("fails the attestation for a straight-through approval on a policy not in force", async () => {
    const { claim, h } = await paidCleanAuto();
    claim.verification = { ...claim.verification!, policyInForceAtLoss: false };
    const out = await complianceCloseStep.run(h.ctx("compliance_close"));
    expect(out.summary).toContain("Attestation FAILED");
    expect(critical(claim.compliance.findings)).toEqual(["APPROVAL_POLICY_NOT_IN_FORCE"]);
  });

  it("fails the attestation on a critical control violation", async () => {
    const { claim, h } = await paidCleanAuto();
    claim.decision = { ...claim.decision!, payoutCents: 1_750_000 };
    claim.payment = { ...claim.payment!, amountCents: 1_750_000 };
    await complianceCloseStep.run(h.ctx("compliance_close"));
    expect(claim.compliance.attestation?.passed).toBe(false);
    expect(critical(claim.compliance.findings)).toEqual(["FOUR_EYES_VIOLATION"]);
  });
});

describe("buildAuditPack", () => {
  it("exports an examiner-ready claim file with a chronological timeline and chain proof", async () => {
    const { claim, h } = await paidCleanAuto();
    await complianceCloseStep.run(h.ctx("compliance_close"));
    // Another claim's events in the same ledger must not leak into this pack.
    await h.ledger.append({ ts: T0.toISOString(), claimId: "CLM-OTHER", actor: { type: "system", id: "x" }, action: "claim.received", category: "workflow", detail: {} });
    const events = await h.ledger.list();
    const verification = await h.ledger.verify();
    const pack = buildAuditPack(claim, events, verification, { generatedAt: at(1) });

    expect(pack.format).toBe(AUDIT_PACK_FORMAT);
    expect(pack.generatedAt).toBe(at(1).toISOString());
    expect(pack.regime).toMatchObject({ jurisdiction: "TX", profile: { id: "NAIC-MDL-902", dayCounting: "calendar", decisionCounting: "calendar", statusCounting: "calendar" } });
    expect(pack.claim).toMatchObject({ id: claim.id, status: "closed", notificationAt: claim.submission.receivedAt, decision: { outcome: "approved", payoutCents: 268_000 } });

    const own = events.filter((e) => e.claimId === claim.id);
    expect(pack.timeline.map((t) => t.seq)).toEqual(own.map((e) => e.seq));
    expect(pack.timeline.every((t, i, all) => i === 0 || all[i - 1].seq < t.seq)).toBe(true);
    expect(pack.timeline.every((t) => t.hashValid)).toBe(true);
    expect(pack.timeline.some((t) => t.action === "compliance.attested")).toBe(true);

    expect(pack.communications.map((c) => c.kind)).toEqual(["acknowledgment", "decision_acceptance", "payment_confirmation"]);
    for (const c of pack.communications) {
      expect(c).not.toHaveProperty("bodyText");
      expect(c).not.toHaveProperty("bodyHtml");
      expect(c.bodySha256.text).toMatch(/^[0-9a-f]{64}$/);
      expect(c.to).toBe("d***@example.com");
    }
    expect(JSON.stringify(pack)).not.toContain("Dear Dana");

    expect(pack.clocks.find((c) => c.key === "ack_15d")).toMatchObject({ status: "met", elapsedDays: 0 });
    expect(pack.findings.find((f) => f.code === "ACK_ON_TIME")).toMatchObject({ control: "CTRL-ACK-15D" });
    expect(pack.findingSummary.critical).toBe(0);
    expect(pack.attestation).toMatchObject({ passed: true });
    expect(pack.grades.map((g) => g.stage)).toEqual(["final"]);
    expect(pack.chainProof).toMatchObject({ ok: true, count: verification.count, headHash: verification.headHash, brokenAtSeq: null, claimEventCount: own.length, claimEventsHashValid: true, invalidSeqs: [] });
    expect(pack.steps.find((s) => s.id === "payment")).toMatchObject({ status: "completed" });
  });

  it("maps per-finding codes to their control and exports the §7B extension date", async () => {
    const claim = baseClaim("water-damage-home");
    delete claim.submission.claimantEmail;
    delete claim.submission.policyNumber;
    if (claim.intake) claim.intake = { ...claim.intake, claimant: { name: "Walk-in", role: "insured" }, policyNumber: undefined };
    const h = harness(claim);
    await sendCommunication(h.ctx("acknowledge"), "acknowledgment");
    markProofOfLoss(claim.compliance, T0.toISOString());
    const decision = claim.compliance.clocks.find((c) => c.key === "decision_21d");
    if (decision) decision.extendedAt = at(2).toISOString();
    const pack = buildAuditPack(claim, await h.ledger.list(), await h.ledger.verify());
    expect(pack.findings.find((f) => f.code === "WRITTEN_DELIVERY_PENDING")).toMatchObject({ control: "CTRL-ACK-15D" });
    expect(pack.clocks.find((c) => c.key === "decision_21d")).toMatchObject({ extendedAt: at(2).toISOString() });
    expect(findingControl({ code: "WRITTEN_DELIVERY_PENDING", ref: MDL_902.decision })).toBe("CTRL-DECISION-21D");
    expect(findingControl({ code: "UNKNOWN_CODE", ref: "Process Charter CTRL-X" })).toBeNull();
  });

  it("surfaces a tampered event in the chain proof", async () => {
    const { claim, h } = await paidCleanAuto();
    const audit = h.ctx("payment").db.collection<AuditEvent>("audit");
    const victim = (await audit.list()).find((e) => e.claimId === claim.id && e.action === "email.sent");
    if (!victim) throw new Error("no event");
    await audit.upsert({ ...victim, detail: { ...victim.detail, to: "someone-else" } });
    const pack = buildAuditPack(claim, await h.ledger.list(), await h.ledger.verify());
    expect(pack.chainProof).toMatchObject({ ok: false, brokenAtSeq: victim.seq, claimEventsHashValid: false, invalidSeqs: [victim.seq] });
  });
});
