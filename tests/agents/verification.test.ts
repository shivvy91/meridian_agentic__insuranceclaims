import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { intakeStep } from "@/agents/intake";
import { claimantMatchesHolder } from "@/agents/intake/extract";
import {
  amountMismatchSignal,
  buildRuleRationale,
  claimFrequencySignal,
  computePayout,
  detectDuplicate,
  documentChecks,
  duplicateClaimSignal,
  earlyLossSignal,
  evaluateClaim,
  finalRecommendation,
  findExclusions,
  fraudScore,
  fraudSignals,
  highValueNoReceiptsSignal,
  findRelatedClaims,
  inForceAt,
  isConfinedExclusion,
  keywordMentioned,
  lossAfterNotificationSignal,
  payoutBreakdown,
  matchCoverage,
  noForcedEntrySignal,
  noPoliceReportTheftSignal,
  policyPeriodProvision,
  proofOfLossComplete,
  type RelatedClaim,
  relatedClaimSignals,
  screenExclusions,
  THIRD_PARTY_CLAIM_REASON,
  thirdPartyPaymentWithheld,
  triggerMentioned,
  verifyStep,
  VerificationJudgmentSchema,
} from "@/agents/verification";
import type { AgentContext, LlmClient, LlmRequest, LlmResult, PolicyRepository } from "@/core/agent";
import { loadConfig } from "@/core/config";
import { type Database, getDatabase } from "@/core/db";
import type { Integrations } from "@/core/integrations";
import { createLedger } from "@/core/ledger";
import { createLlmClient } from "@/core/llm";
import { initComplianceState } from "@/core/regulatory";
import type { ClaimRecord, DamagedItem, FnolSubmission, FraudSignal, IntakeResult, ProcessCharter, Policy, StepId } from "@/core/types";
import { SAMPLE_POLICIES } from "@/data/policies";
import { DEMO_SCENARIOS, getScenario } from "@/data/scenarios";
import { FNOL_GOLDEN } from "../../evals/datasets/fnol-golden";

/* ───────────────────────────── Minimal AgentContext ───────────────────────────── */

const db = getDatabase(mkdtempSync(join(tmpdir(), "meridian-verify-")));
const ledger = createLedger(db);
const config = loadConfig();

function policyRepo(policies: readonly Policy[] = SAMPLE_POLICIES): PolicyRepository {
  const clone = (p: Policy | undefined) => (p ? structuredClone(p) : undefined);
  return {
    async get(n) {
      return clone(policies.find((p) => p.policyNumber.toUpperCase() === n.trim().toUpperCase()));
    },
    async list() {
      return policies.map((p) => structuredClone(p));
    },
    async findByHolder({ email, name }) {
      const byEmail = email ? policies.find((p) => p.holderEmail.toLowerCase() === email.trim().toLowerCase()) : undefined;
      const byName = name ? policies.find((p) => p.holderName.toLowerCase() === name.trim().toLowerCase()) : undefined;
      return clone(byEmail ?? byName);
    },
  };
}

const unused = (what: string) => (): never => {
  throw new Error(`${what} is not used by the verification agent`);
};
const integrations: Integrations = {
  payments: { mode: "mock", provider: "stripe_global_payouts", ensureRecipient: unused("payments"), createPayout: unused("payments"), getPayout: unused("payments") },
  crm: {
    mode: "mock",
    describeFields: unused("crm"),
    create: unused("crm"),
    update: unused("crm"),
    upsertByExternalId: unused("crm"),
    findOne: unused("crm"),
    list: unused("crm"),
  },
  email: { mode: "mock", send: unused("email") },
  deploy: { mode: "mock", createDeployment: unused("deploy"), getDeployment: unused("deploy"), listDeployments: unused("deploy") },
};

let seq = 0;
function makeClaim(submission: FnolSubmission, now: Date): ClaimRecord {
  seq += 1;
  return {
    id: `CLM-2026-${String(800_000 + seq).padStart(6, "0")}`,
    createdAt: new Date(now.getTime() + seq).toISOString(),
    updatedAt: now.toISOString(),
    status: "in_progress",
    submission,
    grades: [],
    crm: { participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] },
    communications: [],
    compliance: initComplianceState({ notificationAt: submission.receivedAt }),
    run: { charterVersion: "1.0.0", steps: [], trace: [] },
  };
}

function makeContext(claim: ClaimRecord, now: Date, step: StepId, llm: LlmClient = createLlmClient(config), database: Database = db): AgentContext {
  const agent = step === "intake" ? "intake-agent" : "verification-agent";
  const charter: ProcessCharter = { id: "test", version: "1.0.0", name: "Test charter", description: "", nodes: [], edges: [], updatedAt: now.toISOString(), changelog: [] };
  return {
    claim,
    step,
    agent,
    now: () => now,
    config,
    db: database,
    llm,
    integrations,
    ledger,
    policies: policyRepo(),
    charter: charter,
    audit: (input) => ledger.append({ ...input, detail: input.detail ?? {}, claimId: claim.id, actor: { type: "agent", id: agent }, step }),
  };
}

/** An "llm"-mode client: scripted output for `task`, simulation for every other task. */
function scriptedLlm(task: string, output: unknown): LlmClient {
  return {
    mode: "llm",
    async generate<T>(req: LlmRequest<T>): Promise<LlmResult<T>> {
      const data = req.task === task ? req.schema.parse(output) : await req.simulate();
      return { data, mode: "llm", model: "test-model", latencyMs: 1 };
    },
    async modelId() {
      return "test-model";
    },
  };
}

/** intake → verify on a fresh claim, as the orchestrator would (intake always simulated here). */
async function runVerify(submission: FnolSubmission, opts: { llm?: LlmClient; persistTo?: Database; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const claim = makeClaim(submission, now);
  const intakeCtx = makeContext(claim, now, "intake");
  await intakeStep.run(intakeCtx);
  await opts.persistTo?.collection<ClaimRecord>("claims").upsert(intakeCtx.claim);
  const ctx = makeContext(intakeCtx.claim, now, "verify", opts.llm, opts.persistTo ?? db);
  const outcome = await verifyStep.run(ctx);
  await opts.persistTo?.collection<ClaimRecord>("claims").upsert(ctx.claim);
  return { claim: ctx.claim, outcome, verification: ctx.claim.verification! };
}

/** The golden FNOL of a third party claiming against our insured (its build only; no label is read). */
function thirdPartyCase() {
  const c = FNOL_GOLDEN.find((x) => x.id === "auto-third-party-claimant");
  if (!c) throw new Error("golden case auto-third-party-claimant is missing");
  return c;
}

const scenario = (id: string, base?: Date) => {
  const s = getScenario(id);
  if (!s) throw new Error(`unknown scenario ${id}`);
  return s.buildSubmission(base);
};

/* ───────────────────────────── Fixtures for pure rules ───────────────────────────── */

const DAY = 86_400_000;
const day = (offset: number, base = new Date("2026-11-25T12:00:00.000Z")) => new Date(base.getTime() + offset * DAY).toISOString().slice(0, 10);

function policyFixture(overrides: Partial<Policy> = {}): Policy {
  return {
    policyNumber: "HO3-TEST-000001",
    holderName: "Alex Rivera",
    holderEmail: "alex@example.com",
    state: "TX",
    lineOfBusiness: "homeowners",
    effectiveDate: day(-200),
    expirationDate: day(165),
    status: "in_force",
    coverages: [
      { code: "DWELL", name: "Coverage A — Dwelling", limitCents: 30_000_000, deductibleCents: 100_000, perils: ["water_damage", "fire", "theft"] },
      { code: "PERS_PROP", name: "Coverage C — Personal Property", limitCents: 10_000_000, deductibleCents: 100_000, perils: ["water_damage", "fire", "theft"] },
    ],
    exclusions: [
      { provision: "HO-3 Section I — Exclusions (Water: flood, surface water)", description: "Flood, surface water.", triggers: ["flood", "surface water", "storm surge"] },
      {
        provision: "HO-3 Section I — Perils Insured Against: constant or repeated seepage or leakage over 14 days or more",
        description: "Repeated seepage or leakage over 14 or more days.",
        triggers: ["seepage", "slow leak", "leaking for months"],
      },
      { provision: "HO-3 Section I — Exclusions (Intentional loss)", description: "Loss arising from an act committed with intent to cause a loss.", triggers: ["on purpose", "intentionally"] },
    ],
    priorClaims: [],
    ...overrides,
  };
}

function intakeFixture(overrides: Partial<IntakeResult> = {}): IntakeResult {
  return {
    claimant: { name: "Alex Rivera", email: "alex@example.com", role: "insured" },
    policyNumber: "HO3-TEST-000001",
    lineOfBusiness: "homeowners",
    lossDate: `${day(-1)}T12:00:00.000Z`,
    lossType: "water_damage",
    summary: "Water damage.",
    damagedItems: [{ description: "Kitchen floor", category: "dwelling", estimatedCents: 500_000 }],
    estimatedLossCents: 500_000,
    injuriesReported: false,
    missingInformation: [],
    completenessScore: 1,
    confidence: 0.95,
    extractedAt: "2026-11-25T12:00:00.000Z",
    mode: "simulated",
    ...overrides,
  };
}

function submissionFixture(overrides: Partial<FnolSubmission> = {}): FnolSubmission {
  return {
    channel: "web",
    receivedAt: "2026-11-25T12:00:00.000Z",
    narrative: "A pipe burst under the kitchen sink.",
    attachments: [
      { name: "floor.jpg", kind: "photo" },
      { name: "estimate.pdf", kind: "estimate" },
    ],
    ...overrides,
  };
}

const codes = (signals: readonly FraudSignal[]) => signals.map((s) => s.code);

/* ───────────────────────────── Coverage math ───────────────────────────── */

describe("computePayout", () => {
  const cov = { limitCents: 3_500_000, deductibleCents: 50_000 };
  // Updated (finding domain #6 / correctness #11): the old assertion encoded min(loss, limit) − deductible, which
  // took the deductible off AFTER the limit and under-paid every loss above the limit by the deductible.
  it("is min(max(0, loss − deductible), limit): the deductible comes off first, then the limit caps — integer cents", () => {
    expect(computePayout(318_000, cov)).toBe(268_000);
    expect(computePayout(1_850_000, { limitCents: 48_000_000, deductibleCents: 100_000 })).toBe(1_750_000);
    expect(computePayout(5_000_000, cov)).toBe(3_500_000); // $50,000 − $500 = $49,500, capped at the $35,000 limit
    expect(computePayout(50_000_000, { limitCents: 48_000_000, deductibleCents: 100_000 })).toBe(48_000_000); // HO-3 total loss pays the full Coverage A limit
    expect(computePayout(40_000, cov)).toBe(0);
    expect(computePayout(0, cov)).toBe(0);
    expect(computePayout(-500, cov)).toBe(0);
    expect(computePayout(Number.NaN, cov)).toBe(0);
    expect(computePayout(100_000.6, { limitCents: 1_000_000, deductibleCents: 0 })).toBe(100_001);
  });
});

describe("payoutBreakdown — special limits of liability (HO-3 / HO-4 Coverage C)", () => {
  const ho3 = SAMPLE_POLICIES.find((p) => p.policyNumber === "HO3-FL-330178")!;
  const contents = ho3.coverages.find((c) => c.code === "PERS_PROP")!;
  const jewelry = (cents: number, description = "Diamond tennis bracelet"): DamagedItem => ({ description, category: "jewelry", estimatedCents: cents });
  const exposure = (lossCents: number, damagedItems: DamagedItem[], narrative = "") => ({ lossType: "theft", lossCents, damagedItems, narrative, policy: ho3 });

  it("caps itemized jewelry at the $1,500 sub-limit: min(max(0, loss − deductible), (loss − subjectLoss) + $1,500, limit)", () => {
    // suspicious-theft: $24,000 of jewelry, $2,500 deductible → min($21,500, $0 + $1,500, $195,000) = $1,500.
    const b = payoutBreakdown(2_400_000, contents, exposure(2_400_000, [jewelry(800_000), jewelry(800_000, "Two rings"), jewelry(800_000, "Cartier watch")]));
    expect(b).toMatchObject({ netOfDeductibleCents: 2_150_000, limitOfLiabilityCents: 150_000, payoutCents: 150_000, limitApplied: false });
    expect(b.specialLimitsApplied).toEqual([
      { category: "jewelry_watches_furs", description: expect.stringContaining("theft of jewelry"), limitCents: 150_000, subjectLossCents: 2_400_000 },
    ]);
  });

  it("applies the sub-limit to the matching items only — the rest of the loss is paid in full", () => {
    // $3,000 laptop + $5,000 necklace: limit of liability = $3,000 + $1,500 = $4,500; $8,000 − $2,500 = $5,500 → $4,500.
    const b = payoutBreakdown(800_000, contents, exposure(800_000, [{ description: "Laptop", category: "electronics", estimatedCents: 300_000 }, jewelry(500_000, "Gold necklace")]));
    expect(b).toMatchObject({ limitOfLiabilityCents: 450_000, payoutCents: 450_000 });
    expect(b.specialLimitsApplied[0]?.subjectLossCents).toBe(500_000);
  });

  it("uses the whole loss when not itemized but the narrative names the category; never for other perils or non-matching items", () => {
    const unitemized = [{ description: "Theft loss — items not yet itemized", category: "personal_property", estimatedCents: 600_000 }];
    expect(payoutBreakdown(600_000, contents, exposure(600_000, unitemized, "They took my grandmother's diamond.")).payoutCents).toBe(150_000);
    expect(payoutBreakdown(600_000, contents, exposure(600_000, unitemized, "They took my TV.")).payoutCents).toBe(350_000);
    expect(payoutBreakdown(600_000, contents, { ...exposure(600_000, [jewelry(600_000)]), lossType: "fire" }).payoutCents).toBe(350_000); // theft-only sub-limit
    expect(payoutBreakdown(600_000, contents, exposure(600_000, [{ description: "Earrings box", category: "other", estimatedCents: 600_000 }])).payoutCents).toBe(150_000);
    // Whole-word, plural-tolerant keywords: "ring" never matches inside "earring" or "brings"; "fur" never matches "furniture".
    expect(keywordMentioned("She brings the earring", "ring")).toBe(false);
    expect(keywordMentioned("two rings", "ring")).toBe(true);
    expect(keywordMentioned("the furniture", "fur")).toBe(false);
  });

  it("a burglary's point of entry (a door, a window) takes no share of the Coverage C loss", () => {
    // eval home-jewelry-theft-sublimit: "broke in through the patio door and took … a gold bracelet, diamond earrings and a watch".
    const co = SAMPLE_POLICIES.find((p) => p.policyNumber === "HO3-CO-220931")!;
    const items: DamagedItem[] = [
      { description: "Door", category: "dwelling", estimatedCents: 120_000 },
      jewelry(120_000, "Gold bracelet"),
      jewelry(120_000, "Diamond earrings"),
      jewelry(120_000, "Watch"),
    ];
    const b = payoutBreakdown(480_000, co.coverages.find((c) => c.code === "PERS_PROP")!, { lossType: "theft", lossCents: 480_000, damagedItems: items, narrative: "", policy: co });
    expect(b).toMatchObject({ payoutCents: 150_000, specialLimitsApplied: [expect.objectContaining({ subjectLossCents: 480_000 })] }); // min($4,800 − $1,000, $1,500)
  });

  it("records nothing when the deductible already brings the payment under the sub-limit", () => {
    const b = payoutBreakdown(300_000, contents, exposure(300_000, [jewelry(300_000)])); // $3,000 − $2,500 = $500 < $1,500
    expect(b).toMatchObject({ payoutCents: 50_000, specialLimitsApplied: [] });
  });

  it("every HO-3 and renters Coverage C carries the jewelry/watches/furs theft special limit", () => {
    const contentsCoverages = SAMPLE_POLICIES.filter((p) => p.lineOfBusiness !== "auto").flatMap((p) => p.coverages.filter((c) => c.code === "PERS_PROP"));
    expect(contentsCoverages).toHaveLength(3);
    for (const c of contentsCoverages) {
      expect(c.specialLimits).toEqual([expect.objectContaining({ category: "jewelry_watches_furs", limitCents: 150_000, perils: ["theft"] })]);
      expect(c.specialLimits?.[0]?.keywords).toEqual(expect.arrayContaining(["jewelry", "jewellery", "bracelet", "necklace", "ring", "rings", "earring", "watch", "diamond", "gemstone", "fur"]));
    }
  });
});

describe("inForceAt", () => {
  const p = policyFixture({ effectiveDate: "2026-01-01", expirationDate: "2027-01-01" });
  it("accepts losses inside the period (inclusive of the effective date)", () => {
    expect(inForceAt(p, "2026-01-01T08:00:00.000Z")).toMatchObject({ inForce: true, determinate: true, basis: "within_period" });
    expect(inForceAt(p, "2026-12-31T12:00:00.000Z").inForce).toBe(true);
  });
  it("rejects losses before inception and on/after expiration (12:01 a.m. convention)", () => {
    expect(inForceAt(p, "2025-12-31T12:00:00.000Z")).toMatchObject({ inForce: false, determinate: true, basis: "before_inception" });
    expect(inForceAt(p, "2027-01-01T12:00:00.000Z")).toMatchObject({ inForce: false, determinate: true, basis: "after_expiration" });
  });
  it("is indeterminate without a loss date or when terminated with no termination date", () => {
    expect(inForceAt(p, undefined)).toMatchObject({ inForce: false, determinate: false, basis: "no_loss_date" });
    expect(inForceAt({ ...p, status: "cancelled" }, "2026-06-01T12:00:00.000Z")).toMatchObject({ inForce: false, determinate: false, basis: "status_terminated" });
  });
  it("finds the demo lapsed policy not in force at the loss", () => {
    const lapsed = SAMPLE_POLICIES.find((x) => x.policyNumber === "AUTO-KY-410552")!;
    const check = inForceAt(lapsed, scenario("lapsed-policy").lossDate);
    expect(check).toMatchObject({ inForce: false, determinate: true, basis: "after_expiration" });
    expect(check.detail).toContain("policy status lapsed");
  });
});

describe("matchCoverage", () => {
  const p = policyFixture();
  it("matches by peril and prefers contents coverage for theft", () => {
    expect(matchCoverage(p, "water_damage")?.code).toBe("DWELL");
    expect(matchCoverage(p, "theft")?.code).toBe("PERS_PROP");
    expect(matchCoverage(p, "water_damage", { preferContents: true })?.code).toBe("PERS_PROP");
    expect(matchCoverage(p, "collision")).toBeUndefined();
  });
  it("uses the demo auto policy's peril lists", () => {
    const auto = SAMPLE_POLICIES.find((x) => x.policyNumber === "AUTO-TX-100245")!;
    expect(matchCoverage(auto, "collision")?.code).toBe("COLL");
    expect(matchCoverage(auto, "wind_hail")?.code).toBe("COMP");
  });
});

describe("findExclusions", () => {
  const p = policyFixture();
  it("triggers on whole-word keywords within the exclusion's peril domain", () => {
    expect(findExclusions(p, "The river flood came into the basement", "water_damage").map((e) => e.provision)).toEqual([
      "HO-3 Section I — Exclusions (Water: flood, surface water)",
    ]);
    expect(findExclusions(p, "It had been leaking for months behind the wall", "water_damage")[0]?.provision).toContain("seepage or leakage over 14 days");
  });
  it("ignores negated mentions and colloquial verb forms", () => {
    expect(findExclusions(p, "There was no flood — a supply line burst", "water_damage")).toEqual([]);
    expect(findExclusions(p, "The burst pipe flooded the kitchen", "water_damage")).toEqual([]);
    expect(triggerMentioned("not surface water at all", "surface water")).toBe(false);
    expect(triggerMentioned("surface water entered", "surface water")).toBe(true);
  });
  it("does not apply water exclusions to other perils, but peril-neutral exclusions apply to all", () => {
    expect(findExclusions(p, "I bought the TV six months ago; it was stolen", "theft")).toEqual([]);
    expect(findExclusions(p, "He set the fire intentionally", "fire")[0]?.provision).toContain("Intentional loss");
  });
  it("triggers when the loss type itself is a trigger", () => {
    const withLossTypeTrigger = policyFixture({ exclusions: [{ provision: "Mold exclusion", description: "Mold.", triggers: ["mold"] }] });
    expect(findExclusions(withLossTypeTrigger, "", "mold")).toHaveLength(1);
  });

  it("policy book: provisions are labelled generically (no wrong ISO numbers) and 'months' alone no longer triggers seepage", () => {
    for (const p of SAMPLE_POLICIES) for (const e of p.exclusions) expect(e.provision).not.toMatch(/Exclusion [A-Z]?\.?\d|Exclusion \d/);
    expect(SAMPLE_POLICIES.flatMap((p) => p.exclusions.flatMap((e) => e.triggers))).not.toContain("months");
    const co = SAMPLE_POLICIES.find((x) => x.policyNumber === "HO3-CO-220931")!;
    // repro6: "moved in two months ago" used to trigger the seepage exclusion on a sudden hose burst.
    expect(findExclusions(co, "The dishwasher supply hose burst this morning and flooded the kitchen floor. We only moved in two months ago.", "water_damage")).toEqual([]);
    expect(findExclusions(co, "The plumber says a slow leak from the shower valve has been seeping for months.", "water_damage").map((e) => e.provision)).toEqual([
      "HO-3 Section I — Perils Insured Against: constant or repeated seepage or leakage over 14 days or more",
    ]);
  });

  it("a 'due and confined to' exclusion removes only the breakdown itself — a resulting collision stays covered", () => {
    const auto = SAMPLE_POLICIES.find((x) => x.policyNumber === "AUTO-TX-100245")!;
    const crash = "My engine had a mechanical failure on MoPac and I lost power steering, so I swerved and crashed into the guardrail.";
    const screen = screenExclusions(auto, crash, "collision");
    expect(screen.triggered).toEqual([]);
    expect(screen.notes).toEqual([expect.stringContaining("removes only damage due and confined to it — the resulting collision loss is not excluded")]);
    // No resulting peril (a transmission simply failed): the exclusion applies.
    expect(findExclusions(auto, "The dealer says it is a mechanical failure and the transmission needs a rebuild.", "other").map((e) => e.provision)).toEqual([
      "Personal Auto Policy Part D — Exclusions (wear and tear, freezing, mechanical breakdown)",
    ]);
    expect(isConfinedExclusion(auto.exclusions[0])).toBe(true);
    expect(isConfinedExclusion(auto.exclusions[1])).toBe(false); // racing excludes the whole loss
    expect(findExclusions(auto, "I crashed during a prearranged drag racing event.", "collision")).toHaveLength(1);
  });

  it("storm losses are screened against the flood / surface-water exclusion (storm surge is water, even when wind drove it)", () => {
    const fl = SAMPLE_POLICIES.find((x) => x.policyNumber === "HO3-FL-330178")!;
    expect(findExclusions(fl, "Hurricane winds tore the shingles off and the storm surge pushed water into the ground floor.", "wind_hail").map((e) => e.provision)).toEqual([
      "HO-3 Section I — Exclusions (Water: flood, surface water)",
    ]);
    expect(findExclusions(fl, "A windstorm blew down part of our fence and tore shingles off the roof.", "wind_hail")).toEqual([]);
    expect(findExclusions(fl, "I bought the TV six months ago; there was a flood of calls", "theft")).toEqual([]); // still scoped for unrelated perils
  });
});

describe("proofOfLossComplete & documentChecks", () => {
  it("accepts a signed proof of loss, or estimate + photo for physical damage only", () => {
    expect(proofOfLossComplete({ attachments: [{ name: "pol.pdf", kind: "proof_of_loss" }] }, { lossType: "theft" })).toBe(true);
    expect(proofOfLossComplete({ attachments: [{ name: "e.pdf", kind: "estimate" }, { name: "p.jpg", kind: "photo" }] }, { lossType: "wind_hail" })).toBe(true);
    expect(proofOfLossComplete({ attachments: [{ name: "e.pdf", kind: "estimate" }, { name: "p.jpg", kind: "photo" }] }, { lossType: "theft" })).toBe(false);
    expect(proofOfLossComplete({ attachments: [{ name: "p.jpg", kind: "photo" }] }, { lossType: "collision" })).toBe(false);
    expect(proofOfLossComplete({}, { lossType: "collision" })).toBe(false);
  });

  it("checks documents appropriate to the loss type", () => {
    const checks = documentChecks(submissionFixture(), intakeFixture(), policyFixture());
    expect(checks.map((c) => `${c.check}:${c.passed}`)).toEqual([
      "Policy located:true",
      "Claimant is the named insured:true",
      "Date of loss established:true",
      "Loss amount stated:true",
      "Damage photos:true",
      "Repair estimate or invoice:true",
      "Proofs of loss (MDL-902 §7A):true",
    ]);
    const theft = documentChecks(
      submissionFixture({ attachments: [], estimatedLossCents: 300_000, narrative: "Stolen. Worth $1,000." }),
      intakeFixture({ lossType: "theft", claimant: { name: "Sam Other", role: "third_party" } }),
      policyFixture(),
    );
    expect(theft.filter((c) => !c.passed).map((c) => c.check)).toEqual([
      "Claimant is the named insured",
      "Police report",
      "Proof of ownership",
      "Estimate consistent with narrative",
      "Proofs of loss (MDL-902 §7A)",
    ]);
  });
});

/* ───────────────────────────── Fraud indicators ───────────────────────────── */

describe("fraud signals", () => {
  it("EARLY_LOSS_AFTER_INCEPTION: high within 15 days, medium within 30, none after", () => {
    const p = policyFixture({ effectiveDate: "2026-11-01" });
    expect(earlyLossSignal(p, "2026-11-09")).toMatchObject({ code: "EARLY_LOSS_AFTER_INCEPTION", severity: "high" });
    expect(earlyLossSignal(p, "2026-11-25")).toMatchObject({ severity: "medium" });
    expect(earlyLossSignal(p, "2026-12-15")).toBeUndefined();
    expect(earlyLossSignal(p, undefined)).toBeUndefined();
  });

  it("NO_POLICE_REPORT_THEFT: theft only, cleared by a report number or attachment", () => {
    const narrative = "I haven't called the police yet.";
    expect(noPoliceReportTheftSignal(submissionFixture({ narrative }), intakeFixture({ lossType: "theft" }))).toMatchObject({
      code: "NO_POLICE_REPORT_THEFT",
      severity: "medium",
      detail: expect.stringContaining("police have not been contacted"),
    });
    expect(noPoliceReportTheftSignal(submissionFixture(), intakeFixture({ lossType: "theft", policeReportNumber: "OPD-26-1234" }))).toBeUndefined();
    expect(noPoliceReportTheftSignal(submissionFixture({ attachments: [{ name: "r.pdf", kind: "police_report" }] }), intakeFixture({ lossType: "theft" }))).toBeUndefined();
    expect(noPoliceReportTheftSignal(submissionFixture(), intakeFixture({ lossType: "water_damage" }))).toBeUndefined();
  });

  it("HIGH_FREQUENCY: ≥2 prior same-type claims within 24 months of the loss", () => {
    const priorClaims = [
      { claimNumber: "A", lossDate: "2025-10-01", lossType: "theft", paidCents: 1 },
      { claimNumber: "B", lossDate: "2026-06-01", lossType: "theft", paidCents: 1 },
      { claimNumber: "C", lossDate: "2026-07-01", lossType: "fire", paidCents: 1 },
      { claimNumber: "D", lossDate: "2023-01-01", lossType: "theft", paidCents: 1 },
    ];
    expect(claimFrequencySignal(policyFixture({ priorClaims }), "theft", "2026-11-24")).toMatchObject({ code: "HIGH_FREQUENCY", severity: "high", detail: expect.stringContaining("(A, B)") });
    expect(claimFrequencySignal(policyFixture({ priorClaims }), "fire", "2026-11-24")).toBeUndefined();
    expect(claimFrequencySignal(policyFixture({ priorClaims: priorClaims.slice(1) }), "theft", "2026-11-24")).toBeUndefined();
  });

  it("NO_FORCED_ENTRY and HIGH_VALUE_NO_RECEIPTS", () => {
    expect(noForcedEntrySignal("There was no sign of forced entry.", "theft")).toMatchObject({ code: "NO_FORCED_ENTRY", severity: "medium" });
    expect(noForcedEntrySignal("The back door was unlocked.", "theft")?.code).toBe("NO_FORCED_ENTRY");
    expect(noForcedEntrySignal("They smashed the window to get in.", "theft")).toBeUndefined();
    expect(noForcedEntrySignal("There was no sign of forced entry.", "water_damage")).toBeUndefined();

    const theft = intakeFixture({ lossType: "theft", estimatedLossCents: 2_400_000 });
    expect(highValueNoReceiptsSignal(submissionFixture({ attachments: [] }), theft)).toMatchObject({ code: "HIGH_VALUE_NO_RECEIPTS", severity: "medium" });
    expect(highValueNoReceiptsSignal(submissionFixture({ attachments: [{ name: "receipt.pdf", kind: "invoice" }] }), theft)).toBeUndefined();
    expect(highValueNoReceiptsSignal(submissionFixture({ attachments: [] }), { ...theft, estimatedLossCents: 400_000 })).toBeUndefined();
    // Physical damage needs an explicit "no receipts" statement — its estimate is the valuation.
    expect(highValueNoReceiptsSignal(submissionFixture(), intakeFixture({ estimatedLossCents: 900_000 }))).toBeUndefined();
    expect(highValueNoReceiptsSignal(submissionFixture({ narrative: "I don't have receipts for the rugs." }), intakeFixture({ estimatedLossCents: 900_000 }))?.code).toBe(
      "HIGH_VALUE_NO_RECEIPTS",
    );
  });

  it("LOSS_AFTER_NOTIFICATION, AMOUNT_MISMATCH, DUPLICATE_OPEN_CLAIM", () => {
    expect(lossAfterNotificationSignal("2026-11-26", "2026-11-25T12:00:00.000Z")).toMatchObject({ code: "LOSS_AFTER_NOTIFICATION", severity: "high" });
    expect(lossAfterNotificationSignal("2026-11-25", "2026-11-25T12:00:00.000Z")).toBeUndefined();

    expect(amountMismatchSignal(submissionFixture({ estimatedLossCents: 500_000, narrative: "The estimate is $5,000." }))).toBeUndefined();
    expect(amountMismatchSignal(submissionFixture({ estimatedLossCents: 500_000, narrative: "The estimate is about $5,900." }))).toBeUndefined(); // hedged: 25% tolerance
    expect(amountMismatchSignal(submissionFixture({ estimatedLossCents: 500_000, narrative: "The estimate is $6,000." }))).toMatchObject({ code: "AMOUNT_MISMATCH", severity: "medium" });
    expect(amountMismatchSignal(submissionFixture({ estimatedLossCents: 1_500_000, narrative: "The estimate is $5,000." }))).toMatchObject({ severity: "high" });

    expect(duplicateClaimSignal("CLM-2026-000001")).toMatchObject({ code: "DUPLICATE_OPEN_CLAIM", severity: "high" });
    expect(duplicateClaimSignal(undefined)).toBeUndefined();
  });

  it("aggregates a severity-weighted score capped at 1", () => {
    const s = (severity: FraudSignal["severity"]): FraudSignal => ({ code: "X", severity, detail: "" });
    expect(fraudScore([])).toBe(0);
    expect(fraudScore([s("low"), s("medium")])).toBe(0.2);
    expect(fraudScore([s("high"), s("medium")])).toBe(0.5);
    expect(fraudScore([s("high"), s("high"), s("high"), s("high")])).toBe(1);
  });

  it("fraudSignals returns nothing for a clean file", () => {
    expect(fraudSignals({ policy: policyFixture(), submission: submissionFixture(), intake: intakeFixture() })).toEqual([]);
  });
});

/* ───────────────────────────── Recommendation rules ───────────────────────────── */

describe("evaluateClaim / finalRecommendation", () => {
  it("approves a covered, clean claim with code-computed payout and reserve", () => {
    const f = evaluateClaim({ policy: policyFixture(), submission: submissionFixture(), intake: intakeFixture() });
    expect(f).toMatchObject({ recommendation: "approve", covered: true, recommendedPayoutCents: 400_000, recommendedReserveCents: 400_000, fraudScore: 0 });
    expect(f.coverage?.code).toBe("DWELL");
  });

  it("denies with a citable provision when outside the period or no coverage responds", () => {
    const expired = evaluateClaim({ policy: policyFixture({ expirationDate: day(-10) }), submission: submissionFixture(), intake: intakeFixture() });
    expect(expired).toMatchObject({ recommendation: "deny", covered: false, recommendedPayoutCents: 0 });
    expect(expired.exclusionsTriggered[0].provision).toBe(policyPeriodProvision("homeowners"));
    const noPeril = evaluateClaim({ policy: policyFixture(), submission: submissionFixture(), intake: intakeFixture({ lossType: "collision" }) });
    expect(noPeril.recommendation).toBe("deny");
    expect(noPeril.exclusionsTriggered[0].provision).toContain("Insuring Agreement");
    const excluded = evaluateClaim({ policy: policyFixture(), submission: submissionFixture({ narrative: "Surface water from the street flowed in." }), intake: intakeFixture() });
    expect(excluded).toMatchObject({ recommendation: "deny", covered: false });
    expect(excluded.exclusionsTriggered[0].provision).toContain("Exclusions (Water: flood, surface water)");
  });

  it("investigates on high-severity signals, missing facts, or no policy", () => {
    const dup = evaluateClaim({ policy: policyFixture(), submission: submissionFixture(), intake: intakeFixture(), duplicateOfClaimId: "CLM-1" });
    expect(dup).toMatchObject({ recommendation: "investigate", covered: true, recommendedPayoutCents: 400_000 });
    expect(evaluateClaim({ policy: policyFixture(), submission: submissionFixture(), intake: intakeFixture({ lossDate: undefined }) }).recommendation).toBe("investigate");
    expect(evaluateClaim({ policy: policyFixture(), submission: submissionFixture(), intake: intakeFixture({ estimatedLossCents: 0 }) }).recommendation).toBe("investigate");
    expect(evaluateClaim({ submission: submissionFixture(), intake: intakeFixture() })).toMatchObject({ recommendation: "investigate", policyFound: false, recommendedPayoutCents: 0 });
  });

  it("conflicting amounts (AMOUNT_MISMATCH) → investigate, payable figure on the lower documented amount", () => {
    // eval auto-contradictory-amounts: form $4,800 vs "the body shop quoted $2,950".
    const auto = SAMPLE_POLICIES.find((x) => x.policyNumber === "AUTO-TX-100245")!;
    const submission = submissionFixture({ estimatedLossCents: 480_000, narrative: "A pickup ran a stop sign and hit my front fender. The body shop quoted $2,950 for the repair." });
    const intake = intakeFixture({
      claimant: { name: auto.holderName, email: auto.holderEmail, role: "insured" },
      policyNumber: auto.policyNumber,
      lineOfBusiness: "auto",
      lossType: "collision",
      estimatedLossCents: 480_000,
      damagedItems: [{ description: "Front fender", category: "vehicle", estimatedCents: 480_000 }],
    });
    const f = evaluateClaim({ policy: auto, submission, intake });
    expect(f.recommendation).toBe("investigate");
    expect(f.reasons[0]).toContain("AMOUNT_MISMATCH");
    expect(f.lossBasis).toMatchObject({ cents: 295_000, claimedCents: 480_000, supported: { cents: 295_000, source: "narrative" } });
    expect(f.recommendedPayoutCents).toBe(245_000); // $2,950 − $500, never the $4,300 the higher figure would give
    // A figure on the estimate attachment conflicts too, and is the preferred documented basis.
    const doc = evaluateClaim({
      policy: auto,
      submission: submissionFixture({ estimatedLossCents: 480_000, narrative: "Hit my fender.", attachments: [{ name: "e.pdf", kind: "estimate", description: "Repair estimate $3,100.00" }, { name: "p.jpg", kind: "photo" }] }),
      intake,
    });
    expect(doc.fraudSignals.find((x) => x.code === "AMOUNT_MISMATCH")?.detail).toContain("estimate/invoice figure $3,100.00");
    expect(doc).toMatchObject({ recommendation: "investigate", recommendedPayoutCents: 260_000 });
    // Consistent figures: nothing raised.
    expect(amountMismatchSignal(submissionFixture({ estimatedLossCents: 318_000, narrative: "Estimate is $3,180.", attachments: [{ name: "e.pdf", kind: "estimate", description: "Repair estimate $3,180.00" }] }))).toBeUndefined();
  });

  it("a claimant who is not the named insured (third party, or a failed name check) → investigate, never approve", () => {
    const thirdParty = evaluateClaim({ policy: policyFixture(), submission: submissionFixture(), intake: intakeFixture({ claimant: { name: "Kevin Brandt", email: "kevin@example.net", role: "third_party" } }) });
    expect(thirdParty).toMatchObject({ recommendation: "investigate" });
    expect(thirdParty.reasons[0]).toContain("decided under liability coverage once liability is established");
    // Misspelled name corroborated by the policy's phone is the insured (eval renters-water-name-typo).
    const holder = { holderName: "Tomás Okafor", holderEmail: "tomas.okafor@example.com", holderPhone: "+1-302-555-0123" };
    expect(claimantMatchesHolder({ name: "Tomas Okafur", phone: "(302) 555-0123" }, holder)).toEqual({ matches: true, basis: "name_and_phone" });
    expect(claimantMatchesHolder({ name: "Tomas Okafur" }, holder).matches).toBe(false); // a near-miss name alone is not enough
    expect(claimantMatchesHolder({ name: "Kevin Brandt", phone: "+1 302 555 0123" }, holder).matches).toBe(false); // nor a phone alone
    expect(claimantMatchesHolder({ name: "Someone Else", email: "TOMAS.OKAFOR@example.com" }, holder)).toEqual({ matches: true, basis: "email" });
    const typo = documentChecks(submissionFixture(), intakeFixture({ claimant: { name: "Alex Rivra", phone: "512-555-0100", role: "insured" } }), policyFixture({ holderPhone: "+1-512-555-0100" }));
    expect(typo.find((c) => c.check === "Claimant is the named insured")).toMatchObject({ passed: true, detail: expect.stringContaining("phone matches the policy") });
  });

  it("a third-party claimant gets no first-party payable amount: $0 payout and reserve, the reason recorded (regression: approved for $2,900)", () => {
    // eval auto-third-party-claimant / cohort CLM-2026-000018: rear-ended BY our insured, $3,400 estimate.
    const auto = SAMPLE_POLICIES.find((x) => x.policyNumber === "AUTO-TX-100245")!;
    const intake = intakeFixture({
      claimant: { name: "Kevin Brandt", email: "kevin.brandt@example.net", role: "third_party" },
      policyNumber: auto.policyNumber,
      lineOfBusiness: "auto",
      lossType: "collision",
      estimatedLossCents: 340_000,
      damagedItems: [{ description: "Rear bumper and trunk", category: "vehicle", estimatedCents: 340_000 }],
    });
    const submission = submissionFixture({ estimatedLossCents: 340_000, narrative: "Your insured rear-ended my Camry. My body shop estimate is $3,400." });
    const f = evaluateClaim({ policy: auto, submission, intake });
    expect(f).toMatchObject({ recommendation: "investigate", covered: true, recommendedPayoutCents: 0, recommendedReserveCents: 0 });
    // The insured's Collision arithmetic ($3,400 − $500) stays on the findings for reference; it is not the claimant's.
    expect(f.payout?.payoutCents).toBe(290_000);
    expect(f.paymentWithheld).toBe(thirdPartyPaymentWithheld(intake, f.coverage));
    expect(f.paymentWithheld).toContain("No first-party amount is payable to a third-party claimant (the Collision arithmetic is the insured's");
    expect(f.paymentWithheld).toContain("this proof of concept models first-party coverage only");
    expect(f.reasons).toEqual([THIRD_PARTY_CLAIM_REASON, f.paymentWithheld]);
    const rationale = buildRuleRationale(f, intake, auto);
    expect(rationale).toContain(`${f.paymentWithheld}.`);
    expect(rationale).toContain("Recommendation: investigate — Claimant is a third party");

    // Referred first for an indicator: still $0, and the reason still on file.
    const flagged = evaluateClaim({ policy: auto, submission, intake, duplicateOfClaimId: "CLM-2026-000001" });
    expect(flagged).toMatchObject({ recommendation: "investigate", recommendedPayoutCents: 0, recommendedReserveCents: 0 });
    expect(flagged.reasons[0]).toContain("DUPLICATE_OPEN_CLAIM");
    expect(flagged.reasons).toContain(flagged.paymentWithheld);

    // Not covered for another reason (outside the period): $0 on that basis, no third-party note.
    const lapsed = evaluateClaim({ policy: { ...auto, expirationDate: day(-10) }, submission, intake });
    expect(lapsed).toMatchObject({ recommendation: "deny", recommendedPayoutCents: 0 });
    expect(lapsed.paymentWithheld).toBeUndefined();

    // An insured whose name check fails (no third-party role) keeps the amount: an insurable-interest question for a person.
    const mismatch = evaluateClaim({ policy: policyFixture(), submission: submissionFixture(), intake: intakeFixture({ claimant: { name: "Sam Other", role: "insured" } }) });
    expect(mismatch).toMatchObject({ recommendation: "investigate", recommendedPayoutCents: 400_000 });
    expect(mismatch.paymentWithheld).toBeUndefined();
    expect(thirdPartyPaymentWithheld({ claimant: { name: "Alex Rivera", role: "insured" } })).toBeUndefined();
  });

  it("theft with Duties After Loss unmet (no police report, or no proof of ownership) → investigate, never deny", () => {
    const theft = intakeFixture({ lossType: "theft", estimatedLossCents: 90_000, damagedItems: [{ description: "Bike", category: "personal_property", estimatedCents: 90_000 }] });
    const receipt = [{ name: "receipt.pdf", kind: "invoice" as const }];
    const noPolice = evaluateClaim({ policy: policyFixture(), submission: submissionFixture({ narrative: "My bike was stolen. I haven't reported it to the police yet.", attachments: receipt }), intake: theft });
    expect(noPolice).toMatchObject({ recommendation: "investigate", covered: true });
    expect(noPolice.reasons[0]).toContain("Duties After Loss (theft) not yet met: no police report on file");
    const noProof = evaluateClaim({ policy: policyFixture(), submission: submissionFixture({ narrative: "Stolen.", attachments: [] }), intake: { ...theft, policeReportNumber: "WPD-26-1" } });
    expect(noProof.reasons[0]).toContain("no proof of ownership");
    const complete = evaluateClaim({ policy: policyFixture(), submission: submissionFixture({ narrative: "Stolen.", attachments: receipt }), intake: { ...theft, policeReportNumber: "WPD-26-1" } });
    expect(complete.recommendation).toBe("approve");
  });

  it("a vague date wholly inside the policy period establishes in-force; one that straddles inception does not", () => {
    const p = policyFixture({ effectiveDate: "2026-01-01", expirationDate: "2027-01-01" });
    expect(inForceAt(p, undefined, { from: "2026-11-11", to: "2026-11-25", evidence: "sometime last week" })).toMatchObject({ inForce: true, determinate: true, basis: "window_within_period" });
    expect(inForceAt(p, undefined, { from: "2025-12-20", to: "2026-01-03" })).toMatchObject({ inForce: false, determinate: false, basis: "no_loss_date" });
    expect(inForceAt({ ...p, status: "cancelled" }, undefined, { from: "2026-11-11", to: "2026-11-25" })).toMatchObject({ determinate: false });
    const vague = evaluateClaim({
      policy: policyFixture(),
      submission: submissionFixture({ narrative: "Sometime last week a pipe burst under the kitchen sink." }),
      intake: intakeFixture({ lossDate: undefined }),
    });
    expect(vague).toMatchObject({ recommendation: "approve", covered: true, recommendedPayoutCents: 400_000 });
    expect(vague.inForce.detail).toContain('"sometime last week"');
    expect(evaluateClaim({ policy: policyFixture(), submission: submissionFixture({ narrative: "A pipe burst a while ago." }), intake: intakeFixture({ lossDate: undefined }) }).recommendation).toBe("investigate");
  });

  it("finalRecommendation only ever moves toward caution", () => {
    expect(finalRecommendation("deny", "approve", [], 0)).toBe("deny");
    expect(finalRecommendation("investigate", "approve", [], 0)).toBe("investigate");
    expect(finalRecommendation("approve", "approve", [], 0)).toBe("approve");
    expect(finalRecommendation("approve", "deny", [], 0)).toBe("investigate");
    expect(finalRecommendation("approve", "approve", [{ code: "X", severity: "high", detail: "" }], 0.35)).toBe("investigate");
    expect(finalRecommendation("approve", "approve", [], 0.5)).toBe("investigate");
  });
});

describe("findRelatedClaims / detectDuplicate", () => {
  // Updated (finding correctness #1): the old test asserted that a CLOSED claim for the same loss was ignored — which is
  // exactly how the same loss got paid twice. Every earlier claim on the same policy + loss day now counts, any status.
  it("matches every EARLIER claim on the same policy and loss day, whatever its status, and classifies it", async () => {
    const dupDb = getDatabase(mkdtempSync(join(tmpdir(), "meridian-dup-")));
    const now = new Date();
    const base = makeClaim(submissionFixture(), now);
    const intake = intakeFixture();
    const paidDecision = { outcome: "approved" as const, payoutCents: 400_000, decidedAt: "2026-11-19T01:00:00.000Z", decidedBy: { type: "system" as const, id: "straight-through-policy" } };
    const settled = { ...base, id: "CLM-2026-000005", createdAt: "2026-11-19T00:00:00.000Z", status: "closed" as const, intake, decision: paidDecision };
    const otherType = { ...base, id: "CLM-2026-000006", createdAt: "2026-11-19T00:00:00.000Z", status: "approved" as const, intake: { ...intake, lossType: "fire" } };
    const denied = { ...base, id: "CLM-2026-000007", createdAt: "2026-11-19T12:00:00.000Z", status: "denied" as const, intake };
    const earlier = { ...base, id: "CLM-2026-000010", createdAt: "2026-11-20T00:00:00.000Z", status: "awaiting_human" as const, intake };
    const later = { ...base, id: "CLM-2026-000030", createdAt: "2026-11-30T00:00:00.000Z", status: "awaiting_human" as const, intake };
    const otherDay = { ...base, id: "CLM-2026-000004", createdAt: "2026-11-18T00:00:00.000Z", status: "paid" as const, intake: { ...intake, lossDate: `${day(-30)}T12:00:00.000Z` } };
    for (const c of [settled, otherType, denied, earlier, later, otherDay]) await dupDb.collection<ClaimRecord>("claims").upsert(c);
    const current = { ...base, id: "CLM-2026-000020", createdAt: "2026-11-25T00:00:00.000Z", intake: { ...intake, policyNumber: "ho3-test-000001" } };

    const related = await findRelatedClaims(dupDb, current);
    expect(related.map((c) => `${c.claimId}:${c.kind}`)).toEqual(["CLM-2026-000005:paid", "CLM-2026-000010:open", "CLM-2026-000007:denied", "CLM-2026-000006:same_day_other_peril"]);
    expect(related[0].paidCents).toBe(400_000);
    expect(await detectDuplicate(dupDb, current)).toBe("CLM-2026-000005"); // the paid one is the most serious match
    expect(await detectDuplicate(dupDb, settled)).toBeUndefined(); // only EARLIER claims count
    expect(await findRelatedClaims(dupDb, { ...current, intake: { ...intake, lossDate: undefined } })).toEqual([]);
  });

  it("raises DUPLICATE_PAID_CLAIM / DUPLICATE_OPEN_CLAIM (high), REFILED_AFTER_DENIAL and POSSIBLE_SPLIT_CLAIM (medium)", () => {
    const rel = (claimId: string, kind: RelatedClaim["kind"], lossType = "water_damage"): RelatedClaim => ({ claimId, kind, status: "closed", lossType, createdAt: "2026-11-20T00:00:00.000Z" });
    expect(relatedClaimSignals([{ ...rel("A", "paid"), paidCents: 268_000 }, rel("B", "open"), rel("C", "denied"), rel("D", "same_day_other_peril", "fire")])).toEqual([
      { code: "DUPLICATE_PAID_CLAIM", severity: "high", detail: expect.stringContaining("already approved or paid (A; $2,680.00)") },
      { code: "DUPLICATE_OPEN_CLAIM", severity: "high", detail: expect.stringContaining("(B)") },
      { code: "REFILED_AFTER_DENIAL", severity: "medium", detail: expect.stringContaining("previously denied (C)") },
      { code: "POSSIBLE_SPLIT_CLAIM", severity: "medium", detail: expect.stringContaining("D: fire") },
    ]);
    const paidDup = evaluateClaim({ policy: policyFixture(), submission: submissionFixture(), intake: intakeFixture(), relatedClaims: [rel("A", "paid")] });
    expect(paidDup).toMatchObject({ recommendation: "investigate", duplicateOfClaimId: "A" });
    const split = evaluateClaim({ policy: policyFixture(), submission: submissionFixture(), intake: intakeFixture(), relatedClaims: [rel("D", "same_day_other_peril", "fire")] });
    expect(split.duplicateOfClaimId).toBeUndefined();
    expect(codes(split.fraudSignals)).toEqual(["POSSIBLE_SPLIT_CLAIM"]);
  });
});

/* ───────────────────────────── verifyStep over every demo scenario (§3.4) ───────────────────────────── */

describe("verifyStep (simulated) — demo scenarios", () => {
  it("covers every demo scenario", () => {
    expect(DEMO_SCENARIOS.map((s) => s.id).sort()).toEqual(["clean-auto", "incomplete-renters", "lapsed-policy", "suspicious-theft", "water-damage-home"]);
  });

  it("clean-auto → approve, $3,180 − $500 = $2,680.00, clean fraud score, §7A clock opened", async () => {
    const { verification: v, outcome, claim } = await runVerify(scenario("clean-auto"));
    expect(outcome).toMatchObject({ status: "completed", mode: "simulated" });
    expect(v).toMatchObject({
      policyFound: true,
      policyInForceAtLoss: true,
      covered: true,
      coverageMatched: { code: "COLL", limitCents: 3_500_000, deductibleCents: 50_000 },
      recommendation: "approve",
      recommendedPayoutCents: 268_000,
      recommendedReserveCents: 268_000,
      fraudSignals: [],
      fraudScore: 0,
      exclusionsTriggered: [],
      proofOfLossComplete: true,
      mode: "simulated",
    });
    expect(v.fraudScore).toBeLessThanOrEqual(config.routing.maxFraudScore);
    expect(v.documentChecks.every((d) => d.passed)).toBe(true);
    expect(v.confidence).toBeGreaterThanOrEqual(0.9);
    expect(v.rationale).toContain("$2,680.00");
    // §7A runs from receipt of the proofs of loss, which came with the FNOL — not from when verification ran.
    expect(claim.compliance.proofOfLossReceivedAt).toBe(claim.submission.receivedAt);
    expect(claim.compliance.clocks.find((c) => c.key === "decision_21d")?.status).toBe("open");
    expect(outcome.summary).toBe("Recommend approve — payable $2,680.00 under Collision (COLL); fraud score 0.00");
  });

  it("water-damage-home → approve $17,500.00 under Dwelling", async () => {
    const { verification: v } = await runVerify(scenario("water-damage-home"));
    expect(v).toMatchObject({ recommendation: "approve", covered: true, recommendedPayoutCents: 1_750_000, coverageMatched: { code: "DWELL" }, fraudScore: 0, exclusionsTriggered: [] });
    expect(v.recommendedPayoutCents).toBeGreaterThan(config.routing.autoApproveLimitCents);
  });

  it("suspicious-theft → investigate with the expected indicators", async () => {
    const { verification: v, outcome } = await runVerify(scenario("suspicious-theft"));
    expect(v.recommendation).toBe("investigate");
    expect(codes(v.fraudSignals)).toEqual(["EARLY_LOSS_AFTER_INCEPTION", "NO_POLICE_REPORT_THEFT", "HIGH_FREQUENCY", "NO_FORCED_ENTRY", "HIGH_VALUE_NO_RECEIPTS"]);
    expect(v.fraudSignals.filter((s) => s.severity === "high").map((s) => s.code)).toEqual(["EARLY_LOSS_AFTER_INCEPTION", "HIGH_FREQUENCY"]);
    expect(v.fraudScore).toBe(1);
    // Updated (finding domain #6/#8): was $21,500 = min($24,000, limit) − $2,500 with no special limit. The HO-3 Coverage C
    // theft-of-jewelry special limit caps it: min(max(0, $24,000 − $2,500), ($24,000 − $24,000) + $1,500, $195,000) = $1,500.
    expect(v).toMatchObject({ covered: true, coverageMatched: { code: "PERS_PROP" }, recommendedPayoutCents: 150_000, recommendedReserveCents: 150_000, proofOfLossComplete: false });
    expect(v.specialLimitsApplied).toEqual([{ category: "jewelry_watches_furs", description: expect.stringContaining("($1,500)"), limitCents: 150_000, subjectLossCents: 2_400_000 }]);
    expect(v.rationale).toContain("so the limit of liability is $1,500.00");
    expect(v.fraudSignals.find((x) => x.code === "HIGH_FREQUENCY")?.detail).toContain("prior theft claims by this insured in the last 24 months");
    expect(v.rationale).not.toMatch(/fraudulent|dishonest|lying/i);
    expect(outcome.summary).toContain("Recommend investigate");
  });

  it("lapsed-policy → deny, not in force, citing the Policy Period provision", async () => {
    const { verification: v, claim } = await runVerify(scenario("lapsed-policy"));
    expect(v).toMatchObject({ recommendation: "deny", policyFound: true, policyInForceAtLoss: false, covered: false, recommendedPayoutCents: 0, recommendedReserveCents: 0 });
    expect(v.exclusionsTriggered[0].provision).toBe("Personal Auto Policy — Policy Period and Territory (loss outside the policy period)");
    expect(v.exclusionsTriggered[0].reason).toContain("after the policy period ended");
    expect(v.coverageMatched?.code).toBe("COMP");
    // Estimate + photos are proofs of loss for physical damage: the 21-day decision clock runs for the denial letter.
    expect(v.proofOfLossComplete).toBe(true);
    expect(claim.compliance.clocks.some((c) => c.key === "decision_21d")).toBe(true);
    const events = await ledger.list({ claimId: claim.id });
    expect(events.find((e) => e.action === "verification.completed")?.regulatoryRefs).toEqual(["NAIC MDL-902 §7A"]);
  });

  it("incomplete-renters → investigate (no exact date, no amount, theft duties unmet); REN-DE-510066 resolved by email", async () => {
    const { verification: v, claim } = await runVerify(scenario("incomplete-renters"));
    expect(claim.intake?.policyNumber).toBe("REN-DE-510066");
    // Updated (eval fix g): "sometime last week" lies wholly inside a policy period that began 120 days ago, so the
    // policy is in force at the loss (was: indeterminate). The exact date is still requested as missing information.
    expect(v).toMatchObject({ recommendation: "investigate", policyFound: true, policyInForceAtLoss: true, covered: true, recommendedPayoutCents: 0 });
    expect(claim.intake?.missingInformation.join(" ")).toContain('the report says "sometime last week"');
    expect(codes(v.fraudSignals)).toEqual(["NO_POLICE_REPORT_THEFT"]);
    expect(v.documentChecks.find((d) => d.check === "Date of loss established")?.passed).toBe(false);
    expect(v.proofOfLossComplete).toBe(false);
    expect(claim.compliance.clocks.some((c) => c.key === "decision_21d")).toBe(false);
  });

  it("audits the LLM call, proof of loss and the recommendation", async () => {
    const { claim } = await runVerify(scenario("clean-auto"));
    const actions = (await ledger.list({ claimId: claim.id })).filter((e) => e.step === "verify").map((e) => e.action);
    expect(actions).toEqual(["llm.generate", "compliance.proof_of_loss.received", "verification.completed"]);
    expect((await ledger.verify()).ok).toBe(true);
  });

  it("is idempotent on retry (no second proof-of-loss clock)", async () => {
    const now = new Date();
    const { claim } = await runVerify(scenario("clean-auto", now), { now });
    const again = makeContext(claim, now, "verify");
    await verifyStep.run(again);
    expect(again.claim.compliance.clocks.filter((c) => c.key === "decision_21d")).toHaveLength(1);
  });

  it("flags a resubmitted open claim as a duplicate → investigate", async () => {
    const now = new Date();
    const persistTo = getDatabase(mkdtempSync(join(tmpdir(), "meridian-resubmit-")));
    const first = await runVerify(scenario("water-damage-home", now), { persistTo, now });
    expect(first.verification.duplicateOfClaimId).toBeUndefined();
    const second = await runVerify(scenario("water-damage-home", now), { persistTo, now });
    expect(second.verification).toMatchObject({ duplicateOfClaimId: first.claim.id, recommendation: "investigate" });
    expect(codes(second.verification.fraudSignals)).toContain("DUPLICATE_OPEN_CLAIM");
  });

  it("opens the §7A clock at receipt of the proofs of loss (the FNOL), not when verification runs", async () => {
    // r5-pol-clock / repro3: FNOL with a signed proof of loss received 12 days before it was verified.
    const now = new Date();
    const received = new Date(now.getTime() - 12 * DAY);
    const { claim, verification: v } = await runVerify(scenario("water-damage-home", received), { now });
    const clock = claim.compliance.clocks.find((c) => c.key === "decision_21d");
    expect(v.proofOfLossComplete).toBe(true);
    expect(clock?.startedAt).toBe(claim.submission.receivedAt);
    expect(clock?.dueAt.slice(0, 10)).toBe(new Date(received.getTime() + 21 * DAY).toISOString().slice(0, 10));
    expect(claim.compliance.proofOfLossReceivedAt).toBe(claim.submission.receivedAt);
    const opened = (await ledger.list({ claimId: claim.id })).find((e) => e.action === "compliance.proof_of_loss.received");
    expect(opened?.detail).toMatchObject({ startedAt: claim.submission.receivedAt, receivedWith: "fnol" });
  });

  it("a resubmission of a claim that was already PAID is flagged DUPLICATE_PAID_CLAIM → investigate (no second payment)", async () => {
    const now = new Date();
    const persistTo = getDatabase(mkdtempSync(join(tmpdir(), "meridian-paid-dup-")));
    const first = await runVerify(scenario("clean-auto", now), { persistTo, now });
    expect(first.verification.recommendation).toBe("approve");
    const paid: ClaimRecord = {
      ...first.claim,
      status: "closed",
      decision: { outcome: "approved", payoutCents: 268_000, decidedAt: now.toISOString(), decidedBy: { type: "system", id: "straight-through-policy" } },
    };
    await persistTo.collection<ClaimRecord>("claims").upsert(paid);
    const second = await runVerify(scenario("clean-auto", now), { persistTo, now });
    expect(second.verification).toMatchObject({ duplicateOfClaimId: first.claim.id, recommendation: "investigate" });
    expect(second.verification.fraudSignals).toContainEqual(expect.objectContaining({ code: "DUPLICATE_PAID_CLAIM", severity: "high" }));
  });

  it("a same-day claim under a different loss type (possible split) raises POSSIBLE_SPLIT_CLAIM", async () => {
    const now = new Date();
    const persistTo = getDatabase(mkdtempSync(join(tmpdir(), "meridian-split-")));
    await runVerify(scenario("clean-auto", now), { persistTo, now });
    const glass = { ...scenario("clean-auto", now), narrative: "A rock chipped the windshield. The glass shop invoice is $420.", estimatedLossCents: 42_000 };
    const second = await runVerify(glass, { persistTo, now });
    expect(second.claim.intake?.lossType).toBe("glass");
    expect(codes(second.verification.fraudSignals)).toContain("POSSIBLE_SPLIT_CLAIM");
    expect(second.verification.duplicateOfClaimId).toBeUndefined();
  });

  it("third-party claimant (eval auto-third-party-claimant) → investigate with no first-party payable amount, said in the file", async () => {
    const { verification: v, outcome, claim } = await runVerify(thirdPartyCase().build(new Date()));
    expect(claim.intake?.claimant.role).toBe("third_party");
    expect(v).toMatchObject({ recommendation: "investigate", covered: true, coverageMatched: { code: "COLL" }, recommendedPayoutCents: 0, recommendedReserveCents: 0, mode: "simulated" });
    expect(v.rationale).toContain("No first-party amount is payable to a third-party claimant");
    expect(v.rationale).toContain("a third-party claim is decided under the insured's liability coverage once liability is established");
    expect(outcome.summary).toBe("Recommend investigate — no first-party amount payable to a third-party claimant; fraud score 0.00");
    const completed = (await ledger.list({ claimId: claim.id })).find((e) => e.action === "verification.completed");
    expect(completed?.detail).toMatchObject({ recommendation: "investigate", recommendedPayoutCents: 0, recommendedReserveCents: 0 });
  });

  it("fails cleanly when intake has not run", async () => {
    const now = new Date();
    const ctx = makeContext(makeClaim(scenario("clean-auto", now), now), now, "verify");
    expect(await verifyStep.run(ctx)).toMatchObject({ status: "failed" });
  });
});

/* ───────────────────────────── LLM judgment is bounded by the rules ───────────────────────────── */

describe("verifyStep (llm) — model judgment never overrides coverage rules", () => {
  const judgment = (overrides: Record<string, unknown> = {}) =>
    VerificationJudgmentSchema.parse({ recommendation: "approve", rationale: "Model rationale.", confidence: 0.9, additionalSignals: [], exclusionConcerns: [], ...overrides });

  it("a model 'approve' on the lapsed policy is still a deny with zero payout", async () => {
    const { verification: v } = await runVerify(scenario("lapsed-policy"), { llm: scriptedLlm("claim.verify", judgment()) });
    expect(v).toMatchObject({ mode: "llm", recommendation: "deny", recommendedPayoutCents: 0, covered: false });
    expect(v.rationale).toContain("Final recommendation set to deny");
  });

  it("the model can escalate a clean claim to investigate, but cannot deny it or change the payout", async () => {
    const escalated = await runVerify(scenario("clean-auto"), { llm: scriptedLlm("claim.verify", judgment({ recommendation: "investigate" })) });
    expect(escalated.verification).toMatchObject({ recommendation: "investigate", recommendedPayoutCents: 268_000 });
    const denied = await runVerify(scenario("clean-auto"), { llm: scriptedLlm("claim.verify", judgment({ recommendation: "deny" })) });
    expect(denied.verification).toMatchObject({ recommendation: "investigate", recommendedPayoutCents: 268_000, exclusionsTriggered: [] });
    expect(denied.verification.rationale).toContain("a denial must rest on a policy provision");
  });

  it("sanitizes model signals, turns verbatim exclusion concerns into POSSIBLE_EXCLUSION, and clamps confidence", async () => {
    const { verification: v } = await runVerify(scenario("water-damage-home"), {
      llm: scriptedLlm(
        "claim.verify",
        judgment({
          confidence: 5,
          additionalSignals: [
            { code: "late notice!", severity: "low", detail: "Reported the same day — no concern." },
            { code: "NO_FORCED_ENTRY", severity: "high", detail: "rules-owned code — the model may not assert it" },
            { code: "late_notice", severity: "high", detail: "duplicate of an earlier model code" },
          ],
          exclusionConcerns: [
            { provision: "HO-3 Section I — Perils Insured Against: constant or repeated seepage or leakage over 14 days or more", reason: "Water ran for several hours; confirm no prior leak." },
            { provision: "Made-up exclusion", reason: "not on the policy" },
          ],
        }),
      ),
    });
    expect(v.fraudSignals).toEqual([
      { code: "LATE_NOTICE", severity: "low", detail: "Reported the same day — no concern." },
      { code: "POSSIBLE_EXCLUSION", severity: "medium", detail: expect.stringContaining("seepage or leakage over 14 days") },
    ]);
    expect(v.fraudScore).toBe(0.2);
    expect(v.recommendation).toBe("approve");
    expect(v.confidence).toBeLessThanOrEqual(1);
    expect(v.recommendedPayoutCents).toBe(1_750_000);
  });

  it("a model rationale quoting the insured's arithmetic as payable to a third party gets the code's reason appended; the payout stays $0", async () => {
    const { verification: v } = await runVerify(thirdPartyCase().build(new Date()), {
      llm: scriptedLlm("claim.verify", judgment({ recommendation: "investigate", rationale: "Collision (COLL) responds; $2,900.00 is payable once liability is confirmed" })),
    });
    expect(v).toMatchObject({ mode: "llm", recommendation: "investigate", recommendedPayoutCents: 0, recommendedReserveCents: 0 });
    expect(v.rationale).toMatch(/^Collision \(COLL\) responds; \$2,900\.00 is payable once liability is confirmed\. No first-party amount is payable to a third-party claimant .*so it sets no amount\.$/);
    // A model approve is still a referral, with the same $0.
    const approved = await runVerify(thirdPartyCase().build(new Date()), { llm: scriptedLlm("claim.verify", judgment()) });
    expect(approved.verification).toMatchObject({ recommendation: "investigate", recommendedPayoutCents: 0 });
    expect(approved.verification.rationale).toContain("No first-party amount is payable to a third-party claimant");
  });

  it("a model-raised high-severity indicator forces investigation", async () => {
    const { verification: v } = await runVerify(scenario("clean-auto"), {
      llm: scriptedLlm("claim.verify", judgment({ additionalSignals: [{ code: "STAGED_LOSS_PATTERN", severity: "high", detail: "Pattern noted." }] })),
    });
    expect(v.recommendation).toBe("investigate");
  });
});
