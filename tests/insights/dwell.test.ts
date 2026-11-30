/**
 * Dwell and Rework Assay (src/insights/dwell.ts).
 *
 * Hand-built event logs with known spans pin the arithmetic: nearest-rank medians and 90th percentiles, what a
 * "wait before start" is measured from, the frozen-clock rule, the self-loop / loop / rework definitions and the
 * review gate's dwell. The logs are literals, so these tests do not depend on how the Trace Register is built; one
 * test at the end runs the real pipeline to show the same numbers come out of a real ledger.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeInsightDeps, TEST_NOW } from "../helpers";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import type { CaseAttributes, DwellReport, EventLog, ProcessCharter, StepDwell, StepId, TraceCase, TraceEvent, TraceLifecycle } from "@/core/types";
import { DEMO_SCENARIOS } from "@/data/scenarios";
import { computeDwell, durationStat, dwellCaveats, expectedRatio, formatSpan, GATE_STEP } from "@/insights/dwell";
import { buildEventLog } from "@/insights/event-log";
import { computePaths } from "@/insights/paths";
import type { MeridianService } from "@/core/service";
import { demoSection } from "../../scripts/demo-sections/dwell";
import { createDemoIo } from "../../scripts/demo-sections/io";

const CHARTER = DEFAULT_PROCESS_CHARTER;
const T0 = Date.parse("2026-11-29T12:00:00.000Z");
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const ATTRIBUTES: CaseAttributes = {
  channel: "web",
  lossType: "collision",
  lineOfBusiness: "auto",
  jurisdiction: "TX",
  routing: "human_review",
  outcome: "approved",
  fraudBand: "low",
  payoutBand: "1k_to_5k",
  synthetic: false,
};

type Who = "agent" | "human" | "system";

/**
 * Builds an EventLog one event at a time. Sequence numbers are global and strictly increasing in the order events
 * are added; each case has its own clock, moved with `at()` / `after()`.
 */
class LogBuilder {
  private seq = 0;
  readonly cases: TraceCase[] = [];
  readonly events: TraceEvent[] = [];

  open(caseId: string, closed = true): CaseScript {
    this.cases.push({ caseId, charterVersion: "1.0.0", closed, ledgerBacked: true, attributes: { ...ATTRIBUTES, outcome: closed ? "approved" : "open" } });
    return new CaseScript(caseId, (ev) => {
      this.seq += 1;
      this.events.push({ ...ev, seq: this.seq });
    });
  }

  log(): EventLog {
    return { cases: this.cases, events: this.events, degradedCaseIds: [] };
  }
}

class CaseScript {
  private clock = T0;
  constructor(
    private readonly caseId: string,
    private readonly push: (ev: Omit<TraceEvent, "seq">) => void,
  ) {}

  /** Moves this case's clock forward by `ms`. */
  after(ms: number): this {
    this.clock += ms;
    return this;
  }

  ev(activity: StepId, lifecycle: TraceLifecycle, who: Who = "agent", durationMs?: number): this {
    const resource = who === "human" ? "adjuster.kim" : who === "system" ? "orchestrator" : `${activity}-agent`;
    this.push({ caseId: this.caseId, at: new Date(this.clock).toISOString(), activity, lifecycle, resource, resourceType: who, ...(durationMs !== undefined ? { durationMs } : {}) });
    return this;
  }

  /** start, then complete `durationMs` later (the clock moves by the duration). */
  run(activity: StepId, durationMs = 0, who: Who = "agent"): this {
    return this.ev(activity, "start").after(durationMs).ev(activity, "complete", who, durationMs);
  }

  /** Every step from `from` to `to` (inclusive, charter order), each taking `durationMs`. */
  through(from: StepId, to: StepId, durationMs = 0): this {
    const order = CHARTER.nodes.map((n) => n.id);
    for (const step of order.slice(order.indexOf(from), order.indexOf(to) + 1)) this.run(step, durationMs);
    return this;
  }

  /** The gate decided by the straight-through policy in the same run: no suspend. */
  gateAuto(durationMs = 0): this {
    return this.ev(GATE_STEP, "start", "system").after(durationMs).ev(GATE_STEP, "complete", "system", durationMs);
  }

  /** The gate opens and the claim joins the review queue. */
  gateWait(): this {
    return this.ev(GATE_STEP, "start", "system").ev(GATE_STEP, "suspend", "human", 0);
  }

  gateInfo(): this {
    return this.ev(GATE_STEP, "info_request", "human");
  }

  /** A person decides; `sinceStart` is what the ledger records as the step's duration (gate opening to decision). */
  gateDecide(sinceStart: number): this {
    return this.ev(GATE_STEP, "complete", "human", sinceStart);
  }
}

/** True when no number anywhere in the value is NaN or infinite (JSON would silently turn those into null). */
function everyNumberIsFinite(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (value === null || typeof value !== "object") return true;
  return Object.values(value).every(everyNumberIsFinite);
}

const step = (report: DwellReport, id: StepId): StepDwell => {
  const found = report.steps.find((s) => s.step === id);
  if (!found) throw new Error(`no row for ${id}`);
  return found;
};

/* ───────────────────────────── Nearest-rank statistics ───────────────────────────── */

describe("durationStat — nearest-rank median and p90", () => {
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => (i + 1) * 10);

  it.each([
    // n, median (rank ceil(n/2)), p90 (rank ceil(0.9 n)), max
    [1, 10, 10, 10],
    [2, 10, 20, 20],
    [3, 20, 30, 30],
    [4, 20, 40, 40],
    [5, 30, 50, 50],
    [9, 50, 90, 90],
    [10, 50, 90, 100],
    [11, 60, 100, 110],
    [20, 100, 180, 200],
    [30, 150, 270, 300],
    [70, 350, 630, 700],
  ])("n = %i gives median %i, p90 %i, max %i", (n, medianMs, p90Ms, maxMs) => {
    expect(durationStat(upTo(n))).toEqual({ n, medianMs, p90Ms, maxMs });
  });

  it("returns observed values only: no interpolation between the two middle samples", () => {
    expect(durationStat([100, 900])?.medianMs).toBe(100);
    expect(durationStat([1, 2, 3, 1_000])).toEqual({ n: 4, medianMs: 2, p90Ms: 1_000, maxMs: 1_000 });
  });

  it("does not depend on the order of the samples and does not reorder the caller's array", () => {
    const samples = [40, 10, 30, 20, 50];
    expect(durationStat(samples)).toEqual({ n: 5, medianMs: 30, p90Ms: 50, maxMs: 50 });
    expect(samples).toEqual([40, 10, 30, 20, 50]);
  });

  it("is null for no samples, and leaves out values that are not non-negative finite numbers", () => {
    expect(durationStat([])).toBeNull();
    expect(durationStat([Number.NaN, -5, Number.POSITIVE_INFINITY, "7" as never, null as never])).toBeNull();
    expect(durationStat([Number.NaN, 30, -1, 10, Number.POSITIVE_INFINITY, 20])).toEqual({ n: 3, medianMs: 20, p90Ms: 30, maxMs: 30 });
    expect(durationStat([0, 0, 0])).toEqual({ n: 3, medianMs: 0, p90Ms: 0, maxMs: 0 });
  });
});

/* ───────────────────────────── Processing and waiting ───────────────────────────── */

describe("computeDwell — processing time and wait before start", () => {
  it("gives exact medians and p90s for known processing times and known waits", () => {
    const waits = [1, 2, 3, 4, 10].map((m) => m * MINUTE);
    const durations = [100, 200, 300, 400, 5_000];
    const b = new LogBuilder();
    waits.forEach((wait, i) => {
      // intake completes, then verify starts `wait` later and takes durations[i].
      b.open(`C${i}`).run("intake", 50).after(wait).run("verify", durations[i]);
    });
    const report = computeDwell(b.log(), CHARTER);

    expect(report.clock).toBe("measured");
    expect(step(report, "verify").waitBefore).toEqual({ n: 5, medianMs: 3 * MINUTE, p90Ms: 10 * MINUTE, maxMs: 10 * MINUTE });
    expect(step(report, "verify").processing).toEqual({ n: 5, medianMs: 300, p90Ms: 5_000, maxMs: 5_000 });
    expect(step(report, "intake").processing).toEqual({ n: 5, medianMs: 50, p90Ms: 50, maxMs: 50 });
    expect(step(report, "verify").executions).toBe(5);
  });

  it("p90 over ten waits is the ninth, not the largest", () => {
    const b = new LogBuilder();
    for (let i = 1; i <= 10; i++) b.open(`C${i}`).run("intake", 5).after(i * HOUR).run("crm_open", 5);
    expect(step(computeDwell(b.log(), CHARTER), "crm_open").waitBefore).toEqual({ n: 10, medianMs: 5 * HOUR, p90Ms: 9 * HOUR, maxMs: 10 * HOUR });
  });

  it("the first start of a case has nothing to wait for and gives no sample", () => {
    const b = new LogBuilder();
    b.open("A").run("intake", 5).after(MINUTE).run("crm_open", 5);
    const report = computeDwell(b.log(), CHARTER);
    expect(step(report, "intake").waitBefore).toBeNull();
    expect(step(report, "crm_open").waitBefore).toEqual({ n: 1, medianMs: MINUTE, p90Ms: MINUTE, maxMs: MINUTE });
  });

  it("measures the wait from whatever released the step: a skip, a failure or a reopening, not an older completion", () => {
    const b = new LogBuilder();
    // Denial: payment is skipped an hour after the notice; settlement starts 7 minutes after the skip.
    b.open("DENIED").run("decision_notice", 5).after(HOUR).ev("payment", "start").ev("payment", "skip").after(7 * MINUTE).run("crm_settle", 5);
    // Retry: crm_open fails, and is started again 3 minutes later.
    b.open("RETRY").run("intake", 5).after(MINUTE).ev("crm_open", "start").after(30 * SECOND).ev("crm_open", "fail").after(3 * MINUTE).run("crm_open", 5);
    // Returned payout: the claim closed, six days later the bank returns the payout, the re-issue starts 2 minutes on.
    b.open("RETURNED")
      .run("payment", 5)
      .run("crm_settle", 5)
      .run("compliance_close", 5)
      .after(6 * DAY)
      .ev("payment", "fail", "system", 6 * DAY)
      .ev("crm_settle", "reopen", "system")
      .ev("compliance_close", "reopen", "system")
      .after(2 * MINUTE)
      .run("payment", 5);
    const report = computeDwell(b.log(), CHARTER);

    // After the skip, not the 67 minutes since decision_notice completed.
    expect(step(report, "crm_settle").waitBefore?.maxMs).toBe(7 * MINUTE);
    // crm_open: 1 min after intake (first attempt), 3 min after its own failure (second attempt).
    expect(step(report, "crm_open").waitBefore).toEqual({ n: 2, medianMs: MINUTE, p90Ms: 3 * MINUTE, maxMs: 3 * MINUTE });
    // payment: 1 h after the notice (the attempt that was then skipped) and 2 min after the reopening; never the six
    // days the claim sat closed. RETURNED's first payment is the first start of its case and gives no sample.
    expect(step(report, "payment").waitBefore).toEqual({ n: 2, medianMs: 2 * MINUTE, p90Ms: HOUR, maxMs: HOUR });
    // A failure's recorded duration is not processing time: only completions are.
    expect(step(report, "payment").processing).toEqual({ n: 2, medianMs: 5, p90Ms: 5, maxMs: 5 });
  });

  it("returns one row per charter step, in charter order, with the charter's agent and expected duration", () => {
    const report = computeDwell(new LogBuilder().log(), CHARTER);
    expect(report.steps.map((s) => s.step)).toEqual(CHARTER.nodes.map((n) => n.id));
    expect(report.steps.map((s) => s.agent)).toEqual(CHARTER.nodes.map((n) => n.agent));
    expect(report.steps.map((s) => s.expectedMins)).toEqual(CHARTER.nodes.map((n) => n.expectedDurationMins));
    expect(step(report, GATE_STEP).agent).toBe("human");
  });

  it("expectedRatio compares the median with the charter's target, and is null when either is missing", () => {
    const b = new LogBuilder();
    b.open("A").run("verify", 25 * MINUTE);
    b.open("B").run("verify", 5 * MINUTE);
    b.open("C").run("verify", 20 * MINUTE);
    const verify = step(computeDwell(b.log(), CHARTER), "verify");
    // Median 20 min against a 10 min target.
    expect(verify.expectedMins).toBe(10);
    expect(expectedRatio(verify)).toBe(2);
    expect(expectedRatio({ processing: null, expectedMins: 10 })).toBeNull();
    expect(expectedRatio({ processing: { n: 1, medianMs: MINUTE, p90Ms: MINUTE, maxMs: MINUTE }, expectedMins: 0 })).toBeNull();
    expect(expectedRatio({ processing: { n: 1, medianMs: MINUTE, p90Ms: MINUTE, maxMs: MINUTE }, expectedMins: Number.NaN })).toBeNull();
  });
});

/* ───────────────────────────── Frozen clock ───────────────────────────── */

describe("computeDwell — frozen clock", () => {
  const frozenLog = () => {
    const b = new LogBuilder();
    b.open("STRAIGHT").through("intake", "grade").gateAuto().through("decision_notice", "compliance_close");
    b.open("HUMAN").through("intake", "grade").gateWait().after(2 * DAY).gateDecide(2 * DAY).through("decision_notice", "compliance_close");
    return b.log();
  };

  it("an all-zero duration log is 'frozen' and reports automated processing as not measured (null), never as 0", () => {
    const report = computeDwell(frozenLog(), CHARTER);
    expect(report.clock).toBe("frozen");
    for (const s of report.steps.filter((x) => x.agent !== "human")) {
      expect(s.executions).toBe(2);
      expect(s.processing).toBeNull();
    }
  });

  it("still reports the time a person took at the gate, which spans a clock move", () => {
    const report = computeDwell(frozenLog(), CHARTER);
    const gate = step(report, GATE_STEP);
    // Two passes; one decided by a person after two days. The policy's own pass adds no processing sample.
    expect(gate.executions).toBe(2);
    expect(gate.processing).toEqual({ n: 1, medianMs: 2 * DAY, p90Ms: 2 * DAY, maxMs: 2 * DAY });
    expect(report.gate.dwell).toEqual({ n: 1, medianMs: 2 * DAY, p90Ms: 2 * DAY, maxMs: 2 * DAY });
  });

  it("keeps waits on a frozen clock: they are differences of recorded times, zero inside one tick", () => {
    const report = computeDwell(frozenLog(), CHARTER);
    expect(step(report, "verify").waitBefore).toEqual({ n: 2, medianMs: 0, p90Ms: 0, maxMs: 0 });
  });

  it("one non-zero automated duration makes the clock 'measured', and that claim's zeros then count as measurements", () => {
    const b = new LogBuilder();
    b.open("A").run("intake", 0).run("crm_open", 0);
    b.open("B").run("intake", 0).run("crm_open", 12);
    const report = computeDwell(b.log(), CHARTER);
    expect(report.clock).toBe("measured");
    // The rule is applied claim by claim. B's clock moved inside its run (crm_open took 12 ms), so its 0 ms intake is
    // a measurement. A recorded nothing but zeros, which is what a clock that does not move records: its durations
    // are left out, not pooled with B's as if they had been measured.
    expect(step(report, "intake").executions).toBe(2);
    expect(step(report, "intake").processing).toEqual({ n: 1, medianMs: 0, p90Ms: 0, maxMs: 0 });
    expect(step(report, "crm_open").processing).toEqual({ n: 1, medianMs: 12, p90Ms: 12, maxMs: 12 });
  });

  it("simulated history plus one live claim: the frozen claims' zeros are not reported as measured processing time", () => {
    // The store a dashboard really has after a Proving Cohort is seeded and a claim is then submitted on the wall
    // clock. Pooling every duration would print a median of 0 ms over n = 4 for each step under "measured".
    const b = new LogBuilder();
    for (const id of ["SIM-1", "SIM-2", "SIM-3"]) b.open(id).through("intake", "grade").gateAuto().through("decision_notice", "compliance_close");
    b.open("LIVE").run("intake", 900).run("crm_open", 0).run("acknowledge", 40).run("verify", 700).run("grade", 1_200);
    const report = computeDwell(b.log(), CHARTER);
    expect(report.clock).toBe("measured");
    expect(step(report, "intake")).toMatchObject({ executions: 4, processing: { n: 1, medianMs: 900, p90Ms: 900, maxMs: 900 } });
    expect(step(report, "verify")).toMatchObject({ executions: 4, processing: { n: 1, medianMs: 700, p90Ms: 700, maxMs: 700 } });
    // A 0 ms step of the live claim is a measurement (its clock moved elsewhere in the run).
    expect(step(report, "crm_open")).toMatchObject({ executions: 4, processing: { n: 1, medianMs: 0, p90Ms: 0, maxMs: 0 } });
    // Steps only the simulated claims reached have executions and no measured sample: null, never 0.
    expect(step(report, "payment")).toMatchObject({ executions: 3, processing: null });
    // Waits are differences of recorded times and are kept for every claim, as on a fully frozen clock.
    expect(step(report, "verify").waitBefore?.n).toBe(4);
  });

  it("in a mixed store the caveats say how many automated completions the processing figures rest on", () => {
    const b = new LogBuilder();
    for (const id of ["SIM-1", "SIM-2", "SIM-3"]) b.open(id).through("intake", "grade");
    b.open("LIVE").run("intake", 900).run("crm_open", 0).run("acknowledge", 40);
    const mixed = computeDwell(b.log(), CHARTER);
    // 3 simulated claims × 5 steps are left out; the live claim's 3 completions are measured.
    expect(dwellCaveats(mixed).join(" ")).toContain("Processing time is measured for 3 of 18 automated step completions.");
    expect(dwellCaveats(mixed).join(" ")).toContain("left out, not counted as zero");

    // Fully measured and fully frozen reports do not carry the sentence.
    const live = new LogBuilder();
    live.open("A").through("intake", "grade", 30).gateWait().after(HOUR).gateDecide(HOUR);
    expect(dwellCaveats(computeDwell(live.log(), CHARTER)).join(" ")).not.toContain("Processing time is measured for");
    expect(dwellCaveats(computeDwell(frozenLog(), CHARTER)).join(" ")).not.toContain("Processing time is measured for");
  });

  it("several frozen claims and no live one stay 'frozen', however many there are", () => {
    const b = new LogBuilder();
    for (let i = 0; i < 12; i++) b.open(`SIM-${i}`).through("intake", "grade");
    const report = computeDwell(b.log(), CHARTER);
    expect(report.clock).toBe("frozen");
    expect(step(report, "intake")).toMatchObject({ executions: 12, processing: null });
  });

  it("a non-zero duration recorded by a person does not unfreeze the clock", () => {
    const b = new LogBuilder();
    b.open("A").run("grade", 0).gateWait().after(DAY).gateDecide(DAY).run("decision_notice", 0);
    expect(computeDwell(b.log(), CHARTER).clock).toBe("frozen");
  });

  it("a log with no automated completion at all is not called frozen: there is nothing to judge the clock by", () => {
    expect(computeDwell(new LogBuilder().log(), CHARTER).clock).toBe("measured");
    const b = new LogBuilder();
    b.open("A").ev("intake", "start").ev("intake", "fail");
    const report = computeDwell(b.log(), CHARTER);
    expect(report.clock).toBe("measured");
    expect(step(report, "intake")).toMatchObject({ executions: 0, processing: null });
  });

  it("on a measured clock the gate's processing still covers decisions by a person only", () => {
    const b = new LogBuilder();
    b.open("AUTO").run("grade", 40).gateAuto(3);
    b.open("HUMAN").run("grade", 40).gateWait().after(HOUR).gateDecide(HOUR);
    const report = computeDwell(b.log(), CHARTER);
    expect(report.clock).toBe("measured");
    expect(step(report, GATE_STEP).executions).toBe(2);
    expect(step(report, GATE_STEP).processing).toEqual({ n: 1, medianMs: HOUR, p90Ms: HOUR, maxMs: HOUR });
  });
});

/* ───────────────────────────── Rework ───────────────────────────── */

describe("computeDwell — self-loops, loops and rework", () => {
  /** The shape the ledger really has when a posted payout is returned after the claim closed (see the pipeline test). */
  const reversal = (b: LogBuilder, id: string) =>
    b
      .open(id)
      .through("intake", "grade")
      .gateAuto()
      .through("decision_notice", "compliance_close")
      .after(6 * DAY)
      .ev("payment", "fail", "system", 6 * DAY)
      .ev("crm_settle", "reopen", "system")
      .ev("compliance_close", "reopen", "system")
      .through("payment", "compliance_close");

  it("a payout returned after close is one loop on each of payment, crm_settle and compliance_close, and no self-loop", () => {
    const b = new LogBuilder();
    reversal(b, "R");
    b.open("CLEAN").through("intake", "grade").gateAuto().through("decision_notice", "compliance_close");
    const report = computeDwell(b.log(), CHARTER);

    for (const id of ["payment", "crm_settle", "compliance_close"] as const) {
      expect(step(report, id)).toMatchObject({ executions: 3, selfLoops: 0, loops: 1, reworkCases: 1 });
    }
    for (const id of ["intake", "crm_open", "acknowledge", "verify", "grade", "human_review", "decision_notice"] as const) {
      expect(step(report, id)).toMatchObject({ executions: 2, selfLoops: 0, loops: 0, reworkCases: 0 });
    }
    // One of the two claims repeated a step.
    expect(report.rework).toEqual({ hits: 1, n: 2 });
  });

  it("a payout re-issued before settlement ran is a self-loop: payment directly followed by payment", () => {
    const b = new LogBuilder();
    b.open("S").run("decision_notice").run("payment").ev("payment", "fail", "system").run("payment").run("crm_settle").run("compliance_close");
    const report = computeDwell(b.log(), CHARTER);
    expect(step(report, "payment")).toMatchObject({ executions: 2, selfLoops: 1, loops: 0, reworkCases: 1 });
    expect(step(report, "crm_settle")).toMatchObject({ selfLoops: 0, loops: 0, reworkCases: 0 });
    expect(report.rework).toEqual({ hits: 1, n: 1 });
  });

  it("counts every repeat: A A A is two self-loops, A B A A is one loop and one self-loop", () => {
    const b = new LogBuilder();
    b.open("AAA").run("payment").run("payment").run("payment");
    b.open("ABAA").run("payment").run("crm_settle").run("payment").run("payment");
    const report = computeDwell(b.log(), CHARTER);
    expect(step(report, "payment")).toMatchObject({ executions: 6, selfLoops: 3, loops: 1, reworkCases: 2 });
    expect(step(report, "crm_settle")).toMatchObject({ executions: 1, selfLoops: 0, loops: 0, reworkCases: 0 });
  });

  it("a failed attempt that is retried is not rework, and neither is a skip: the step completed once at most", () => {
    const b = new LogBuilder();
    b.open("RETRY").run("intake").ev("crm_open", "start").ev("crm_open", "fail").run("crm_open");
    b.open("SKIP").run("decision_notice").ev("payment", "start").ev("payment", "skip").run("crm_settle");
    const report = computeDwell(b.log(), CHARTER);
    expect(step(report, "crm_open")).toMatchObject({ executions: 1, selfLoops: 0, loops: 0, reworkCases: 0 });
    expect(step(report, "payment")).toMatchObject({ executions: 0, selfLoops: 0, loops: 0, reworkCases: 0 });
    expect(report.rework).toEqual({ hits: 0, n: 2 });
  });

  it("rework is the sum of self-loops and loops: completions beyond the first in each case", () => {
    const b = new LogBuilder();
    reversal(b, "R1");
    reversal(b, "R2").after(DAY).ev("payment", "fail", "system").run("payment").run("payment");
    b.open("ONCE").run("payment");
    const log = b.log();
    const report = computeDwell(log, CHARTER);
    for (const s of report.steps) {
      const completedBy = new Set(log.events.filter((e) => e.activity === s.step && e.lifecycle === "complete").map((e) => e.caseId));
      expect(s.selfLoops + s.loops).toBe(s.executions - completedBy.size);
      expect(s.reworkCases).toBeLessThanOrEqual(completedBy.size);
    }
    // R2: payment completed four times: loop (after compliance_close), loop (after compliance_close), self-loop.
    expect(step(report, "payment")).toMatchObject({ executions: 7, selfLoops: 1, loops: 3, reworkCases: 2 });
    expect(report.rework).toEqual({ hits: 2, n: 3 });
  });

  it("counts a case with rework once, however many of its steps repeated", () => {
    const b = new LogBuilder();
    reversal(b, "R");
    const report = computeDwell(b.log(), CHARTER);
    expect(report.steps.reduce((sum, s) => sum + s.reworkCases, 0)).toBe(3);
    expect(report.rework).toEqual({ hits: 1, n: 1 });
  });
});

/* ───────────────────────────── Review gate ───────────────────────────── */

describe("computeDwell — review gate", () => {
  it("measures dwell from suspend to complete, with exact median and p90 over the decided waits", () => {
    const b = new LogBuilder();
    [1, 2, 3, 4, 20].forEach((days, i) =>
      b
        .open(`H${i}`)
        .run("grade")
        .gateWait()
        .after(days * DAY)
        .gateDecide(days * DAY)
        .run("decision_notice"),
    );
    const report = computeDwell(b.log(), CHARTER);
    expect(report.gate).toEqual({ decided: 5, open: 0, dwell: { n: 5, medianMs: 3 * DAY, p90Ms: 20 * DAY, maxMs: 20 * DAY }, infoLoops: 0 });
  });

  it("uses the suspend row's time, not the duration the ledger wrote on the completion", () => {
    const b = new LogBuilder();
    // The gate opened an hour before the claim was queued (suspend); the ledger's durationMs counts from the opening.
    b.open("A").ev(GATE_STEP, "start", "system").after(HOUR).ev(GATE_STEP, "suspend", "human", HOUR).after(DAY).gateDecide(DAY + HOUR);
    const report = computeDwell(b.log(), CHARTER);
    expect(report.gate.dwell?.medianMs).toBe(DAY);
    expect(step(report, GATE_STEP).processing?.medianMs).toBe(DAY + HOUR);
  });

  it("an information-request loop does not restart the clock: dwell spans the whole wait", () => {
    const b = new LogBuilder();
    b.open("INFO").run("grade").gateWait().after(2 * DAY).gateInfo().after(3 * DAY).gateDecide(5 * DAY).run("decision_notice");
    b.open("TWICE").run("grade").gateWait().after(DAY).gateInfo().after(DAY).gateInfo().after(DAY).gateDecide(3 * DAY);
    const report = computeDwell(b.log(), CHARTER);
    expect(report.gate.decided).toBe(2);
    expect(report.gate.infoLoops).toBe(3);
    expect(report.gate.dwell).toEqual({ n: 2, medianMs: 3 * DAY, p90Ms: 5 * DAY, maxMs: 5 * DAY });
  });

  it("a straight-through pass never waited: it is an execution, not a decided wait, and adds no dwell", () => {
    const b = new LogBuilder();
    b.open("AUTO").run("grade").gateAuto().run("decision_notice");
    const report = computeDwell(b.log(), CHARTER);
    expect(report.gate).toEqual({ decided: 0, open: 0, dwell: null, infoLoops: 0 });
    expect(step(report, GATE_STEP).executions).toBe(1);
  });

  it("counts a claim still at the gate as open and does not time it", () => {
    const b = new LogBuilder();
    b.open("WAITING", false).run("grade").gateWait();
    b.open("ASKED", false).run("grade").gateWait().after(DAY).gateInfo();
    b.open("DONE").run("grade").gateWait().after(DAY).gateDecide(DAY);
    const report = computeDwell(b.log(), CHARTER);
    expect(report.gate).toEqual({ decided: 1, open: 2, dwell: { n: 1, medianMs: DAY, p90Ms: DAY, maxMs: DAY }, infoLoops: 1 });
    expect(step(report, GATE_STEP).executions).toBe(1);
  });

  it("a decision by a person with no recorded wait is not invented into a dwell sample", () => {
    const b = new LogBuilder();
    b.open("NOWAIT").run("grade").ev(GATE_STEP, "start", "system").gateDecide(0);
    const report = computeDwell(b.log(), CHARTER);
    expect(report.gate).toEqual({ decided: 0, open: 0, dwell: null, infoLoops: 0 });
    expect(step(report, GATE_STEP).executions).toBe(1);
  });

  it("a gate that fails while waiting is neither decided nor left open", () => {
    const b = new LogBuilder();
    b.open("FAILED", false).run("grade").gateWait().after(DAY).ev(GATE_STEP, "fail", "system");
    expect(computeDwell(b.log(), CHARTER).gate).toEqual({ decided: 0, open: 0, dwell: null, infoLoops: 0 });
  });

  it("a second wait on the same claim is a second sample", () => {
    const b = new LogBuilder();
    b.open("TWO").run("grade").gateWait().after(DAY).gateDecide(DAY).run("decision_notice").after(HOUR).ev(GATE_STEP, "reopen", "system").gateWait().after(3 * DAY).gateDecide(3 * DAY);
    const report = computeDwell(b.log(), CHARTER);
    expect(report.gate.decided).toBe(2);
    expect(report.gate.dwell).toEqual({ n: 2, medianMs: DAY, p90Ms: 3 * DAY, maxMs: 3 * DAY });
    expect(step(report, GATE_STEP)).toMatchObject({ executions: 2, loops: 1, selfLoops: 0 });
  });
});

/* ───────────────────────────── Bottleneck ───────────────────────────── */

describe("computeDwell — bottleneck", () => {
  it("names the gate when its median dwell is the largest wait, and says what the figure includes", () => {
    const b = new LogBuilder();
    b.open("A").through("intake", "grade").gateWait().after(2 * DAY).gateDecide(2 * DAY).through("decision_notice", "compliance_close");
    b.open("B").through("intake", "grade").gateWait().after(4 * DAY).gateDecide(4 * DAY).through("decision_notice", "compliance_close");
    b.open("C").through("intake", "grade").gateAuto().through("decision_notice", "compliance_close");
    const { bottleneck } = computeDwell(b.log(), CHARTER);
    expect(bottleneck?.step).toBe(GATE_STEP);
    expect(bottleneck?.basis).toContain("Median gate dwell 2.0 d over 2 decided waits");
    expect(bottleneck?.basis).toContain("queue plus handling");
    expect(bottleneck?.basis).toContain("reviewer pick-up time is not recorded");
  });

  it("names another step when its median wait before start is larger than the gate's dwell", () => {
    const b = new LogBuilder();
    for (const id of ["A", "B", "C"]) {
      b.open(id).run("grade").gateWait().after(HOUR).gateDecide(HOUR).run("decision_notice").after(5 * HOUR).run("payment");
    }
    const { bottleneck } = computeDwell(b.log(), CHARTER);
    expect(bottleneck?.step).toBe("payment");
    expect(bottleneck?.basis).toContain("Median wait before start 5.0 h over 3 starts");
    expect(bottleneck?.basis).not.toContain("queue plus handling");
  });

  it("is null when no waiting time was measured, rather than naming the first step", () => {
    const b = new LogBuilder();
    b.open("A").through("intake", "grade").gateAuto().through("decision_notice", "compliance_close");
    expect(computeDwell(b.log(), CHARTER).bottleneck).toBeNull();
    expect(computeDwell(new LogBuilder().log(), CHARTER).bottleneck).toBeNull();
  });

  it("is decided by the median, not by one long wait, and keeps charter order on a tie", () => {
    const b = new LogBuilder();
    // verify: waits 1 h, 1 h, 90 d (median 1 h). payment: waits 2 h, 2 h, 2 h (median 2 h).
    ["A", "B", "C"].forEach((id, i) =>
      b
        .open(id)
        .run("acknowledge")
        .after(i === 2 ? 90 * DAY : HOUR)
        .run("verify")
        .run("decision_notice")
        .after(2 * HOUR)
        .run("payment"),
    );
    expect(computeDwell(b.log(), CHARTER).bottleneck?.step).toBe("payment");

    const tie = new LogBuilder();
    tie.open("A").run("intake").after(HOUR).run("crm_open").after(HOUR).run("acknowledge");
    expect(computeDwell(tie.log(), CHARTER).bottleneck?.step).toBe("crm_open");
  });
});

/* ───────────────────────────── Ordering and hostile input ───────────────────────────── */

describe("computeDwell — ordering and malformed logs", () => {
  const sample = () => {
    const b = new LogBuilder();
    b.open("A").through("intake", "grade").gateWait().after(2 * DAY).gateInfo().after(DAY).gateDecide(3 * DAY).through("decision_notice", "compliance_close");
    b.open("B").through("intake", "grade").gateAuto().through("decision_notice", "compliance_close").after(DAY).ev("payment", "fail", "system").run("payment");
    b.open("C", false).through("intake", "grade").gateWait();
    return b.log();
  };

  it("orders by seq only: a shuffled event array gives the same report", () => {
    const log = sample();
    const report = computeDwell(log, CHARTER);
    const reversed: EventLog = { ...log, events: [...log.events].reverse() };
    const interleaved: EventLog = { ...log, events: [...log.events.filter((_, i) => i % 2 === 1), ...log.events.filter((_, i) => i % 2 === 0)] };
    expect(computeDwell(reversed, CHARTER)).toEqual(report);
    expect(computeDwell(interleaved, CHARTER)).toEqual(report);
  });

  it("does not use timestamps for order: with every event on one instant the loop counts are unchanged", () => {
    const log = sample();
    const frozenAt = new Date(T0).toISOString();
    const flat: EventLog = { ...log, events: log.events.map((e) => ({ ...e, at: frozenAt, ...(e.durationMs !== undefined ? { durationMs: 0 } : {}) })) };
    const report = computeDwell(flat, CHARTER);
    const timed = computeDwell(log, CHARTER);
    expect(report.steps.map((s) => [s.step, s.executions, s.selfLoops, s.loops, s.reworkCases])).toEqual(timed.steps.map((s) => [s.step, s.executions, s.selfLoops, s.loops, s.reworkCases]));
    expect(report.gate).toMatchObject({ decided: 1, open: 1, infoLoops: 1 });
    expect(report.gate.dwell).toEqual({ n: 1, medianMs: 0, p90Ms: 0, maxMs: 0 });
    expect(report.clock).toBe("frozen");
    expect(report.bottleneck).toBeNull();
  });

  it("ignores events of cases the log does not list, and a repeated case id counts once", () => {
    const log = sample();
    const report = computeDwell(log, CHARTER);
    const stray: TraceEvent = { caseId: "GHOST", seq: 99_999, at: new Date(T0).toISOString(), activity: "payment", lifecycle: "complete", resource: "x", resourceType: "agent", durationMs: 77 };
    const padded: EventLog = { ...log, cases: [...log.cases, { ...log.cases[0] }], events: [stray, ...log.events] };
    expect(computeDwell(padded, CHARTER)).toEqual(report);
    expect(report.rework.n).toBe(3);
  });

  it("gives hostile activity names no row and does not throw on them", () => {
    const b = new LogBuilder();
    const c = b.open("X").run("intake", 5);
    for (const name of ["__proto__", "constructor", "toString", "<script>alert(1)</script>"]) {
      c.ev(name as StepId, "start").ev(name as StepId, "complete", "agent", 9).ev(name as StepId, "complete", "agent", 9);
    }
    c.after(MINUTE).run("crm_open", 5);
    const report = computeDwell(b.log(), CHARTER);
    expect(report.steps.map((s) => s.step)).toEqual(CHARTER.nodes.map((n) => n.id));
    expect(step(report, "intake").processing?.n).toBe(1);
    expect(step(report, "crm_open").waitBefore?.medianMs).toBe(MINUTE);
    // The repeats are real repeats in the case, so the case counts as rework even though no charter row shows them.
    expect(report.rework).toEqual({ hits: 1, n: 1 });
    expect(report.steps.every((s) => s.reworkCases === 0)).toBe(true);
  });

  it("skips unreadable timestamps and invalid durations instead of producing NaN", () => {
    const at = new Date(T0).toISOString();
    const ev = (seq: number, activity: StepId, lifecycle: TraceLifecycle, extra: Partial<TraceEvent> = {}): TraceEvent => ({ caseId: "A", seq, at, activity, lifecycle, resource: "r", resourceType: "agent", ...extra });
    const log: EventLog = {
      cases: [{ caseId: "A", charterVersion: "1.0.0", closed: false, ledgerBacked: true, attributes: ATTRIBUTES }],
      events: [
        ev(1, "intake", "start"),
        ev(2, "intake", "complete", { durationMs: Number.NaN }),
        ev(3, "crm_open", "start", { at: "not a date" }),
        ev(4, "crm_open", "complete", { at: "also not a date", durationMs: -40 }),
        ev(5, "acknowledge", "start"),
        ev(6, "acknowledge", "complete", { durationMs: Number.POSITIVE_INFINITY }),
        ev(7, "human_review", "suspend", { at: "garbage", resourceType: "human" }),
        ev(8, "human_review", "complete", { resourceType: "human", durationMs: "12" as never }),
      ],
      degradedCaseIds: [],
    };
    const report = computeDwell(log, CHARTER);
    expect(everyNumberIsFinite(report)).toBe(true);
    expect(step(report, "intake")).toMatchObject({ executions: 1, processing: null });
    expect(step(report, "crm_open")).toMatchObject({ executions: 1, processing: null, waitBefore: null });
    // acknowledge started after a completion whose time could not be read: no sample rather than a guess.
    expect(step(report, "acknowledge").waitBefore).toBeNull();
    // The wait was decided, but its length is unknown.
    expect(report.gate).toEqual({ decided: 1, open: 0, dwell: null, infoLoops: 0 });
    expect(report.clock).toBe("measured");
  });

  it("clamps a wait to zero when the recorded times run backwards", () => {
    const b = new LogBuilder();
    b.open("A").run("intake").after(-5 * MINUTE).run("crm_open");
    expect(step(computeDwell(b.log(), CHARTER), "crm_open").waitBefore).toEqual({ n: 1, medianMs: 0, p90Ms: 0, maxMs: 0 });
  });

  it("an empty log is an empty report, not an error", () => {
    const report = computeDwell({ cases: [], events: [], degradedCaseIds: [] }, CHARTER);
    expect(report.clock).toBe("measured");
    expect(report.gate).toEqual({ decided: 0, open: 0, dwell: null, infoLoops: 0 });
    expect(report.rework).toEqual({ hits: 0, n: 0 });
    expect(report.bottleneck).toBeNull();
    expect(report.steps).toHaveLength(CHARTER.nodes.length);
    expect(report.steps.every((s) => s.executions === 0 && s.processing === null && s.waitBefore === null && s.selfLoops === 0 && s.loops === 0 && s.reworkCases === 0)).toBe(true);
  });

  it("follows the charter it is given: a step the charter lacks has no row, a repeated node id has one", () => {
    const b = new LogBuilder();
    b.open("A").run("intake", 5).run("crm_open", 5);
    const trimmed: ProcessCharter = { ...CHARTER, nodes: [...CHARTER.nodes.filter((n) => n.id !== "crm_open"), { ...CHARTER.nodes[0], expectedDurationMins: 999 }] };
    const report = computeDwell(b.log(), trimmed);
    expect(report.steps.map((s) => s.step)).toEqual(CHARTER.nodes.filter((n) => n.id !== "crm_open").map((n) => n.id));
    expect(step(report, "intake").expectedMins).toBe(CHARTER.nodes[0].expectedDurationMins);
  });

  it("does not mutate the log", () => {
    const log = sample();
    const reversed: EventLog = { ...log, events: [...log.events].reverse() };
    const before = JSON.stringify(reversed);
    computeDwell(reversed, CHARTER);
    expect(JSON.stringify(reversed)).toBe(before);
  });
});

describe("formatSpan", () => {
  it("prints a span in the unit a reader would use, and a dash for none", () => {
    expect(formatSpan(0)).toBe("< 1 s");
    expect(formatSpan(42 * SECOND)).toBe("42 s");
    expect(formatSpan(12 * MINUTE)).toBe("12 min");
    expect(formatSpan(5 * HOUR)).toBe("5.0 h");
    expect(formatSpan(2 * DAY)).toBe("2.0 d");
    expect(formatSpan(null)).toBe("—");
    expect(formatSpan(undefined)).toBe("—");
    expect(formatSpan(Number.NaN)).toBe("—");
  });
});

describe("dwellCaveats", () => {
  const joined = (list: string[]) => list.join(" ");

  it("always says what gate dwell includes, that open waits are not timed and that targets are not benchmarks", () => {
    const text = joined(dwellCaveats({ clock: "measured" }));
    expect(text).toContain("Gate dwell is queue plus handling");
    expect(text).toContain("Reviewer pick-up time is not recorded");
    expect(text).toContain("counted, not timed");
    expect(text).toContain("targets written into the Process Charter by its authors, not benchmarks");
    expect(text).not.toContain("simulated");
    expect(text).not.toContain("Proving Cohort");
  });

  it("adds the frozen-clock sentence only for a frozen report, and the scripted-cohort sentence only for synthetic data", () => {
    const frozen = joined(dwellCaveats({ clock: "frozen" }));
    expect(frozen).toContain("automated processing time is not measured (null)");
    expect(frozen).toContain("not the same as zero");
    expect(frozen).not.toContain("Proving Cohort");

    const synthetic = joined(dwellCaveats({ clock: "measured" }, { synthetic: true }));
    expect(synthetic).toContain("reviewer delays, late reviews, information requests and payout reversals are scripted");
    expect(synthetic).toContain("authored, not observed");
    expect(dwellCaveats({ clock: "frozen" }, { synthetic: true })).toHaveLength(dwellCaveats({ clock: "measured" }).length + 2);
  });

  it("never uses the words the insight pages avoid", () => {
    const text = joined(dwellCaveats({ clock: "frozen" }, { synthetic: true })).toLowerCase();
    expect(text).not.toContain("root cause");
    expect(text).not.toContain("happy path");
    expect(text).not.toContain("%");
  });
});

/* ───────────────────────────── Real pipeline ───────────────────────────── */

/**
 * Three claims on a movable clock: clean-auto goes straight through and its payout is later returned and re-issued;
 * suspicious-theft waits five days at the gate with one information request, then is denied; water-damage-home is
 * still waiting. The clock ends six days after TEST_NOW.
 */
async function scriptedService(): Promise<{ meridian: MeridianService; now: () => Date; tick: (ms: number) => void }> {
  let clock = TEST_NOW.getTime();
  const { meridian } = makeInsightDeps({ now: () => new Date(clock) });
  const submission = (id: string) => {
    const scenario = DEMO_SCENARIOS.find((s) => s.id === id);
    if (!scenario) throw new Error(`scenario ${id} missing`);
    return scenario.buildSubmission(new Date(clock));
  };
  const auto = await meridian.submitClaim(submission("clean-auto"));
  const theft = await meridian.submitClaim(submission("suspicious-theft"));
  const water = await meridian.submitClaim(submission("water-damage-home"));
  expect([auto.status, theft.status, water.status]).toEqual(["closed", "awaiting_human", "awaiting_human"]);

  clock += 2 * DAY;
  await meridian.recordHumanReview(theft.id, { reviewer: "siu.ortega", decision: "request_info", infoRequested: ["Police report number"], reasonCode: "DUTIES_AFTER_LOSS_REQUEST" });
  clock += 3 * DAY;
  await meridian.recordHumanReview(theft.id, { reviewer: "siu.ortega", decision: "deny", denialProvision: "HO-3 Section I — Conditions: Duties After Loss", reasonCode: "DUTIES_AFTER_LOSS" });
  clock += DAY;
  // The bank returns the straight-through payout after the claim closed; the payout is re-issued.
  await meridian.applyPayoutUpdate(auto.payment?.outboundPaymentId ?? "", "returned", "Account closed");
  expect((await meridian.advance(auto.id)).status).toBe("closed");
  return { meridian, now: () => new Date(clock), tick: (ms) => (clock += ms) };
}

describe("Dwell and Rework over the real pipeline", () => {
  it("a movable clock gives a frozen report with the gate's dwell, the information loop and the payout rework", async () => {
    const { meridian } = await scriptedService();
    const [claims, ledger, charter] = await Promise.all([meridian.listClaims(), meridian.listAudit(), meridian.getCharter()]);
    const log = buildEventLog(claims, ledger, charter);
    const report = computeDwell(log, charter);

    // Nothing moves the clock inside a run, so automated processing is not measured.
    expect(report.clock).toBe("frozen");
    for (const s of report.steps.filter((x) => x.agent !== "human")) expect(s.processing).toBeNull();

    // Theft waited five days (the information request did not restart the wait); water damage is still waiting.
    expect(report.gate).toEqual({ decided: 1, open: 1, dwell: { n: 1, medianMs: 5 * DAY, p90Ms: 5 * DAY, maxMs: 5 * DAY }, infoLoops: 1 });
    const gate = step(report, GATE_STEP);
    expect(gate.executions).toBe(2);
    expect(gate.processing).toEqual({ n: 1, medianMs: 5 * DAY, p90Ms: 5 * DAY, maxMs: 5 * DAY });
    expect(report.bottleneck?.step).toBe(GATE_STEP);

    // The returned payout: payment, crm_settle and compliance_close each completed twice on one claim.
    for (const id of ["payment", "crm_settle", "compliance_close"] as const) expect(step(report, id)).toMatchObject({ selfLoops: 0, loops: 1, reworkCases: 1 });
    expect(report.rework).toEqual({ hits: 1, n: 3 });
    // The re-issue is timed from the reopening, not from the six days the claim sat closed.
    expect(step(report, "payment").waitBefore?.maxMs).toBe(0);

    // The same rework definition as Worked Paths: the case counts agree.
    const paths = computePaths(log, charter);
    expect(paths.variants.reduce((sum, v) => sum + v.reworkCases, 0)).toBe(report.rework.hits);
  });
});

/* ───────────────────────────── Demo section ───────────────────────────── */

describe("demo section — Dwell and Rework Assay with Deviation Drivers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function run(meridian: MeridianService): Promise<string[]> {
    const lines: string[] = [];
    await demoSection(meridian, createDemoIo({ write: (l) => lines.push(l), color: false }), []);
    return lines;
  }
  /** The table row whose first cell is `first`, split into cells (columns are separated by two or more spaces). */
  const cells = (lines: string[], first: string): string[] => {
    const line = lines.find((l) => l.trim().split(/\s{2,}/)[0] === first);
    if (!line) throw new Error(`no row starting with ${first}`);
    return line.trim().split(/\s{2,}/);
  };

  it("prints the per-step table with unmeasured processing in words, the gate's dwell and the rework counts", async () => {
    const { meridian } = await scriptedService();
    const lines = await run(meridian);
    const out = lines.join("\n");
    expect(lines).toContain("▸ Dwell and Rework Assay");
    expect(out).toContain("3 claims, charter v1.0.0. Clock: simulated (time does not move inside a run), so automated processing time is not measured.");
    // One row per charter step, in charter order.
    for (const node of DEFAULT_PROCESS_CHARTER.nodes) expect(cells(lines, node.id)[1]).toBe(node.agent);
    expect(cells(lines, "intake")).toEqual(["intake", "intake-agent", "3", "not measured", "—", "5 min", "0", "0", "none"]);
    expect(cells(lines, "payment")).toEqual(["payment", "payment-agent", "2", "not measured", "< 1 s / < 1 s (n=3)", "10 min", "0", "1", "1 of 3"]);
    // The gate: a person's five days against the charter's one-day target.
    expect(cells(lines, "human_review")).toEqual(["human_review", "human", "2", "5.0 d / 5.0 d (n=1)", "< 1 s / < 1 s (n=3)", "1.0 d (5.0× target)", "0", "0", "none"]);
    expect(out).toContain("Review gate: 1 decided after waiting, dwell median 5.0 d, p90 5.0 d, longest 5.0 d (queue plus handling); 1 information request; 1 still waiting (counted, not timed).");
    expect(out).toContain("Rework: 1 of 3 claims completed a step more than once");
    expect(out).toContain("Largest median wait: Human review gate (human_review). Median gate dwell 5.0 d over 1 decided wait");
    // No automated step is printed with a zero duration.
    expect(out).not.toMatch(/\b0 ms\b/);
  });

  it("carries every limit of the figures into the terminal", async () => {
    const { meridian } = await scriptedService();
    const out = (await run(meridian)).join("\n");
    expect(out).toContain("Gate dwell is queue plus handling");
    expect(out).toContain("Reviewer pick-up time is not recorded");
    expect(out).toContain("Expected durations are targets written into the Process Charter by its authors, not benchmarks.");
    expect(out).toContain("automated processing time is not measured (null)");
    expect(out).toContain("one attribute at a time");
    expect(out).toContain("No significance test is applied");
    expect(out).toContain("A row is a place to look, not an explanation");
    // Not a cohort store: nothing claims the data is scripted.
    expect(out).not.toContain("scripted");
    expect(out.toLowerCase()).not.toContain("root cause");
    expect(out.toLowerCase()).not.toContain("happy path");
    // Three claims: counts only, and no difference in points.
    expect(out).not.toContain("%");
    expect(out).not.toMatch(/[+−-]\d+(\.\d)? pts/);
  });

  it("prints one line per driver target, with both sides as counts and the support label", async () => {
    const { meridian } = await scriptedService();
    const lines = await run(meridian);
    expect(lines).toContain("▸ Deviation Drivers");
    // clean-auto went straight through; the other two were sent to a person.
    const sent = cells(lines, "Sent to human");
    expect(sent[1]).toBe("2 of 3");
    expect(sent.slice(3)).toEqual(["2 of 2", "0 of 1", "anecdotal"]);
    // One final human decision (the denial, which agreed with an "investigate" recommendation); two claims have none.
    expect(cells(lines, "Reviewer override")).toEqual(["Reviewer override", "0 of 1 (2 not assessed)", "did not occur: nothing to compare"]);
    // The returned payout is the one rework claim.
    const rework = cells(lines, "Rework");
    expect(rework[1]).toBe("1 of 3");
    expect(rework.slice(3)).toEqual(["1 of 1", "0 of 2", "anecdotal"]);
    for (const label of ["Any deviation", "SLA breach"]) expect(cells(lines, label)[1]).toMatch(/^\d of 3$/);
    // Three claims: every target that separates them does so on one or two claims, and the section says which.
    const thin = lines.find((l) => l.includes("Rare or near-universal targets"));
    expect(thin).toContain("fewer than 5 claims on the smaller side");
    expect(thin).toContain("Sent to human (2 of 3)");
    expect(thin).toContain("Rework (1 of 3)");
    // A target that never occurred separates nothing and is not listed.
    expect(thin).not.toContain("Reviewer override");
  });

  it("evaluates open clocks on the service's own clock, not the wall clock", async () => {
    const { meridian, now, tick } = await scriptedService();
    const before = await run(meridian);
    expect(before.join("\n")).toContain(`Open regulatory clocks are evaluated as of ${now().toISOString()}`);
    const breachesBefore = Number(cells(before, "SLA breach")[1].split(" ")[0]);

    // A year later on the service's clock, with nothing new in the ledger: the claim still at the gate has lapsed clocks.
    tick(365 * DAY);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2001-01-01T00:00:00.000Z") });
    const after = await run(meridian);
    expect(after.join("\n")).toContain(`Open regulatory clocks are evaluated as of ${new Date(TEST_NOW.getTime() + 371 * DAY).toISOString()}`);
    expect(Number(cells(after, "SLA breach")[1].split(" ")[0])).toBeGreaterThan(breachesBefore);
    expect(after.join("\n")).not.toContain("2001-");
  });

  it("with a service that has no clock to hand out, evaluates at the last ledger event and never at the wall clock", async () => {
    const { meridian } = await scriptedService();
    const events = await meridian.listAudit();
    const last = new Date(Math.max(...events.map((e) => Date.parse(e.ts)))).toISOString();
    const facade = {
      listClaims: () => meridian.listClaims(),
      listAudit: () => meridian.listAudit(),
      getCharter: () => meridian.getCharter(),
      listCalibrations: () => meridian.listCalibrations(),
      cohortStatus: () => meridian.cohortStatus(),
    } as unknown as MeridianService;
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2099-01-01T00:00:00.000Z") });
    const out = (await run(facade)).join("\n");
    expect(out).toContain(`Open regulatory clocks are evaluated as of ${last}`);
    expect(out).not.toContain("2099-");
  });

  it("says the figures are scripted when the store holds the cohort marker", async () => {
    const { meridian } = await scriptedService();
    vi.spyOn(meridian, "cohortStatus").mockResolvedValue({ loaded: true, seed: 7, claims: 70, endsAt: new Date(TEST_NOW.getTime() + 50 * DAY).toISOString() });
    const out = (await run(meridian)).join("\n");
    expect(out).toContain("reviewer delays, late reviews, information requests and payout reversals are scripted");
    expect(out).toContain("late reviews, payout reversals and reviewer decisions are scripted");
    // Never earlier than the end of the cohort's simulated clock.
    expect(out).toContain(`Open regulatory clocks are evaluated as of ${new Date(TEST_NOW.getTime() + 50 * DAY).toISOString()}`);
  });

  it("writes nothing to the store and says so little on an empty one", async () => {
    const { meridian } = await scriptedService();
    const count = (await meridian.listAudit()).length;
    await run(meridian);
    expect((await meridian.listAudit()).length).toBe(count);
    expect((await meridian.verifyLedger()).ok).toBe(true);

    const empty = await run(makeInsightDeps().meridian);
    expect(empty).toEqual(["", "▸ Dwell and Rework Assay", "  No claims in the store yet: load the demo claims or the Proving Cohort to see where claims wait."]);
  });
});
