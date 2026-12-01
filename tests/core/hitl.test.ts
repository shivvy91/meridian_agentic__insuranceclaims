import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentContext } from "@/core/agent";
import type { CommunicationKind, HumanReviewInput } from "@/core/types";

const h = vi.hoisted(() => ({
  comms: [] as { kind: string; opts: unknown; agent: string; step: string }[],
  decisions: [] as { reviewer: string; decision: string; agent: string; decidedAt: string }[],
}));

vi.mock("@/agents/registry", async () => {
  const { ALL_STEPS, scriptedHandlers } = await import("./fakes");
  const { humanReviewStep } = await import("@/core/hitl");
  return { STEP_ORDER: ALL_STEPS, STEP_HANDLERS: { ...scriptedHandlers(), human_review: humanReviewStep }, AGENT_ROSTER: [] };
});
vi.mock("@/agents/assayer", async () => {
  const f = await import("./fakes");
  return {
    getActiveCharter: async () => f.stubCharter(),
    recordHumanDecision: async (ctx: AgentContext, review: HumanReviewInput & { decidedAt: string }) => {
      h.decisions.push({ reviewer: review.reviewer, decision: review.decision, agent: ctx.agent, decidedAt: review.decidedAt });
      return f.fakeRecordHumanDecision(ctx, review);
    },
  };
});
vi.mock("@/agents/comms", async () => {
  const f = await import("./fakes");
  return {
    sendCommunication: async (ctx: AgentContext, kind: CommunicationKind, opts?: { infoRequested?: string[]; reason?: string }) => {
      h.comms.push({ kind, opts, agent: ctx.agent, step: ctx.step });
      return f.fakeSendCommunication(ctx, kind, opts);
    },
  };
});

import { createClaimRecord } from "@/core/claim-factory";
import { loadConfig, type AppConfig } from "@/core/config";
import { getDatabase } from "@/core/db";
import { ConflictError, ValidationError } from "@/core/errors";
import {
  THIRD_PARTY_PAYMENT_REFUSAL,
  applyHumanReview,
  humanReviewStep,
  isThirdPartyClaim,
  parseHumanReviewInput,
  routeClaim,
  straightThroughBlockers,
  validateReviewAgainstClaim,
  type HitlDeps,
} from "@/core/hitl";
import { createLedger, type AuditLedger } from "@/core/ledger";
import { createLlmClient } from "@/core/llm";
import { Orchestrator, buildAgentContext, type OrchestratorDeps } from "@/core/orchestrator";
import { createPolicyRepository } from "@/core/policy-repo";
import { MDL_902 } from "@/core/regulatory";
import type { ClaimRecord, FnolSubmission, GradeReport, Policy } from "@/core/types";
import { getScenario } from "@/data/scenarios";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubIntegrations, stubCharter } from "./fakes";

const NOW = new Date();

interface Harness {
  deps: OrchestratorDeps;
  hitl: HitlDeps;
  orchestrator: Orchestrator;
  ledger: AuditLedger;
  /** Submits a scenario through the scripted agents and runs it to its first pause. */
  start(scenarioId: string, overrides?: Partial<FnolSubmission>): Promise<ClaimRecord>;
}

function setup(configPatch: Partial<AppConfig> = {}): Harness {
  const db = getDatabase(mkdtempSync(join(tmpdir(), "meridian-hitl-")));
  const config: AppConfig = { ...loadConfig(), dataDir: db.dataDir, ...configPatch };
  const ledger = createLedger(db);
  const deps: OrchestratorDeps = { config, db, ledger, llm: createLlmClient(config), integrations: stubIntegrations(), policies: createPolicyRepository(), now: () => new Date(NOW) };
  const orchestrator = new Orchestrator(deps);
  return {
    deps,
    hitl: { orchestrator, now: deps.now },
    orchestrator,
    ledger,
    async start(scenarioId, overrides = {}) {
      const base = getScenario(scenarioId)?.buildSubmission(NOW);
      if (!base) throw new Error(scenarioId);
      const submission = { ...base, ...overrides };
      const claim = await db.collection<ClaimRecord>("claims").upsert(await createClaimRecord(db, submission, stubCharter(), NOW));
      return orchestrator.advance(claim.id);
    },
  };
}

const stepOf = (claim: ClaimRecord, id: string) => claim.run.steps.find((s) => s.id === id);
const policies = createPolicyRepository();
const policyOf = async (claim: ClaimRecord): Promise<Policy> => {
  const policy = await policies.get(claim.intake?.policyNumber ?? claim.submission.policyNumber ?? "");
  if (!policy) throw new Error(`no policy for ${claim.id}`);
  return policy;
};
/** The claim as the assayer would have it if it had routed straight-through. */
const gradedStraightThrough = (claim: ClaimRecord): ClaimRecord => ({
  ...structuredClone(claim),
  grades: [{ ...(claim.grades[0] as GradeReport), routing: { decision: "straight_through", reasons: ["looks fine"] } }],
  review: undefined,
});

async function expectValidation(p: Promise<unknown>, path: string): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ValidationError);
  expect((err as ValidationError).issues.map((i) => i.path)).toContain(path);
}

beforeEach(() => {
  h.comms.length = 0;
  h.decisions.length = 0;
});

describe("humanReviewStep", () => {
  it("auto-decides a straight-through claim: approved at the recommended payout, attributed to the policy", async () => {
    const t = setup();
    const claim = await t.start("clean-auto");
    expect(claim.status).toBe("closed");
    expect(claim.review).toMatchObject({ requestedAt: NOW.toISOString(), reasons: [], history: [], straightThrough: { at: NOW.toISOString(), reasons: ["All straight-through criteria met"] } });
    expect(claim.decision).toEqual({ outcome: "approved", payoutCents: 268_000, decidedAt: NOW.toISOString(), decidedBy: { type: "system", id: "straight-through-policy" } });
    expect(stepOf(claim, "human_review")).toMatchObject({ status: "completed", mode: "system" });
    const event = (await t.ledger.list({ claimId: claim.id })).find((e) => e.action === "review.straight_through");
    expect(event).toMatchObject({ category: "decision", actor: { type: "system", id: "straight-through-policy" }, mode: "system", regulatoryRefs: [MDL_902.decision], detail: { payoutCents: 268_000, gradeLetter: "A" } });
  });

  it("waits for a person with the assayer's routing reasons", async () => {
    const t = setup();
    const claim = await t.start("water-damage-home");
    expect(claim.status).toBe("awaiting_human");
    expect(stepOf(claim, "human_review")).toMatchObject({ status: "waiting", mode: "human" });
    expect(claim.review).toEqual({ requestedAt: NOW.toISOString(), reasons: ["Payout above straight-through limit"], history: [] });
    expect(claim.decision).toBeUndefined();
  });

  it("overrides a straight-through grade that breaks the four-eyes limit", async () => {
    const t = setup();
    const claim = await t.start("water-damage-home");
    const grade = claim.grades[0] as GradeReport;
    const ctx = buildAgentContext(t.deps, {
      claim: { ...structuredClone(claim), grades: [{ ...grade, routing: { decision: "straight_through", reasons: ["looks fine"] } }], review: undefined },
      step: "human_review",
      agent: "human",
      charter: stubCharter(),
    });
    const outcome = await humanReviewStep.run(ctx);
    expect(outcome.status).toBe("waiting");
    expect(ctx.claim.review?.reasons).toEqual(["Review gate override: Payout $18,000.00 exceeds the straight-through limit of $5,000.00"]);
    expect(ctx.claim.decision).toBeUndefined();
  });

  it("never pays a claimant whose email differs from the policyholder's straight-through (gate looks the policy up)", async () => {
    const t = setup();
    const claim = await t.start("clean-auto", { claimantEmail: "mallory@attacker.example" });
    expect(claim.status).toBe("awaiting_human");
    expect(claim.grades[0]?.routing.decision).toBe("straight_through");
    expect(claim.review?.reasons).toEqual(["Review gate override: Claimant email differs from the policyholder email on file — payee unverified"]);
    expect(claim.decision).toBeUndefined();
    expect(claim.payment).toBeUndefined();
  });

  it("never sends a third-party claimant straight-through", async () => {
    const t = setup();
    const claim = await t.start("clean-auto");
    expect(claim.status).toBe("closed");
    const intake = claim.intake!;
    const ctx = buildAgentContext(t.deps, {
      claim: { ...gradedStraightThrough(claim), intake: { ...intake, claimant: { ...intake.claimant, role: "third_party" } }, decision: undefined },
      step: "human_review",
      agent: "human",
      charter: stubCharter(),
    });
    const outcome = await humanReviewStep.run(ctx);
    expect(outcome.status).toBe("waiting");
    expect(ctx.claim.review?.reasons).toEqual(["Review gate override: Claimant is a third party, not the named insured — the payee must be verified by a person"]);
    expect(ctx.claim.decision).toBeUndefined();
  });

  it("applies a reviewer's final decision already on file when resumed", async () => {
    const t = setup();
    const claim = await t.start("water-damage-home");
    const ctx = buildAgentContext(t.deps, { claim: structuredClone(claim), step: "human_review", agent: "human", charter: stubCharter() });
    ctx.claim.review = { ...(ctx.claim.review ?? { requestedAt: "", reasons: [] }), history: [], final: { reviewer: "adjuster.lee", decision: "adjust", approvedPayoutCents: 1_620_000, decidedAt: NOW.toISOString() } };
    const outcome = await humanReviewStep.run(ctx);
    expect(outcome).toEqual({ status: "completed", summary: "Adjusted and approved by adjuster.lee: $16,200.00", mode: "human" });
    expect(ctx.claim.decision).toMatchObject({ outcome: "approved", payoutCents: 1_620_000, decidedBy: { type: "human", id: "adjuster.lee" } });
    expect(ctx.claim.status).toBe("approved");
  });
});

describe("routing guards (pure)", () => {
  const routing = loadConfig().routing;

  it("requires a grade, and honours always_human", async () => {
    const t = setup();
    const claim = await t.start("water-damage-home");
    expect(routeClaim({ ...claim, grades: [] }, routing)).toEqual({ straightThrough: false, reasons: ["No pre-decision grade from the assayer on file"] });
    const stGrade = { ...(claim.grades[0] as GradeReport), routing: { decision: "straight_through" as const, reasons: ["ok"] } };
    const small = { ...claim, grades: [stGrade], verification: claim.verification && { ...claim.verification, recommendedPayoutCents: 10_000 } };
    const policy = await policyOf(claim);
    expect(routeClaim(small, routing, policy)).toEqual({ straightThrough: true, reasons: ["ok"] });
    expect(routeClaim(small, { ...routing, mode: "always_human" }, policy).reasons).toEqual(["Review gate override: Routing policy requires human review of every claim (always_human)"]);
  });

  it("lists every blocker: recommendation, coverage, fraud, missing information", async () => {
    const t = setup();
    const claim = await t.start("water-damage-home");
    const v = claim.verification;
    if (!v || !claim.intake) throw new Error("scripted agents did not run");
    const risky: ClaimRecord = { ...claim, verification: { ...v, recommendation: "investigate", covered: false, fraudScore: 0.6, recommendedPayoutCents: 100 }, intake: { ...claim.intake, missingInformation: ["Police report"] } };
    expect(straightThroughBlockers(risky, routing, await policyOf(claim))).toEqual([
      'Verification recommends "investigate", not approve',
      "Coverage is not confirmed in force for the date of loss",
      "Fraud score 0.60 exceeds the straight-through maximum of 0.25",
      "Missing information: Police report",
    ]);
    expect(straightThroughBlockers({ ...claim, verification: undefined }, routing)).toEqual(["No verification result on file"]);
  });

  it("blocks an unverified payee: third-party claimant, failed named-insured check, claimant email ≠ policyholder email", async () => {
    const t = setup();
    const claim = await t.start("water-damage-home");
    const policy = await policyOf(claim);
    const v = claim.verification;
    const intake = claim.intake;
    if (!v || !intake) throw new Error("scripted agents did not run");
    const clean: ClaimRecord = { ...claim, verification: { ...v, recommendedPayoutCents: 10_000 } };
    expect(straightThroughBlockers(clean, routing, policy)).toEqual([]);
    // Email comparison is case-insensitive and whitespace-tolerant.
    const shouty: ClaimRecord = { ...clean, submission: { ...clean.submission, claimantEmail: " Marcus.Ellery@EXAMPLE.com " } };
    expect(straightThroughBlockers(shouty, routing, policy)).toEqual([]);

    const thirdParty: ClaimRecord = { ...clean, intake: { ...intake, claimant: { ...intake.claimant, role: "third_party" } } };
    expect(straightThroughBlockers(thirdParty, routing, policy)).toEqual(["Claimant is a third party, not the named insured — the payee must be verified by a person"]);

    const notInsured: ClaimRecord = {
      ...clean,
      verification: { ...clean.verification!, documentChecks: [{ check: "Claimant is the named insured", passed: false, detail: "Claimant differs from the named insured — confirm insurable interest" }] },
    };
    expect(straightThroughBlockers(notInsured, routing, policy)).toEqual(["Named-insured check failed: Claimant differs from the named insured — confirm insurable interest"]);

    // Name matches, email does not (r6b): the payout would be set up at the stranger's address.
    const hijacked: ClaimRecord = { ...clean, submission: { ...clean.submission, claimantEmail: "mallory@attacker.example" }, intake: { ...intake, claimant: { ...intake.claimant, email: "mallory@attacker.example" } } };
    expect(straightThroughBlockers(hijacked, routing, policy)).toEqual(["Claimant email differs from the policyholder email on file — payee unverified"]);
    // Only the FNOL carries the stranger's address: still blocked.
    const fnolOnly: ClaimRecord = { ...clean, submission: { ...clean.submission, claimantEmail: "mallory@attacker.example" } };
    expect(straightThroughBlockers(fnolOnly, routing, policy)).toEqual(["Claimant email differs from the policyholder email on file — payee unverified"]);

    // Fail closed without a policyholder email to compare against; no claimant email → the payee defaults to the holder.
    expect(straightThroughBlockers(clean, routing)).toEqual(["No policyholder email on file to verify the claimant's email against — payee unverified"]);
    const noEmail: ClaimRecord = { ...clean, submission: { ...clean.submission, claimantEmail: undefined }, intake: { ...intake, claimant: { name: intake.claimant.name, role: "insured" } } };
    expect(straightThroughBlockers(noEmail, routing)).toEqual([]);
  });
});

describe("parseHumanReviewInput", () => {
  it("keeps only the fields relevant to the decision", () => {
    expect(parseHumanReviewInput({ reviewer: " siu.ortega ", decision: "deny", denialProvision: " Duties After Loss ", approvedPayoutCents: 5, infoRequested: ["x"], notes: "" })).toEqual({
      reviewer: "siu.ortega",
      decision: "deny",
      denialProvision: "Duties After Loss",
    });
    expect(parseHumanReviewInput({ reviewer: "a", decision: "request_info", infoRequested: ["Police report", "  "], reasonCode: "INCOMPLETE_FNOL" })).toEqual({
      reviewer: "a",
      decision: "request_info",
      infoRequested: ["Police report"],
      reasonCode: "INCOMPLETE_FNOL",
    });
    expect(parseHumanReviewInput({ reviewer: "a", decision: "approve" })).toEqual({ reviewer: "a", decision: "approve" });
    // A reduction may cite the provision it relies on (validated against the claim later).
    expect(parseHumanReviewInput({ reviewer: "a", decision: "adjust", approvedPayoutCents: 100, denialProvision: " Coverage C special limit ", infoRequested: ["x"] })).toEqual({
      reviewer: "a",
      decision: "adjust",
      approvedPayoutCents: 100,
      denialProvision: "Coverage C special limit",
    });
  });

  it.each([
    [{ reviewer: "a", decision: "deny" }, "denialProvision"],
    [{ reviewer: "a", decision: "deny", denialProvision: "   " }, "denialProvision"],
    [{ reviewer: "a", decision: "adjust" }, "approvedPayoutCents"],
    [{ reviewer: "a", decision: "adjust", approvedPayoutCents: -1 }, "approvedPayoutCents"],
    [{ reviewer: "a", decision: "adjust", approvedPayoutCents: 10.5 }, "approvedPayoutCents"],
    [{ reviewer: "a", decision: "request_info", infoRequested: [] }, "infoRequested"],
    [{ reviewer: "a", decision: "request_info", infoRequested: ["  "] }, "infoRequested"],
    [{ reviewer: "  ", decision: "approve" }, "reviewer"],
    [{ reviewer: "a", decision: "escalate" }, "decision"],
  ])("rejects %j (%s)", (input, path) => {
    try {
      parseHumanReviewInput(input);
      throw new Error("expected ValidationError");
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).issues.map((i) => i.path)).toContain(path);
    }
  });
});

describe("applyHumanReview", () => {
  it("rejects decisions on claims that are not awaiting review (ConflictError)", async () => {
    const t = setup();
    const closed = await t.start("clean-auto");
    await expect(applyHumanReview(t.hitl, closed, { reviewer: "a", decision: "approve" })).rejects.toBeInstanceOf(ConflictError);
  });

  it("rejects an amount above the matched coverage limit", async () => {
    const t = setup();
    const claim = await t.start("water-damage-home");
    await expectValidation(applyHumanReview(t.hitl, claim, { reviewer: "a", decision: "adjust", approvedPayoutCents: 3_500_001 }), "approvedPayoutCents");
    await expectValidation(applyHumanReview(t.hitl, claim, { reviewer: "a", decision: "approve", approvedPayoutCents: 9_999_999 }), "approvedPayoutCents");
    const unchanged = await t.orchestrator.loadClaim(claim.id);
    expect(unchanged.review?.history).toEqual([]);
    expect(unchanged.status).toBe("awaiting_human");
  });

  it("request_info sends the §6D info letter, records history, and keeps the gate waiting", async () => {
    const t = setup();
    const claim = await t.start("incomplete-renters");
    expect(claim.status).toBe("awaiting_human");
    const items = ["Date and approximate time of the theft", "Police report number"];
    const asked = await applyHumanReview(t.hitl, claim, { reviewer: "adjuster.kim", decision: "request_info", infoRequested: items, reasonCode: "INCOMPLETE_FNOL" });

    expect(h.comms).toEqual([{ kind: "info_request", opts: { infoRequested: items }, agent: "comms-agent", step: "human_review" }]);
    expect(asked.status).toBe("info_requested");
    expect(asked.communications.map((c) => c.kind)).toEqual(["acknowledgment", "info_request"]);
    expect(asked.review?.history).toEqual([{ reviewer: "adjuster.kim", decision: "request_info", infoRequested: items, reasonCode: "INCOMPLETE_FNOL", decidedAt: NOW.toISOString() }]);
    expect(asked.review?.final).toBeUndefined();
    expect(stepOf(asked, "human_review")?.status).toBe("waiting");
    expect(await t.orchestrator.loadClaim(claim.id)).toEqual(asked);
    expect(h.decisions).toEqual([]);
    const event = (await t.ledger.list({ claimId: claim.id })).find((e) => e.action === "review.info_requested");
    expect(event).toMatchObject({ category: "decision", actor: { type: "human", id: "adjuster.kim" }, regulatoryRefs: [MDL_902.forms, MDL_902.moreTime], detail: { items: 2 } });

    // Still decidable from info_requested; a second request is allowed too.
    const again = await applyHumanReview(t.hitl, asked, { reviewer: "adjuster.kim", decision: "request_info", infoRequested: ["Signed proof of loss"] });
    expect(again.status).toBe("info_requested");
    expect(again.review?.history).toHaveLength(2);
  });

  it("approve pays the recommended amount, records the calibration log, and resumes the run to close", async () => {
    const t = setup();
    const claim = await t.start("water-damage-home");
    const done = await applyHumanReview(t.hitl, claim, { reviewer: "adjuster.lee", decision: "approve", notes: "Looks right" });

    expect(done.status).toBe("closed");
    expect(done.decision).toEqual({ outcome: "approved", payoutCents: 1_800_000, decidedAt: NOW.toISOString(), decidedBy: { type: "human", id: "adjuster.lee" } });
    expect(done.review?.final).toEqual({ reviewer: "adjuster.lee", decision: "approve", notes: "Looks right", decidedAt: NOW.toISOString() });
    expect(done.payment).toMatchObject({ amountCents: 1_800_000, status: "posted" });
    expect(h.decisions).toEqual([{ reviewer: "adjuster.lee", decision: "approve", agent: "assayer-agent", decidedAt: NOW.toISOString() }]);
    expect(stepOf(done, "human_review")).toMatchObject({ status: "completed", attempts: 1, mode: "human", summary: "Approved by adjuster.lee: $18,000.00" });
    expect(done.run.trace.filter((x) => x.step === "human_review").map((x) => x.status)).toEqual(["waiting", "completed"]);

    const events = await t.ledger.list({ claimId: claim.id });
    const decided = events.find((e) => e.action === "review.decided");
    expect(decided).toMatchObject({ category: "decision", actor: { type: "human", id: "adjuster.lee" }, mode: "human", regulatoryRefs: [MDL_902.decision], detail: { decision: "approve", payoutCents: 1_800_000, agreed: true } });
    const closedGate = events.find((e) => e.action === "step.completed" && e.step === "human_review");
    expect(closedGate?.actor).toEqual({ type: "human", id: "adjuster.lee" });
    expect(events.findIndex((e) => e === decided)).toBeLessThan(events.findIndex((e) => e.action === "step.started" && e.step === "decision_notice"));
  });

  it("adjust pays the reviewer's amount", async () => {
    const t = setup();
    const claim = await t.start("water-damage-home");
    const done = await applyHumanReview(t.hitl, claim, getScenario("water-damage-home")?.scriptedReview as HumanReviewInput);
    expect(done.decision).toMatchObject({ outcome: "approved", payoutCents: 1_620_000 });
    expect(done.payment?.amountCents).toBe(1_620_000);
    expect(done.communications.map((c) => c.kind)).toEqual(["acknowledgment", "decision_acceptance"]);
  });

  it("deny records the provision, pays nothing, and sends the denial letter", async () => {
    const t = setup();
    const claim = await t.start("lapsed-policy");
    expect(claim.status).toBe("awaiting_human");
    const review = getScenario("lapsed-policy")?.scriptedReview as HumanReviewInput;
    const done = await applyHumanReview(t.hitl, claim, review);
    expect(done.status).toBe("closed");
    expect(done.decision).toMatchObject({ outcome: "denied", payoutCents: 0, provision: review.denialProvision });
    expect(done.payment).toBeUndefined();
    expect(stepOf(done, "payment")?.status).toBe("skipped");
    expect(done.communications.map((c) => c.kind)).toEqual(["acknowledgment", "decision_denial"]);
  });

  it("rejects a $0 approval that is a denial in disguise (nothing payable calculated)", async () => {
    const t = setup();
    const lapsed = await t.start("lapsed-policy");
    expect(lapsed.verification).toMatchObject({ recommendedPayoutCents: 0, covered: false });
    const err = await applyHumanReview(t.hitl, lapsed, { reviewer: "a", decision: "approve", notes: "override", reasonCode: "GOODWILL" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).issues).toEqual([{ path: "approvedPayoutCents", message: "Nothing payable was calculated — use adjust with an amount, or deny citing a provision" }]);
    // adjust to $0 on an uncovered claim is the same thing.
    await expectValidation(applyHumanReview(t.hitl, lapsed, { reviewer: "a", decision: "adjust", approvedPayoutCents: 0, notes: "x", reasonCode: "y" }), "approvedPayoutCents");

    const water = await t.start("water-damage-home");
    // Covered, but the loss is far above the deductible: $0 is not an approval.
    await expectValidation(applyHumanReview(t.hitl, water, { reviewer: "a", decision: "adjust", approvedPayoutCents: 0, notes: "nothing owed" }), "approvedPayoutCents");
    const unchanged = await t.orchestrator.loadClaim(water.id);
    expect(unchanged.status).toBe("awaiting_human");
    expect(unchanged.review?.history).toEqual([]);
    expect(h.decisions).toEqual([]);
  });

  it("allows a $0 approval for a covered loss within the deductible", async () => {
    const t = setup({ routing: { ...loadConfig().routing, mode: "always_human" } });
    const claim = await t.start("water-damage-home", { estimatedLossCents: 40_000 });
    expect(claim.verification).toMatchObject({ covered: true, recommendedPayoutCents: 0, coverageMatched: { deductibleCents: 50_000 } });
    // A bare approve still has to say what it pays.
    await expectValidation(applyHumanReview(t.hitl, claim, { reviewer: "a", decision: "approve" }), "approvedPayoutCents");
    const done = await applyHumanReview(t.hitl, claim, { reviewer: "a", decision: "approve", approvedPayoutCents: 0, notes: "Loss is within the $500 deductible" });
    expect(done.decision).toMatchObject({ outcome: "approved", payoutCents: 0 });
    expect(stepOf(done, "payment")?.status).toBe("skipped");
  });

  it("a coverage override (approving an uncovered claim) requires a reasonCode AND notes, and is audited", async () => {
    const t = setup();
    const lapsed = await t.start("lapsed-policy");
    const err = await applyHumanReview(t.hitl, lapsed, { reviewer: "a", decision: "adjust", approvedPayoutCents: 500_000 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).issues.map((i) => i.path)).toEqual(["reasonCode", "notes"]);
    expect((err as ValidationError).message).toMatch(/coverage override/);
    await expectValidation(applyHumanReview(t.hitl, lapsed, { reviewer: "a", decision: "adjust", approvedPayoutCents: 500_000, reasonCode: "REINSTATED" }), "notes");
    await expectValidation(applyHumanReview(t.hitl, lapsed, { reviewer: "a", decision: "adjust", approvedPayoutCents: 500_000, notes: "Reinstated" }), "reasonCode");

    const done = await applyHumanReview(t.hitl, lapsed, {
      reviewer: "adjuster.lee",
      decision: "adjust",
      approvedPayoutCents: 500_000,
      reasonCode: "REINSTATED_NO_LAPSE",
      notes: "Premium was received before the loss; reinstatement backdated.",
    });
    expect(done.decision).toMatchObject({ outcome: "approved", payoutCents: 500_000 });
    const events = await t.ledger.list({ claimId: lapsed.id });
    const override = events.find((e) => e.action === "review.coverage_override");
    expect(override).toMatchObject({
      category: "decision",
      actor: { type: "human", id: "adjuster.lee" },
      mode: "human",
      detail: { decision: "adjust", payoutCents: 500_000, covered: false, policyInForceAtLoss: false, agentRecommendation: "deny", reasonCode: "REINSTATED_NO_LAPSE" },
    });
    expect(JSON.stringify(override)).not.toContain("backdated");
    expect(events.findIndex((e) => e === override)).toBeLessThan(events.findIndex((e) => e.action === "review.decided"));
  });

  it("a downward adjustment needs a reasonCode or notes, and carries a cited provision as the basis for the reduction", async () => {
    const t = setup();
    const water = await t.start("water-damage-home");
    expect(water.verification?.recommendedPayoutCents).toBe(1_800_000);
    const err = await applyHumanReview(t.hitl, water, { reviewer: "a", decision: "adjust", approvedPayoutCents: 1_500_000 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).issues).toEqual([{ path: "notes", message: "paying less than the recommended $18,000.00 requires a reasonCode or notes explaining the reduction" }]);
    // Same for an approve that names a lower amount.
    await expectValidation(applyHumanReview(t.hitl, water, { reviewer: "a", decision: "approve", approvedPayoutCents: 1_500_000 }), "notes");

    const provision = "HO-3 Section I — Conditions: Loss Settlement";
    const done = await applyHumanReview(t.hitl, water, { reviewer: "a", decision: "adjust", approvedPayoutCents: 1_500_000, reasonCode: "BETTERMENT_REMOVED", denialProvision: provision });
    expect(done.decision).toMatchObject({ outcome: "approved", payoutCents: 1_500_000, provision });
    expect(done.review?.final).toMatchObject({ decision: "adjust", denialProvision: provision, reasonCode: "BETTERMENT_REMOVED" });
  });

  it("drops a provision on an approval that is not a reduction (validateReviewAgainstClaim)", async () => {
    const t = setup();
    const water = await t.start("water-damage-home");
    expect(validateReviewAgainstClaim(water, { reviewer: "a", decision: "approve", denialProvision: "X" })).toEqual({ reviewer: "a", decision: "approve" });
    expect(validateReviewAgainstClaim(water, { reviewer: "a", decision: "adjust", approvedPayoutCents: 1_800_000, denialProvision: "X" })).toEqual({
      reviewer: "a",
      decision: "adjust",
      approvedPayoutCents: 1_800_000,
    });
    // Denials and info requests are validated elsewhere and pass through untouched.
    const deny = { reviewer: "a", decision: "deny" as const, denialProvision: "Exclusion X" };
    expect(validateReviewAgainstClaim(water, deny)).toBe(deny);
  });

  describe("a third-party claim (regression: a scripted reviewer approved $2,900 to a third party and the payment agent paid it)", () => {
    /** A claim at the gate whose claimant intake read as a third party, with an amount on file (the gate must not trust it). */
    async function thirdPartyAtGate(t: Harness): Promise<ClaimRecord> {
      const claim = await t.start("water-damage-home");
      expect(claim.status).toBe("awaiting_human");
      expect(claim.verification?.recommendedPayoutCents).toBe(1_800_000);
      const intake = claim.intake!;
      return t.deps.db.collection<ClaimRecord>("claims").upsert({ ...claim, intake: { ...intake, claimant: { ...intake.claimant, role: "third_party" } } });
    }

    it.each([
      ["approve", { reviewer: "a", decision: "approve" }],
      ["approve with an amount", { reviewer: "a", decision: "approve", approvedPayoutCents: 290_000, reasonCode: "INVESTIGATION_CLEARED", notes: "cleared" }],
      ["adjust", { reviewer: "a", decision: "adjust", approvedPayoutCents: 290_000, reasonCode: "OTHER", notes: "liability accepted" }],
    ] as const)("refuses %s with the reason, records nothing and moves no money", async (_label, review) => {
      const t = setup();
      const claim = await thirdPartyAtGate(t);
      const err = await applyHumanReview(t.hitl, claim, review).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).issues).toEqual([{ path: "decision", message: THIRD_PARTY_PAYMENT_REFUSAL }]);
      expect((err as ValidationError).message).toBe(`Invalid review: decision: ${THIRD_PARTY_PAYMENT_REFUSAL}`);
      expect(THIRD_PARTY_PAYMENT_REFUSAL).toContain("decided under the insured's liability coverage once liability is established");
      expect(THIRD_PARTY_PAYMENT_REFUSAL).toContain("models first-party coverage only");
      const unchanged = await t.orchestrator.loadClaim(claim.id);
      expect(unchanged.status).toBe("awaiting_human");
      expect(unchanged.decision).toBeUndefined();
      expect(unchanged.payment).toBeUndefined();
      expect(unchanged.review?.history).toEqual([]);
      expect(unchanged.communications.map((c) => c.kind)).toEqual(["acknowledgment"]);
      expect(h.decisions).toEqual([]);
      expect(h.comms).toEqual([]);
      // The pure check says the same.
      expect(() => validateReviewAgainstClaim(unchanged, review)).toThrow(THIRD_PARTY_PAYMENT_REFUSAL);
    });

    it("still allows request_info, then a written denial citing the basis: no payment, no acceptance letter", async () => {
      const t = setup();
      const claim = await thirdPartyAtGate(t);
      const items = ["A written statement of how the accident happened and who was involved"];
      const asked = await applyHumanReview(t.hitl, claim, { reviewer: "adjuster.kim", decision: "request_info", infoRequested: items, reasonCode: "THIRD_PARTY_INFO_REQUEST" });
      expect(asked.status).toBe("info_requested");
      expect(h.comms.map((c) => c.kind)).toEqual(["info_request"]);
      // Still refused once information was requested.
      await expectValidation(applyHumanReview(t.hitl, asked, { reviewer: "adjuster.kim", decision: "approve" }), "decision");

      const provision = "Liability not established — our insured is not legally responsible for the damage";
      const done = await applyHumanReview(t.hitl, asked, { reviewer: "adjuster.kim", decision: "deny", denialProvision: provision });
      expect(done.status).toBe("closed");
      expect(done.decision).toMatchObject({ outcome: "denied", payoutCents: 0, provision });
      expect(done.payment).toBeUndefined();
      expect(stepOf(done, "payment")?.status).toBe("skipped");
      expect(done.communications.map((c) => c.kind)).toEqual(["acknowledgment", "info_request", "decision_denial"]);
      // Denials and information requests pass the claim check untouched.
      const deny = { reviewer: "a", decision: "deny" as const, denialProvision: provision };
      expect(validateReviewAgainstClaim(claim, deny)).toBe(deny);
      const ask = { reviewer: "a", decision: "request_info" as const, infoRequested: items };
      expect(validateReviewAgainstClaim(claim, ask)).toBe(ask);
    });

    it("an insured claimant is unaffected: isThirdPartyClaim reads intake's claimant role only", async () => {
      const t = setup();
      const claim = await t.start("water-damage-home");
      expect(isThirdPartyClaim(claim)).toBe(false);
      expect(isThirdPartyClaim({ intake: undefined })).toBe(false);
      expect(isThirdPartyClaim(await thirdPartyAtGate(t))).toBe(true);
      expect(validateReviewAgainstClaim(claim, { reviewer: "a", decision: "approve" })).toEqual({ reviewer: "a", decision: "approve" });
    });
  });

  it("lets exactly one of two concurrent final decisions win", async () => {
    const t = setup();
    const claim = await t.start("water-damage-home");
    const results = await Promise.allSettled([
      applyHumanReview(t.hitl, claim, { reviewer: "a", decision: "approve" }),
      applyHumanReview(t.hitl, claim, { reviewer: "b", decision: "deny", denialProvision: "Exclusion X" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConflictError);
    expect(h.decisions).toHaveLength(1);
  });
});
