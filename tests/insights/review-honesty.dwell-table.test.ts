/**
 * Honesty review: the per-step dwell table in a store that mixes simulated history with live claims.
 *
 * computeDwell applies the frozen-clock rule claim by claim: a claim whose automated steps all recorded 0 ms is left
 * out of the processing figures. In a store holding a seeded Proving Cohort plus a claim submitted afterwards the
 * report is "measured", yet a step's processing sample count (n) can be far below its executions, and a step only the
 * simulated claims reached has executions and no processing figure at all. The table must say so: it shows the
 * "Processing time is measured for k of n ..." caveat from dwellCaveats, and never renders such a step as a bare dash.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import { DwellTable } from "@/components/insights/DwellTable";
import type { CaseAttributes, EventLog, StepId, TraceCase, TraceEvent } from "@/core/types";
import { computeDwell, dwellCaveats } from "@/insights/dwell";

const CHARTER = DEFAULT_PROCESS_CHARTER;
const ORDER = CHARTER.nodes.map((n) => n.id as StepId);
const T0 = Date.parse("2026-11-29T12:00:00.000Z");

const ATTRIBUTES: CaseAttributes = {
  channel: "web",
  lossType: "collision",
  lineOfBusiness: "auto",
  jurisdiction: "TX",
  routing: "straight_through",
  outcome: "approved",
  fraudBand: "none",
  payoutBand: "1k_to_5k",
  synthetic: false,
};

/** One case completing `steps` in order; each automated step takes `ms(step)` milliseconds of clock time. */
function logOf(specs: { id: string; steps: StepId[]; ms: (step: StepId) => number; synthetic: boolean }[]): EventLog {
  const cases: TraceCase[] = [];
  const events: TraceEvent[] = [];
  let seq = 0;
  for (const spec of specs) {
    cases.push({ caseId: spec.id, charterVersion: "1.0.0", closed: true, ledgerBacked: true, attributes: { ...ATTRIBUTES, synthetic: spec.synthetic } });
    let clock = T0;
    for (const step of spec.steps) {
      const human = step === "human_review";
      const resourceType = human ? "system" : "agent";
      const resource = human ? "straight-through-policy" : `${step}-agent`;
      const durationMs = human ? 0 : spec.ms(step);
      events.push({ caseId: spec.id, seq: ++seq, at: new Date(clock).toISOString(), activity: step, lifecycle: "start", resource, resourceType });
      clock += durationMs;
      events.push({ caseId: spec.id, seq: ++seq, at: new Date(clock).toISOString(), activity: step, lifecycle: "complete", resource, resourceType, durationMs });
    }
  }
  return { cases, events, degradedCaseIds: [] };
}

/** Three simulated claims that ran every step on a frozen clock, plus one live claim that stopped after grading. */
function mixedLog(): EventLog {
  const live = ORDER.slice(0, ORDER.indexOf("grade") + 1);
  return logOf([
    { id: "SIM-1", steps: ORDER, ms: () => 0, synthetic: true },
    { id: "SIM-2", steps: ORDER, ms: () => 0, synthetic: true },
    { id: "SIM-3", steps: ORDER, ms: () => 0, synthetic: true },
    { id: "LIVE-1", steps: live, ms: (s) => (s === "crm_open" ? 0 : 700), synthetic: false },
  ]);
}

const render = (log: EventLog, synthetic = false) =>
  renderToStaticMarkup(createElement(DwellTable, { report: computeDwell(log, CHARTER), charter: CHARTER, synthetic })).replace(/&#x27;/g, "'");

describe("DwellTable in a store that mixes simulated history and live claims", () => {
  it("is measured, and some steps have fewer processing samples than executions (the precondition)", () => {
    const report = computeDwell(mixedLog(), CHARTER);
    expect(report.clock).toBe("measured");
    expect(report.steps.find((s) => s.step === "intake")).toMatchObject({ executions: 4, processing: { n: 1 } });
    expect(report.steps.find((s) => s.step === "payment")).toMatchObject({ executions: 3, processing: null });
  });

  it("shows the 'Processing time is measured for k of n' caveat from dwellCaveats", () => {
    const report = computeDwell(mixedLog(), CHARTER);
    const caveat = dwellCaveats(report).find((c) => c.startsWith("Processing time is measured for"));
    expect(caveat).toBeDefined();
    const html = render(mixedLog(), true);
    expect(html).toContain(caveat);
  });

  it("never renders a step with executions and no measured sample as a bare dash", () => {
    const html = render(mixedLog(), true);
    const paymentRow = html.slice(html.indexOf("<span class=\"dw-id\">payment</span>"));
    const row = paymentRow.slice(0, paymentRow.indexOf("</tr>"));
    expect(row).toContain("no measured sample");
    expect(row).toContain("3 runs left out, not counted as zero");
    // The caption says the processing column rests on part of the completions.
    expect(html).toContain("Only some automated completions have a measured duration");
  });

  it("gives a sample count against executions where n is below the runs", () => {
    const html = render(mixedLog(), true);
    const intakeRow = html.slice(html.indexOf("<span class=\"dw-id\">intake</span>"));
    const row = intakeRow.slice(0, intakeRow.indexOf("</tr>"));
    expect(row).toContain("n = 1 of 4 runs");
  });

  it("a fully measured store and a fully frozen store do not carry the mixed-store caveat", () => {
    const allLive = logOf([
      { id: "LIVE-1", steps: ORDER, ms: () => 500, synthetic: false },
      { id: "LIVE-2", steps: ORDER, ms: () => 900, synthetic: false },
    ]);
    const measured = render(allLive);
    expect(computeDwell(allLive, CHARTER).clock).toBe("measured");
    expect(measured).not.toContain("Processing time is measured for");
    expect(measured).toContain("Processing times are the durations the ledger recorded.");
    expect(measured).not.toContain(" of 2 runs");
    expect(measured).not.toContain("Only some automated completions");
    expect(measured).not.toContain("no measured sample");

    const frozen = render(logOf([{ id: "SIM-1", steps: ORDER, ms: () => 0, synthetic: true }]), true);
    expect(frozen).not.toContain("Processing time is measured for");
    expect(frozen).toContain("not measured on a simulated clock");
  });
});
