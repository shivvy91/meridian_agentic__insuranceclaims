/**
 * Proving Cohort (WP1): the seeded generator, the input guard that keeps holdout cases out, the plan, the scripted
 * reviewers' decision table, the seeder against the real pipeline (sampled), the cohort marker, the shared insights
 * frame, and the demo section.
 *
 * Seeding tests use `sample` (a dozen builders, a few seconds). The full 70-claim cohort is exercised by
 * `npm run cohort`, not here: every ledger append rewrites the audit file, so it takes about a minute.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { makeInsightDeps, scenarioSubmission } from "../helpers";
import { DEFAULT_ROUTING } from "@/agents/assayer/charter";
import { buildLetter, type LetterContext } from "@/agents/comms/templates";
import { DUTIES_PROOF_OF_LOSS_DAYS } from "@/agents/compliance/evaluate";
import { RELATED_CLAIM_SIGNAL_CODES } from "@/agents/verification/rules";
import { CohortLoader, InsightsNav, ShareText, SyntheticBanner } from "@/components/insights/frame";
import { loadConfig } from "@/core/config";
import { ConflictError, ValidationError } from "@/core/errors";
import { parseHumanReviewInput, validateReviewAgainstClaim } from "@/core/hitl";
import { makeClock, profileForState } from "@/core/regulatory";
import { STATUS_LETTER_LEAD_DAYS } from "@/core/runtime";
import type { MeridianService } from "@/core/service";
import type { AuditEvent, CharterAmendment, ClaimRecord, CohortResult, CohortStatus, HumanReviewInput, ProvingRun, VerificationResult } from "@/core/types";
import { SAMPLE_POLICIES, buildSamplePolicies } from "@/data/policies";
import { DEMO_SCENARIOS } from "@/data/scenarios";
import {
  AMENDMENT_SKIPPED,
  COHORT_ERROR_PREFIX,
  COHORT_MARKER_ID,
  CROSS_CLAIM_SIGNAL_CODES,
  cohortErrors,
  decisionClockCountsCalendarDays,
  heldDecisionDay,
  heldReviewOutcome,
  liveIntegrations,
  readCohortStatus,
  resolveCohortOptions,
  seedCohort,
} from "@/insights/cohort";
import { BLIND_TAG, cohortBuilders, cohortGoldenCases, isCohortEligible, policyBookDay, sampleBuilders } from "@/insights/cohort/cases";
import {
  AMENDMENT_DAY,
  AMENDMENT_LIMIT_CENTS,
  COHORT_GENERATOR,
  NOTICE_LEAD_DAYS,
  WAVE_START_DAY,
  inLateArrivalWindow,
  isOutageDay,
  planCohort,
  plannedTotals,
} from "@/insights/cohort/plan";
import { createPrng, normalizeSeed } from "@/insights/cohort/prng";
import {
  BETTERMENT_FLOOR_CENTS,
  COHORT_OWNER,
  COHORT_REVIEWERS,
  PROOF_OF_LOSS_ITEM,
  PROOF_OF_LOSS_WINDOW_DAYS,
  REASON_CODES,
  SUPPORTING_DOCUMENTS_ITEM,
  THIRD_PARTY_DAMAGES_ITEM,
  bettermentAdjusted,
  clearsReferral,
  denialBasis,
  drawReviewScript,
  infoRequestItems,
  scriptedDecision,
  scriptedFirstAction,
  type ReviewScript,
} from "@/insights/cohort/reviewers";
import type { InsightDeps } from "@/insights/deps";
import { COHORT_SCENARIO_PREFIX, MIN_RATE_N, isSyntheticClaim } from "@/insights/format";
import { FNOL_GOLDEN } from "../../evals/datasets/fnol-golden";
import { policyBookBase } from "../../evals/lib/runner";
import type { EvalCase } from "../../evals/lib/types";
import { demoSection, gateOutcome, wrap } from "../../scripts/demo-sections/cohort";
import { createDemoIo } from "../../scripts/demo-sections/io";
import { makeClaimFixture } from "../ui/fixtures";

// CohortLoader renders the shared client ActionButton, which reads the app router.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }) }));

const DAY_MS = 86_400_000;
const SEEDING_TIMEOUT_MS = 180_000;

/* ───────────────────────────── Seeded generator ───────────────────────────── */

describe("createPrng (mulberry32)", () => {
  const take = (seed: number, n: number) => {
    const prng = createPrng(seed);
    return Array.from({ length: n }, () => prng.next());
  };

  it("gives the same sequence for the same seed and a different one for another seed", () => {
    expect(take(7, 20)).toEqual(take(7, 20));
    expect(take(7, 20)).not.toEqual(take(8, 20));
  });

  it("stays in [0, 1) and is not constant", () => {
    const values = take(123, 500);
    expect(values.every((v) => v >= 0 && v < 1)).toBe(true);
    expect(new Set(values).size).toBeGreaterThan(490);
  });

  it("int() covers both ends of its range and nothing outside it", () => {
    const prng = createPrng(1);
    const seen = new Set(Array.from({ length: 400 }, () => prng.int(2, 5)));
    expect([...seen].sort()).toEqual([2, 3, 4, 5]);
  });

  it("shuffle() is a permutation and leaves its input alone", () => {
    const input = ["a", "b", "c", "d", "e", "f", "g"];
    const copy = [...input];
    const out = createPrng(9).shuffle(input);
    expect(input).toEqual(copy);
    expect([...out].sort()).toEqual(copy);
    expect(createPrng(9).shuffle(input)).toEqual(out);
  });

  it("distinctInts() returns distinct ascending values inside the range, and fewer when the range is too small", () => {
    const picked = createPrng(3).distinctInts(3, 1, 6);
    expect(picked).toHaveLength(3);
    expect(new Set(picked).size).toBe(3);
    expect([...picked].sort((a, b) => a - b)).toEqual(picked);
    expect(picked.every((v) => v >= 1 && v <= 6)).toBe(true);
    expect(createPrng(3).distinctInts(5, 1, 2)).toEqual([1, 2]);
    expect(createPrng(3).distinctInts(0, 1, 9)).toEqual([]);
  });

  it("normalizes seeds to unsigned 32-bit integers instead of failing on odd input", () => {
    expect(normalizeSeed(7.9)).toBe(7);
    expect(normalizeSeed(Number.NaN)).toBe(0);
    expect(normalizeSeed(-1)).toBe(4_294_967_295);
    expect(take(Number.NaN, 3)).toEqual(take(0, 3));
  });

  it("pick() refuses an empty list", () => {
    expect(() => createPrng(1).pick([])).toThrow(/non-empty/);
  });
});

/* ───────────────────────────── Inputs: evals are not tuning targets ───────────────────────────── */

describe("cohort inputs", () => {
  const devIds = new Set(FNOL_GOLDEN.filter((c) => c.split === "dev").map((c) => c.id));
  const holdoutIds = FNOL_GOLDEN.filter((c) => c.split !== "dev").map((c) => c.id);
  const blindIds = FNOL_GOLDEN.filter((c) => c.tags.includes(BLIND_TAG)).map((c) => c.id);
  const demoIds = DEMO_SCENARIOS.map((s) => s.id);

  it("the dataset still has the holdout and blind cases this guard is about", () => {
    expect(holdoutIds.length).toBeGreaterThan(0);
    expect(blindIds.length).toBeGreaterThan(0);
  });

  it("uses only development-split golden cases: zero holdout and zero post-fix-blind", () => {
    const golden = cohortGoldenCases();
    expect(golden.length).toBe(devIds.size);
    for (const c of golden) {
      expect(c.split, c.id).toBe("dev");
      expect(c.tags, c.id).not.toContain(BLIND_TAG);
    }
    const used = new Set(cohortBuilders().map((b) => b.caseId));
    for (const id of [...holdoutIds, ...blindIds]) expect(used.has(id), id).toBe(false);
  });

  it("drops a holdout case and a blind-tagged case even when a dataset marks them otherwise", () => {
    const base = FNOL_GOLDEN.find((c) => c.split === "dev");
    if (!base) throw new Error("no dev case");
    const hostile: EvalCase[] = [
      base,
      { ...base, id: "sneaky-holdout", split: "holdout" },
      { ...base, id: "sneaky-blind", split: "dev", tags: [...base.tags, BLIND_TAG] },
    ];
    expect(cohortGoldenCases(hostile).map((c) => c.id)).toEqual([base.id]);
    expect(isCohortEligible({ split: "holdout", tags: [] })).toBe(false);
    expect(isCohortEligible({ split: "dev", tags: [BLIND_TAG] })).toBe(false);
    const ids = cohortBuilders(hostile).map((b) => b.caseId);
    expect(ids).not.toContain("sneaky-holdout");
    expect(ids).not.toContain("sneaky-blind");
  });

  it("one wave is the five demo scenarios, every dev case, and the prior submission a duplicate case needs", () => {
    const builders = cohortBuilders();
    const priors = builders.filter((b) => b.source === "golden_prior");
    expect(builders.filter((b) => b.source === "demo").map((b) => b.caseId)).toEqual(demoIds);
    expect(builders.filter((b) => b.source === "golden")).toHaveLength(devIds.size);
    expect(priors.length).toBeGreaterThan(0);
    expect(builders).toHaveLength(demoIds.length + devIds.size + priors.length);
    expect(builders).toHaveLength(35);
    expect(new Set(builders.map((b) => b.id)).size).toBe(builders.length);
    // A prior submission comes right before the case that duplicates it, in the same group.
    for (const prior of priors) {
      const next = builders[builders.indexOf(prior) + 1];
      expect(next.group).toBe(prior.group);
      expect(next.source).toBe("golden");
    }
  });

  it("builders produce valid FNOLs dated relative to the day they are given", () => {
    const base = new Date(Date.UTC(2027, 2, 3, 12));
    for (const b of cohortBuilders()) {
      const s = b.build(base);
      expect(s.receivedAt, b.id).toBe(base.toISOString());
      expect(s.narrative.length, b.id).toBeGreaterThan(0);
      if (s.lossDate) expect(Date.parse(s.lossDate), b.id).toBeLessThanOrEqual(base.getTime());
    }
  });

  it("a sample keeps the first N builders and never separates a duplicate from its original", () => {
    const all = cohortBuilders();
    expect(sampleBuilders(all, 12).map((b) => b.id)).toEqual(all.slice(0, 12).map((b) => b.id));
    expect(sampleBuilders(all)).toHaveLength(all.length);
    expect(sampleBuilders(all, 999)).toHaveLength(all.length);
    const priorIndex = all.findIndex((b) => b.source === "golden_prior");
    const cut = sampleBuilders(all, priorIndex + 1);
    expect(cut).toHaveLength(priorIndex + 2);
    expect(cut.at(-1)?.group).toBe(all[priorIndex].group);
  });

  it("policyBookDay recovers 12:00 UTC on the day the book was built, from the book alone", () => {
    const built = new Date(Date.UTC(2031, 5, 17, 3, 21, 9));
    expect(policyBookDay(buildSamplePolicies(built)).toISOString()).toBe("2031-06-17T12:00:00.000Z");
    // The same day the evaluation harness freezes its clock on.
    expect(policyBookDay(SAMPLE_POLICIES).toISOString()).toBe(policyBookBase().toISOString());
  });

  it("policyBookDay refuses a book that is not the sample book built on one day", () => {
    const mixed = buildSamplePolicies(new Date(Date.UTC(2031, 5, 17, 12)));
    mixed[1] = { ...mixed[1], effectiveDate: "2001-01-01" };
    expect(() => policyBookDay(mixed)).toThrow(/not the sample book/);
    expect(() => policyBookDay([])).toThrow(/none of the sample policies/);
    expect(() => policyBookDay(mixed.slice(0, 2).map((p, i) => (i === 0 ? p : { ...p, policyNumber: "UNKNOWN-1" })))).toThrow(/not the sample book/);
  });
});

/* ───────────────────────────── The plan ───────────────────────────── */

describe("planCohort", () => {
  const plan = planCohort(7, 2);
  const devIds = new Set(FNOL_GOLDEN.filter((c) => c.split === "dev").map((c) => c.id));
  const notDev = FNOL_GOLDEN.filter((c) => c.split !== "dev" || c.tags.includes(BLIND_TAG)).map((c) => c.id);

  it("is identical across calls for the same seed, and differs for another seed", () => {
    expect(planCohort(7, 2)).toEqual(plan);
    expect(JSON.stringify(planCohort(7, 2))).toBe(JSON.stringify(plan));
    expect(JSON.stringify(planCohort(8, 2))).not.toBe(JSON.stringify(plan));
    expect(planCohort()).toEqual(plan);
  });

  it("contains only dev-split golden case ids and the five demo scenarios (fails if a holdout or blind case appears)", () => {
    expect(plan.entries).toHaveLength(70);
    for (const e of plan.entries) {
      if (e.source === "demo") expect(DEMO_SCENARIOS.map((s) => s.id), e.key).toContain(e.caseId);
      else expect(devIds.has(e.caseId), e.key).toBe(true);
    }
    const text = JSON.stringify(plan);
    for (const id of notDev) expect(text.includes(`"${id}"`) || text.includes(`:${id}"`), id).toBe(false);
    expect(new Set(plan.entries.filter((e) => e.source === "demo").map((e) => e.caseId)).size).toBe(5);
  });

  it("schedules 35 builders per wave inside each wave's twelve arrival days, in arrival order", () => {
    expect(plan.buildersPerWave).toBe(35);
    for (const wave of ["A", "B"] as const) {
      const entries = plan.entries.filter((e) => e.wave === wave);
      expect(entries).toHaveLength(35);
      for (const e of entries) {
        expect(e.arrivalDay).toBeGreaterThanOrEqual(WAVE_START_DAY[wave]);
        expect(e.arrivalDay).toBeLessThanOrEqual(WAVE_START_DAY[wave] + 11);
      }
      // Wave B repeats wave A's builders.
      expect(entries.map((e) => e.builderId).sort()).toEqual(plan.entries.filter((e) => e.wave === "A").map((e) => e.builderId).sort());
    }
    expect(plan.entries.map((e) => e.arrivalDay)).toEqual([...plan.entries.map((e) => e.arrivalDay)].sort((a, b) => a - b));
    expect(new Set(plan.entries.map((e) => e.key)).size).toBe(70);
    expect(plan.lastDay).toBe(50);
    expect(planCohort(7, 1).lastDay).toBe(36);
  });

  it("tags every claim as synthetic with a scenario the FNOL schema accepts", () => {
    for (const e of plan.entries) {
      expect(e.scenario.startsWith(COHORT_SCENARIO_PREFIX), e.scenario).toBe(true);
      expect(e.scenario.length, e.scenario).toBeLessThanOrEqual(64);
      expect(isSyntheticClaim({ submission: { channel: "web", receivedAt: "2026-01-01T00:00:00.000Z", narrative: "x", scenario: e.scenario } })).toBe(true);
    }
    expect(new Set(plan.entries.map((e) => e.scenario)).size).toBe(70);
  });

  it("keeps a duplicate case on the same day as its original, original first", () => {
    for (const prior of plan.entries.filter((e) => e.source === "golden_prior")) {
      const i = plan.entries.indexOf(prior);
      const main = plan.entries[i + 1];
      expect(main.group).toBe(prior.group);
      expect(main.wave).toBe(prior.wave);
      expect(main.arrivalDay).toBe(prior.arrivalDay);
      expect(main.policyNumber).toBe(prior.policyNumber);
      expect(main.lossDay).toBe(prior.lossDay);
    }
  });

  it("never puts two unrelated builders on the same policy and declared loss day, for any of 60 seeds", () => {
    for (let seed = 0; seed < 60; seed++) {
      const p = planCohort(seed, 2);
      expect(p.unresolvedCollisions, `seed ${seed}`).toBe(0);
      const holders = new Map<string, string>();
      for (const e of p.entries) {
        if (e.policyNumber === undefined || e.lossDay === undefined) continue;
        const key = `${e.policyNumber}|${e.lossDay}`;
        const group = `${e.wave}:${e.group}`;
        expect(holders.get(key) ?? group, `seed ${seed}: ${key}`).toBe(group);
        holders.set(key, group);
      }
    }
  });

  it("resolves a mistyped or missing policy number through the policyholder's email, like the pipeline will", () => {
    const typo = plan.entries.find((e) => e.builderId === "auto-typo-policy-number");
    const byEmail = plan.entries.find((e) => e.builderId === "renters-fire-policy-by-email");
    expect(typo?.policyNumber).toBe("AUTO-TX-100245");
    expect(byEmail?.policyNumber).toBe("REN-DE-510066");
  });

  it("plans 3 payout reversals, 3 late reviews and 4 claims left open, as distinct slots per wave", () => {
    expect(plannedTotals(plan)).toEqual({ payoutReversals: 3, lateReviews: 3, leftOpen: 4 });
    expect(plannedTotals(planCohort(7, 1))).toEqual({ payoutReversals: 3, lateReviews: 3, leftOpen: 4 });
    for (const slots of [...plan.planted.payoutReversals, ...plan.planted.lateReviews, ...plan.planted.leftOpen]) {
      expect(new Set(slots.nth).size).toBe(slots.nth.length);
      expect(slots.nth.every((n) => Number.isInteger(n) && n >= 1)).toBe(true);
    }
  });

  it("skips the sweep only on the notice days of the claims that arrived in each wave's late window", () => {
    expect(plan.planted.sweepOutages).toEqual([
      { wave: "A", lateArrivalDays: { from: 6, to: 8 }, days: { from: 25, to: 29 } },
      { wave: "B", lateArrivalDays: { from: 20, to: 22 }, days: { from: 39, to: 43 } },
    ]);
    expect([24, 25, 29, 30, 38, 39, 43, 44].map((d) => isOutageDay(plan, d))).toEqual([false, true, true, false, false, true, true, false]);
    expect(inLateArrivalWindow(plan, { wave: "A", arrivalDay: 7 })).toBe(true);
    expect(inLateArrivalWindow(plan, { wave: "A", arrivalDay: 9 })).toBe(false);
    // Day 21 is inside wave B's window, but an entry of wave A can never be there.
    expect(inLateArrivalWindow(plan, { wave: "A", arrivalDay: 21 })).toBe(false);
    for (const o of plan.planted.sweepOutages) expect(o.days.to).toBeLessThan(plan.lastDay);
  });

  it("files the threshold amendment between the waves, and not at all in a one-wave cohort", () => {
    expect(plan.amendment).toEqual({ day: AMENDMENT_DAY, key: "routing.autoApproveLimitCents", toCents: AMENDMENT_LIMIT_CENTS, by: COHORT_OWNER });
    expect(AMENDMENT_LIMIT_CENTS).toBeLessThan(DEFAULT_ROUTING.autoApproveLimitCents);
    const lastA = Math.max(...plan.entries.filter((e) => e.wave === "A").map((e) => e.arrivalDay));
    const firstB = Math.min(...plan.entries.filter((e) => e.wave === "B").map((e) => e.arrivalDay));
    expect(AMENDMENT_DAY).toBeGreaterThan(lastA);
    expect(AMENDMENT_DAY).toBeLessThan(firstB);
    expect(planCohort(7, 1).amendment).toBeNull();
  });

  it("draws every reviewer script inside the documented ranges", () => {
    for (const { script } of plan.entries) {
      expect(COHORT_REVIEWERS).toContain(script.reviewer);
      expect(script.firstActionDelayDays).toBeGreaterThanOrEqual(0);
      expect(script.firstActionDelayDays).toBeLessThanOrEqual(4);
      expect(script.infoWaitDays).toBeGreaterThanOrEqual(2);
      expect(script.infoWaitDays).toBeLessThanOrEqual(20);
      expect(script.lateByDays).toBeGreaterThanOrEqual(1);
      expect(script.lateByDays).toBeLessThanOrEqual(4);
      // Every scheduled action lands before the last sweep.
      expect(script.firstActionDelayDays + script.infoWaitDays).toBeLessThanOrEqual(25);
    }
    expect(new Set(plan.entries.map((e) => e.script.reviewer)).size).toBe(2);
  });

  it("holds no dates, ids or hashes: a plan is day numbers and scripts only", () => {
    const text = JSON.stringify(plan);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(text).not.toMatch(/CLM-/);
    expect(plan.generator).toBe(COHORT_GENERATOR);
    expect(plan.seed).toBe(7);
  });

  it("a sampled plan keeps the first N builders per wave and still plants each effect", () => {
    const sampled = planCohort(7, 2, 12);
    expect(sampled.sample).toBe(12);
    expect(sampled.entries).toHaveLength(24);
    expect(new Set(sampled.entries.map((e) => e.builderId))).toEqual(new Set(cohortBuilders().slice(0, 12).map((b) => b.id)));
    const totals = plannedTotals(sampled);
    expect(totals.payoutReversals).toBeGreaterThanOrEqual(2);
    expect(totals.lateReviews).toBeGreaterThanOrEqual(2);
    expect(totals.leftOpen).toBeGreaterThanOrEqual(2);
    expect(totals.leftOpen).toBeLessThanOrEqual(4);
    expect(planCohort(7, 2, 35).sample).toBeUndefined();
  });

  it("uses the same notice lead as the SLA sweep it has to outwait", () => {
    expect(NOTICE_LEAD_DAYS).toBe(STATUS_LETTER_LEAD_DAYS);
  });

  it("uses the same proof-of-loss window as the compliance check, and ends inside it", () => {
    expect(PROOF_OF_LOSS_WINDOW_DAYS).toBe(DUTIES_PROOF_OF_LOSS_DAYS);
    // No request the scripted reviewers make can be that old by the last simulated day, so no duty can lapse.
    expect(planCohort(7, 2).lastDay).toBeLessThan(PROOF_OF_LOSS_WINDOW_DAYS);
  });
});

/* ───────────────────────────── Scripted reviewers ───────────────────────────── */

const SCRIPT: ReviewScript = {
  reviewer: "cohort-reviewer-1",
  firstActionDelayDays: 1,
  requestInfoFirst: true,
  infoWaitDays: 5,
  clearAfterInvestigation: true,
  removeBetterment: true,
  lateByDays: 2,
};

function verification(overrides: Partial<VerificationResult> = {}): VerificationResult {
  return {
    policyFound: true,
    policyInForceAtLoss: true,
    coverageMatched: { code: "DWELL", name: "Coverage A — Dwelling", limitCents: 48_000_000, deductibleCents: 100_000 },
    covered: true,
    exclusionsTriggered: [],
    fraudSignals: [],
    fraudScore: 0,
    documentChecks: [],
    proofOfLossComplete: true,
    recommendedReserveCents: 900_000,
    recommendedPayoutCents: 820_000,
    recommendation: "approve",
    rationale: "Recommendation: approve — covered loss.",
    confidence: 0.9,
    verifiedAt: "2026-11-29T12:00:00.000Z",
    mode: "simulated",
    ...overrides,
  };
}

function gateClaim(v: Partial<VerificationResult> = {}, lossType = "water_damage", extra: Partial<ClaimRecord> = {}): ClaimRecord {
  return makeClaimFixture({
    verification: verification(v),
    intake: {
      claimant: { name: "Marcus Ellery", email: "marcus.ellery@example.com", role: "insured" },
      policyNumber: "HO3-CO-220931",
      lineOfBusiness: "homeowners",
      lossType,
      summary: "Burst pipe",
      damagedItems: [],
      estimatedLossCents: 920_000,
      injuriesReported: false,
      missingInformation: [],
      completenessScore: 1,
      confidence: 0.9,
      extractedAt: "2026-11-29T12:00:00.000Z",
      mode: "simulated",
    },
    ...extra,
  });
}

/** The letter the claimant gets for a claim, with the items a request lists (the comms agent's context, by email). */
function letterCtx(claim: ClaimRecord, infoRequested?: string[]): LetterContext {
  return { claim, insurer: loadConfig().insurer, date: "2026-12-01T12:00:00.000Z", recipientName: claim.intake?.claimant.name ?? "Policyholder", delivery: "email", infoRequested };
}

/** Every scripted review has to survive the real gate's validation, not just look right. */
function accepted(claim: ClaimRecord, review: HumanReviewInput | undefined): HumanReviewInput {
  if (!review) throw new Error("expected a scripted review, got no action");
  return validateReviewAgainstClaim(claim, parseHumanReviewInput(review));
}

describe("scripted reviewers", () => {
  it("draws the same script for the same generator state", () => {
    expect(drawReviewScript(createPrng(11))).toEqual(drawReviewScript(createPrng(11)));
  });

  it("confirms a recommended denial, citing the exclusion on file", () => {
    const claim = gateClaim({ recommendation: "deny", covered: false, recommendedPayoutCents: 0, exclusionsTriggered: [{ provision: "HO-3 Section I — Exclusions (Water: flood, surface water)", reason: "flood" }] });
    const review = accepted(claim, scriptedDecision(claim, SCRIPT));
    expect(review).toMatchObject({ decision: "deny", denialProvision: "HO-3 Section I — Exclusions (Water: flood, surface water)", reasonCode: REASON_CODES.exclusion, reviewer: "cohort-reviewer-1" });
    expect(review.approvedPayoutCents).toBeUndefined();
  });

  it("cites the policy period when the policy was not in force, and the insuring agreement otherwise", () => {
    const lapsed = gateClaim({ recommendation: "deny", covered: false, policyInForceAtLoss: false, recommendedPayoutCents: 0 });
    expect(accepted(lapsed, scriptedDecision(lapsed, SCRIPT))).toMatchObject({ decision: "deny", reasonCode: REASON_CODES.notInForce });
    expect(denialBasis(lapsed).provision).toMatch(/Policy Period/);
    const uncovered = gateClaim({ recommendation: "deny", covered: false, recommendedPayoutCents: 0 });
    expect(accepted(uncovered, scriptedDecision(uncovered, SCRIPT))).toMatchObject({ decision: "deny", reasonCode: REASON_CODES.noCoverage });
    expect(denialBasis(uncovered).provision).toMatch(/Insuring Agreement/);
  });

  it("asks for information first on a referral it clears when the script says so, and approves at once otherwise", () => {
    const claim = gateClaim({ recommendation: "investigate" });
    expect(clearsReferral(claim, SCRIPT)).toBe(true);
    const first = scriptedFirstAction(claim, SCRIPT);
    expect(first.decision).toBe("request_info");
    expect(first.infoRequested?.length).toBeGreaterThan(0);
    expect(first.reasonCode).toBe(REASON_CODES.dutiesRequest);
    expect(() => parseHumanReviewInput(first)).not.toThrow();
    expect(scriptedFirstAction(claim, { ...SCRIPT, requestInfoFirst: false }).decision).toBe("approve");
    // A claim verification wants to approve or deny is never asked for information by the script.
    expect(scriptedFirstAction(gateClaim({ recommendation: "approve" }, "collision"), SCRIPT).decision).toBe("approve");
  });

  it("after an investigation: approves a payable amount with a reason code and notes, when the script clears it", () => {
    const claim = gateClaim({ recommendation: "investigate", fraudSignals: [{ code: "AMOUNT_MISMATCH", severity: "medium", detail: "x" }] });
    const review = accepted(claim, scriptedDecision(claim, SCRIPT));
    expect(review).toMatchObject({ decision: "approve", reasonCode: REASON_CODES.cleared });
    expect(review.notes).toMatch(/^Scripted cohort review/);
    expect(review.approvedPayoutCents).toBeUndefined();
  });

  it("never denies a referral it does not clear: it always asks for information first, then takes no action and the claim waits", () => {
    const cases: [string, ClaimRecord, ReviewScript][] = [
      ["script does not clear", gateClaim({ recommendation: "investigate" }), { ...SCRIPT, clearAfterInvestigation: false }],
      ["nothing payable", gateClaim({ recommendation: "investigate", recommendedPayoutCents: 0 }), SCRIPT],
      ["not covered", gateClaim({ recommendation: "investigate", covered: false }), SCRIPT],
      ["high-severity indicator", gateClaim({ recommendation: "investigate", fraudSignals: [{ code: "PROMPT_INJECTION_ATTEMPT", severity: "high", detail: "x" }] }), SCRIPT],
      ["no verification on file", makeClaimFixture(), SCRIPT],
    ];
    for (const [label, claim, script] of cases) {
      expect(clearsReferral(claim, script), label).toBe(false);
      // Whether or not the script prefers to ask first, an uncleared referral is asked, never decided.
      for (const requestInfoFirst of [true, false]) {
        const first = scriptedFirstAction(claim, { ...script, requestInfoFirst });
        expect(first, `${label}, ask first: ${requestInfoFirst}`).toMatchObject({ decision: "request_info", reasonCode: REASON_CODES.dutiesRequest, reviewer: script.reviewer });
        expect(first.infoRequested).toEqual(infoRequestItems(claim));
        expect(() => parseHumanReviewInput(first)).not.toThrow();
      }
      // The follow-up is no action: no decision, so no denial for unmet duties inside the cohort.
      expect(scriptedDecision(claim, script), label).toBeUndefined();
    }
  });

  it("removes 15% as betterment from a water or fire approval above $2,500, in whole cents", () => {
    const claim = gateClaim({ recommendedPayoutCents: 820_001 });
    const review = accepted(claim, scriptedDecision(claim, SCRIPT));
    expect(review).toMatchObject({ decision: "adjust", reasonCode: REASON_CODES.betterment, approvedPayoutCents: 697_001 });
    expect(Number.isInteger(review.approvedPayoutCents)).toBe(true);
    expect(bettermentAdjusted(1_750_000)).toBe(1_487_500);
    expect(scriptedDecision(gateClaim({ recommendedPayoutCents: 820_000 }, "fire"), SCRIPT)?.decision).toBe("adjust");
  });

  it("approves the recommended amount when betterment does not apply", () => {
    const atFloor = gateClaim({ recommendedPayoutCents: BETTERMENT_FLOOR_CENTS });
    const collision = gateClaim({ recommendedPayoutCents: 730_000 }, "collision");
    const scriptSaysNo = gateClaim({ recommendedPayoutCents: 820_000 });
    for (const [claim, script] of [
      [atFloor, SCRIPT],
      [collision, SCRIPT],
      [scriptSaysNo, { ...SCRIPT, removeBetterment: false }],
    ] as const) {
      const review = accepted(claim, scriptedDecision(claim, script));
      expect(review.decision).toBe("approve");
      expect(review.approvedPayoutCents).toBeUndefined();
      expect(review.reasonCode).toBeUndefined();
    }
  });

  it("never approves $0.00 unless the loss is covered and within the deductible", () => {
    const nothingPayable = gateClaim({ recommendedPayoutCents: 0 });
    expect(accepted(nothingPayable, scriptedDecision(nothingPayable, SCRIPT)).decision).toBe("deny");
    const withinDeductible = gateClaim({ recommendedPayoutCents: 0 });
    if (withinDeductible.intake) withinDeductible.intake.estimatedLossCents = 60_000;
    expect(accepted(withinDeductible, scriptedDecision(withinDeductible, SCRIPT))).toMatchObject({ decision: "approve", approvedPayoutCents: 0, reasonCode: REASON_CODES.withinDeductible });
  });

  it("asks for information when no verification is on file rather than guessing a decision", () => {
    const claim = makeClaimFixture();
    expect(scriptedDecision(claim, SCRIPT)).toBeUndefined();
    expect(parseHumanReviewInput(scriptedFirstAction(claim, { ...SCRIPT, requestInfoFirst: false }))).toMatchObject({ decision: "request_info", reasonCode: REASON_CODES.dutiesRequest });
  });

  it("stays inside the gate's limits when the claim file carries oversized or hostile text", () => {
    const hostile = `<script>alert(1)</script> ${"A".repeat(5_000)}`;
    const denied = gateClaim({ recommendation: "deny", covered: false, recommendedPayoutCents: 0, exclusionsTriggered: [{ provision: hostile, reason: "x" }] });
    const review = parseHumanReviewInput(scriptedFirstAction(denied, SCRIPT));
    expect(review.denialProvision?.length).toBeLessThanOrEqual(1_000);

    const referral = gateClaim({ recommendation: "investigate" });
    if (referral.intake) referral.intake.missingInformation = ["   ", ...Array.from({ length: 60 }, (_, i) => `${i} ${"B".repeat(2_000)}`)];
    const items = infoRequestItems(referral);
    expect(items.length).toBeLessThanOrEqual(10);
    expect(items.every((item) => item.length > 0 && item.length <= 500)).toBe(true);
    expect(() => parseHumanReviewInput(scriptedFirstAction(referral, SCRIPT))).not.toThrow();
    expect(infoRequestItems({ intake: undefined })).toHaveLength(2);
  });

  it("on a collision with proofs of loss on file, asks only for documents that support the amount, worded as an amount request", () => {
    // Estimate and photos came with the FNOL: verification accepted them as proofs of loss for physical damage.
    const collision = gateClaim({ recommendation: "investigate", proofOfLossComplete: true }, "collision", {
      submission: { ...makeClaimFixture().submission, attachments: [{ name: "estimate.pdf", kind: "estimate" }, { name: "rear.jpg", kind: "photo" }] },
    });
    if (collision.intake) collision.intake.lineOfBusiness = "auto";
    const items = infoRequestItems(collision);
    expect(items).toEqual([SUPPORTING_DOCUMENTS_ITEM]);
    const first = scriptedFirstAction(collision, { ...SCRIPT, clearAfterInvestigation: false });
    expect(first).toMatchObject({ decision: "request_info", reasonCode: REASON_CODES.dutiesRequest, infoRequested: items });
    const text = buildLetter("info_request", letterCtx(collision, items)).text.replace(/\s+/g, " ");
    expect(text).toContain(`${SUPPORTING_DOCUMENTS_ITEM} Why we need it: This lets us confirm the cost to repair or replace what was damaged.`);
    expect(text).not.toContain("owned the items");
  });

  it("asks for a signed, sworn proof of loss only when none is on file, however the file shows one", () => {
    const nothing = gateClaim({ recommendation: "investigate", proofOfLossComplete: false });
    expect(infoRequestItems(nothing)).toEqual([PROOF_OF_LOSS_ITEM, SUPPORTING_DOCUMENTS_ITEM]);
    expect(infoRequestItems({ intake: undefined })).toEqual([PROOF_OF_LOSS_ITEM, SUPPORTING_DOCUMENTS_ITEM]);

    const onFile: [string, ClaimRecord][] = [
      ["verification accepted proofs of loss", gateClaim({ recommendation: "investigate", proofOfLossComplete: true })],
      ["signed form attached to the FNOL", gateClaim({ recommendation: "investigate", proofOfLossComplete: false }, "water_damage", { submission: { ...makeClaimFixture().submission, attachments: [{ name: "pol.pdf", kind: "proof_of_loss" }] } })],
      ["the §7A clock records receipt", gateClaim({ recommendation: "investigate", proofOfLossComplete: false }, "water_damage", { compliance: { ...makeClaimFixture().compliance, proofOfLossReceivedAt: "2026-11-29T12:00:00.000Z" } })],
    ];
    for (const [label, claim] of onFile) {
      expect(infoRequestItems(claim), label).toEqual([SUPPORTING_DOCUMENTS_ITEM]);
      // A stale intake gap is not repeated either; the other gaps are kept.
      if (claim.intake) claim.intake.missingInformation = ["Signed proof of loss form", "Photos of the damage"];
      expect(infoRequestItems(claim), label).toEqual(["Photos of the damage"]);
      if (claim.intake) claim.intake.missingInformation = ["Signed proof of loss form"];
      expect(infoRequestItems(claim), label).toEqual([SUPPORTING_DOCUMENTS_ITEM]);
    }
  });

  it("a claim with a proof of loss on file: the information request does not contradict the acknowledgment", () => {
    const claim = gateClaim({ recommendation: "investigate", proofOfLossComplete: true }, "theft", {
      submission: { ...makeClaimFixture().submission, attachments: [{ name: "pol.pdf", kind: "proof_of_loss" }, { name: "tv-invoice.pdf", kind: "invoice" }] },
      compliance: { ...makeClaimFixture().compliance, proofOfLossReceivedAt: "2026-11-29T12:00:00.000Z" },
    });
    const items = infoRequestItems(claim);
    expect(items.some((i) => /proof of loss/i.test(i))).toBe(false);
    const flat = (s: string) => s.replace(/\s+/g, " ");
    const ack = flat(buildLetter("acknowledgment", letterCtx(claim)).text);
    const request = flat(buildLetter("info_request", letterCtx(claim, items)).text);
    expect(ack).toContain("Proof of Loss (sworn statement of your claim) We have your signed proof of loss on file. Thank you — no action needed.");
    // The request has no Forms entry for the proof of loss, asks for nothing the acknowledgment said was on file, and
    // promises no fresh 21 days from a proof of loss "we receive".
    expect(request).not.toContain("FORMS");
    expect(request).not.toMatch(/proof of loss/i);
    expect(request).not.toContain("Complete, sign and return");
    expect(request).toContain("We will tell you in writing whether we accept or deny your claim as soon as our review is complete.");

    // When a person does ask for a new or corrected one, the Forms entry says so and gives the date of the first.
    const asked = flat(buildLetter("info_request", letterCtx(claim, [PROOF_OF_LOSS_ITEM, ...items])).text);
    expect(asked).toContain("We received your proof of loss on November 29, 2026; we have asked for a new or corrected one: complete, sign and return it.");
    expect(asked).not.toContain("no action needed");
    expect(asked).not.toMatch(/within 21 days/);
  });

  it("asks a third-party claimant for what a liability claim needs, under its own reason code, never a sworn proof of loss", () => {
    const thirdParty = (attachments: ClaimRecord["submission"]["attachments"], missing: string[] = [], proofOfLossComplete = false) => {
      const claim = gateClaim({ recommendation: "investigate", proofOfLossComplete }, "collision", { submission: { ...makeClaimFixture().submission, attachments } });
      if (claim.intake) {
        claim.intake.claimant = { name: "Kevin Brandt", email: "kevin.brandt@example.com", role: "third_party" };
        claim.intake.lineOfBusiness = "auto";
        claim.intake.missingInformation = missing;
      }
      return claim;
    };
    const statement = "A written statement of how the accident happened and who was involved";
    // Estimate and photos on file (verification counts them as proofs of loss): only the statement.
    const documented = thirdParty([{ name: "estimate.pdf", kind: "estimate" }, { name: "door.jpg", kind: "photo" }], [], true);
    expect(infoRequestItems(documented)).toEqual([statement]);
    // Nothing on file: the statement and the damage documents.
    expect(infoRequestItems(thirdParty([]))).toEqual([statement, THIRD_PARTY_DAMAGES_ITEM]);
    // Intake's gaps are kept, except the proof of loss, which is the insured's duty.
    expect(infoRequestItems(thirdParty([], ["Photos of the damage", "A written repair estimate or invoice", "Signed proof of loss form"]))).toEqual([
      statement,
      "Photos of the damage",
      "A written repair estimate or invoice",
    ]);

    for (const requestInfoFirst of [true, false]) {
      const first = scriptedFirstAction(documented, { ...SCRIPT, clearAfterInvestigation: false, requestInfoFirst });
      expect(first).toMatchObject({ decision: "request_info", reasonCode: REASON_CODES.thirdPartyRequest, infoRequested: [statement] });
      expect(first.notes).toMatch(/^Scripted cohort review: .*third-party claimant/);
      expect(() => parseHumanReviewInput(first)).not.toThrow();
    }

    const text = buildLetter("info_request", letterCtx(thirdParty([]), infoRequestItems(thirdParty([])))).text.replace(/\s+/g, " ");
    expect(text).toContain("Our insured's liability coverage pays for damage our insured is legally responsible for");
    expect(text).not.toMatch(/proof of loss/i);
    expect(text).not.toContain("FORMS");
  });

  it("never clears a third-party claimant's referral, even with a payable amount on file (regression: CLM-2026-000018 approved for $2,900)", () => {
    // A file as the pre-fix verification left it: covered, $2,900 on file, the script set to clear, no indicator.
    const thirdParty = gateClaim({ recommendation: "investigate", recommendedPayoutCents: 290_000, proofOfLossComplete: true }, "collision", {
      submission: { ...makeClaimFixture().submission, attachments: [{ name: "estimate.pdf", kind: "estimate" }, { name: "rear.jpg", kind: "photo" }] },
    });
    if (thirdParty.intake) {
      thirdParty.intake.claimant = { name: "Kevin Brandt", email: "kevin.brandt@example.net", role: "third_party" };
      thirdParty.intake.lineOfBusiness = "auto";
    }
    const insured = structuredClone(thirdParty);
    if (insured.intake) insured.intake.claimant = { name: "Marcus Ellery", email: "marcus.ellery@example.com", role: "insured" };
    expect(clearsReferral(insured, SCRIPT)).toBe(true);
    expect(clearsReferral(thirdParty, SCRIPT)).toBe(false);
    expect(scriptedDecision(thirdParty, SCRIPT)).toBeUndefined();
    // First action and a held (late) review alike: an information request, never an approval.
    for (const script of [SCRIPT, { ...SCRIPT, requestInfoFirst: false }]) {
      const first = scriptedFirstAction(thirdParty, script);
      expect(first).toMatchObject({ decision: "request_info", reasonCode: REASON_CODES.thirdPartyRequest, infoRequested: ["A written statement of how the accident happened and who was involved"] });
      expect(validateReviewAgainstClaim(thirdParty, parseHumanReviewInput(first))).toEqual(parseHumanReviewInput(first));
    }
    // Had the script approved, the gate would refuse it.
    expect(() => validateReviewAgainstClaim(thirdParty, { reviewer: "cohort-reviewer-2", decision: "approve", reasonCode: REASON_CODES.cleared })).toThrow(/third party/);
  });

  it("marks every review as scripted, so nobody reads it as an adjuster's judgment", () => {
    const claims = [
      gateClaim(),
      gateClaim({ recommendation: "deny", covered: false, recommendedPayoutCents: 0 }),
      gateClaim({ recommendation: "investigate" }),
      gateClaim({ recommendedPayoutCents: 100_000 }, "collision"),
    ];
    for (const claim of claims) {
      expect(scriptedDecision(claim, SCRIPT)?.notes).toMatch(/^Scripted cohort review: /);
      expect(scriptedFirstAction(claim, SCRIPT).notes).toMatch(/^Scripted cohort review: /);
    }
  });
});

/* ───────────────────────────── Holding a review past its clock ───────────────────────────── */

describe("heldReviewOutcome", () => {
  const held = (id: string, status: ClaimRecord["status"], role: "insured" | "third_party", clockStatus: "breached" | "met" = "breached"): ClaimRecord => {
    const claim = gateClaim({ recommendation: "investigate" }, "collision", { id, status });
    if (claim.intake) claim.intake.claimant = { name: "Kevin Brandt", role };
    claim.compliance.clocks = [{ ...makeClock("decision_21d", "2026-12-07T12:00:00.000Z", profileForState("TX")), status: clockStatus }];
    return claim;
  };

  it("is empty when every held review ended in a decision", () => {
    expect(heldReviewOutcome([])).toBe("");
    expect(heldReviewOutcome([held("CLM-2026-000019", "closed", "insured"), held("CLM-2026-000057", "closed", "insured")])).toBe("");
  });

  it("says a held third-party referral got a late information request, not a decision, and is still waiting with its clock breached", () => {
    expect(heldReviewOutcome([held("CLM-2026-000019", "closed", "insured"), held("CLM-2026-000018", "info_requested", "third_party")])).toBe(
      "The held action on CLM-2026-000018 was an information request, not a decision: a referral the script does not clear (a third-party claimant's). Its decision clock is recorded as breached and the claim is still waiting (status info_requested), with no decision on file.",
    );
  });

  it("reads several waiting claims, and an unbreached clock, off the claim files", () => {
    expect(heldReviewOutcome([held("CLM-2026-000057", "info_requested", "insured", "met"), held("CLM-2026-000018", "info_requested", "third_party")])).toBe(
      "The held action on CLM-2026-000018, CLM-2026-000057 were information requests, not decisions: referrals the script does not clear. 1 of their 2 decision clocks is recorded as breached and the claims are still waiting (status info_requested), with no decision on file.",
    );
    expect(heldReviewOutcome([held("CLM-2026-000018", "info_requested", "third_party", "met")])).toContain("Its decision clock is not recorded as breached");
  });
});

describe("heldDecisionDay", () => {
  const plan = planCohort(7, 2);
  const dayZero = Date.UTC(2026, 10, 30, 12);
  const timeOf = (day: number) => dayZero + day * DAY_MS;
  const endOfDay = (day: number) => new Date(Date.UTC(2026, 10, 30 + day, 23, 59, 59, 999)).toISOString();
  const withClock = (arrivalDay: number, clock: Partial<ClaimRecord["compliance"]["clocks"][number]> = {}) => {
    const claim = makeClaimFixture();
    claim.compliance.clocks = [
      { key: "decision_21d", label: "Decision", regulatoryRef: "NAIC MDL-902 §7A", startedAt: new Date(timeOf(arrivalDay)).toISOString(), dueAt: endOfDay(arrivalDay + 21), status: "open", ...clock },
    ];
    return claim;
  };

  it("returns the first day after the due date when every notice day is an outage day", () => {
    // Arrived day 6: due end of day 27; the sweep would send the notice on days 25, 26 or 27, all skipped.
    expect(heldDecisionDay(withClock(6), plan, 6, timeOf)).toBe(28);
    expect(heldDecisionDay(withClock(8), plan, 8, timeOf)).toBe(30);
    expect(heldDecisionDay(withClock(20), plan, 20, timeOf)).toBe(42);
  });

  it("refuses when a sweep would still send the notice in time", () => {
    // Arrived day 5: notice days 24, 25, 26 and the sweep runs on day 24.
    expect(heldDecisionDay(withClock(5), plan, 5, timeOf)).toBeUndefined();
    expect(heldDecisionDay(withClock(9), plan, 9, timeOf)).toBeUndefined();
  });

  it("refuses without an open, unextended decision clock", () => {
    const noClock = makeClaimFixture();
    noClock.compliance.clocks = [];
    expect(heldDecisionDay(noClock, plan, 6, timeOf)).toBeUndefined();
    expect(heldDecisionDay(withClock(6, { extendedAt: new Date(timeOf(7)).toISOString() }), plan, 6, timeOf)).toBeUndefined();
    expect(heldDecisionDay(withClock(6, { status: "met", satisfiedAt: new Date(timeOf(7)).toISOString() }), plan, 6, timeOf)).toBeUndefined();
    expect(heldDecisionDay(withClock(6, { dueAt: "not a date" }), plan, 6, timeOf)).toBeUndefined();
  });

  it("refuses when the due date falls after the last simulated day", () => {
    expect(heldDecisionDay(withClock(6, { dueAt: endOfDay(400) }), plan, 6, timeOf)).toBeUndefined();
  });

  it("does not depend on the weekday of day 0: calendar-day clocks can be held exactly when they arrive in the late window", () => {
    const arrivals = [...new Set(plan.entries.map((e) => e.arrivalDay))];
    const unnoticedBusinessDayClocks: string[] = [];
    for (let weekday = 0; weekday < 7; weekday++) {
      const zero = Date.UTC(2026, 10, 30 + weekday, 12);
      const at = (day: number) => zero + day * DAY_MS;
      for (const arrival of arrivals) {
        const wave = arrival < WAVE_START_DAY.B ? "A" : "B";
        const inWindow = inLateArrivalWindow(plan, { wave, arrivalDay: arrival });
        const claimUnder = (state: string) => {
          const claim = makeClaimFixture();
          claim.compliance.jurisdiction = state;
          claim.compliance.clocks = [makeClock("decision_21d", new Date(at(arrival)).toISOString(), profileForState(state))];
          return claim;
        };
        // Model profile (TX, CO, FL) and Delaware both count the decision clock in calendar days.
        for (const state of ["TX", "DE"]) {
          const claim = claimUnder(state);
          expect(decisionClockCountsCalendarDays(claim)).toBe(true);
          expect(heldDecisionDay(claim, plan, arrival, at) !== undefined, `weekday ${weekday}, day ${arrival}, ${state}`).toBe(inWindow);
        }
        // Kentucky counts working days: never holdable in the late window, and outside it the outage can swallow its notice.
        const kentucky = claimUnder("KY");
        expect(decisionClockCountsCalendarDays(kentucky)).toBe(false);
        const unnoticed = heldDecisionDay(kentucky, plan, arrival, at) !== undefined;
        if (inWindow) expect(unnoticed, `weekday ${weekday}, day ${arrival}, KY`).toBe(false);
        else if (unnoticed) unnoticedBusinessDayClocks.push(`${weekday}:${arrival}`);
      }
    }
    // This is why a claim on a business-day clock is never left open.
    expect(unnoticedBusinessDayClocks.length).toBeGreaterThan(0);
  });
});

/* ───────────────────────────── Options, guards and the marker ───────────────────────────── */

describe("cohort options and guards", () => {
  it("defaults to seed 7, two waves, every builder", () => {
    expect(resolveCohortOptions(undefined)).toEqual({ seed: 7, waves: 2 });
    expect(resolveCohortOptions({ seed: 0, waves: 1, sample: 12 })).toEqual({ seed: 0, waves: 1, sample: 12 });
  });

  it("rejects malformed options with a ValidationError that names the field", () => {
    const bad: unknown[] = [{ seed: -1 }, { seed: 1.5 }, { seed: Number.NaN }, { seed: 2 ** 32 }, { seed: "7" }, { waves: 3 }, { waves: 0 }, { sample: 0 }, { sample: 36 }, { sample: 2.5 }, { sample: Number.POSITIVE_INFINITY }];
    for (const opts of bad) {
      expect(() => resolveCohortOptions(opts as never), JSON.stringify(opts)).toThrow(ValidationError);
    }
    try {
      resolveCohortOptions({ waves: 3 as never, sample: 0 });
    } catch (err) {
      expect((err as ValidationError).issues.map((i) => i.path)).toEqual(["waves", "sample"]);
    }
  });

  it("mirrors the verification agent's related-claim indicator codes", () => {
    expect([...CROSS_CLAIM_SIGNAL_CODES].sort()).toEqual([...RELATED_CLAIM_SIGNAL_CODES].sort());
  });

  it.each(["stripe", "salesforce", "email", "vercel"] as const)("refuses to seed while %s is live, and changes nothing", async (name) => {
    const { meridian, deps } = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    const before = await meridian.submitClaim(scenarioSubmission("clean-auto"));
    const events = (await meridian.listAudit()).length;
    const live: InsightDeps = { ...deps, config: { ...deps.config, [name]: { ...deps.config[name], live: true } } };
    expect(liveIntegrations(live.config)).toEqual([name]);

    await expect(seedCohort(live, { sample: 2, waves: 1 })).rejects.toBeInstanceOf(ConflictError);
    await expect(seedCohort(live, { sample: 2, waves: 1 })).rejects.toThrow(new RegExp(`live now: ${name}`));

    expect((await meridian.listClaims()).map((c) => c.id)).toEqual([before.id]);
    expect((await meridian.listAudit()).length).toBe(events);
    expect(await readCohortStatus(deps.db)).toEqual({ loaded: false });
  });

  it("validates options before it resets anything", async () => {
    const { meridian, deps } = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    const before = await meridian.submitClaim(scenarioSubmission("clean-auto"));
    await expect(seedCohort(deps, { waves: 5 as never })).rejects.toBeInstanceOf(ValidationError);
    await expect(meridian.seedCohort({ sample: -3 })).rejects.toBeInstanceOf(ValidationError);
    expect((await meridian.listClaims()).map((c) => c.id)).toEqual([before.id]);
  });

  it("refuses an in-memory store (adapters built before the reset would keep stale handles)", async () => {
    const { deps } = makeInsightDeps();
    const inMemory: InsightDeps = { ...deps, db: Object.create(deps.db, { dataDir: { value: ":memory:" } }) as InsightDeps["db"] };
    await expect(seedCohort(inMemory, { sample: 2, waves: 1 })).rejects.toThrow(/file-backed data directory/);
  });
});

describe("readCohortStatus", () => {
  const VALID: CohortStatus = {
    loaded: true,
    generator: COHORT_GENERATOR,
    seed: 7,
    waves: 2,
    claims: 70,
    dayZero: "2026-11-30T12:00:00.000Z",
    endsAt: "2027-01-19T12:00:00.000Z",
    charterVersions: ["1.0.0", "1.1.0"],
    plantedEffects: ["3 reviews were held"],
    crossClaimSignals: 4,
    routing: { ...DEFAULT_ROUTING },
    notes: ["a note"],
  };

  it("answers { loaded: false } on an empty store", async () => {
    const { deps, meridian } = makeInsightDeps();
    expect(await readCohortStatus(deps.db)).toEqual({ loaded: false });
    expect(await meridian.cohortStatus()).toEqual({ loaded: false });
  });

  it("returns the stored status without the document id", async () => {
    const { deps, meridian } = makeInsightDeps();
    await deps.db.collection<CohortStatus & { id: string }>("meta").upsert({ id: COHORT_MARKER_ID, ...VALID });
    expect(await readCohortStatus(deps.db)).toEqual(VALID);
    expect(await meridian.cohortStatus()).not.toHaveProperty("id");
  });

  it("treats a marker of the wrong shape as absent instead of trusting it", async () => {
    const hostile: Record<string, unknown>[] = [
      { loaded: "yes" },
      { loaded: false, seed: 7 },
      { ...VALID, plantedEffects: "<script>alert(1)</script>" },
      { ...VALID, plantedEffects: [{ html: "<b>x</b>" }] },
      { ...VALID, seed: "7; DROP TABLE" },
      { ...VALID, dayZero: "yesterday" },
      { ...VALID, routing: { mode: "always_approve", autoApproveLimitCents: 1, minGradeScore: 1, maxFraudScore: 1 } },
      { ...VALID, notes: Array.from({ length: 500 }, () => "x") },
    ];
    for (const doc of hostile) {
      const { deps } = makeInsightDeps();
      await deps.db.collection<{ id: string }>("meta").upsert({ id: COHORT_MARKER_ID, ...doc });
      expect(await readCohortStatus(deps.db), JSON.stringify(doc).slice(0, 80)).toEqual({ loaded: false });
    }
  });

  it("reads seeding errors off the notes", () => {
    expect(cohortErrors({ notes: ["fine", `${COHORT_ERROR_PREFIX}review of CLM-1 skipped`] })).toEqual(["review of CLM-1 skipped"]);
    expect(cohortErrors({})).toEqual([]);
  });
});

/* ───────────────────────────── Seeding through the real pipeline (sampled) ───────────────────────────── */

interface Snapshot {
  claims: { id: string; scenario?: string; status: string; routing?: string; outcome?: string; payoutCents?: number; reviews: string[]; attempts?: number }[];
  calibrations: Record<string, number>;
  amendments: string[];
}

async function snapshot(meridian: MeridianService): Promise<Snapshot> {
  const claims = (await meridian.listClaims()).sort((a, b) => a.id.localeCompare(b.id));
  const calibrations: Record<string, number> = {};
  for (const entry of await meridian.listCalibrations()) {
    const key = `${entry.reasonCode ?? "none"}|${entry.agreed ? "agreed" : "corrected"}`;
    calibrations[key] = (calibrations[key] ?? 0) + 1;
  }
  return {
    claims: claims.map((c) => ({
      id: c.id,
      scenario: c.submission.scenario,
      status: c.status,
      routing: c.grades.filter((g) => g.stage === "pre_decision").at(-1)?.routing.decision,
      outcome: c.decision?.outcome,
      payoutCents: c.decision?.payoutCents,
      reviews: (c.review?.history ?? []).map((h) => `${h.reviewer}:${h.decision}`),
      attempts: c.payment?.attempt,
    })),
    calibrations,
    amendments: (await meridian.listAmendments()).map((a) => `${a.id}:${a.status}:${a.evidenceClaimIds.length}`).sort(),
  };
}

/** The completed path of a claim as the ledger recorded it: completed steps, "~" for skipped, "!" for failed, "+info" for a request. */
function pathShapes(events: readonly AuditEvent[]): Map<string, string> {
  const tokens = new Map<string, string[]>();
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    if (!e.claimId) continue;
    const list = tokens.get(e.claimId) ?? [];
    if (e.action === "step.completed" && e.step) list.push(e.step === "human_review" ? `human_review:${e.actor.type === "human" ? "human" : "auto"}` : e.step);
    else if (e.action === "step.skipped" && e.step) list.push(`${e.step}~`);
    else if (e.action === "step.failed" && e.step) list.push(`${e.step}!`);
    else if (e.action === "review.info_requested") list.push("+info");
    tokens.set(e.claimId, list);
  }
  return new Map([...tokens].map(([id, list]) => [id, list.join(">")]));
}

describe("seedCohort (sample of 12 builders, one wave)", () => {
  const OPTS = { seed: 7, waves: 1, sample: 12 } as const;
  let first: ReturnType<typeof makeInsightDeps>;
  let second: ReturnType<typeof makeInsightDeps>;
  let resultA: CohortResult;
  let resultB: CohortResult;
  let strayClaimId: string;
  let claims: ClaimRecord[];
  let events: AuditEvent[];

  beforeAll(async () => {
    first = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    second = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    strayClaimId = (await first.meridian.submitClaim(scenarioSubmission("water-damage-home"))).id;
    resultA = await first.meridian.seedCohort(OPTS);
    resultB = await seedCohort(second.deps, OPTS);
    claims = (await first.meridian.listClaims()).sort((a, b) => a.id.localeCompare(b.id));
    events = await first.meridian.listAudit();
  }, SEEDING_TIMEOUT_MS);

  it("seeds without errors and the ledger verifies", async () => {
    expect(cohortErrors(resultA.status)).toEqual([]);
    expect(resultA.ledgerOk).toBe(true);
    expect((await first.meridian.verifyLedger()).ok).toBe(true);
    expect(resultA.claims).toBe(12);
    expect(resultA.status.claims).toBe(12);
    expect(resultA.reviews).toBeGreaterThan(0);
    expect(resultA.elapsedMs).toBeGreaterThan(0);
  });

  it("two separate stores get identical claim ids, statuses, routing decisions and Calibration Log counts", async () => {
    const a = await snapshot(first.meridian);
    const b = await snapshot(second.meridian);
    expect(a.claims.length).toBe(12);
    expect(b).toEqual(a);
    expect(Object.keys(a.calibrations).length).toBeGreaterThan(0);
    expect((await second.meridian.verifyLedger()).ok).toBe(true);
    expect({ ...resultB, elapsedMs: 0 }).toEqual({ ...resultA, elapsedMs: 0 });
  });

  it("reset the store first: the claim that was there is gone and the chain starts over", async () => {
    expect(await first.meridian.getClaim(strayClaimId).then((c) => c?.submission.scenario)).not.toBe("water-damage-home");
    expect(claims.every(isSyntheticClaim)).toBe(true);
    expect(claims.every((c) => c.submission.scenario?.startsWith("cohort:A:"))).toBe(true);
    expect(events[0].seq).toBe(1);
  });

  it("writes the marker with the seed, the day range and the planted effects", async () => {
    const status = await first.meridian.cohortStatus();
    expect(status).toEqual(resultA.status);
    expect(status).toMatchObject({ loaded: true, generator: COHORT_GENERATOR, seed: 7, waves: 1, claims: 12, charterVersions: ["1.0.0"], routing: DEFAULT_ROUTING });
    expect(status.dayZero).toBe(policyBookDay(SAMPLE_POLICIES).toISOString());
    expect(Date.parse(status.endsAt ?? "") - Date.parse(status.dayZero ?? "")).toBe(36 * DAY_MS);
    expect(status.plantedEffects?.length).toBeGreaterThanOrEqual(6);
    expect(status.plantedEffects?.join(" ")).toMatch(/scripted/i);
    expect(status.notes?.join(" ")).toMatch(/Not reproducible: event ids, ledger hashes and absolute dates/);
    expect(status.notes?.join(" ")).toMatch(/holdout cases are excluded by test/);
    expect(typeof status.crossClaimSignals).toBe("number");
  });

  it("sets no wall-clock timestamps: every event lies inside the simulated range", () => {
    const from = Date.parse(resultA.status.dayZero ?? "");
    const to = Date.parse(resultA.status.endsAt ?? "");
    expect(Number.isNaN(from) || Number.isNaN(to)).toBe(false);
    const outside = events.filter((e) => Date.parse(e.ts) < from || Date.parse(e.ts) > to);
    expect(outside.map((e) => `${e.seq}:${e.action}@${e.ts}`)).toEqual([]);
    for (const c of claims) {
      expect(Date.parse(c.createdAt)).toBeGreaterThanOrEqual(from);
      expect(Date.parse(c.updatedAt)).toBeLessThanOrEqual(to);
    }
    // The simulated clock only ever stands at noon of a simulated day, so a wall-clock stamp cannot hide inside the
    // range: every event has to sit exactly on a day boundary of the simulation.
    const offDay = events.filter((e) => (Date.parse(e.ts) - from) % DAY_MS !== 0);
    expect(offDay.map((e) => `${e.seq}:${e.action}@${e.ts}`)).toEqual([]);
    expect(to - from).toBe(36 * DAY_MS);
  });

  it("audits one cohort.seeded event with counts only", () => {
    const seeded = events.filter((e) => e.action === "cohort.seeded");
    expect(seeded).toHaveLength(1);
    expect(seeded[0]).toMatchObject({ category: "ops", mode: "system", actor: { type: "system", id: "proving-cohort" }, ts: resultA.status.endsAt });
    expect(seeded[0].detail).toMatchObject({ seed: 7, waves: 1, sample: 12, claims: 12, reviews: resultA.reviews, sweeps: resultA.sweeps, payoutReversals: resultA.payoutReversals, errors: 0 });
    expect(seeded[0].detail.awaitingInformation).toBe(claims.filter((c) => c.status === "info_requested").length);
    for (const value of Object.values(seeded[0].detail)) {
      if (typeof value === "string") expect(value.length).toBeLessThan(64);
    }
    expect(seeded[0].seq).toBe(events.length);
  });

  it("runs the daily sweep except on the scripted outage days", () => {
    const sweeps = events.filter((e) => e.action === "compliance.sla_sweep");
    expect(sweeps).toHaveLength(resultA.sweeps);
    expect(resultA.sweeps).toBe(37 - 5);
    const from = Date.parse(resultA.status.dayZero ?? "");
    const days = sweeps.map((e) => Math.round((Date.parse(e.ts) - from) / DAY_MS));
    for (const day of [25, 26, 27, 28, 29]) expect(days).not.toContain(day);
    expect(days).toContain(24);
    expect(days).toContain(30);
  });

  it("the ledger holds at least four distinct completed-path shapes, including a re-issued payout", () => {
    const shapes = pathShapes(events);
    const closed = claims.filter((c) => c.status === "closed").map((c) => shapes.get(c.id) ?? "");
    const distinct = new Set(closed);
    expect(distinct.size).toBeGreaterThanOrEqual(4);
    const some = (re: RegExp) => closed.some((s) => re.test(s));
    expect(some(/human_review:auto>decision_notice>payment>crm_settle>compliance_close$/), "straight-through").toBe(true);
    expect(some(/human_review:human>decision_notice>payment>/), "human approve").toBe(true);
    expect(some(/human_review:human>decision_notice>payment~>/), "human deny, payment skipped").toBe(true);
    expect(some(/compliance_close>payment!>payment>crm_settle>compliance_close$/), "payout reversal re-issue").toBe(true);
    // This sample's only referrals are ones the script does not clear, so its information-request loops are still
    // open at the end: the request is the last thing on the path (the full cohort also closes two such loops).
    const asked = claims.filter((c) => c.status === "info_requested").map((c) => shapes.get(c.id) ?? "");
    expect(asked.length).toBeGreaterThan(0);
    for (const shape of asked) expect(shape).toMatch(/>grade>\+info$/);
  });

  it("planted payout reversals are real rework: returned, re-issued as attempt 2, closed again", () => {
    expect(resultA.payoutReversals).toBeGreaterThanOrEqual(1);
    const reissued = claims.filter((c) => (c.payment?.attempt ?? 1) > 1);
    expect(reissued).toHaveLength(resultA.payoutReversals);
    for (const c of reissued) {
      expect(c.status).toBe("closed");
      expect(c.payment?.status).toBe("posted");
      expect(c.payment?.previousAttempts?.[0]?.status).toBe("returned");
      expect(c.review?.straightThrough).toBeDefined();
      const final = c.grades.filter((g) => g.stage === "final").at(-1);
      expect(final?.deviations.some((d) => d.type === "rework")).toBe(true);
    }
    expect(resultA.status.plantedEffects?.join(" ")).toContain(reissued[0].id);
  });

  it("a held review is decided after its decision date and graded with an SLA breach", () => {
    const heldLine = resultA.status.plantedEffects?.find((line) => /held until after the decision due date/.test(line)) ?? "";
    const heldIds = heldLine.match(/CLM-\d{4}-\d{6}/g) ?? [];
    expect(heldIds.length).toBeGreaterThanOrEqual(1);
    for (const id of heldIds) {
      const claim = claims.find((c) => c.id === id);
      const clock = claim?.compliance.clocks.find((k) => k.key === "decision_21d");
      expect(clock?.status).toBe("breached");
      expect(Date.parse(clock?.satisfiedAt ?? "")).toBeGreaterThan(Date.parse(clock?.dueAt ?? ""));
      expect(clock?.extendedAt).toBeUndefined();
      const final = claim?.grades.filter((g) => g.stage === "final").at(-1);
      expect(final?.deviations.some((d) => d.type === "sla_breach")).toBe(true);
      expect(claim?.review?.history.some((h) => h.decision === "request_info")).toBe(false);
    }
    // Nobody else breached a clock: the outage only catches the claims it was planned for.
    const breached = claims.filter((c) => c.compliance.clocks.some((k) => k.status === "breached"));
    expect(breached.map((c) => c.id).sort()).toEqual([...heldIds].sort());
  });

  it("claims left open are still waiting at the gate at the end of the simulated clock", () => {
    const openLine = resultA.status.plantedEffects?.find((line) => /left waiting at the human gate/.test(line)) ?? "";
    const openIds = openLine.match(/CLM-\d{4}-\d{6}/g) ?? [];
    expect(openIds.length).toBeGreaterThanOrEqual(1);
    const waiting = claims.filter((c) => c.status === "awaiting_human").map((c) => c.id);
    expect(waiting.sort()).toEqual([...openIds].sort());
    for (const id of openIds) {
      const claim = claims.find((c) => c.id === id);
      expect(claim?.review?.history).toEqual([]);
      expect(claim && decisionClockCountsCalendarDays(claim)).toBe(true);
    }
  });

  it("never denies for unmet duties: a referral the script does not clear is asked for information and left waiting", () => {
    const plan = planCohort(OPTS.seed, OPTS.waves, OPTS.sample);
    const scriptOf = (c: ClaimRecord) => plan.entries.find((e) => e.scenario === c.submission.scenario)?.script;
    const dutiesDenials = claims.filter((c) => c.review?.final?.reasonCode === "DUTIES_AFTER_LOSS" || /duties after/i.test(c.decision?.provision ?? ""));
    expect(dutiesDenials.map((c) => c.id)).toEqual([]);

    const waiting = claims.filter((c) => c.status === "info_requested");
    expect(waiting.length).toBeGreaterThan(0);
    for (const c of waiting) {
      const script = scriptOf(c);
      expect(script, c.id).toBeDefined();
      if (!script) continue;
      expect(c.verification?.recommendation, c.id).toBe("investigate");
      expect(clearsReferral(c, script), c.id).toBe(false);
      // One information request, then nothing: no decision, and the letter went out.
      const reasonCode = c.intake?.claimant.role === "third_party" ? REASON_CODES.thirdPartyRequest : REASON_CODES.dutiesRequest;
      expect(c.review?.history.map((h) => `${h.decision}:${h.reasonCode}`), c.id).toEqual([`request_info:${reasonCode}`]);
      expect(c.review?.history[0]?.infoRequested).toEqual(infoRequestItems(c));
      expect(c.decision).toBeUndefined();
      expect(c.communications.filter((m) => m.kind === "info_request")).toHaveLength(1);
    }

    const line = resultA.status.plantedEffects?.find((l) => /did not clear/.test(l)) ?? "";
    expect(line).toMatch(new RegExp(`^${waiting.length} referrals? the script did not clear (is|are) waiting for the information requested \\(status info_requested`));
    expect(line.match(/CLM-\d{4}-\d{6}/g)).toEqual(waiting.map((c) => c.id).sort());
    // Who they are, counted from the claim files: this sample's two are homeowners or renters insureds, both asked for
    // a sworn proof of loss they have not sent, so the 60-day period is the one that applies.
    const property = waiting.filter((c) => c.intake?.claimant.role !== "third_party" && ["homeowners", "renters"].includes(c.intake?.lineOfBusiness ?? ""));
    const askedForProofOfLoss = property.filter((c) => (c.review?.history[0]?.infoRequested ?? []).some((i) => /proof of loss/i.test(i)));
    expect(property).toHaveLength(waiting.length);
    expect(line).toContain(
      `Of these, ${property.length} are homeowners or renters insureds asked for information under the policy's Duties After Loss condition, ${askedForProofOfLoss.length} of them for a signed, sworn proof of loss, which that condition allows ${PROOF_OF_LOSS_WINDOW_DAYS} days after the request to send.`,
    );
    expect(line).not.toMatch(/Personal Auto Policy|third-party/);
    const oldest = Number(/the oldest request was (\d+) days? old on the last simulated day/.exec(line)?.[1]);
    expect(oldest).toBeLessThan(PROOF_OF_LOSS_WINDOW_DAYS);
    expect(line).toContain("No claim was denied for unmet duties: the scripted reviewers never deny a referral they do not clear;");
    expect(line).toContain(`inside the ${PROOF_OF_LOSS_WINDOW_DAYS} days the homeowners and renters forms allow for a requested proof of loss`);
  });

  it("claims verification did not refer for investigation have the same outcomes as before the duties fix (same script draws)", () => {
    // Recorded from this sample with the previous decision table, which denied an uncleared referral under the
    // Duties After Loss condition. Only the two referrals (suspicious-theft, incomplete-renters) may differ.
    const outcome = (c: ClaimRecord) =>
      [c.submission.scenario, c.status, c.decision?.outcome ?? "-", c.decision?.payoutCents ?? "-", (c.review?.history ?? []).map((h) => `${h.reviewer}:${h.decision}:${h.reasonCode ?? ""}`).join(",")].join(" ");
    expect(claims.filter((c) => c.verification?.recommendation !== "investigate").map(outcome)).toEqual([
      "cohort:A:auto-theft-catalytic-converter closed approved 160000 ",
      "cohort:A:auto-racing-excluded awaiting_human - - ",
      "cohort:A:lapsed-policy closed denied 0 cohort-reviewer-1:deny:EXCLUSION_APPLIES",
      "cohort:A:auto-collision-clean closed approved 195000 ",
      "cohort:A:water-damage-home closed approved 1487500 cohort-reviewer-1:adjust:BETTERMENT_REMOVED",
      "cohort:A:auto-glass-windshield closed approved 17000 ",
      "cohort:A:auto-collision-over-stp-limit closed approved 730000 cohort-reviewer-2:approve:",
      "cohort:A:auto-mechanical-breakdown-excluded closed denied 0 cohort-reviewer-2:deny:EXCLUSION_APPLIES",
      "cohort:A:auto-lapsed-policy closed denied 0 cohort-reviewer-2:deny:EXCLUSION_APPLIES",
      "cohort:A:clean-auto closed approved 268000 ",
    ]);
    expect(claims.filter((c) => c.verification?.recommendation === "investigate").map((c) => c.submission.scenario)).toEqual(["cohort:A:suspicious-theft", "cohort:A:incomplete-renters"]);
  });

  it("every review was written by a scripted reviewer and says so", () => {
    const history = claims.flatMap((c) => c.review?.history ?? []);
    expect(history.length).toBe(resultA.reviews);
    for (const h of history) {
      expect(COHORT_REVIEWERS).toContain(h.reviewer);
      expect(h.notes).toMatch(/^Scripted cohort review: /);
    }
    for (const c of claims.filter((x) => x.decision?.outcome === "denied")) expect(c.decision?.provision).toBeTruthy();
  });

  it("the parent runtime keeps working on the seeded store", async () => {
    const paid = claims.find((c) => c.payment?.status === "posted");
    expect(paid).toBeDefined();
    if (!paid) return;
    expect((await first.meridian.crmRecords(paid.id)).length).toBeGreaterThan(0);
    expect((await first.meridian.listCommunications(paid.id)).length).toBeGreaterThan(0);
    expect((await first.meridian.metrics()).totalClaims).toBe(12);
  });

  it("the marker is removed by reset()", async () => {
    expect((await second.meridian.cohortStatus()).loaded).toBe(true);
    await second.meridian.reset();
    expect(await second.meridian.cohortStatus()).toEqual({ loaded: false });
    expect(await second.deps.db.collection("meta").get(COHORT_MARKER_ID)).toBeUndefined();
    expect(await second.meridian.listClaims()).toEqual([]);
  });
});

/**
 * Wraps deps.spawn so the three facade calls of the day-13 amendment step are answered here instead of by the
 * proving-run package: the seeder is tested against its contract whatever state that package is in. The amendment
 * itself is a real document resolved by the real governance path, so the charter really moves to 1.1.0.
 */
function withAmendmentStep(deps: InsightDeps, mode: "apply" | "fail"): { deps: InsightDeps; patches: unknown[]; calls: string[] } {
  const patches: unknown[] = [];
  const calls: string[] = [];
  const spawn: InsightDeps["spawn"] = (now, patch) => {
    patches.push(patch);
    const sibling = deps.spawn(now, patch);
    return new Proxy(sibling, {
      get(target, prop, receiver) {
        if (prop === "runProvingRun") {
          return async (scenario: unknown, by: string) => {
            calls.push(`runProvingRun:${JSON.stringify(scenario)}:${by}`);
            if (mode === "fail") throw new Error("replay unavailable");
            return { id: "PRV-001" } as ProvingRun;
          };
        }
        if (prop === "proposeThresholdAmendment") {
          return async (input: { key: string; to: number; proposedBy: string; provingRunId?: string }) => {
            calls.push(`proposeThresholdAmendment:${input.key}:${input.to}:${input.proposedBy}:${input.provingRunId}`);
            const amendment: CharterAmendment = {
              id: "AMD-WIF.AUTOAPPROVELIMITCENTS-001",
              createdAt: now().toISOString(),
              source: "impact_study",
              title: "Tighten the straight-through limit",
              description: "Filed by the cohort test double.",
              targetNode: "grade",
              change: { kind: "adjust_threshold", key: input.key, from: DEFAULT_ROUTING.autoApproveLimitCents, to: input.to },
              evidenceClaimIds: [],
              status: "proposed",
            };
            return deps.db.collection<CharterAmendment>("amendments").upsert(amendment);
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  };
  return { deps: { ...deps, spawn }, patches, calls };
}

describe("seedCohort (two waves, hostile environment)", () => {
  const OPTS = { seed: 7, waves: 2, sample: 6 } as const;
  let parent: ReturnType<typeof makeInsightDeps>;
  let wrapped: ReturnType<typeof withAmendmentStep>;
  let result: CohortResult;
  let claims: ClaimRecord[];
  let events: AuditEvent[];

  beforeAll(async () => {
    // The calling runtime is configured the opposite way from what the cohort needs.
    parent = makeInsightDeps({ config: { llm: { mode: "llm" }, routing: { mode: "always_human", autoApproveLimitCents: 1, minGradeScore: 100, maxFraudScore: 0 } } });
    wrapped = withAmendmentStep(parent.deps, "apply");
    result = await seedCohort(wrapped.deps, OPTS);
    claims = (await parent.meridian.listClaims()).sort((a, b) => a.id.localeCompare(b.id));
    events = await parent.meridian.listAudit();
  }, SEEDING_TIMEOUT_MS);

  it("forces the simulated LLM, mock integrations and the default routing on the spawned runtime", () => {
    expect(parent.deps.config.llm.mode).toBe("llm");
    expect(wrapped.patches).toEqual([
      { llm: { mode: "simulated" }, routing: DEFAULT_ROUTING, stripe: { live: false }, salesforce: { live: false }, email: { live: false }, vercel: { live: false } },
    ]);
    const llmCalls = events.filter((e) => e.action === "llm.generate");
    expect(llmCalls.length).toBeGreaterThan(0);
    expect(new Set(llmCalls.map((e) => e.mode))).toEqual(new Set(["simulated"]));
    const adapterModes = new Set(events.filter((e) => e.category === "payment" || e.category === "crm" || e.category === "communication").map((e) => e.mode));
    expect(adapterModes.has("live")).toBe(false);
    // Under the parent's always_human routing nothing could go straight through; under the forced defaults some do.
    expect(claims.some((c) => c.review?.straightThrough !== undefined)).toBe(true);
    expect(result.status.routing).toEqual(DEFAULT_ROUTING);
  });

  it("seeds both waves cleanly", () => {
    expect(cohortErrors(result.status)).toEqual([]);
    expect(result.ledgerOk).toBe(true);
    expect(result.claims).toBe(12);
    expect(claims.filter((c) => c.submission.scenario?.startsWith("cohort:A:"))).toHaveLength(6);
    expect(claims.filter((c) => c.submission.scenario?.startsWith("cohort:B:"))).toHaveLength(6);
    expect(Date.parse(result.status.endsAt ?? "") - Date.parse(result.status.dayZero ?? "")).toBe(50 * DAY_MS);
  });

  it("on day 13 the owner runs a what-if at $2,500, files it and accepts it, so wave B is graded under charter 1.1.0", async () => {
    expect(wrapped.calls).toEqual([
      `runProvingRun:{"kind":"what_if","key":"routing.autoApproveLimitCents","to":250000}:${COHORT_OWNER}`,
      `proposeThresholdAmendment:routing.autoApproveLimitCents:250000:${COHORT_OWNER}:PRV-001`,
    ]);
    expect((await parent.meridian.getCharter()).version).toBe("1.1.0");
    expect(result.status.charterVersions).toEqual(["1.0.0", "1.1.0"]);
    expect(result.status.notes?.some((n) => n.startsWith(AMENDMENT_SKIPPED))).toBe(false);
    expect(result.status.plantedEffects?.join(" ")).toMatch(/proving run PRV-001 .* AMD-WIF\.AUTOAPPROVELIMITCENTS-001 .* charter 1\.1\.0/);

    const accepted = (await parent.meridian.listAmendments()).find((a) => a.id === "AMD-WIF.AUTOAPPROVELIMITCENTS-001");
    expect(accepted).toMatchObject({ status: "accepted", resolvedBy: COHORT_OWNER });
    const from = Date.parse(result.status.dayZero ?? "");
    expect(Math.round((Date.parse(accepted?.resolvedAt ?? "") - from) / DAY_MS)).toBe(AMENDMENT_DAY);

    const versionOf = (c: ClaimRecord) => c.grades.filter((g) => g.stage === "pre_decision").at(-1)?.charterVersion;
    for (const c of claims) expect(versionOf(c), c.submission.scenario).toBe(c.submission.scenario?.startsWith("cohort:A:") ? "1.0.0" : "1.1.0");
  });

  it("the tighter limit changes routing in wave B for the same input (expected by construction)", () => {
    const routing = (scenario: string) => claims.find((c) => c.submission.scenario === scenario)?.grades.filter((g) => g.stage === "pre_decision").at(-1)?.routing.decision;
    // clean-auto pays $2,680: under the $5,000 limit in wave A, over the $2,500 limit in wave B.
    expect(routing("cohort:A:clean-auto")).toBe("straight_through");
    expect(routing("cohort:B:clean-auto")).toBe("human_review");
    expect(result.status.plantedEffects?.join(" ")).toMatch(/Wave B .* repeats wave A's inputs/);
  });

  it("records 'amendment step skipped' and keeps one charter version when the step cannot run", async () => {
    const other = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    const failing = withAmendmentStep(other.deps, "fail");
    const skipped = await seedCohort(failing.deps, { seed: 7, waves: 2, sample: 2 });
    expect(skipped.status.notes?.filter((n) => n.startsWith(AMENDMENT_SKIPPED))).toEqual([`${AMENDMENT_SKIPPED}: replay unavailable`]);
    expect(skipped.status.charterVersions).toEqual(["1.0.0"]);
    expect(skipped.status.plantedEffects?.join(" ")).toMatch(/planned but not applied/);
    // A skipped amendment is a note, not a seeding error: the cohort is still usable.
    expect(cohortErrors(skipped.status)).toEqual([]);
    expect(skipped.ledgerOk).toBe(true);
    expect((await other.meridian.getCharter()).version).toBe("1.0.0");
  }, SEEDING_TIMEOUT_MS);

  it("refuses a second seeding of the same store while one is running", async () => {
    const busy = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    const running = seedCohort(busy.deps, { seed: 3, waves: 1, sample: 2 });
    await expect(seedCohort(busy.deps, { seed: 3, waves: 1, sample: 2 })).rejects.toThrow(/already being seeded/);
    const done = await running;
    expect(done.claims).toBe(2);
    // The lock is released afterwards.
    expect((await seedCohort(busy.deps, { seed: 3, waves: 1, sample: 1 })).claims).toBe(1);
  }, SEEDING_TIMEOUT_MS);
});

/* ───────────────────────────── The shared frame ───────────────────────────── */

const render = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);

describe("insights frame", () => {
  const COHORT: CohortStatus = {
    loaded: true,
    generator: COHORT_GENERATOR,
    seed: 7,
    waves: 2,
    claims: 70,
    dayZero: "2026-11-30T12:00:00.000Z",
    endsAt: "2027-01-19T12:00:00.000Z",
    charterVersions: ["1.0.0", "1.1.0"],
    plantedEffects: ["3 reviews of 3 planned were held until after the decision due date", "3 straight-through payouts were returned and re-issued"],
    crossClaimSignals: 4,
    routing: { ...DEFAULT_ROUTING },
    notes: ["Not reproducible: event ids, ledger hashes and absolute dates."],
  };

  it("SyntheticBanner renders nothing when no marker exists", () => {
    expect(render(createElement(SyntheticBanner, { cohort: { loaded: false } }))).toBe("");
    expect(render(createElement(SyntheticBanner, { cohort: { loaded: false }, liveClaims: 5 }))).toBe("");
    expect(render(createElement(SyntheticBanner, { cohort: undefined as unknown as CohortStatus }))).toBe("");
    // A marker that only looks loaded is not enough.
    expect(render(createElement(SyntheticBanner, { cohort: { loaded: "true" } as unknown as CohortStatus }))).toBe("");
  });

  it("SyntheticBanner renders the seed, the claim count, the simulated day range and the planted effects", () => {
    const html = render(createElement(SyntheticBanner, { cohort: COHORT }));
    expect(html).toContain("Synthetic cohort");
    expect(html).toContain("seed 7");
    expect(html).toContain("70 synthetic FNOLs");
    expect(html).toContain("70 in 2 waves");
    expect(html).toContain('<time dateTime="2026-11-30">2026-11-30</time>');
    expect(html).toContain('<time dateTime="2027-01-19">2027-01-19</time>');
    expect(html).toContain("Planted effects (2)");
    for (const effect of COHORT.plantedEffects ?? []) expect(html).toContain(effect);
    expect(html).toContain("1.0.0");
    expect(html).toContain("1.1.0");
    expect(html).toContain("$5,000.00");
    expect(html).toContain("Notes and limits (1)");
    expect(html).toMatch(/<aside[^>]*aria-label="Synthetic cohort"/);
    expect(html).toMatch(/<details><summary>Planted effects/);
  });

  it("SyntheticBanner carries the honesty copy: authored behaviour, not findings, shared policies", () => {
    const html = render(createElement(SyntheticBanner, { cohort: COHORT }));
    expect(html).toContain("scripted reviewer decisions (seed 7)");
    expect(html).toContain("Reviewer behaviour, delays, late reviews and payout reversals are authored.");
    expect(html).toContain("These views demonstrate the measurements; they are not findings.");
    expect(html).toContain("development-split evaluation cases and demo scenarios");
    expect(html).toMatch(/4 across cohort claims \(five synthetic policies are shared by every claimant\)/);
    expect(html).not.toMatch(/root cause|happy path/i);
    expect(html).not.toContain("%");
  });

  it("SyntheticBanner reports live claims separately in a mixed store", () => {
    expect(render(createElement(SyntheticBanner, { cohort: COHORT }))).not.toContain("Other claims in this store");
    expect(render(createElement(SyntheticBanner, { cohort: COHORT, liveClaims: 0 }))).not.toContain("Other claims in this store");
    const html = render(createElement(SyntheticBanner, { cohort: COHORT, liveClaims: 5 }));
    expect(html).toContain("Other claims in this store");
    expect(html).toContain("5 not part of the cohort");
  });

  it("SyntheticBanner escapes marker text and survives a marker with missing or malformed fields", () => {
    const hostile = {
      loaded: true,
      seed: Number.NaN,
      claims: -4,
      dayZero: "<img src=x onerror=alert(1)>",
      endsAt: "not a date",
      generator: "<script>alert(1)</script>",
      plantedEffects: ["<script>alert('x')</script>", 42, null, ""],
      charterVersions: "1.0.0",
      notes: undefined,
      routing: undefined,
    } as unknown as CohortStatus;
    const html = render(createElement(SyntheticBanner, { cohort: hostile, liveClaims: Number.NaN }));
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;alert(&#x27;x&#x27;)&lt;/script&gt;");
    expect(html).toContain("Planted effects (1)");
    expect(html).not.toContain("NaN");
    expect(html).not.toContain("-4");
    expect(html).not.toContain("<time");

    const bare = render(createElement(SyntheticBanner, { cohort: { loaded: true } }));
    expect(bare).toContain("Synthetic cohort");
    expect(bare).toContain("Planted effects (0)");
    expect(bare).toContain("lists no planted effects");
  });

  it("the banner ships its own stylesheet once, by href and precedence", () => {
    const html = render(createElement("div", null, createElement(SyntheticBanner, { cohort: COHORT }), createElement(SyntheticBanner, { cohort: COHORT })));
    expect(html).toContain("meridian-insights-frame");
    expect(html).toContain(".insights-banner");
    expect(html).not.toMatch(/box-shadow|#[0-9a-f]{3,6}\b/i);
  });

  it("ShareText prints 'k of n' always and a percentage only from 30 cases", () => {
    const text = (hits: number, n: number) => render(createElement(ShareText, { share: { hits, n } })).replace(/<[^>]+>/g, "");
    expect(text(4, 12)).toBe("4 of 12");
    expect(text(29, 29)).toBe("29 of 29");
    expect(text(4, MIN_RATE_N - 1)).not.toContain("%");
    expect(text(4, 35)).toBe("4 of 35 (11%)");
    expect(text(15, 30)).toBe("15 of 30 (50%)");
    expect(text(0, 0)).toBe("0 of 0");
    expect(text(Number.NaN, 12)).toBe("0 of 12");
    expect(text(99, 12)).toBe("12 of 12");
    for (const [hits, n] of [
      [1, 2],
      [7, 29],
      [30, 70],
    ]) {
      expect(text(hits, n).startsWith(`${hits} of ${n}`)).toBe(true);
      expect(text(hits, n)).not.toMatch(/^\d+%$/);
    }
    expect(render(createElement(ShareText, { share: { hits: 4, n: 12 } }))).toContain("tabular");
  });

  it("InsightsNav stays plain navigation: six links, one current page, no stylesheet of its own", () => {
    const html = render(createElement(InsightsNav, { active: "paths" }));
    expect(html.match(/<a /g)).toHaveLength(6);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(/<nav class="tabs" aria-label="Process Insights">/);
    expect(html).not.toContain("<style");
  });

  it("CohortLoader says what loading does and what limits it has", () => {
    const empty = render(createElement(CohortLoader, { cohort: { loaded: false } }));
    expect(empty).toContain("Load the Proving Cohort");
    expect(empty).toContain("Resets this store");
    expect(empty).toContain("may exceed a serverless time limit");
    expect(empty).toContain("Refused unless every integration is mock");
    expect(empty).toContain("npm run cohort");
    expect(empty).toMatch(/<button type="button" class="btn btn-secondary"/);
    expect(render(createElement(CohortLoader, { cohort: COHORT }))).toContain("Reload the Proving Cohort");
  });
});

/* ───────────────────────────── Demo section ───────────────────────────── */

describe("cohort demo section", () => {
  const capture = () => {
    const lines: string[] = [];
    return { lines, io: createDemoIo({ write: (l) => lines.push(l), color: false }) };
  };

  it("without a cohort it explains the small sample and how to load one, and changes nothing", async () => {
    const { meridian } = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    await meridian.submitClaim(scenarioSubmission("clean-auto"));
    const before = (await meridian.listAudit()).length;
    const { lines, io } = capture();
    await demoSection(meridian, io, []);
    const text = lines.join("\n");
    expect(text).toContain("Proving Cohort (seeded synthetic history)");
    expect(text).toContain("No synthetic cohort in this store");
    expect(text).toContain("1 claim(s)");
    expect(text).toContain('"k of n"');
    expect(text).toContain("npm run cohort");
    expect((await meridian.listAudit()).length).toBe(before);
    expect((await meridian.listClaims()).length).toBe(1);
  });

  it("with a cohort it prints the seed, the day range, counts as 'k of n' and every planted effect", async () => {
    const { meridian } = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    const result = await meridian.seedCohort({ seed: 7, waves: 1, sample: 5 });
    const before = (await meridian.listAudit()).length;
    const { lines, io } = capture();
    await demoSection(meridian, io, ["--seed=99"]);
    const text = lines.join("\n");
    expect(text).toContain("5 synthetic FNOLs");
    expect(text).toContain("they are not findings");
    expect(text).toMatch(/Seed\s+7 /);
    expect(text).toContain(`day 0 = ${result.status.dayZero?.slice(0, 10)}`);
    expect(text).toContain(`ends ${result.status.endsAt?.slice(0, 10)}`);
    expect(text).toMatch(/straight-through\s+\d of 5/);
    expect(text).toContain("Planted effects (authored, listed so nobody reads them as findings):");
    expect(text).toContain("Reviewer decisions are scripted");
    expect(text).toContain("Not reproducible: event ids, ledger hashes");
    expect(text).not.toContain("%)");
    expect(text).not.toMatch(/root cause|happy path/i);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(120);
    // Read-only: the section never seeds or writes.
    expect((await meridian.listAudit()).length).toBe(before);
    expect((await meridian.cohortStatus()).seed).toBe(7);
  }, SEEDING_TIMEOUT_MS);

  it("wrap() breaks long sentences on spaces and keeps every word", () => {
    const sentence = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const lines = wrap(sentence, 40);
    expect(lines.every((l) => l.length <= 40)).toBe(true);
    expect(lines.join(" ")).toBe(sentence);
    expect(wrap("")).toEqual([]);
    expect(wrap("x".repeat(300), 40)).toEqual(["x".repeat(300)]);
  });

  it("gateOutcome names how a claim left (or has not left) the gate", () => {
    const at = "2026-11-29T12:00:00.000Z";
    const decided = (decision: "approve" | "adjust" | "deny") => makeClaimFixture({ status: "closed", review: { requestedAt: at, reasons: [], history: [], final: { reviewer: "r", decision, decidedAt: at } } });
    expect(gateOutcome(makeClaimFixture({ status: "closed", review: { requestedAt: at, reasons: [], history: [], straightThrough: { at, reasons: [] } } }))).toBe("straight-through");
    expect(gateOutcome(decided("approve"))).toBe("approved by a reviewer");
    expect(gateOutcome(decided("adjust"))).toBe("adjusted by a reviewer");
    expect(gateOutcome(decided("deny"))).toBe("denied by a reviewer");
    expect(gateOutcome(makeClaimFixture({ status: "info_requested" }))).toBe("waiting at the gate");
    expect(gateOutcome(makeClaimFixture({ status: "failed" }))).toBe("other");
  });
});
