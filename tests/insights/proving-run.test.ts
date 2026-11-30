/**
 * Proving Run (WP4): the pure replay (`computeProvingRun`) against hand-built claim files whose stored routing was
 * produced by the real routing rules, and the persisted, audited actions against a real service on a temp store.
 *
 * The fixtures put claims exactly on and either side of each threshold, so a `<` written as `<=` (or a flip counted
 * for a claim that was already gated) fails a test.
 */
import { describe, expect, it } from "vitest";
// Helpers first: they load the agent registry, the root of the agent import graph.
import { TEST_NOW, makeInsightDeps, scenarioSubmission } from "../helpers";
import { amendmentReasonCode } from "@/agents/assayer/calibration-log";
import { DEFAULT_PROCESS_CHARTER, DEFAULT_ROUTING, THRESHOLD_KEYS, applyCharterChange, effectiveRouting, withGovernanceLock } from "@/agents/assayer/charter";
import { routeForDecision } from "@/agents/assayer/grading";
import { ConflictError, NotFoundError, ValidationError } from "@/core/errors";
import type { CharterAmendment, ClaimRecord, ProcessCharter, ProvingRun, ProvingScenario, RoutingPolicy, RoutingThresholdKey } from "@/core/types";
import type { InsightDeps } from "@/insights/deps";
import { citeProvingRun, listProvingRuns, proposeThresholdAmendment, runProvingRun } from "@/insights/proving-actions";
import {
  MAX_FLIPS_LISTED,
  NOT_MEASURABLE,
  THRESHOLD_META,
  assertTightening,
  compareThreshold,
  computeProvingRun,
  gradedVersions,
  latestRunForAmendment,
  parseWhatIfQuery,
  sortRunsNewestFirst,
  whatIfInputValue,
  type ProvingInput,
} from "@/insights/proving-run";
import { makeClaimFixture, makeGrade } from "../ui/fixtures";

/* ───────────────────────────── Fixtures ───────────────────────────── */

const AT = "2026-11-30T12:00:00.000Z";
const HOLDER = "holder@example.com";
const POLICIES = [{ policyNumber: "POL-1", holderEmail: HOLDER }];
const CHARTER: ProcessCharter = structuredClone(DEFAULT_PROCESS_CHARTER);

interface Spec {
  payout?: number;
  fraud?: number;
  score?: number;
  email?: string;
  policyNumber?: string;
  missing?: string[];
  scenario?: string;
  /** Charter the claim was graded under (default 1.0.0). */
  charter?: ProcessCharter;
  operator?: RoutingPolicy;
  mode?: "llm" | "simulated";
}

/** A claim file whose stored pre-decision routing is exactly what the real routing rules produce for it. */
function claim(id: string, spec: Spec = {}): ClaimRecord {
  const email = spec.email ?? HOLDER;
  const policyNumber = spec.policyNumber ?? "POL-1";
  const score = spec.score ?? 95;
  const charter = spec.charter ?? CHARTER;
  const c = makeClaimFixture({
    id,
    status: "closed",
    submission: { channel: "web", receivedAt: AT, narrative: "n", claimantName: "Pat Holder", claimantEmail: email, policyNumber, ...(spec.scenario ? { scenario: spec.scenario } : {}) },
    intake: {
      claimant: { name: "Pat Holder", email, role: "insured" },
      policyNumber,
      lossType: "collision",
      summary: "s",
      damagedItems: [],
      estimatedLossCents: (spec.payout ?? 100_000) + 50_000,
      injuriesReported: false,
      missingInformation: spec.missing ?? [],
      completenessScore: 1,
      confidence: 0.95,
      extractedAt: AT,
      mode: "simulated",
    },
    verification: {
      policyFound: true,
      policyInForceAtLoss: true,
      covered: true,
      exclusionsTriggered: [],
      fraudSignals: [],
      fraudScore: spec.fraud ?? 0,
      documentChecks: [],
      proofOfLossComplete: true,
      recommendedReserveCents: spec.payout ?? 100_000,
      recommendedPayoutCents: spec.payout ?? 100_000,
      recommendation: "approve",
      rationale: "r",
      confidence: 0.9,
      verifiedAt: AT,
      mode: "simulated",
    },
  });
  const holder = POLICIES.find((p) => p.policyNumber === policyNumber);
  const routing = routeForDecision(c, effectiveRouting(spec.operator ?? DEFAULT_ROUTING, charter), score, [], charter.version, holder ? { holderEmail: holder.holderEmail } : {});
  c.grades = [{ ...makeGrade("pre_decision", AT, score, "A"), charterVersion: charter.version, routing, mode: spec.mode ?? "simulated" }];
  return c;
}

const whatIf = (key: RoutingThresholdKey, to: number): ProvingScenario => ({ kind: "what_if", key, to });

function input(scenario: ProvingScenario, claims: ClaimRecord[], extra: Partial<ProvingInput> = {}): ProvingInput {
  return { scenario, active: CHARTER, charters: new Map([[CHARTER.version, CHARTER]]), operator: { ...DEFAULT_ROUTING }, claims, policies: POLICIES, at: AT, ...extra };
}

const run = (scenario: ProvingScenario, claims: ClaimRecord[], extra: Partial<ProvingInput> = {}) => computeProvingRun(input(scenario, claims, extra));
const flippedIds = (r: { flipped: { claimId: string }[] }) => r.flipped.map((f) => f.claimId);

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of value instanceof Map ? [...value.values()] : Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

function amendment(id: string, change: Record<string, unknown>, evidenceClaimIds: string[] = []): CharterAmendment {
  return { id, createdAt: AT, source: "human_correction", title: "t", description: "d", targetNode: "grade", change, evidenceClaimIds, status: "proposed" };
}

/* ───────────────────────────── The contract ───────────────────────────── */

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

describe("RoutingThresholdKey and THRESHOLD_KEYS", () => {
  it("are the same set, at the type level and at runtime", () => {
    const sameType: Equal<RoutingThresholdKey, (typeof THRESHOLD_KEYS)[number]> = true;
    expect(sameType).toBe(true);
    const everyKey: Record<RoutingThresholdKey, true> = { "routing.autoApproveLimitCents": true, "routing.minGradeScore": true, "routing.maxFraudScore": true };
    expect(Object.keys(everyKey).sort()).toEqual([...THRESHOLD_KEYS].sort());
    expect(Object.keys(THRESHOLD_META).sort()).toEqual([...THRESHOLD_KEYS].sort());
  });

  it("gives every key an id segment of letters and underscores, all different", () => {
    const segments = THRESHOLD_KEYS.map((k) => THRESHOLD_META[k].idSegment);
    for (const s of segments) expect(s).toMatch(/^[A-Z_]+$/);
    expect(new Set(segments).size).toBe(segments.length);
  });

  it("knows which direction is stricter for each key", () => {
    expect(compareThreshold("routing.autoApproveLimitCents", 500_000, 250_000)).toBe("tightens");
    expect(compareThreshold("routing.autoApproveLimitCents", 500_000, 600_000)).toBe("loosens");
    expect(compareThreshold("routing.maxFraudScore", 0.25, 0.1)).toBe("tightens");
    expect(compareThreshold("routing.maxFraudScore", 0.25, 0.4)).toBe("loosens");
    expect(compareThreshold("routing.minGradeScore", 85, 90)).toBe("tightens");
    expect(compareThreshold("routing.minGradeScore", 85, 80)).toBe("loosens");
    expect(compareThreshold("routing.minGradeScore", 85, 85)).toBe("same");
  });
});

/* ───────────────────────────── Threshold arithmetic ───────────────────────────── */

describe("computeProvingRun: flips follow the threshold arithmetic", () => {
  it("a tighter fraud ceiling flips exactly the straight-through claims between the two ceilings", () => {
    const claims = [
      claim("C-F-000", { fraud: 0 }),
      claim("C-F-010", { fraud: 0.1 }), // at the new ceiling: not above it, stays straight-through
      claim("C-F-011", { fraud: 0.11 }),
      claim("C-F-020", { fraud: 0.2 }),
      claim("C-F-025", { fraud: 0.25 }), // at the old ceiling: straight-through before, flips
      claim("C-F-026", { fraud: 0.26 }), // above the old ceiling: a person already had it
      claim("C-F-090", { fraud: 0.9 }),
    ];
    const r = run(whatIf("routing.maxFraudScore", 0.1), claims);
    expect(r.measurable).toBe(true);
    expect(flippedIds(r)).toEqual(["C-F-011", "C-F-020", "C-F-025"]);
    expect(r.flippedCount).toBe(3);
    expect(r.population).toEqual({ claims: 7, replayed: 7, notReplayable: 0, baselineMismatch: 0 });
    expect(r.straightThrough).toEqual({ before: { hits: 5, n: 7 }, after: { hits: 2, n: 7 } });
    expect(r.change).toEqual({ kind: "adjust_threshold", key: "routing.maxFraudScore", from: 0.25, to: 0.1 });
    expect(r.flipped[0]).toEqual({ claimId: "C-F-011", charterVersion: "1.0.0", addedReasons: ["Fraud score 0.11 > 0.10"], payoutCents: 100_000, fraudScore: 0.11, gradeScore: 95 });
    expect(r.evidence).toBeUndefined();
  });

  it("a lower limit flips exactly the straight-through claims above it", () => {
    const claims = [
      claim("C-L-1000", { payout: 100_000 }),
      claim("C-L-2500", { payout: 250_000 }), // equal to the new limit: not above it
      claim("C-L-2501", { payout: 250_001 }),
      claim("C-L-4000", { payout: 400_000 }),
      claim("C-L-5000", { payout: 500_000 }), // equal to the old limit: straight-through before
      claim("C-L-5001", { payout: 500_001 }), // already above the old limit
    ];
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), claims);
    expect(flippedIds(r)).toEqual(["C-L-2501", "C-L-4000", "C-L-5000"]);
    expect(r.straightThrough).toEqual({ before: { hits: 5, n: 6 }, after: { hits: 2, n: 6 } });
    expect(r.flipped[1].addedReasons).toEqual(["Payout $4,000.00 exceeds straight-through limit $2,500.00"]);
    expect(r.flipped.map((f) => f.payoutCents)).toEqual([250_001, 400_000, 500_000]);
  });

  it("a higher minimum grade flips exactly the straight-through claims below it", () => {
    const claims = [
      claim("C-G-84", { score: 84 }), // below the old minimum: already gated
      claim("C-G-85", { score: 85 }),
      claim("C-G-89", { score: 89 }),
      claim("C-G-90", { score: 90 }), // equal to the new minimum: not below it
      claim("C-G-97", { score: 97 }),
    ];
    const r = run(whatIf("routing.minGradeScore", 90), claims);
    expect(flippedIds(r)).toEqual(["C-G-85", "C-G-89"]);
    expect(r.straightThrough).toEqual({ before: { hits: 4, n: 5 }, after: { hits: 2, n: 5 } });
    expect(r.flipped[0].addedReasons).toEqual(["Grade score 85 below straight-through minimum 90"]);
    expect(r.flipped.map((f) => f.gradeScore)).toEqual([85, 89]);
  });

  it("only the key that moved can flip a claim", () => {
    const claims = [claim("C-X-1", { payout: 400_000, fraud: 0.2, score: 86 })];
    expect(flippedIds(run(whatIf("routing.autoApproveLimitCents", 450_000), claims))).toEqual([]);
    expect(flippedIds(run(whatIf("routing.maxFraudScore", 0.2), claims))).toEqual([]);
    expect(flippedIds(run(whatIf("routing.minGradeScore", 86), claims))).toEqual([]);
    expect(flippedIds(run(whatIf("routing.autoApproveLimitCents", 399_999), claims))).toEqual(["C-X-1"]);
    expect(flippedIds(run(whatIf("routing.maxFraudScore", 0.19), claims))).toEqual(["C-X-1"]);
    expect(flippedIds(run(whatIf("routing.minGradeScore", 87), claims))).toEqual(["C-X-1"]);
  });

  it("replays an amendment's threshold change and reports what it would have done to its own evidence claims", () => {
    const claims = [claim("C-E-FLIP", { fraud: 0.2 }), claim("C-E-GATED", { fraud: 0.6 }), claim("C-E-STAYS", { fraud: 0.05 })];
    const amd = amendment("AMD-DUTIES_AFTER_LOSS-001", { kind: "adjust_threshold", key: "routing.maxFraudScore", from: 0.25, to: 0.1 }, ["C-E-FLIP", "C-E-GATED", "C-E-GONE", "C-E-FLIP"]);
    const r = run({ kind: "amendment", amendmentId: amd.id }, claims, { amendment: amd });
    expect(r.scenario).toEqual({ kind: "amendment", amendmentId: "AMD-DUTIES_AFTER_LOSS-001" });
    expect(flippedIds(r)).toEqual(["C-E-FLIP"]);
    expect(r.evidence).toEqual({ claims: 3, flipped: 1, alreadyGated: 1 });
    expect(r.notes.join(" ")).toContain("1 evidence claim of this amendment could not be replayed");
  });

  it("caps the listed flips at 50, in claim-id order, and keeps the full count", () => {
    const claims = Array.from({ length: 60 }, (_, i) => claim(`C-CAP-${String(60 - i).padStart(3, "0")}`, { payout: 300_000 }));
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), claims);
    expect(r.flippedCount).toBe(60);
    expect(r.flipped).toHaveLength(MAX_FLIPS_LISTED);
    expect(r.flipped[0].claimId).toBe("C-CAP-001");
    expect(r.flipped.at(-1)?.claimId).toBe("C-CAP-050");
    expect(r.straightThrough.after).toEqual({ hits: 0, n: 60 });
    expect(r.notes.join(" ")).toContain("60 claims flip; the first 50 by claim id are listed.");
  });
});

/* ───────────────────────────── Not measurable ───────────────────────────── */

describe("computeProvingRun: changes replay cannot measure", () => {
  const claims = [claim("C-N-1", { payout: 300_000 }), claim("C-N-2", { payout: 600_000 })];

  it("add_control has no evaluator: not measurable, no flip list, and never '0 affected'", () => {
    const amd = amendment("AMD-BETTERMENT_REMOVED-001", { kind: "add_control", node: "verify", control: { id: "CTRL-BETTERMENT-CHECK", kind: "evidence", description: "Detect betterment." } }, ["C-N-1"]);
    const r = run({ kind: "amendment", amendmentId: amd.id }, claims, { amendment: amd });
    expect(r.measurable).toBe(false);
    expect(r.notMeasurableReason).toBe(`Control CTRL-BETTERMENT-CHECK on step verify has ${NOT_MEASURABLE.noEvaluator}.`);
    expect(r.notMeasurableReason).toContain("no evaluator: cannot be measured by replay");
    expect(r.flipped).toEqual([]);
    expect(r.flippedCount).toBe(0);
    expect(r.population).toEqual({ claims: 2, replayed: 0, notReplayable: 0, baselineMismatch: 0 });
    expect(r.straightThrough).toEqual({ before: { hits: 0, n: 0 }, after: { hits: 0, n: 0 } });
    expect(r.evidence).toBeUndefined();
    expect(JSON.stringify(r)).not.toMatch(/0 affected/i);
    expect(r.notes.join(" ")).toContain("This is not a finding that no claim would be affected.");
  });

  it.each([
    ["the value already in force", "routing.autoApproveLimitCents", 500_000],
    ["a limit above the operator's", "routing.autoApproveLimitCents", 900_000],
    ["a fraud ceiling above the operator's", "routing.maxFraudScore", 0.5],
    ["a minimum grade below the operator's", "routing.minGradeScore", 70],
  ] as const)("%s does not tighten the routing in force: not measurable, with the stated reason", (_name, key, to) => {
    const r = run(whatIf(key, to), claims);
    expect(r.measurable).toBe(false);
    expect(r.notMeasurableReason).toContain(NOT_MEASURABLE.notTightening);
    expect(r.notMeasurableReason).toContain("effective routing takes the stricter of operator config and charter");
    expect(r.flipped).toEqual([]);
    expect(r.population.replayed).toBe(0);
    expect(r.change).toMatchObject({ kind: "adjust_threshold", key, to });
  });

  it("a value that would loosen a charter-governed threshold is not replayed either", () => {
    const tightened = applyCharterChange(CHARTER, { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 }, { at: AT });
    const r = run(whatIf("routing.autoApproveLimitCents", 400_000), claims, { active: tightened, charters: new Map([[CHARTER.version, CHARTER], [tightened.version, tightened]]) });
    expect(r.measurable).toBe(false);
    expect(r.notMeasurableReason).toContain("would loosen from $2,500.00 to $4,000.00.");
    expect(r.notMeasurableReason).toContain(NOT_MEASURABLE.notTightening);
    expect(r.charterVersion).toBe("1.1.0");

    // Above the operator's own limit the value in force would be the operator's, not the one proposed: say both.
    const capped = run(whatIf("routing.autoApproveLimitCents", 900_000), claims, { active: tightened, charters: new Map([[CHARTER.version, CHARTER], [tightened.version, tightened]]) });
    expect(capped.measurable).toBe(false);
    expect(capped.notMeasurableReason).toContain("would loosen from $2,500.00 to $5,000.00 ($9,000.00 was proposed; the operator configuration holds it at $5,000.00).");
    expect(capped.change).toEqual({ kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 250_000, to: 900_000 });
  });

  it.each([
    ["an unknown key", { kind: "what_if", key: "routing.mode", to: 1 }],
    ["a prototype key", { kind: "what_if", key: "__proto__", to: 1 }],
    ["NaN", { kind: "what_if", key: "routing.maxFraudScore", to: Number.NaN }],
    ["Infinity", { kind: "what_if", key: "routing.autoApproveLimitCents", to: Number.POSITIVE_INFINITY }],
    ["a string value", { kind: "what_if", key: "routing.maxFraudScore", to: "0.1" }],
    ["a negative limit", { kind: "what_if", key: "routing.autoApproveLimitCents", to: -1 }],
    ["fractional cents", { kind: "what_if", key: "routing.autoApproveLimitCents", to: 2500.5 }],
    ["a negative fraud ceiling", { kind: "what_if", key: "routing.maxFraudScore", to: -0.1 }],
    ["a fraud ceiling above 1", { kind: "what_if", key: "routing.maxFraudScore", to: 1.5 }],
    ["a grade above 100", { kind: "what_if", key: "routing.minGradeScore", to: 101 }],
    ["an unknown scenario kind", { kind: "everything", to: 1 }],
  ])("rejects %s with ValidationError instead of guessing", (_name, scenario) => {
    expect(() => run(scenario as unknown as ProvingScenario, claims)).toThrow(ValidationError);
  });

  it("rejects an amendment whose change is not a supported charter change, and a scenario without its amendment", () => {
    const odd = amendment("AMD-ODD-001", { kind: "remove_step", node: "verify" });
    expect(() => run({ kind: "amendment", amendmentId: odd.id }, claims, { amendment: odd })).toThrow(ValidationError);
    expect(() => run({ kind: "amendment", amendmentId: "AMD-MISSING-001" }, claims)).toThrow(ValidationError);
    expect(() => run({ kind: "amendment", amendmentId: "AMD-OTHER-001" }, claims, { amendment: odd })).toThrow(ValidationError);
  });
});

/* ───────────────────────────── Reproduction check and gate ───────────────────────────── */

describe("computeProvingRun: the reproduction check", () => {
  it("counts a claim whose stored routing no longer reproduces as baselineMismatch, never as a flip", () => {
    const edited = claim("C-M-EDITED", { payout: 300_000 });
    // The file changed after grading: the stored routing says straight-through, today's file would have been gated.
    edited.verification = { ...edited.verification!, fraudScore: 0.9 };
    const flipsNormally = claim("C-M-OK", { payout: 300_000 });
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), [edited, flipsNormally]);
    expect(r.population).toEqual({ claims: 2, replayed: 1, notReplayable: 0, baselineMismatch: 1 });
    expect(flippedIds(r)).toEqual(["C-M-OK"]);
    expect(r.straightThrough).toEqual({ before: { hits: 1, n: 1 }, after: { hits: 0, n: 1 } });
    expect(r.notes.join(" ")).toContain("1 claim did not reproduce the stored routing");
  });

  it("treats a straight-through grade whose reasons name other thresholds as a mismatch (operator config changed since grading)", () => {
    // Graded when the operator limit was $8,000; today's config says $5,000. The decision is the same, the basis is not.
    const gradedUnderOtherConfig = claim("C-M-CONFIG", { payout: 300_000, operator: { ...DEFAULT_ROUTING, autoApproveLimitCents: 800_000 } });
    expect(gradedUnderOtherConfig.grades[0].routing.decision).toBe("straight_through");
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), [gradedUnderOtherConfig]);
    expect(r.population).toMatchObject({ replayed: 0, baselineMismatch: 1 });
    expect(r.flipped).toEqual([]);
    expect(r.straightThrough.before).toEqual({ hits: 0, n: 0 });
  });

  it("a stored human-review decision that today's file would send straight through is a mismatch too", () => {
    const c = claim("C-M-REVERSE", { payout: 600_000 });
    c.verification = { ...c.verification!, recommendedPayoutCents: 300_000 };
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), [c]);
    expect(r.population).toMatchObject({ replayed: 0, baselineMismatch: 1 });
    expect(r.flippedCount).toBe(0);
  });

  it("claims without a pre-decision grade, or graded under a version with no snapshot, are not replayable", () => {
    const ungraded = claim("C-R-UNGRADED", { payout: 300_000 });
    ungraded.grades = [{ ...makeGrade("final", AT, 99, "A") }];
    const orphan = claim("C-R-ORPHAN", { payout: 300_000 });
    orphan.grades[0].charterVersion = "0.9.0";
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), [ungraded, orphan, claim("C-R-OK", { payout: 300_000 })]);
    expect(r.population).toEqual({ claims: 3, replayed: 1, notReplayable: 2, baselineMismatch: 0 });
    expect(flippedIds(r)).toEqual(["C-R-OK"]);
    expect(r.notes.join(" ")).toContain("2 claims could not be replayed (1 without a pre-decision grade, 1 graded under a charter version with no stored snapshot).");
  });

  it("a claim file the routing rules cannot read is left out without stopping the run, and a malformed stored routing is a mismatch", () => {
    const broken = claim("C-R-BROKEN", { payout: 300_000 });
    (broken.verification as unknown as { fraudSignals: unknown }).fraudSignals = undefined;
    const oddReasons = claim("C-R-ODD", { payout: 300_000 });
    (oddReasons.grades[0].routing as unknown as { reasons: unknown }).reasons = "straight through";
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), [broken, oddReasons, claim("C-R-FINE", { payout: 300_000 })]);
    expect(r.population).toEqual({ claims: 3, replayed: 1, notReplayable: 1, baselineMismatch: 1 });
    expect(flippedIds(r)).toEqual(["C-R-FINE"]);
    expect(r.straightThrough).toEqual({ before: { hits: 1, n: 1 }, after: { hits: 0, n: 1 } });
    expect(r.notes.join(" ")).toContain("1 claim could not be replayed (1 whose stored file the routing rules could not read).");
  });

  it("checks reproduction under the claim's own charter version and measures 'before' under the active one", () => {
    const v11 = applyCharterChange(CHARTER, { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 }, { at: AT });
    const charters = new Map([[CHARTER.version, CHARTER], [v11.version, v11]]);
    const claims = [
      claim("C-V-OLD-4000", { payout: 400_000 }), // straight-through under 1.0.0; today's limit of $2,500 would gate it
      claim("C-V-OLD-2000", { payout: 200_000 }), // straight-through then and now
      claim("C-V-NEW-2000", { payout: 200_000, charter: v11 }),
      claim("C-V-NEW-1000", { payout: 100_000, charter: v11 }),
    ];
    expect(gradedVersions(claims)).toEqual(["1.0.0", "1.1.0"]);
    const r = run(whatIf("routing.autoApproveLimitCents", 150_000), claims, { active: v11, charters });
    expect(r.charterVersion).toBe("1.1.0");
    expect(r.population).toEqual({ claims: 4, replayed: 4, notReplayable: 0, baselineMismatch: 0 });
    expect(r.straightThrough).toEqual({ before: { hits: 3, n: 4 }, after: { hits: 1, n: 4 } });
    expect(flippedIds(r)).toEqual(["C-V-NEW-2000", "C-V-OLD-2000"]);
    expect(r.flipped.map((f) => f.charterVersion)).toEqual(["1.1.0", "1.0.0"]);
    expect(r.change).toMatchObject({ from: 250_000, to: 150_000 });

    // Without the 1.0.0 snapshot the two older claims cannot be checked, so they are not replayed at all.
    const partial = run(whatIf("routing.autoApproveLimitCents", 150_000), claims, { active: v11, charters: new Map([[v11.version, v11]]) });
    expect(partial.population).toEqual({ claims: 4, replayed: 2, notReplayable: 2, baselineMismatch: 0 });
    expect(flippedIds(partial)).toEqual(["C-V-NEW-2000"]);
  });
});

describe("computeProvingRun: payee and gate checks", () => {
  it("a claim with a payee blocker never counts as straight-through before, so it cannot flip", () => {
    const claims = [
      claim("C-P-OTHER-EMAIL", { payout: 300_000, email: "someone.else@example.com" }),
      claim("C-P-NO-POLICY", { payout: 300_000, policyNumber: "POL-UNKNOWN" }),
      claim("C-P-OK", { payout: 300_000 }),
    ];
    expect(claims[0].grades[0].routing).toMatchObject({ decision: "human_review", reasons: ["Claimant email differs from the policyholder email on file — payee unverified"] });
    expect(claims[1].grades[0].routing.reasons).toEqual(["No policyholder email on file to verify the claimant's email against — payee unverified"]);
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), claims);
    expect(r.population.replayed).toBe(3);
    expect(r.straightThrough.before).toEqual({ hits: 1, n: 3 });
    expect(flippedIds(r)).toEqual(["C-P-OK"]);
  });

  it("looks the policy up by number without regard to case or padding, as the policy book does", () => {
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), [claim("C-P-CASE", { payout: 300_000 })], { policies: [{ policyNumber: "  pol-1 ", holderEmail: HOLDER }] });
    expect(r.population).toMatchObject({ replayed: 1, baselineMismatch: 0 });
    expect(flippedIds(r)).toEqual(["C-P-CASE"]);
  });

  it("applies the review gate's own hard checks: a grade that says straight-through is not enough", () => {
    // A blank gap entry has no label for the grade's routing reasons, but the gate still refuses straight-through.
    const gated = claim("C-GATE", { payout: 300_000, missing: ["   "] });
    expect(gated.grades[0].routing.decision).toBe("straight_through");
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), [gated, claim("C-GATE-OK", { payout: 300_000 })]);
    expect(r.population.replayed).toBe(2);
    expect(r.straightThrough.before).toEqual({ hits: 1, n: 2 });
    expect(flippedIds(r)).toEqual(["C-GATE-OK"]);
  });

  it("with the operator in always_human mode nothing is straight-through, so nothing flips, and the run says why", () => {
    const operator: RoutingPolicy = { ...DEFAULT_ROUTING, mode: "always_human" };
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), [claim("C-AH", { payout: 300_000, operator })], { operator });
    expect(r.measurable).toBe(true);
    expect(r.straightThrough.before).toEqual({ hits: 0, n: 1 });
    expect(r.flipped).toEqual([]);
    expect(r.notes.join(" ")).toContain("always_human");
  });
});

/* ───────────────────────────── Honesty of the result ───────────────────────────── */

describe("computeProvingRun: what the result says about itself", () => {
  it("is pure: frozen inputs are accepted and left deep-equal", () => {
    const claims = [claim("C-PURE-1", { payout: 300_000 }), claim("C-PURE-2", { fraud: 0.2 }), claim("C-PURE-3", { payout: 600_000 })];
    const amd = amendment("AMD-X-001", { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 }, ["C-PURE-1"]);
    const given = input({ kind: "amendment", amendmentId: amd.id }, claims, { amendment: amd, active: structuredClone(CHARTER) });
    const before = structuredClone({ ...given, charters: [...given.charters.entries()] });
    deepFreeze(given);
    const first = computeProvingRun(given);
    const second = computeProvingRun(given);
    expect({ ...given, charters: [...given.charters.entries()] }).toEqual(before);
    expect(given.active.version).toBe("1.0.0");
    expect(given.active.nodes.find((n) => n.id === "grade")?.controls.map((c) => c.id)).toEqual(["CTRL-RISK-ROUTING"]);
    expect("thresholds" in given.active).toBe(false);
    expect(second).toEqual(first);
    // The result shares no object with its inputs.
    expect(first.scenario).not.toBe(given.scenario);
    expect(first.change).not.toBe(amd.change);
  });

  it("says that no flip is not evidence of safety, and always carries the sample-size note below 30", () => {
    const r = run(whatIf("routing.maxFraudScore", 0.1), [claim("C-H-1", { fraud: 0 }), claim("C-H-2", { fraud: 0.05 })]);
    expect(r.flippedCount).toBe(0);
    const notes = r.notes.join(" ");
    expect(notes).toContain("No replayed claim changes routing. That is not evidence the change is safe");
    expect(notes).toContain("Small sample: 2 claims replayed.");
    expect(notes).toContain("Replays routing only");
    expect(notes).toContain("assumes the operator routing config is unchanged since grading");
  });

  it("drops the small-sample note from 30 replayed claims", () => {
    const claims = Array.from({ length: 30 }, (_, i) => claim(`C-BIG-${String(i).padStart(2, "0")}`, { payout: i < 6 ? 300_000 : 100_000 }));
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), claims);
    expect(r.straightThrough).toEqual({ before: { hits: 30, n: 30 }, after: { hits: 24, n: 30 } });
    expect(r.notes.join(" ")).not.toContain("Small sample");
  });

  it("reports the synthetic share of the replayed claims and how many scores came from a live model", () => {
    const claims = [
      claim("C-S-1", { payout: 300_000, scenario: "cohort:A:clean-auto" }),
      claim("C-S-2", { payout: 300_000, scenario: "cohort:B:clean-auto", mode: "llm" }),
      claim("C-S-3", { payout: 300_000, scenario: "clean-auto" }),
    ];
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), claims);
    expect(r.synthetic).toEqual({ hits: 2, n: 3 });
    const notes = r.notes.join(" ");
    expect(notes).toContain("2 of 3 replayed claims are synthetic (Proving Cohort)");
    expect(notes).toContain("1 replayed claim was graded in live model mode");
  });

  it("an empty store is measurable but says it proves nothing", () => {
    const r = run(whatIf("routing.autoApproveLimitCents", 250_000), []);
    expect(r).toMatchObject({ measurable: true, flippedCount: 0, population: { claims: 0, replayed: 0, notReplayable: 0, baselineMismatch: 0 } });
    expect(r.notes.join(" ")).toContain("No claim in the store could be replayed, so this run says nothing about the change.");
    expect(r.notes.join(" ")).not.toContain("not evidence the change is safe");
  });
});

/* ───────────────────────────── The what-if form ───────────────────────────── */

describe("parseWhatIfQuery", () => {
  it("is 'none' with no parameters, so the page shows the empty form", () => {
    expect(parseWhatIfQuery({})).toEqual({ status: "none" });
    expect(parseWhatIfQuery({ key: " ", value: "" })).toEqual({ status: "none" });
  });

  it("reads the limit in dollars as integer cents, and the two scores as typed", () => {
    expect(parseWhatIfQuery({ key: "routing.autoApproveLimitCents", value: "2500" })).toEqual({ status: "ok", key: "routing.autoApproveLimitCents", to: 250_000, raw: "2500" });
    expect(parseWhatIfQuery({ key: "routing.autoApproveLimitCents", value: "$2,500.50" })).toMatchObject({ status: "ok", to: 250_050 });
    expect(parseWhatIfQuery({ key: "routing.autoApproveLimitCents", value: "19.99" })).toMatchObject({ status: "ok", to: 1_999 });
    expect(parseWhatIfQuery({ key: "routing.maxFraudScore", value: "0.10" })).toMatchObject({ status: "ok", to: 0.1 });
    expect(parseWhatIfQuery({ key: "routing.maxFraudScore", value: ".1" })).toMatchObject({ status: "ok", to: 0.1 });
    expect(parseWhatIfQuery({ key: "routing.minGradeScore", value: "90" })).toMatchObject({ status: "ok", to: 90 });
    expect(parseWhatIfQuery({ key: ["routing.minGradeScore", "x"], value: ["88", "1"] })).toMatchObject({ status: "ok", to: 88 });
  });

  it.each([
    ["an unknown key", { key: "routing.mode", value: "1" }],
    ["a key with no value", { key: "routing.maxFraudScore" }],
    ["a value with no key", { value: "0.1" }],
    ["a negative limit", { key: "routing.autoApproveLimitCents", value: "-5" }],
    ["scientific notation", { key: "routing.autoApproveLimitCents", value: "1e3" }],
    ["three decimals of dollars", { key: "routing.autoApproveLimitCents", value: "10.999" }],
    ["markup", { key: "routing.autoApproveLimitCents", value: "<script>1</script>" }],
    ["a fraud score above 1", { key: "routing.maxFraudScore", value: "1.5" }],
    ["a grade above 100", { key: "routing.minGradeScore", value: "101" }],
    ["words", { key: "routing.minGradeScore", value: "ninety" }],
    ["an over-long value", { key: "routing.minGradeScore", value: "9".repeat(40) }],
  ])("reports %s as invalid without producing a number", (_name, params) => {
    const parsed = parseWhatIfQuery(params);
    expect(parsed.status).toBe("invalid");
    expect(parsed).not.toHaveProperty("to");
  });

  it("round-trips the value a person would type", () => {
    expect(whatIfInputValue("routing.autoApproveLimitCents", 250_000)).toBe("2500");
    expect(whatIfInputValue("routing.autoApproveLimitCents", 250_050)).toBe("2500.50");
    expect(whatIfInputValue("routing.maxFraudScore", 0.1)).toBe("0.1");
    for (const [key, value] of [["routing.autoApproveLimitCents", 199_999], ["routing.minGradeScore", 90], ["routing.maxFraudScore", 0.15]] as const) {
      expect(parseWhatIfQuery({ key, value: whatIfInputValue(key, value) })).toMatchObject({ status: "ok", to: value });
    }
  });
});

describe("assertTightening", () => {
  it("returns the value in force for a tighter value and throws ValidationError for equal, looser and out-of-range ones", () => {
    expect(assertTightening("routing.autoApproveLimitCents", 250_000, DEFAULT_ROUTING, CHARTER, AT)).toEqual({ from: 500_000, to: 250_000 });
    expect(assertTightening("routing.minGradeScore", 90, DEFAULT_ROUTING, CHARTER, AT)).toEqual({ from: 85, to: 90 });
    for (const [key, to] of [
      ["routing.autoApproveLimitCents", 500_000],
      ["routing.autoApproveLimitCents", 500_001],
      ["routing.maxFraudScore", 0.25],
      ["routing.maxFraudScore", 0.9],
      ["routing.minGradeScore", 85],
      ["routing.minGradeScore", 10],
      ["routing.autoApproveLimitCents", -1],
      ["routing.autoApproveLimitCents", 100.5],
      ["routing.minGradeScore", 150],
      ["routing.maxFraudScore", Number.NaN],
    ] as const) {
      expect(() => assertTightening(key, to, DEFAULT_ROUTING, CHARTER, AT), `${key} → ${to}`).toThrow(ValidationError);
    }
    expect(() => assertTightening("routing.mode" as RoutingThresholdKey, 1, DEFAULT_ROUTING, CHARTER, AT)).toThrow(ValidationError);
  });
});

describe("stored runs", () => {
  const stored = (id: string, at: string, scenario: ProvingScenario): ProvingRun => ({ id, at, requestedBy: "r", ...run(whatIf("routing.autoApproveLimitCents", 250_000), []), scenario });

  it("orders by run number, newest first, whatever the clocks say", () => {
    const runs = [stored("PRV-002", "2027-01-01T00:00:00.000Z", whatIf("routing.minGradeScore", 90)), stored("PRV-010", "2026-01-01T00:00:00.000Z", whatIf("routing.minGradeScore", 90)), stored("PRV-001", AT, whatIf("routing.minGradeScore", 90))];
    expect(sortRunsNewestFirst(runs).map((r) => r.id)).toEqual(["PRV-010", "PRV-002", "PRV-001"]);
    expect(runs.map((r) => r.id)).toEqual(["PRV-002", "PRV-010", "PRV-001"]);
  });

  it("finds the latest run for an amendment: one that replayed it, or the what-if it was filed with", () => {
    const runs = [
      stored("PRV-001", AT, whatIf("routing.autoApproveLimitCents", 250_000)),
      stored("PRV-002", AT, { kind: "amendment", amendmentId: "AMD-A-001" }),
      stored("PRV-003", AT, { kind: "amendment", amendmentId: "AMD-B-001" }),
      stored("PRV-004", AT, { kind: "amendment", amendmentId: "AMD-A-001" }),
    ];
    expect(latestRunForAmendment(runs, { id: "AMD-A-001" })?.id).toBe("PRV-004");
    expect(latestRunForAmendment(runs, { id: "AMD-WIF.AUTO_APPROVE_LIMIT-001", provingRunId: "PRV-001" })?.id).toBe("PRV-001");
    expect(latestRunForAmendment(runs, { id: "AMD-C-001" })).toBeUndefined();
    expect(latestRunForAmendment([], { id: "AMD-A-001", provingRunId: "PRV-009" })).toBeUndefined();
  });
});

/* ───────────────────────────── Actions on a real store ───────────────────────────── */

async function seeded(): Promise<{ deps: InsightDeps; meridian: ReturnType<typeof makeInsightDeps>["meridian"]; straight: ClaimRecord; gated: ClaimRecord }> {
  const { meridian, deps } = makeInsightDeps();
  const straight = await meridian.submitClaim(scenarioSubmission("clean-auto", TEST_NOW));
  const gated = await meridian.submitClaim(scenarioSubmission("water-damage-home", TEST_NOW));
  expect(straight.review?.straightThrough).toBeDefined();
  expect(gated.status).toBe("awaiting_human");
  return { meridian, deps, straight, gated };
}

const actions = async (deps: InsightDeps) => (await deps.ledger.list()).map((e) => e.action);
const LIMIT = "routing.autoApproveLimitCents" as const;

describe("runProvingRun", () => {
  it("stores one run and appends exactly one event holding counts and ids only", async () => {
    const { deps, straight } = await seeded();
    const eventsBefore = (await deps.ledger.list()).length;

    const stored = await runProvingRun(deps, whatIf(LIMIT, 250_000), "  owner.kim ");

    expect(stored.id).toBe("PRV-001");
    expect(stored.requestedBy).toBe("owner.kim");
    expect(stored.at).toBe(TEST_NOW.toISOString());
    expect(stored).toMatchObject({ measurable: true, charterVersion: "1.0.0", flippedCount: 1, population: { claims: 2, replayed: 2, notReplayable: 0, baselineMismatch: 0 } });
    expect(stored.straightThrough).toEqual({ before: { hits: 1, n: 2 }, after: { hits: 0, n: 2 } });
    expect(stored.flipped).toEqual([
      { claimId: straight.id, charterVersion: "1.0.0", addedReasons: ["Payout $2,680.00 exceeds straight-through limit $2,500.00"], payoutCents: 268_000, fraudScore: 0, gradeScore: stored.flipped[0].gradeScore },
    ]);
    expect(await deps.db.collection<ProvingRun>("proving_runs").list()).toEqual([stored]);

    const events = await deps.ledger.list();
    expect(events).toHaveLength(eventsBefore + 1);
    const event = events.at(-1)!;
    expect(event).toMatchObject({ action: "charter.proving_run.completed", category: "workflow", mode: "system", actor: { type: "human", id: "owner.kim" }, ts: TEST_NOW.toISOString() });
    expect(event.claimId).toBeUndefined();
    expect(event.detail).toEqual({
      provingRunId: "PRV-001",
      scenario: "what_if",
      changeKind: "adjust_threshold",
      thresholdKey: LIMIT,
      from: 500_000,
      to: 250_000,
      charterVersion: "1.0.0",
      measurable: true,
      claims: 2,
      replayed: 2,
      notReplayable: 0,
      baselineMismatch: 0,
      straightThroughBefore: 1,
      straightThroughAfter: 0,
      flipped: 1,
      syntheticReplayed: 0,
    });
    // Counts, booleans and identifier-shaped strings only: no reasons, no notes, no claim text.
    for (const [key, value] of Object.entries(event.detail)) {
      expect(["number", "boolean", "string"], key).toContain(typeof value);
      if (typeof value === "string") expect(value, key).toMatch(/^[A-Za-z0-9_.-]{1,64}$/);
    }
    expect(JSON.stringify(event.detail)).not.toMatch(/exceeds|Payout|reason|note/i);
    expect((await deps.ledger.verify()).ok).toBe(true);
  });

  it("leaves the active charter, the charters collection and every claim byte-identical", async () => {
    const { meridian, deps } = await seeded();
    await meridian.getCharter();
    const snapshot = async () => ({
      active: JSON.stringify(await meridian.getCharter()),
      charters: JSON.stringify(await deps.db.collection("charters").list()),
      claims: JSON.stringify(await deps.db.collection("claims").list()),
      amendments: JSON.stringify(await deps.db.collection("amendments").list()),
      calibrations: JSON.stringify(await deps.db.collection("calibrations").list()),
    });
    const before = await snapshot();
    await runProvingRun(deps, whatIf(LIMIT, 250_000), "owner.kim");
    await runProvingRun(deps, whatIf("routing.maxFraudScore", 0.1), "owner.kim");
    await runProvingRun(deps, whatIf("routing.minGradeScore", 100), "owner.kim");
    expect(await snapshot()).toEqual(before);
    expect((await meridian.routingInForce()).effective).toEqual((await meridian.routingInForce()).operator);
    expect((await listProvingRuns(deps)).map((r) => r.id)).toEqual(["PRV-003", "PRV-002", "PRV-001"]);
  });

  it("records a not-measurable run for an add_control amendment, with a code instead of text in the ledger", async () => {
    const { meridian, deps, gated } = await seeded();
    await meridian.recordHumanReview(gated.id, { reviewer: "adjuster.lee", decision: "adjust", approvedPayoutCents: 1_620_000, notes: "Removed betterment.", reasonCode: "BETTERMENT_REMOVED" });
    const [proposal] = await meridian.listAmendments();
    expect(proposal.id).toBe("AMD-BETTERMENT_REMOVED-001");

    const stored = await runProvingRun(deps, { kind: "amendment", amendmentId: proposal.id }, "owner.kim");
    expect(stored).toMatchObject({ measurable: false, flipped: [], flippedCount: 0 });
    expect(stored.notMeasurableReason).toContain(NOT_MEASURABLE.noEvaluator);
    const event = (await deps.ledger.list()).at(-1)!;
    expect(event.detail).toEqual({ provingRunId: "PRV-001", scenario: "amendment", proposalId: proposal.id, changeKind: "add_control", charterVersion: "1.0.0", measurable: false, notMeasurable: "no_evaluator", claims: 2 });
    expect((await meridian.listAmendments())[0]).toEqual(proposal);
  });

  it("refuses an unknown amendment (404), a resolved one (409) and bad input (400), writing nothing", async () => {
    const { meridian, deps, gated } = await seeded();
    await meridian.recordHumanReview(gated.id, { reviewer: "adjuster.lee", decision: "adjust", approvedPayoutCents: 1_620_000, notes: "Removed betterment.", reasonCode: "BETTERMENT_REMOVED" });
    const [proposal] = await meridian.listAmendments();
    await meridian.resolveAmendment(proposal.id, "rejected", "owner.kim");
    const eventsBefore = await actions(deps);

    await expect(runProvingRun(deps, { kind: "amendment", amendmentId: "AMD-NOPE-001" }, "owner.kim")).rejects.toBeInstanceOf(NotFoundError);
    await expect(runProvingRun(deps, { kind: "amendment", amendmentId: proposal.id }, "owner.kim")).rejects.toBeInstanceOf(ConflictError);
    await expect(runProvingRun(deps, whatIf(LIMIT, 250_000), "   ")).rejects.toBeInstanceOf(ValidationError);
    await expect(runProvingRun(deps, whatIf(LIMIT, 250_000), undefined as unknown as string)).rejects.toBeInstanceOf(ValidationError);
    await expect(runProvingRun(deps, whatIf("routing.mode" as RoutingThresholdKey, 1), "owner.kim")).rejects.toBeInstanceOf(ValidationError);
    await expect(runProvingRun(deps, whatIf(LIMIT, Number.NaN), "owner.kim")).rejects.toBeInstanceOf(ValidationError);
    await expect(runProvingRun(deps, whatIf(LIMIT, -100), "owner.kim")).rejects.toBeInstanceOf(ValidationError);
    await expect(runProvingRun(deps, whatIf("routing.maxFraudScore", 7), "owner.kim")).rejects.toBeInstanceOf(ValidationError);
    await expect(runProvingRun(deps, { kind: "amendment", amendmentId: "" }, "owner.kim")).rejects.toBeInstanceOf(ValidationError);
    await expect(runProvingRun(deps, null as unknown as ProvingScenario, "owner.kim")).rejects.toBeInstanceOf(ValidationError);

    expect(await listProvingRuns(deps)).toEqual([]);
    expect(await actions(deps)).toEqual(eventsBefore);
  });
});

describe("proposeThresholdAmendment", () => {
  it("files a proposed impact-study amendment with an AMD-WIF id, the run it was filed with, and one audit event", async () => {
    const { meridian, deps } = await seeded();
    const proving = await runProvingRun(deps, whatIf(LIMIT, 250_000), "owner.kim");

    const filed = await proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: " owner.kim ", provingRunId: proving.id });

    expect(filed.id).toBe("AMD-WIF.AUTO_APPROVE_LIMIT-001");
    expect(filed.id).toMatch(/^AMD-WIF\.[A-Z_]+-\d{3}$/);
    expect(filed).toMatchObject({ source: "impact_study", status: "proposed", targetNode: "grade", evidenceClaimIds: [], provingRunId: "PRV-001", createdAt: TEST_NOW.toISOString() });
    expect(filed.change).toEqual({ kind: "adjust_threshold", key: LIMIT, from: 500_000, to: 250_000 });
    expect(filed.description).toContain("$5,000.00 → $2,500.00");
    expect(filed.description).toContain("Proving run PRV-001 replayed 2 of 2 claims against charter v1.0.0: 1 of 1 straight-through claim would have been routed to a person");
    expect(filed.description).toContain("not what a reviewer would have decided");
    expect(await meridian.listAmendments()).toEqual([filed]);

    const event = (await deps.ledger.list()).at(-1)!;
    expect(event).toMatchObject({ action: "charter.amendment.created", category: "workflow", mode: "human", actor: { type: "human", id: "owner.kim" }, ts: TEST_NOW.toISOString() });
    expect(event.detail).toMatchObject({ proposalId: filed.id, origin: "impact_study", changeKind: "adjust_threshold", thresholdKey: LIMIT, from: 500_000, to: 250_000, evidenceClaims: 0, provingRunId: "PRV-001", charterVersion: "1.0.0" });
    // Filing proposes; it publishes nothing.
    expect((await meridian.getCharter()).version).toBe("1.0.0");
    expect((await meridian.routingInForce()).effective.autoApproveLimitCents).toBe(500_000);
  });

  it("gives each key its own id family and counts within it", async () => {
    const { deps } = makeInsightDeps();
    const ids = [];
    ids.push((await proposeThresholdAmendment(deps, { key: LIMIT, to: 400_000, proposedBy: "a" })).id);
    ids.push((await proposeThresholdAmendment(deps, { key: LIMIT, to: 300_000, proposedBy: "a" })).id);
    ids.push((await proposeThresholdAmendment(deps, { key: "routing.maxFraudScore", to: 0.1, proposedBy: "a" })).id);
    ids.push((await proposeThresholdAmendment(deps, { key: "routing.minGradeScore", to: 90, proposedBy: "a" })).id);
    expect(ids).toEqual(["AMD-WIF.AUTO_APPROVE_LIMIT-001", "AMD-WIF.AUTO_APPROVE_LIMIT-002", "AMD-WIF.MAX_FRAUD_SCORE-001", "AMD-WIF.MIN_GRADE_SCORE-001"]);
    for (const id of ids) expect(id).toMatch(/^AMD-WIF\.[A-Z_]+-\d{3}$/);
    const withoutRun = (await deps.db.collection<CharterAmendment>("amendments").get(ids[0]))!;
    expect(withoutRun.provingRunId).toBeUndefined();
    expect(withoutRun.description).toContain("No proving run was filed with this proposal");
  });

  it.each([
    ["an equal limit", LIMIT, 500_000],
    ["a looser limit", LIMIT, 750_000],
    ["an equal fraud ceiling", "routing.maxFraudScore", 0.25],
    ["a looser fraud ceiling", "routing.maxFraudScore", 0.6],
    ["an equal minimum grade", "routing.minGradeScore", 85],
    ["a looser minimum grade", "routing.minGradeScore", 50],
    ["an out-of-range fraud ceiling", "routing.maxFraudScore", -0.2],
    ["fractional cents", LIMIT, 1000.5],
    ["NaN", LIMIT, Number.NaN],
  ] as const)("rejects %s with ValidationError and files nothing", async (_name, key, to) => {
    const { deps } = makeInsightDeps();
    await expect(proposeThresholdAmendment(deps, { key, to, proposedBy: "owner.kim" })).rejects.toBeInstanceOf(ValidationError);
    expect(await deps.db.collection("amendments").list()).toEqual([]);
    expect(await deps.ledger.list()).toEqual([]);
  });

  it("requires a proposer and a known key", async () => {
    const { deps } = makeInsightDeps();
    for (const proposedBy of ["", "   ", undefined as unknown as string, 7 as unknown as string, "x".repeat(121)]) {
      await expect(proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy })).rejects.toBeInstanceOf(ValidationError);
    }
    await expect(proposeThresholdAmendment(deps, { key: "routing.mode" as RoutingThresholdKey, to: 1, proposedBy: "owner.kim" })).rejects.toBeInstanceOf(ValidationError);
    await expect(proposeThresholdAmendment(deps, undefined as never)).rejects.toBeInstanceOf(ValidationError);
    expect(await deps.db.collection("amendments").list()).toEqual([]);
  });

  it("tightening is judged against the routing in force, including an accepted charter threshold", async () => {
    const { meridian, deps } = makeInsightDeps();
    const first = await proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim" });
    await meridian.resolveAmendment(first.id, "accepted", "governance.lead");
    expect((await meridian.routingInForce()).effective.autoApproveLimitCents).toBe(250_000);
    // $4,000 is below the operator's $5,000 but would loosen the governed $2,500.
    await expect(proposeThresholdAmendment(deps, { key: LIMIT, to: 400_000, proposedBy: "owner.kim" })).rejects.toBeInstanceOf(ValidationError);
    await expect(proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim" })).rejects.toBeInstanceOf(ValidationError);
    const next = await proposeThresholdAmendment(deps, { key: LIMIT, to: 100_000, proposedBy: "owner.kim" });
    expect(next.change).toEqual({ kind: "adjust_threshold", key: LIMIT, from: 250_000, to: 100_000 });
    expect(next.id).toBe("AMD-WIF.AUTO_APPROVE_LIMIT-002");
  });

  it("checks the proving run it is filed with: it must exist, match the change and be current", async () => {
    const { meridian, deps } = await seeded();
    const proving = await runProvingRun(deps, whatIf(LIMIT, 250_000), "owner.kim");
    await expect(proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim", provingRunId: "PRV-999" })).rejects.toBeInstanceOf(NotFoundError);
    await expect(proposeThresholdAmendment(deps, { key: LIMIT, to: 200_000, proposedBy: "owner.kim", provingRunId: proving.id })).rejects.toBeInstanceOf(ValidationError);
    await expect(proposeThresholdAmendment(deps, { key: "routing.maxFraudScore", to: 0.1, proposedBy: "owner.kim", provingRunId: proving.id })).rejects.toBeInstanceOf(ValidationError);
    expect(await meridian.listAmendments()).toEqual([]);

    // The charter moves on (another threshold), so the run no longer describes the active version.
    const other = await proposeThresholdAmendment(deps, { key: "routing.minGradeScore", to: 90, proposedBy: "owner.kim" });
    await meridian.resolveAmendment(other.id, "accepted", "governance.lead");
    await expect(proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim", provingRunId: proving.id })).rejects.toBeInstanceOf(ConflictError);
  });

  it("refuses a second open proposal for the same change (409) but allows it again once the first is rejected", async () => {
    const { meridian, deps } = makeInsightDeps();
    const first = await proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim" });
    await expect(proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "someone.else" })).rejects.toBeInstanceOf(ConflictError);
    await meridian.resolveAmendment(first.id, "rejected", "governance.lead");
    expect((await proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim" })).id).toBe("AMD-WIF.AUTO_APPROVE_LIMIT-002");
  });

  it("runs under the governance lock: it waits for the holder, and concurrent identical filings yield one amendment", async () => {
    const { deps } = makeInsightDeps();
    let release!: () => void;
    const held = withGovernanceLock(deps.db, () => new Promise<void>((resolve) => (release = resolve)));
    let settled = false;
    const pending = proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim" }).finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(settled).toBe(false);
    expect(await deps.db.collection("amendments").list()).toEqual([]);
    release();
    await held;
    expect((await pending).id).toBe("AMD-WIF.AUTO_APPROVE_LIMIT-001");

    const results = await Promise.allSettled(Array.from({ length: 4 }, () => proposeThresholdAmendment(deps, { key: "routing.maxFraudScore", to: 0.1, proposedBy: "owner.kim" })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ConflictError);
    expect((await deps.db.collection<CharterAmendment>("amendments").list()).map((a) => a.id).sort()).toEqual(["AMD-WIF.AUTO_APPROVE_LIMIT-001", "AMD-WIF.MAX_FRAUD_SCORE-001"]);
    expect((await deps.ledger.verify()).ok).toBe(true);
  });
});

describe("amendment ids of the impact-study origin", () => {
  it("are not matched by amendmentReasonCode, whatever the key", () => {
    for (const key of THRESHOLD_KEYS) expect(amendmentReasonCode({ id: `AMD-WIF.${THRESHOLD_META[key].idSegment}-001` })).toBeUndefined();
    expect(amendmentReasonCode({ id: "AMD-BETTERMENT_REMOVED-001" })).toBe("BETTERMENT_REMOVED");
    expect(amendmentReasonCode({ id: "AMD-WIF_AUTO_APPROVE_LIMIT-001" })).toBe("WIF_AUTO_APPROVE_LIMIT");
  });

  it("a later reviewer correction never merges into an impact-study amendment, even with a look-alike reason code", async () => {
    const { meridian, deps } = makeInsightDeps();
    const filed = await proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim" });
    const codes = ["WIF.AUTO_APPROVE_LIMIT", "WIF", "AUTO_APPROVE_LIMIT", "amd-wif.auto_approve_limit-001"];
    for (const reasonCode of codes) {
      const claimRecord = await meridian.submitClaim(scenarioSubmission("water-damage-home", TEST_NOW));
      expect(claimRecord.status).toBe("awaiting_human");
      const payout = claimRecord.verification!.recommendedPayoutCents;
      await meridian.recordHumanReview(claimRecord.id, { reviewer: "adjuster.lee", decision: "adjust", approvedPayoutCents: Math.round(payout * 0.8), notes: "Scope reduced.", reasonCode });
    }
    const amendments = await meridian.listAmendments();
    const impact = amendments.find((a) => a.id === filed.id)!;
    expect(impact).toEqual(filed);
    expect(impact.evidenceClaimIds).toEqual([]);
    const fromCorrections = amendments.filter((a) => a.id !== filed.id);
    expect(fromCorrections.map((a) => a.id).sort()).toEqual(["AMD-AMD_WIF_AUTO_APPROVE_LIMIT_001-001", "AMD-AUTO_APPROVE_LIMIT-001", "AMD-WIF-001", "AMD-WIF_AUTO_APPROVE_LIMIT-001"]);
    for (const a of fromCorrections) {
      expect(a.source).toBe("human_correction");
      expect(a.evidenceClaimIds).toHaveLength(1);
      expect(a.id).not.toContain(".");
    }
  });
});

describe("citeProvingRun", () => {
  it("does nothing at all when no proving run is on file: no event, and the charter store is not even read into being", async () => {
    const { deps } = makeInsightDeps();
    await deps.db.collection<CharterAmendment>("amendments").upsert(amendment("AMD-A-001", { kind: "adjust_threshold", key: LIMIT, from: 500_000, to: 250_000 }));
    await expect(citeProvingRun(deps, "AMD-A-001", "owner.kim")).resolves.toBeUndefined();
    await expect(citeProvingRun(deps, "AMD-UNKNOWN-001", "owner.kim")).resolves.toBeUndefined();
    expect(await deps.ledger.list()).toEqual([]);
    expect(await deps.db.collection("charters").size()).toBe(0);
  });

  it("accepting an amendment with a run on file leaves charter.amendment.proving_cited just before the resolution", async () => {
    const { meridian, deps } = await seeded();
    const proving = await runProvingRun(deps, whatIf(LIMIT, 250_000), "owner.kim");
    const filed = await proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim", provingRunId: proving.id });
    const before = (await deps.ledger.list()).length;

    await meridian.resolveAmendment(filed.id, "accepted", "governance.lead");

    const added = (await deps.ledger.list()).slice(before);
    expect(added.map((e) => e.action)).toEqual(["charter.amendment.proving_cited", "charter.amendment.resolved", "charter.version.bumped"]);
    expect(added[0]).toMatchObject({ category: "decision", mode: "human", actor: { type: "human", id: "governance.lead" }, ts: TEST_NOW.toISOString() });
    expect(added[0].detail).toEqual({
      proposalId: filed.id,
      provingRunId: "PRV-001",
      scenario: "what_if",
      charterVersion: "1.0.0",
      measurable: true,
      claims: 2,
      replayed: 2,
      notReplayable: 0,
      baselineMismatch: 0,
      straightThroughBefore: 1,
      straightThroughAfter: 0,
      flipped: 1,
    });
    expect((await meridian.getCharter()).version).toBe("1.1.0");
    expect((await deps.ledger.verify()).ok).toBe(true);
  });

  it("cites the newest run that replayed the amendment itself, including a not-measurable one", async () => {
    const { meridian, deps, gated } = await seeded();
    await meridian.recordHumanReview(gated.id, { reviewer: "adjuster.lee", decision: "adjust", approvedPayoutCents: 1_620_000, notes: "Removed betterment.", reasonCode: "BETTERMENT_REMOVED" });
    const [proposal] = await meridian.listAmendments();
    await runProvingRun(deps, { kind: "amendment", amendmentId: proposal.id }, "owner.kim");
    await runProvingRun(deps, whatIf(LIMIT, 250_000), "owner.kim");
    const latest = await runProvingRun(deps, { kind: "amendment", amendmentId: proposal.id }, "owner.kim");
    expect(latest.id).toBe("PRV-003");

    await meridian.resolveAmendment(proposal.id, "accepted", "governance.lead");

    const cited = (await deps.ledger.list()).filter((e) => e.action === "charter.amendment.proving_cited");
    expect(cited).toHaveLength(1);
    expect(cited[0].detail).toEqual({ proposalId: proposal.id, provingRunId: "PRV-003", scenario: "amendment", charterVersion: "1.0.0", measurable: false, claims: 2 });
  });

  it("does not cite on rejection, without a run for this amendment, or when the only run is from an earlier charter version", async () => {
    const { meridian, deps } = makeInsightDeps();
    const a = await proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim" });
    const b = await proposeThresholdAmendment(deps, { key: "routing.maxFraudScore", to: 0.1, proposedBy: "owner.kim" });
    const c = await proposeThresholdAmendment(deps, { key: "routing.minGradeScore", to: 90, proposedBy: "owner.kim" });
    await runProvingRun(deps, { kind: "amendment", amendmentId: a.id }, "owner.kim");
    await runProvingRun(deps, { kind: "amendment", amendmentId: c.id }, "owner.kim");
    const cited = async () => (await deps.ledger.list()).filter((e) => e.action === "charter.amendment.proving_cited").map((e) => e.detail.proposalId);

    await meridian.resolveAmendment(a.id, "rejected", "governance.lead");
    expect(await cited()).toEqual([]);
    // b has no run of its own; accepting it bumps the charter to 1.1.0.
    await meridian.resolveAmendment(b.id, "accepted", "governance.lead");
    expect(await cited()).toEqual([]);
    // c's run was computed against 1.0.0: stale, not cited. A fresh run is.
    await citeProvingRun(deps, c.id, "governance.lead");
    expect(await cited()).toEqual([]);
    await runProvingRun(deps, { kind: "amendment", amendmentId: c.id }, "owner.kim");
    await citeProvingRun(deps, c.id, "   ");
    expect(await cited()).toEqual([]);
    await meridian.resolveAmendment(c.id, "accepted", "governance.lead");
    expect(await cited()).toEqual([c.id]);
    expect((await meridian.getCharter()).version).toBe("1.2.0");
  });

  it("cites once when the same reviewer's acceptance arrives several times at the same moment (a double submit)", async () => {
    const { meridian, deps } = await seeded();
    const proving = await runProvingRun(deps, whatIf(LIMIT, 250_000), "owner.kim");
    const filed = await proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim", provingRunId: proving.id });
    const before = (await deps.ledger.list()).length;

    const results = await Promise.allSettled(Array.from({ length: 3 }, () => meridian.resolveAmendment(filed.id, "accepted", "governance.lead")));

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ConflictError);
    expect((await deps.ledger.list()).slice(before).map((e) => e.action)).toEqual(["charter.amendment.proving_cited", "charter.amendment.resolved", "charter.version.bumped"]);
    expect((await meridian.getCharter()).version).toBe("1.1.0");
    expect((await deps.ledger.verify()).ok).toBe(true);
  });

  it("a citation belongs to the reviewer who asked: each reviewer is cited under their own name, once", async () => {
    const { deps } = makeInsightDeps();
    const a = await proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim" });
    await runProvingRun(deps, { kind: "amendment", amendmentId: a.id }, "owner.kim");
    for (const reviewer of ["governance.lead", "second.lead", "governance.lead", "second.lead"]) await citeProvingRun(deps, a.id, reviewer);
    const cited = (await deps.ledger.list()).filter((e) => e.action === "charter.amendment.proving_cited");
    expect(cited.map((e) => e.actor)).toEqual([{ type: "human", id: "governance.lead" }, { type: "human", id: "second.lead" }]);
  });

  it("two reviewers accepting at the same moment: one resolution is written, its reviewer is cited, and nobody is cited twice", async () => {
    const { meridian, deps } = await seeded();
    const proving = await runProvingRun(deps, whatIf(LIMIT, 250_000), "owner.kim");
    const filed = await proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim", provingRunId: proving.id });

    const results = await Promise.allSettled([meridian.resolveAmendment(filed.id, "accepted", "governance.lead"), meridian.resolveAmendment(filed.id, "accepted", "second.lead")]);

    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const events = await deps.ledger.list();
    const resolved = events.filter((e) => e.action === "charter.amendment.resolved");
    expect(resolved).toHaveLength(1);
    // Which of the two wins is a matter of timing; what must hold does not depend on it.
    const citedBy = events.filter((e) => e.action === "charter.amendment.proving_cited").map((e) => e.actor.id);
    expect(citedBy).toContain(resolved[0].actor.id);
    expect(new Set(citedBy).size).toBe(citedBy.length);
    for (const id of citedBy) expect(["governance.lead", "second.lead"]).toContain(id);
    const winnerCitation = events.findIndex((e) => e.action === "charter.amendment.proving_cited" && e.actor.id === resolved[0].actor.id);
    expect(winnerCitation).toBeLessThan(events.indexOf(resolved[0]));
    expect((await deps.ledger.verify()).ok).toBe(true);
  });

  it("an earlier citation of the same run by the same reviewer stands for a retried acceptance; a newer run is cited afresh", async () => {
    const { meridian, deps } = makeInsightDeps();
    const a = await proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim" });
    const first = await runProvingRun(deps, { kind: "amendment", amendmentId: a.id }, "owner.kim");
    const cited = async () => (await deps.ledger.list()).filter((e) => e.action === "charter.amendment.proving_cited").map((e) => [e.actor.id, e.detail.provingRunId]);

    // An acceptance that cited and then failed before the resolution was written (simulated by citing alone).
    await citeProvingRun(deps, a.id, "governance.lead");
    await citeProvingRun(deps, a.id, " governance.lead ");
    expect(await cited()).toEqual([["governance.lead", first.id]]);

    // A newer run is new evidence in front of the same reviewer: it is cited when the acceptance goes through.
    const second = await runProvingRun(deps, { kind: "amendment", amendmentId: a.id }, "owner.kim");
    await meridian.resolveAmendment(a.id, "accepted", "governance.lead");
    expect(await cited()).toEqual([["governance.lead", first.id], ["governance.lead", second.id]]);
    expect((await deps.ledger.list()).slice(-3).map((e) => e.action)).toEqual(["charter.amendment.proving_cited", "charter.amendment.resolved", "charter.version.bumped"]);
  });

  it("never cites an amendment that is no longer proposed, even when called directly", async () => {
    const { meridian, deps } = makeInsightDeps();
    const a = await proposeThresholdAmendment(deps, { key: LIMIT, to: 250_000, proposedBy: "owner.kim" });
    await runProvingRun(deps, { kind: "amendment", amendmentId: a.id }, "owner.kim");
    await meridian.resolveAmendment(a.id, "rejected", "governance.lead");
    // The run is current (a rejection publishes no version), but there is no acceptance left to cite it for.
    await citeProvingRun(deps, a.id, "governance.lead");
    expect((await deps.ledger.list()).filter((e) => e.action === "charter.amendment.proving_cited")).toEqual([]);
  });

  it("does not cite an acceptance that cannot be applied, so a failed acceptance leaves no citation behind", async () => {
    const { meridian, deps } = makeInsightDeps();
    const broken = amendment("AMD-BROKEN-001", { kind: "adjust_threshold", key: "routing.maxFraudScore", from: 0.25, to: 0.1 });
    await deps.db.collection<CharterAmendment>("amendments").upsert(broken);
    await runProvingRun(deps, { kind: "amendment", amendmentId: broken.id }, "owner.kim");
    // The stored change is edited to something the charter cannot apply.
    await deps.db.collection<CharterAmendment>("amendments").upsert({ ...broken, change: { kind: "adjust_threshold", key: "routing.maxFraudScore", from: 0.25, to: 9 } });
    await expect(meridian.resolveAmendment(broken.id, "accepted", "governance.lead")).rejects.toBeInstanceOf(ValidationError);
    expect(await actions(deps)).toEqual(["charter.proving_run.completed"]);
    expect((await meridian.listAmendments())[0].status).toBe("proposed");
  });
});
