/**
 * Version Cohorts (WP5): `compareVersionCohorts` over hand-built claims, Calibration Log entries, a hand-built Trace
 * Register and proving runs, plus the helpers that turn a comparison into text.
 *
 * The fixtures are deliberately small and explicit: the point of each test is which claims land in which cohort and
 * what may be printed about them, not how the pipeline produced them.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
// The helpers load the agent registry first, which must be the root of the agent import graph.
import "../helpers";
import { DEFAULT_PROCESS_CHARTER, applyCharterChange, type CharterChange } from "@/agents/assayer/charter";
import { VersionCohortsTable } from "@/components/insights/VersionCohortsTable";
import type {
  CalibrationEntry,
  CaseAttributes,
  CharterAmendment,
  ClaimRecord,
  EventLog,
  GradeReport,
  ProcessCharter,
  ProvingRun,
  StepId,
  TraceCase,
  TraceEvent,
  TraceLifecycle,
  VersionComparison,
} from "@/core/types";
import { MIN_RATE_N } from "@/insights/format";
import {
  CAVEAT_CLAIM_MIX,
  CAVEAT_NO_TEST,
  CAVEAT_SYNTHETIC,
  MIN_COHORT,
  cohortRows,
  cohortSizes,
  cohortVersionOf,
  compareVersionCohorts,
  countsOnly,
  latestPopulatedPair,
  predictionSentence,
  sharePointDifference,
  shareText,
  totalVariationDistance,
} from "@/insights/version-cohorts";

const T0 = Date.parse("2026-11-01T12:00:00.000Z");
const HOUR = 3_600_000;
const AT = new Date(T0).toISOString();

const LIMIT_CHANGE = { kind: "adjust_threshold", key: "routing.autoApproveLimitCents", from: 500_000, to: 250_000 } as const satisfies CharterChange;
const AMD = "AMD-WIF.LIMIT-001";
const V10: ProcessCharter = structuredClone(DEFAULT_PROCESS_CHARTER);
const V11: ProcessCharter = applyCharterChange(V10, LIMIT_CHANGE, { at: AT, proposalId: AMD });
const ACCEPTED: CharterAmendment = {
  id: AMD,
  createdAt: AT,
  source: "impact_study",
  title: "Lower the straight-through payout limit",
  description: "d",
  change: { ...LIMIT_CHANGE },
  evidenceClaimIds: [],
  status: "accepted",
  resolvedAt: AT,
  resolvedBy: "cohort-owner",
  provingRunId: "PRV-001",
};

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

const ATTRIBUTES: CaseAttributes = { channel: "web", lossType: "collision", lineOfBusiness: "auto", jurisdiction: "TX", routing: "human_review", outcome: "approved", fraudBand: "low", payoutBand: "1k_to_5k", synthetic: false };

type Path = "auto" | "human" | "info" | "waiting";

interface ClaimSpec {
  /** Charter versions of the pre-decision grades, oldest first; [] for a claim that was never graded. */
  graded: string[];
  runVersion?: string;
  path?: Path;
  /** Hours the claim waited at the gate before a person decided. */
  dwellHours?: number;
  /** Deviations on the final grade (when closed) or on the pre-decision grade. */
  deviations?: number;
  synthetic?: boolean;
  /** Agreement recorded in the Calibration Log for a human decision. */
  agreed?: boolean;
}

const deviation = (i: number) => ({ type: "sla_breach" as const, detail: `deviation ${i}`, severity: "warning" as const });

function grade(stage: GradeReport["stage"], charterVersion: string, deviations: number, decision: "straight_through" | "human_review"): GradeReport {
  return {
    id: `G-${stage}-${charterVersion}`,
    stage,
    gradedAt: AT,
    charterVersion,
    overallScore: 92,
    letter: "A",
    dimensions: [],
    deviations: Array.from({ length: deviations }, (_, i) => deviation(i)),
    agentScores: [],
    routing: { decision, reasons: [] },
    recommendations: [],
    narrative: "",
    mode: "simulated",
  };
}

/** Builds claims, their Trace Register events and their Calibration Log entries from compact specs. */
class Fixture {
  private n = 0;
  private seq = 0;
  readonly claims: ClaimRecord[] = [];
  readonly cases: TraceCase[] = [];
  readonly events: TraceEvent[] = [];
  readonly calibrations: CalibrationEntry[] = [];

  add(spec: ClaimSpec, times = 1): this {
    for (let i = 0; i < times; i++) this.one(spec);
    return this;
  }

  private push(caseId: string, at: number, activity: StepId, lifecycle: TraceLifecycle, resourceType: TraceEvent["resourceType"]) {
    this.seq += 1;
    this.events.push({ caseId, seq: this.seq, at: new Date(at).toISOString(), activity, lifecycle, resource: resourceType === "human" ? "adjuster-1" : "agent", resourceType });
  }

  private one(spec: ClaimSpec): void {
    this.n += 1;
    const id = `CLM-2026-${String(this.n).padStart(6, "0")}`;
    const path: Path = spec.path ?? "auto";
    const closed = path !== "waiting";
    const decision = path === "auto" ? "straight_through" : "human_review";
    const deviations = spec.deviations ?? 0;
    const grades: GradeReport[] = spec.graded.map((v) => grade("pre_decision", v, closed ? 0 : deviations, decision));
    const latest = spec.graded.at(-1);
    if (closed && latest) grades.push(grade("final", latest, deviations, decision));

    const decidedAt = new Date(T0 + (spec.dwellHours ?? 0) * HOUR).toISOString();
    const review: ClaimRecord["review"] =
      spec.graded.length === 0
        ? undefined
        : path === "auto"
          ? { requestedAt: AT, reasons: [], history: [], straightThrough: { at: AT, reasons: [] } }
          : path === "waiting"
            ? { requestedAt: AT, reasons: ["over limit"], history: [] }
            : { requestedAt: AT, reasons: ["over limit"], history: [], final: { reviewer: "adjuster-1", decision: "approve", decidedAt } };

    this.claims.push({
      id,
      createdAt: AT,
      updatedAt: AT,
      status: closed ? "closed" : "awaiting_human",
      submission: { channel: "web", ...(spec.synthetic ? { scenario: "cohort:A:case" } : {}) },
      grades,
      ...(review ? { review } : {}),
      run: { charterVersion: spec.runVersion ?? latest ?? "1.0.0", steps: [], trace: [] },
    } as unknown as ClaimRecord);

    // The register's own charterVersion is deliberately useless here: cohorts must be keyed from the claims.
    this.cases.push({ caseId: id, charterVersion: "0.0.0", closed, ledgerBacked: true, attributes: { ...ATTRIBUTES, synthetic: spec.synthetic === true, outcome: closed ? "approved" : "open" } });

    if (spec.graded.length === 0) return;
    for (const step of ["intake", "crm_open", "acknowledge", "verify", "grade"] as const) this.push(id, T0, step, "complete", "agent");
    if (path === "auto") {
      this.push(id, T0, "human_review", "complete", "system");
    } else {
      this.push(id, T0, "human_review", "suspend", "system");
      if (path === "info") this.push(id, T0 + HOUR, "human_review", "info_request", "human");
      if (path !== "waiting") this.push(id, T0 + (spec.dwellHours ?? 0) * HOUR, "human_review", "complete", "human");
    }
    if (closed) for (const step of ["decision_notice", "payment", "crm_settle", "compliance_close"] as const) this.push(id, T0 + (spec.dwellHours ?? 0) * HOUR, step, "complete", "agent");

    if (spec.agreed !== undefined) {
      this.calibrations.push({
        id: `CAL-${this.n}`,
        claimId: id,
        at: decidedAt,
        reviewer: "adjuster-1",
        agentRecommendation: { recommendation: "approve", payoutCents: 100_000 },
        humanDecision: { decision: "approve", payoutCents: 100_000 },
        agreed: spec.agreed,
        delta: "",
      });
    }
  }

  get log(): EventLog {
    return { cases: this.cases, events: this.events, degradedCaseIds: [] };
  }

  compare(from: string, to: string, runs: readonly ProvingRun[] = [], amendments: readonly CharterAmendment[] = [ACCEPTED], charter: ProcessCharter = V11): VersionComparison {
    return compareVersionCohorts(this.claims, this.calibrations, this.log, from, to, runs, { charter, amendments });
  }
}

function provingRun(overrides: Partial<ProvingRun> = {}): ProvingRun {
  return {
    id: "PRV-001",
    at: AT,
    requestedBy: "cohort-owner",
    scenario: { kind: "what_if", key: "routing.autoApproveLimitCents", to: 250_000 },
    charterVersion: "1.0.0",
    change: { ...LIMIT_CHANGE },
    measurable: true,
    population: { claims: 35, replayed: 35, notReplayable: 0, baselineMismatch: 0 },
    straightThrough: { before: { hits: 12, n: 35 }, after: { hits: 8, n: 35 } },
    flippedCount: 4,
    flipped: [],
    synthetic: { hits: 35, n: 35 },
    notes: [],
    ...overrides,
  };
}

/** Two cohorts of 35: wave A under 1.0.0 (12 straight-through), wave B under 1.1.0 (8 straight-through). */
function twoWaves(synthetic = true): Fixture {
  return new Fixture()
    .add({ graded: ["1.0.0"], path: "auto", synthetic }, 12)
    .add({ graded: ["1.0.0"], path: "human", dwellHours: 24, agreed: true, synthetic }, 18)
    .add({ graded: ["1.0.0"], path: "human", dwellHours: 48, agreed: false, deviations: 1, synthetic }, 3)
    .add({ graded: ["1.0.0"], path: "waiting", synthetic }, 2)
    .add({ graded: ["1.1.0"], path: "auto", synthetic }, 8)
    .add({ graded: ["1.1.0"], path: "human", dwellHours: 24, agreed: true, synthetic }, 22)
    .add({ graded: ["1.1.0"], path: "human", dwellHours: 72, agreed: false, deviations: 2, synthetic }, 3)
    .add({ graded: ["1.1.0"], path: "waiting", synthetic }, 2);
}

/* ───────────────────────────── Cohort membership ───────────────────────────── */

describe("cohort key", () => {
  it("is the charter version on the latest pre-decision grade, not run.charterVersion", () => {
    const f = new Fixture()
      // Run started under 1.0.0, graded after the amendment was accepted: belongs to 1.1.0.
      .add({ graded: ["1.1.0"], runVersion: "1.0.0", path: "auto" })
      // Graded twice (an information request sent it round again): the later grade decides.
      .add({ graded: ["1.0.0", "1.1.0"], runVersion: "1.0.0", path: "human", dwellHours: 2 })
      // Never graded: in neither cohort, whatever version its run started under.
      .add({ graded: [], runVersion: "1.0.0" })
      .add({ graded: ["1.0.0"], runVersion: "1.1.0", path: "auto" });

    expect(f.claims.map(cohortVersionOf)).toEqual(["1.1.0", "1.1.0", undefined, "1.0.0"]);
    expect([...cohortSizes(f.claims)]).toEqual([
      ["1.1.0", 2],
      ["1.0.0", 1],
    ]);

    const cmp = f.compare("1.0.0", "1.1.0");
    expect(cmp.from).toMatchObject({ version: "1.0.0", gradedClaims: 1, straightThrough: { hits: 1, n: 1 } });
    expect(cmp.to).toMatchObject({ version: "1.1.0", gradedClaims: 2, straightThrough: { hits: 1, n: 2 } });
  });

  it("uses the final grade's stage only for deviations, never for membership", () => {
    const f = new Fixture().add({ graded: ["1.0.0"], path: "human", dwellHours: 1, deviations: 3 });
    // A final grade stamped with another version does not move the claim.
    (f.claims[0].grades.at(-1) as GradeReport).charterVersion = "1.1.0";
    expect(cohortVersionOf(f.claims[0])).toBe("1.0.0");
    expect(f.compare("1.0.0", "1.1.0").from).toMatchObject({ gradedClaims: 1, deviationsPerClaim: 3 });
  });

  it("counts a repeated claim id once and survives records that are not claims", () => {
    const f = new Fixture().add({ graded: ["1.0.0"], path: "auto" });
    const claims = [...f.claims, f.claims[0], null, undefined, {}, { id: "X" }, { id: "Y", grades: "none" }] as unknown as ClaimRecord[];
    expect(cohortSizes(claims).get("1.0.0")).toBe(1);
    const cmp = compareVersionCohorts(claims, [null, { claimId: 7 }] as unknown as CalibrationEntry[], f.log, "1.0.0", "1.1.0", [], { charter: V11 });
    expect(cmp.from.gradedClaims).toBe(1);
    expect(cmp.to.gradedClaims).toBe(0);
  });
});

/* ───────────────────────────── Small samples ───────────────────────────── */

describe("insufficient data", () => {
  it("is the verdict when either cohort has fewer than 30 graded claims, with counts and no percentage anywhere", () => {
    // 35 claims under the old version, one under the new: the usual state after a single bump on live data.
    const f = new Fixture()
      .add({ graded: ["1.0.0"], path: "auto" }, 12)
      .add({ graded: ["1.0.0"], path: "human", dwellHours: 5, agreed: true }, 23)
      .add({ graded: ["1.1.0"], path: "human", dwellHours: 5, agreed: true }, 1);
    const cmp = f.compare("1.0.0", "1.1.0", [provingRun()]);

    expect(cmp.verdict).toBe("insufficient_data");
    expect(cmp.minCohort).toBe(30);
    expect(MIN_COHORT).toBe(MIN_RATE_N);
    expect(cmp.variantDistance).toBeNull();
    expect(cmp.from.straightThrough).toEqual({ hits: 12, n: 35 });
    expect(cmp.to.straightThrough).toEqual({ hits: 0, n: 1 });
    expect(cmp.caveats[0]).toBe(
      "Insufficient data: v1.0.0 has 35 graded claims and v1.1.0 has 1. A comparison needs at least 30 in each cohort, so shares are shown as counts and no path distance is computed.",
    );

    // Nothing the comparison says, and nothing the row helpers print for it, holds a percentage: not even for the
    // 35-claim side, which on its own would be large enough to carry one.
    const rows = cohortRows(cmp);
    const printed = JSON.stringify([cmp, rows, predictionSentence(cmp)]);
    expect(printed).not.toContain("%");
    expect(rows.find((r) => r.id === "straight_through")).toMatchObject({ from: "12 of 35", to: "0 of 1" });
    expect(rows.every((r) => r.change === undefined)).toBe(true);
    expect(predictionSentence(cmp)).toBe(
      "Proving run PRV-001 predicted that 4 of 12 straight-through claims would have been routed to a person. Observed: straight-through was 12 of 35 under v1.0.0 and 0 of 1 under v1.1.0.",
    );
  });

  it("holds at 29 against 30 and lifts at 30 against 30", () => {
    const at = (a: number, b: number) =>
      new Fixture()
        .add({ graded: ["1.0.0"], path: "auto" }, a)
        .add({ graded: ["1.1.0"], path: "auto" }, b)
        .compare("1.0.0", "1.1.0");
    expect(at(29, 30).verdict).toBe("insufficient_data");
    expect(at(30, 29).verdict).toBe("insufficient_data");
    expect(at(30, 30).verdict).toBe("compared");
    expect(at(0, 0)).toMatchObject({ verdict: "insufficient_data", variantDistance: null, from: { gradedClaims: 0, deviationsPerClaim: null, gateDwell: null, topPath: { hits: 0, n: 0 } } });
  });

  it("does not count ungraded claims toward the floor", () => {
    const cmp = new Fixture()
      .add({ graded: ["1.0.0"], path: "auto" }, 30)
      .add({ graded: ["1.1.0"], path: "auto" }, 29)
      .add({ graded: [], runVersion: "1.1.0" }, 5)
      .compare("1.0.0", "1.1.0");
    expect(cmp.to.gradedClaims).toBe(29);
    expect(cmp.verdict).toBe("insufficient_data");
  });
});

/* ───────────────────────────── Two full cohorts ───────────────────────────── */

describe("two cohorts of 35", () => {
  it("reports each cohort's counts, dwell, deviations and most common path", () => {
    const cmp = twoWaves().compare("1.0.0", "1.1.0");
    expect(cmp.verdict).toBe("compared");
    expect(cmp.from).toEqual({
      version: "1.0.0",
      gradedClaims: 35,
      straightThrough: { hits: 12, n: 35 },
      // 21 final human decisions reached the Calibration Log; 18 agreed.
      agreement: { hits: 18, n: 21 },
      // 18 waits of 24 h and 3 of 48 h; the two still waiting are not timed. Nearest rank: median = 11th, p90 = 19th.
      gateDwell: { n: 21, medianMs: 24 * HOUR, p90Ms: 48 * HOUR, maxMs: 48 * HOUR },
      deviationsPerClaim: 0.09,
      // 21 claims took the human-decision path; all 35 are in the register.
      topPath: { hits: 21, n: 35 },
    });
    expect(cmp.to).toEqual({
      version: "1.1.0",
      gradedClaims: 35,
      straightThrough: { hits: 8, n: 35 },
      agreement: { hits: 22, n: 25 },
      gateDwell: { n: 25, medianMs: 24 * HOUR, p90Ms: 72 * HOUR, maxMs: 72 * HOUR },
      deviationsPerClaim: 0.17,
      topPath: { hits: 25, n: 35 },
    });
    // Mixes: A = {auto 12, human 21, open 2}/35, B = {auto 8, human 25, open 2}/35 → ½(4/35 + 4/35 + 0).
    expect(cmp.variantDistance).toBeCloseTo(4 / 35, 4);
  });

  it("prints rates and point differences once both cohorts are large enough", () => {
    const cmp = twoWaves().compare("1.0.0", "1.1.0", [provingRun()]);
    const rows = cohortRows(cmp);
    expect(rows.map((r) => r.id)).toEqual(["graded", "straight_through", "agreement", "gate_dwell", "deviations", "top_path"]);
    expect(rows.find((r) => r.id === "graded")).toMatchObject({ from: "35", to: "35", change: "0" });
    expect(rows.find((r) => r.id === "straight_through")).toMatchObject({ from: "12 of 35 (34%)", to: "8 of 35 (23%)", change: "−11.4 pts" });
    // Fewer than 30 reviewed claims on each side: the agreement share stays a count and gets no point difference.
    expect(rows.find((r) => r.id === "agreement")).toEqual(expect.objectContaining({ from: "18 of 21", to: "22 of 25" }));
    expect(rows.find((r) => r.id === "agreement")).not.toHaveProperty("change");
    expect(rows.find((r) => r.id === "gate_dwell")).toMatchObject({ from: "median 1.0 d · 90th percentile 2.0 d · 21 decided waits", to: "median 1.0 d · 90th percentile 3.0 d · 25 decided waits" });
    expect(rows.find((r) => r.id === "gate_dwell")).not.toHaveProperty("change");
    expect(rows.find((r) => r.id === "deviations")).toMatchObject({ from: "0.09", to: "0.17", change: "+0.08" });
    expect(rows.find((r) => r.id === "top_path")).toMatchObject({ from: "21 of 35 (60%)", to: "25 of 35 (71%)", change: "+11.4 pts" });
    expect(predictionSentence(cmp)).toBe(
      "Proving run PRV-001 predicted that 4 of 12 straight-through claims would have been routed to a person. Observed: straight-through was 12 of 35 (34%) under v1.0.0 and 8 of 35 (23%) under v1.1.0.",
    );
  });

  it("takes the latest Calibration Log entry per claim", () => {
    const f = new Fixture().add({ graded: ["1.0.0"], path: "human", dwellHours: 1, agreed: false }, 2);
    const [first] = f.calibrations;
    // The first claim was reopened and decided again, this time in agreement; an older duplicate must not win.
    f.calibrations.push({ ...first, id: "CAL-later", at: new Date(T0 + 9 * HOUR).toISOString(), agreed: true });
    f.calibrations.push({ ...first, id: "CAL-older", at: new Date(T0 - 9 * HOUR).toISOString(), agreed: false });
    expect(f.compare("1.0.0", "1.1.0").from.agreement).toEqual({ hits: 1, n: 2 });
  });

  it("orders gate events by ledger sequence, not by their position in the log", () => {
    const f = new Fixture().add({ graded: ["1.0.0"], path: "human", dwellHours: 6 });
    const shuffled: EventLog = { ...f.log, events: [...f.events].reverse() };
    const cmp = compareVersionCohorts(f.claims, f.calibrations, shuffled, "1.0.0", "1.1.0", [], { charter: V11 });
    expect(cmp.from.gateDwell).toEqual({ n: 1, medianMs: 6 * HOUR, p90Ms: 6 * HOUR, maxMs: 6 * HOUR });
  });

  it("is the same cohort twice when both sides name one version", () => {
    const cmp = twoWaves().compare("1.0.0", "1.0.0", [provingRun()]);
    expect(cmp.from).toEqual(cmp.to);
    expect(cmp.variantDistance).toBe(0);
    expect(cmp.predicted).toBeUndefined();
    expect(cmp.caveats).toContain("Both sides are charter v1.0.0: this is one cohort shown twice, not a comparison.");
  });
});

/* ───────────────────────────── Path-mix distance ───────────────────────────── */

describe("total variation distance", () => {
  const mix = (entries: [string, number][]) => new Map(entries);

  it("is 0 for identical mixes and 1 for disjoint ones", () => {
    expect(totalVariationDistance(mix([["a", 3], ["b", 1]]), mix([["a", 3], ["b", 1]]))).toBe(0);
    // Same shares at different sizes are the same mix.
    expect(totalVariationDistance(mix([["a", 3], ["b", 1]]), mix([["b", 10], ["a", 30]]))).toBe(0);
    expect(totalVariationDistance(mix([["a", 3], ["b", 1]]), mix([["c", 2], ["d", 7]]))).toBe(1);
    expect(totalVariationDistance(mix([["a", 1], ["b", 1]]), mix([["a", 1], ["c", 1]]))).toBe(0.5);
  });

  it("is null when either side is empty, and ignores malformed counts", () => {
    expect(totalVariationDistance(mix([]), mix([["a", 1]]))).toBeNull();
    expect(totalVariationDistance(mix([["a", 1]]), mix([["a", 0]]))).toBeNull();
    expect(totalVariationDistance(mix([["a", 2], ["b", Number.NaN], ["c", -4]]), mix([["a", 5]]))).toBe(0);
  });

  it("comes out 0 and 1 through the comparison for identical and disjoint path mixes", () => {
    const same = new Fixture()
      .add({ graded: ["1.0.0"], path: "auto" }, 20)
      .add({ graded: ["1.0.0"], path: "human", dwellHours: 1 }, 10)
      .add({ graded: ["1.1.0"], path: "auto" }, 40)
      .add({ graded: ["1.1.0"], path: "human", dwellHours: 1 }, 20)
      .compare("1.0.0", "1.1.0");
    expect(same.verdict).toBe("compared");
    expect(same.variantDistance).toBe(0);

    const disjoint = new Fixture()
      .add({ graded: ["1.0.0"], path: "auto" }, 30)
      .add({ graded: ["1.1.0"], path: "human", dwellHours: 1 }, 30)
      .compare("1.0.0", "1.1.0");
    expect(disjoint.variantDistance).toBe(1);
    // The information-request marker is part of the path: those claims are on a different variant.
    const info = new Fixture()
      .add({ graded: ["1.0.0"], path: "human", dwellHours: 2 }, 30)
      .add({ graded: ["1.1.0"], path: "info", dwellHours: 2 }, 30)
      .compare("1.0.0", "1.1.0");
    expect(info.variantDistance).toBe(1);
  });
});

/* ───────────────────────────── Prediction beside the observation ───────────────────────────── */

describe("proving-run prediction", () => {
  it("returns the flipped share of the run filed with the amendment behind the 'to' version", () => {
    const cmp = twoWaves().compare("1.0.0", "1.1.0", [provingRun()]);
    expect(cmp.predicted).toEqual({ provingRunId: "PRV-001", flipped: { hits: 4, n: 12 } });
    expect(cmp.caveats).toContain(CAVEAT_CLAIM_MIX);
    expect(cmp.caveats).toContain(CAVEAT_SYNTHETIC);
    expect(CAVEAT_SYNTHETIC).toContain("wave B repeats wave A inputs");
    expect(CAVEAT_CLAIM_MIX).toContain("claim mix");
    // Stated as a possibility: in the synthetic cohort wave B repeats wave A's inputs, so the mix does not differ there.
    expect(CAVEAT_CLAIM_MIX).toContain("can differ in claim mix");
    expect(CAVEAT_CLAIM_MIX).not.toMatch(/cohorts differ in claim mix/);
    expect(cmp.caveats.at(-1)).toBe(CAVEAT_NO_TEST);
    expect(cmp.caveats.some((c) => c.startsWith("Proving run PRV-001 replayed routing"))).toBe(true);
  });

  it("matches a run that replayed the amendment itself and prefers the newest run on file", () => {
    const unfiled: CharterAmendment = { ...ACCEPTED, provingRunId: undefined };
    const runs = [
      provingRun({ id: "PRV-002", scenario: { kind: "amendment", amendmentId: AMD }, flippedCount: 3 }),
      provingRun({ id: "PRV-010", scenario: { kind: "amendment", amendmentId: AMD }, flippedCount: 5 }),
      // A run for another amendment and an unrelated what-if are never picked up.
      provingRun({ id: "PRV-011", scenario: { kind: "amendment", amendmentId: "AMD-OTHER-001" }, flippedCount: 9 }),
      provingRun({ id: "PRV-012", flippedCount: 11 }),
    ];
    expect(twoWaves().compare("1.0.0", "1.1.0", runs, [unfiled]).predicted).toEqual({ provingRunId: "PRV-010", flipped: { hits: 5, n: 12 } });
    // With the filing link in place the what-if it was filed with also counts; PRV-010 is still the newest.
    expect(twoWaves().compare("1.0.0", "1.1.0", [provingRun(), ...runs]).predicted?.provingRunId).toBe("PRV-010");
  });

  it("says why there is no prediction instead of inventing one", () => {
    const w = twoWaves();
    const none = w.compare("1.0.0", "1.1.0", []);
    expect(none.predicted).toBeUndefined();
    expect(none.caveats).toContain(`No proving run is on file for ${AMD}, the amendment behind v1.1.0, so there is no prediction to set beside the observed change.`);

    const notMeasurable = w.compare("1.0.0", "1.1.0", [provingRun({ measurable: false, notMeasurableReason: "no evaluator" })]);
    expect(notMeasurable.predicted).toBeUndefined();
    expect(notMeasurable.caveats).toContain("Proving run PRV-001 could not measure the change behind v1.1.0 by replay, so there is no prediction to set beside the observed change.");

    for (const amendments of [[], [{ ...ACCEPTED, status: "rejected" as const }], [{ ...ACCEPTED, id: "AMD-OTHER-001" }]]) {
      const unexplained = w.compare("1.0.0", "1.1.0", [provingRun()], amendments);
      expect(unexplained.predicted).toBeUndefined();
      expect(unexplained.caveats).toContain("The changelog names no accepted amendment for v1.1.0, so no proving run can be matched to it and no prediction is shown.");
    }
    // The changelog is read from the charter handed in: the 1.0.0 document names nothing for 1.1.0.
    expect(w.compare("1.0.0", "1.1.0", [provingRun()], [ACCEPTED], V10).predicted).toBeUndefined();
    expect(predictionSentence(none)).toBeUndefined();
  });

  it("notes a run computed against another version than 'from'", () => {
    const cmp = twoWaves().compare("0.9.0", "1.1.0", [provingRun()]);
    expect(cmp.predicted?.provingRunId).toBe("PRV-001");
    expect(cmp.caveats).toContain("Proving run PRV-001 was computed against charter v1.0.0, not v0.9.0: it speaks to the last step of this comparison only.");
  });

  it("clamps malformed stored counts rather than printing them", () => {
    const run = provingRun({ flippedCount: Number.NaN, straightThrough: undefined as unknown as ProvingRun["straightThrough"] });
    expect(twoWaves().compare("1.0.0", "1.1.0", [run, null as unknown as ProvingRun, {} as ProvingRun]).predicted).toEqual({ provingRunId: "PRV-001", flipped: { hits: 0, n: 0 } });
  });

  it("says so in words when the run had no straight-through claim to re-route", () => {
    const run = provingRun({ flippedCount: 0, straightThrough: { before: { hits: 0, n: 35 }, after: { hits: 0, n: 35 } } });
    expect(predictionSentence(twoWaves().compare("1.0.0", "1.1.0", [run]))).toBe(
      "Proving run PRV-001 found no straight-through claim to re-route when it was recorded, so it predicted no change. Observed: straight-through was 12 of 35 (34%) under v1.0.0 and 8 of 35 (23%) under v1.1.0.",
    );
  });
});

/* ───────────────────────────── Caveats ───────────────────────────── */

describe("caveats", () => {
  it("always name claim-mix confounding and the absence of a test", () => {
    for (const cmp of [new Fixture().compare("1.0.0", "1.1.0"), twoWaves(false).compare("1.0.0", "1.1.0")]) {
      expect(cmp.caveats).toContain(CAVEAT_CLAIM_MIX);
      expect(cmp.caveats).toContain(CAVEAT_NO_TEST);
    }
  });

  it("add 'wave B repeats wave A inputs' on cohort data only", () => {
    expect(twoWaves(false).compare("1.0.0", "1.1.0").caveats).not.toContain(CAVEAT_SYNTHETIC);
    expect(twoWaves(true).compare("1.0.0", "1.1.0").caveats).toContain(CAVEAT_SYNTHETIC);
    // One synthetic claim in either cohort is enough; synthetic claims outside both cohorts are not.
    const mixed = new Fixture().add({ graded: ["1.0.0"], path: "auto" }, 3).add({ graded: ["1.1.0"], path: "auto", synthetic: true }, 1);
    expect(mixed.compare("1.0.0", "1.1.0").caveats).toContain(CAVEAT_SYNTHETIC);
    const outside = new Fixture().add({ graded: ["1.0.0"], path: "auto" }, 3).add({ graded: ["1.2.0"], path: "auto", synthetic: true }, 1);
    expect(outside.compare("1.0.0", "1.1.0").caveats).not.toContain(CAVEAT_SYNTHETIC);
  });

  it("state how many of the compared claims are synthetic, as a count", () => {
    const mixed = new Fixture().add({ graded: ["1.0.0"], path: "auto" }, 3).add({ graded: ["1.1.0"], path: "auto", synthetic: true }, 2);
    expect(mixed.compare("1.0.0", "1.1.0").caveats).toContain("2 of the 5 claims in these two cohorts are synthetic (Proving Cohort): scripted reviewer decisions and authored delays, not observations.");
    expect(mixed.compare("1.1.0", "1.1.0").caveats).toContain("2 of the 2 claims in this cohort are synthetic (Proving Cohort): scripted reviewer decisions and authored delays, not observations.");
    expect(mixed.compare("1.0.0", "1.0.0").caveats.some((c) => c.includes("synthetic"))).toBe(false);
  });

  it("never contain a percentage, 'root cause' or 'happy path'", () => {
    const all = [twoWaves().compare("1.0.0", "1.1.0", [provingRun()]), new Fixture().compare("1.0.0", "1.1.0"), twoWaves().compare("0.9.0", "1.1.0", [provingRun({ measurable: false })])].flatMap((c) => c.caveats).join("\n");
    expect(all).not.toContain("%");
    expect(all.toLowerCase()).not.toContain("root cause");
    expect(all.toLowerCase()).not.toContain("happy path");
  });
});

/* ───────────────────────────── Text helpers and purity ───────────────────────────── */

describe("printing shares", () => {
  it("prints counts only below the floor and for an insufficient verdict", () => {
    expect(countsOnly({ hits: 12, n: 35 })).toBe("12 of 35");
    expect(countsOnly({ hits: 9, n: 4 })).toBe("4 of 4");
    expect(countsOnly({ hits: Number.NaN, n: -3 })).toBe("0 of 0");
    expect(shareText({ hits: 12, n: 35 }, "insufficient_data")).toBe("12 of 35");
    expect(shareText({ hits: 12, n: 35 }, "compared")).toBe("12 of 35 (34%)");
    expect(shareText({ hits: 2, n: 5 }, "compared")).toBe("2 of 5");
  });

  it("gives a point difference only when both shares have at least 30 cases", () => {
    expect(sharePointDifference({ hits: 12, n: 35 }, { hits: 8, n: 35 })).toBe(-11.4);
    expect(sharePointDifference({ hits: 15, n: 30 }, { hits: 15, n: 30 })).toBe(0);
    expect(sharePointDifference({ hits: 12, n: 35 }, { hits: 8, n: 29 })).toBeNull();
    expect(sharePointDifference({ hits: 1, n: 2 }, { hits: 30, n: 60 })).toBeNull();
    expect(sharePointDifference({ hits: 0, n: 0 }, { hits: 0, n: 0 })).toBeNull();
  });
});

describe("latestPopulatedPair", () => {
  const versions = ["1.0.0", "1.1.0", "1.2.0", "1.3.0"];
  const sizes = (entries: [string, number][]) => new Map(entries);

  it("is the two latest versions that both have graded claims, older first", () => {
    expect(latestPopulatedPair(versions, sizes([["1.0.0", 35], ["1.1.0", 35]]))).toEqual({ from: "1.0.0", to: "1.1.0" });
    // They need not be adjacent, and versions without claims are skipped.
    expect(latestPopulatedPair(versions, sizes([["1.0.0", 4], ["1.1.0", 0], ["1.2.0", 1], ["1.3.0", 0]]))).toEqual({ from: "1.0.0", to: "1.2.0" });
    expect(latestPopulatedPair(versions, sizes([["1.0.0", 4], ["1.1.0", 2], ["1.3.0", 9]]))).toEqual({ from: "1.1.0", to: "1.3.0" });
  });

  it("is undefined when fewer than two versions have claims, and ignores sizes of unlisted versions", () => {
    expect(latestPopulatedPair(versions, sizes([["1.0.0", 5]]))).toBeUndefined();
    expect(latestPopulatedPair(versions, sizes([]))).toBeUndefined();
    expect(latestPopulatedPair(versions, sizes([["1.0.0", 5], ["9.9.9", 5], ["1.1.0", Number.NaN]]))).toBeUndefined();
    expect(latestPopulatedPair([], sizes([["1.0.0", 5], ["1.1.0", 5]]))).toBeUndefined();
  });
});

describe("purity", () => {
  it("does not modify its inputs and returns the same result twice", () => {
    const f = twoWaves();
    const claims = deepFreeze(structuredClone(f.claims));
    const calibrations = deepFreeze(structuredClone(f.calibrations));
    const log = deepFreeze(structuredClone(f.log));
    const runs = deepFreeze([provingRun()]);
    const context = deepFreeze({ charter: structuredClone(V11), amendments: [structuredClone(ACCEPTED)] });
    const first = compareVersionCohorts(claims, calibrations, log, "1.0.0", "1.1.0", runs, context);
    expect(compareVersionCohorts(claims, calibrations, log, "1.0.0", "1.1.0", runs, context)).toEqual(first);
    expect(first.verdict).toBe("compared");
  });

  it("ignores events of cases the register does not list and events with unreadable times", () => {
    const f = new Fixture().add({ graded: ["1.0.0"], path: "human", dwellHours: 4 });
    const id = f.claims[0].id;
    const log: EventLog = {
      ...f.log,
      events: [
        ...f.events,
        { caseId: "CLM-GHOST", seq: 900, at: AT, activity: "human_review", lifecycle: "suspend", resource: "x", resourceType: "system" },
        { caseId: "CLM-GHOST", seq: 901, at: AT, activity: "human_review", lifecycle: "complete", resource: "x", resourceType: "human" },
        // A second wait on the listed case whose suspend time cannot be read: counted nowhere rather than guessed.
        { caseId: id, seq: 902, at: "not a date", activity: "human_review", lifecycle: "suspend", resource: "x", resourceType: "system" },
        { caseId: id, seq: 903, at: new Date(T0 + 99 * HOUR).toISOString(), activity: "human_review", lifecycle: "complete", resource: "x", resourceType: "human" },
      ],
    };
    const cmp = compareVersionCohorts(f.claims, f.calibrations, log, "1.0.0", "1.1.0", [], { charter: V11 });
    expect(cmp.from.gateDwell).toEqual({ n: 1, medianMs: 4 * HOUR, p90Ms: 4 * HOUR, maxMs: 4 * HOUR });
  });
});

/* ───────────────────────────── The table (static render) ───────────────────────────── */

describe("VersionCohortsTable", () => {
  /** Component text without stylesheets (CSS legitimately contains "%"). */
  const render = (comparison: VersionComparison) => renderToStaticMarkup(VersionCohortsTable({ comparison })).replace(/<style[\s\S]*?<\/style>/g, "");

  it("prints rates, differences and the path-mix distance when both cohorts are large enough", () => {
    const html = render(twoWaves().compare("1.0.0", "1.1.0", [provingRun()]));
    expect(html).toContain('<span class="badge badge-info">Compared</span>');
    expect(html).toContain("it does not make a difference between them an effect of the charter change");
    expect(html).toMatch(/<th scope="col" class="num">v1\.0\.0<\/th><th scope="col" class="num">v1\.1\.0<\/th><th scope="col" class="num">Difference<\/th>/);
    expect(html).toContain('<td class="num">12 of 35 (34%)</td><td class="num">8 of 35 (23%)</td><td class="num">−11.4 pts</td>');
    // Agreement has fewer than 30 reviewed claims a side: counts, and a dash where a difference would be.
    expect(html).toContain('<td class="num">18 of 21</td><td class="num">22 of 25</td><td class="num"><span class="muted">—</span></td>');
    expect(html).toContain("Path-mix distance");
    expect(html).toContain('<td class="num" colSpan="3">0.11</td>');
    expect(html).toContain("Proving run PRV-001 predicted that 4 of 12 straight-through claims would have been routed to a person.");
    expect(html).toContain('href="/insights/proving#runs"');
    expect(html).toContain("wave B repeats wave A inputs");
    expect(html).toContain("<caption>Version cohorts: claims whose latest pre-decision grade was made under charter v1.0.0 and under charter v1.1.0.");
  });

  it("prints counts only, no difference column and no distance while data is insufficient", () => {
    const comparison = new Fixture()
      .add({ graded: ["1.0.0"], path: "auto" }, 12)
      .add({ graded: ["1.0.0"], path: "human", dwellHours: 5, agreed: true }, 23)
      .add({ graded: ["1.1.0"], path: "human", dwellHours: 5, agreed: true }, 1)
      .compare("1.0.0", "1.1.0", [provingRun()]);
    const html = render(comparison);
    expect(html).toContain('<span class="badge badge-warning">Insufficient data</span>');
    expect(html).toContain("v1.0.0 has 35 and v1.1.0 has 1, so every figure below is a count and no difference is computed.");
    expect(html).toContain("With one version bump on live data this is the expected result.");
    expect(html).toContain('<td class="num">12 of 35</td><td class="num">0 of 1</td>');
    expect(html).not.toContain("Difference");
    expect(html).not.toContain("Path-mix distance");
    // The only "%" allowed is none at all: not even for the 35-claim side.
    expect(html).not.toContain("%");
    expect(html).not.toContain(" pts");
  });

  it("shows one column and no prediction block when both sides are the same version", () => {
    const html = render(twoWaves().compare("1.1.0", "1.1.0", [provingRun()]));
    expect(html.match(/<th scope="col" class="num">/g)).toHaveLength(1);
    expect(html).not.toContain("Proving-run prediction beside the observed change");
    expect(html).toContain("this is one cohort shown twice, not a comparison");
    expect(html).not.toContain("Difference");
  });

  it("says that no prediction is available instead of leaving the block out", () => {
    const html = render(twoWaves().compare("1.0.0", "1.1.0", []));
    expect(html).toContain("No proving-run prediction is available for v1.1.0. The reason is in the list below.");
    expect(html).toContain(`No proving run is on file for ${AMD}, the amendment behind v1.1.0`);
  });

  it("renders caveats and versions as text", () => {
    const comparison = twoWaves().compare("1.0.0", "1.1.0", [provingRun()]);
    const hostile: VersionComparison = { ...comparison, to: { ...comparison.to, version: "<script>x</script>" }, caveats: ['<img src=x onerror="alert(1)">'] };
    const html = render(hostile);
    expect(html).not.toContain("<script>x");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });
});
