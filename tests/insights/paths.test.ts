/**
 * Worked Paths (src/insights/paths.ts): variants and the directly-follows overlay.
 *
 * Crafted event logs pin the variant grammar (gate tags, the "+info" marker, skips, rework, open cases) and the
 * set comparison with the charter; the five demo scenarios pin the same rules over the real pipeline.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeInsightDeps, TEST_NOW } from "../helpers";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import type { CaseAttributes, ClaimRecord, EventLog, PathsReport, StepId, TraceCase, TraceEvent, TraceLifecycle } from "@/core/types";
import { DEMO_SCENARIOS, reviewSchedule } from "@/data/scenarios";
import { buildEventLog } from "@/insights/event-log";
import { computePaths, describeVariant, mostCommonPath, OPEN_TOKEN, parsePathToken, stepTallies } from "@/insights/paths";
import { createDemoIo } from "../../scripts/demo-sections/io";
import { demoSection } from "../../scripts/demo-sections/paths";

const CHARTER = DEFAULT_PROCESS_CHARTER;
const T0 = Date.parse("2026-11-29T12:00:00.000Z");
const MINUTE = 60_000;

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

/** Builds an EventLog from compact per-case scripts; sequence numbers are global and strictly increasing. */
class LogBuilder {
  private seq = 0;
  readonly cases: TraceCase[] = [];
  readonly events: TraceEvent[] = [];

  /**
   * `script` items: "step" (start + complete by its agent), "step~" (start + skip), "step!" (start + fail),
   * "step^" (reopen), "gate:auto" (start + complete by the policy), "gate:wait" (start + suspend),
   * "gate:info" (information request), "gate:human" (complete by a reviewer), "+N" (advance the clock N minutes).
   */
  add(caseId: string, script: readonly string[], opts: { closed?: boolean; outcome?: CaseAttributes["outcome"] } = {}): this {
    const closed = opts.closed ?? true;
    this.cases.push({ caseId, charterVersion: "1.0.0", closed, ledgerBacked: true, attributes: { ...ATTRIBUTES, outcome: opts.outcome ?? (closed ? "approved" : "open") } });
    let clock = T0;
    const push = (activity: StepId, lifecycle: TraceLifecycle, resource: string, resourceType: TraceEvent["resourceType"]) => {
      this.seq += 1;
      this.events.push({ caseId, seq: this.seq, at: new Date(clock).toISOString(), activity, lifecycle, resource, resourceType });
    };
    for (const item of script) {
      if (item.startsWith("+")) {
        clock += Number(item.slice(1)) * MINUTE;
        continue;
      }
      if (item.startsWith("gate:")) {
        const what = item.slice(5);
        if (what === "auto") {
          push("human_review", "start", "orchestrator", "system");
          push("human_review", "complete", "straight-through-policy", "system");
        } else if (what === "wait") {
          push("human_review", "start", "orchestrator", "system");
          push("human_review", "suspend", "review-queue", "human");
        } else if (what === "info") {
          push("human_review", "info_request", "adjuster.kim", "human");
        } else {
          push("human_review", "complete", "adjuster.kim", "human");
        }
        continue;
      }
      const mark = item.at(-1);
      const step = (mark === "~" || mark === "!" || mark === "^" ? item.slice(0, -1) : item) as StepId;
      if (mark === "^") {
        push(step, "reopen", "stripe-webhook", "system");
        continue;
      }
      push(step, "start", `${step}-agent`, "agent");
      push(step, mark === "~" ? "skip" : mark === "!" ? "fail" : "complete", `${step}-agent`, "agent");
    }
    return this;
  }

  log(): EventLog {
    return { cases: this.cases, events: this.events, degradedCaseIds: [] };
  }
}

const HEAD = ["intake", "crm_open", "acknowledge", "verify", "grade"] as const;
const TAIL_PAID = ["decision_notice", "payment", "crm_settle", "compliance_close"] as const;
const TAIL_DENIED = ["decision_notice", "payment~", "crm_settle", "compliance_close"] as const;
const STRAIGHT = [...HEAD, "gate:auto", ...TAIL_PAID];
const HUMAN = [...HEAD, "gate:wait", "gate:human", ...TAIL_PAID];
const DENIED = [...HEAD, "gate:wait", "gate:human", ...TAIL_DENIED];

const variantOf = (report: PathsReport, caseId: string) => report.variants.filter((v) => v.caseIds.includes(caseId));
const edge = (report: PathsReport, from: StepId, to: StepId) => report.edges.find((e) => e.from === from && e.to === to);

describe("computePaths — variants", () => {
  it("straight-through and human-gate cases never share a variant", () => {
    const report = computePaths(new LogBuilder().add("A", STRAIGHT).add("B", HUMAN).add("C", STRAIGHT).log(), CHARTER);
    expect(report.variants.map((v) => v.key)).toEqual([
      "intake>crm_open>acknowledge>verify>grade>human_review:auto>decision_notice>payment>crm_settle>compliance_close",
      "intake>crm_open>acknowledge>verify>grade>human_review:human>decision_notice>payment>crm_settle>compliance_close",
    ]);
    expect(report.variants.map((v) => v.caseIds)).toEqual([["A", "C"], ["B"]]);
    // Same steps in the same order: only the gate tag separates them, and the graph has no extra edge for it.
    expect(report.edges.every((e) => e.declared)).toBe(true);
    expect(edge(report, "grade", "human_review")?.count).toBe(3);
  });

  it("tags the gate from who completed it, not from whether it waited", () => {
    // A human who decides without a recorded wait is still a human decision.
    const log = new LogBuilder().add("A", [...HEAD, "gate:human", ...TAIL_PAID]).log();
    expect(computePaths(log, CHARTER).variants[0].tokens).toContain("human_review:human");
  });

  it("a denial shows payment skipped and follows the declared denied edge", () => {
    const report = computePaths(new LogBuilder().add("D", DENIED, { outcome: "denied" }).log(), CHARTER);
    const [v] = report.variants;
    expect(v.tokens).toEqual(["intake", "crm_open", "acknowledge", "verify", "grade", "human_review:human", "decision_notice", "payment~", "crm_settle", "compliance_close"]);
    expect(v.outcomes).toEqual({ approved: 0, denied: 1, open: 0 });
    expect(v.declared).toBe(true);
    // Skipped steps are not part of directly-follows: the pair is decision_notice → crm_settle.
    expect(edge(report, "decision_notice", "crm_settle")).toEqual({ from: "decision_notice", to: "crm_settle", count: 1, declared: true });
    expect(edge(report, "decision_notice", "payment")).toBeUndefined();
    expect(report.untraversed).toEqual([
      { from: "decision_notice", to: "payment" },
      { from: "payment", to: "crm_settle" },
    ]);
  });

  it("any number of information requests collapses to one +info marker", () => {
    const once = [...HEAD, "gate:wait", "gate:info", "gate:human", ...TAIL_DENIED];
    const thrice = [...HEAD, "gate:wait", "gate:info", "gate:info", "gate:info", "gate:human", ...TAIL_DENIED];
    const report = computePaths(new LogBuilder().add("A", once).add("B", thrice).add("C", DENIED).log(), CHARTER);
    expect(report.variants).toHaveLength(2);
    expect(variantOf(report, "A")).toEqual(variantOf(report, "B"));
    expect(variantOf(report, "A")[0].tokens.filter((t) => t.includes("+info"))).toEqual(["human_review:human+info"]);
    // A decision without a request is a different variant.
    expect(variantOf(report, "C")[0].key).not.toBe(variantOf(report, "A")[0].key);
    // An information request is not a completed activity: it adds no step and no edge.
    expect(report.edges.every((e) => e.declared)).toBe(true);
  });

  it("an unanswered information request marks the open case without inventing a decision", () => {
    const waiting = [...HEAD, "gate:wait"];
    const asked = [...HEAD, "gate:wait", "gate:info"];
    const report = computePaths(new LogBuilder().add("W", waiting, { closed: false }).add("Q", asked, { closed: false }).log(), CHARTER);
    expect(variantOf(report, "W")[0].key).toBe("intake>crm_open>acknowledge>verify>grade>(open)");
    expect(variantOf(report, "Q")[0].key).toBe("intake>crm_open>acknowledge>verify>grade>human_review+info>(open)");
  });

  it("a payout reversal after close is a rework variant with an undeclared back-edge", () => {
    const reversal = [...STRAIGHT, "payment!", "crm_settle^", "compliance_close^", "payment", "crm_settle", "compliance_close"];
    // "payment!" in the builder is start + fail; the re-issue then starts and completes again.
    const report = computePaths(new LogBuilder().add("R", reversal).add("A", STRAIGHT).log(), CHARTER);
    const [v] = variantOf(report, "R");
    expect(v.tokens.filter((t) => t === "payment")).toHaveLength(2);
    expect(v.tokens.filter((t) => t === "compliance_close")).toHaveLength(2);
    expect(v.reworkCases).toBe(1);
    expect(v.declared).toBe(false);
    expect(edge(report, "compliance_close", "payment")).toEqual({ from: "compliance_close", to: "payment", count: 1, declared: false });
    // The clean case is untouched by its neighbour's rework.
    expect(variantOf(report, "A")[0]).toMatchObject({ reworkCases: 0, declared: true });
    // Declared edges walked twice by the rework case are counted per traversal.
    expect(edge(report, "payment", "crm_settle")?.count).toBe(3);
  });

  it("a payout re-issued before settlement is a payment-to-payment self-loop, counted as undeclared", () => {
    const retry = [...HEAD, "gate:auto", "decision_notice", "payment", "payment!", "payment", "crm_settle", "compliance_close"];
    const report = computePaths(new LogBuilder().add("S", retry).log(), CHARTER);
    expect(edge(report, "payment", "payment")).toEqual({ from: "payment", to: "payment", count: 1, declared: false });
    expect(report.variants[0]).toMatchObject({ reworkCases: 1, declared: false });
  });

  it("a failed attempt that is retried once is not rework: the step completed once", () => {
    const retried = [...HEAD.slice(0, 1), "crm_open!", "crm_open", ...HEAD.slice(2), "gate:auto", ...TAIL_PAID];
    const report = computePaths(new LogBuilder().add("F", retried).add("A", STRAIGHT).log(), CHARTER);
    expect(report.variants).toHaveLength(1);
    expect(report.variants[0]).toMatchObject({ cases: 2, reworkCases: 0, declared: true });
  });
});

describe("computePaths — accounting", () => {
  const log = new LogBuilder()
    .add("A", STRAIGHT)
    .add("B", HUMAN)
    .add("C", STRAIGHT)
    .add("D", DENIED, { outcome: "denied" })
    .add("E", [...HEAD, "gate:wait"], { closed: false })
    .add("F", [...HEAD, "gate:wait"], { closed: false })
    .add("G", [], { closed: false })
    .log();
  const report = computePaths(log, CHARTER);

  it("puts every case in exactly one variant, and the variant counts sum to caseCount", () => {
    const all = report.variants.flatMap((v) => v.caseIds);
    expect([...all].sort()).toEqual(["A", "B", "C", "D", "E", "F", "G"]);
    expect(new Set(all).size).toBe(all.length);
    expect(report.variants.reduce((sum, v) => sum + v.cases, 0)).toBe(report.caseCount);
    expect(report.caseCount).toBe(7);
    expect(report.closedCaseCount).toBe(4);
    for (const v of report.variants) {
      expect(v.cases).toBe(v.caseIds.length);
      expect(v.key).toBe(v.tokens.join(">"));
      expect(v.outcomes.approved + v.outcomes.denied + v.outcomes.open).toBe(v.cases);
    }
  });

  it("keeps open cases in their own variants and counts closed cases separately", () => {
    for (const v of report.variants) {
      const open = v.tokens.at(-1) === OPEN_TOKEN;
      expect(v.closedCases).toBe(open ? 0 : v.cases);
      if (open) expect(v.medianCycleMs).toBeNull();
    }
    expect(variantOf(report, "G")[0].key).toBe("(open)");
    expect(variantOf(report, "E")[0].caseIds).toEqual(["E", "F"]);
  });

  it("a case reopened after close does not rejoin the variant of finished runs", () => {
    const reopened = new LogBuilder().add("A", STRAIGHT).add("R", [...STRAIGHT, "payment!", "crm_settle^", "compliance_close^"], { closed: false }).log();
    const r = computePaths(reopened, CHARTER);
    expect(r.variants).toHaveLength(2);
    expect(variantOf(r, "R")[0].key).toBe(`${variantOf(r, "A")[0].key}>(open)`);
  });

  it("orders variants by cases, then closed first, then key; and edges in charter order", () => {
    expect(report.variants.map((v) => v.cases)).toEqual([2, 2, 1, 1, 1]);
    expect(report.variants[0].closedCases).toBe(2);
    expect(report.variants[1].closedCases).toBe(0);
    const order = CHARTER.nodes.map((n) => n.id);
    const positions = report.edges.map((e) => order.indexOf(e.from) * 100 + order.indexOf(e.to));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("is independent of event order and ignores events of cases it was not given", () => {
    const stray: TraceEvent = { caseId: "GHOST", seq: 9_999, at: new Date(T0).toISOString(), activity: "payment", lifecycle: "complete", resource: "x", resourceType: "agent" };
    const scrambled: EventLog = { ...log, events: [stray, ...[...log.events].reverse()] };
    expect(computePaths(scrambled, CHARTER)).toEqual(report);
    expect(computePaths(log, CHARTER)).toEqual(report);
  });

  it("reports an empty log as zero cases with every charter edge untraversed", () => {
    const empty = computePaths({ cases: [], events: [], degradedCaseIds: [] }, CHARTER);
    expect(empty).toMatchObject({ caseCount: 0, closedCaseCount: 0, variants: [], edges: [] });
    expect(empty.untraversed).toHaveLength(CHARTER.edges.length);
  });
});

describe("computePaths — cycle time", () => {
  it("takes the nearest-rank median of first-to-last event time over closed cases only", () => {
    const timed = (minutes: number) => [...HEAD, "gate:auto", `+${minutes}`, ...TAIL_PAID];
    const log = new LogBuilder()
      .add("A", timed(10))
      .add("B", timed(30))
      .add("C", timed(20))
      .add("D", timed(400))
      .add("E", [...HEAD, "+5000", "gate:wait"], { closed: false })
      .log();
    const report = computePaths(log, CHARTER);
    const closed = variantOf(report, "A")[0];
    expect(closed.caseIds).toEqual(["A", "B", "C", "D"]);
    // Sorted 10, 20, 30, 400 minutes: rank ceil(4 / 2) = 2 → 20 minutes (not the 25-minute interpolation, not the mean).
    expect(closed.medianCycleMs).toBe(20 * MINUTE);
    expect(variantOf(report, "E")[0].medianCycleMs).toBeNull();
  });

  it("is 0 ms, not null, for a closed run that sits on one frozen instant", () => {
    const report = computePaths(new LogBuilder().add("A", STRAIGHT).log(), CHARTER);
    expect(report.variants[0].medianCycleMs).toBe(0);
  });

  it("leaves out a case whose timestamps cannot be read instead of producing NaN", () => {
    const log = new LogBuilder().add("A", STRAIGHT).log();
    const broken: EventLog = { ...log, events: log.events.map((e, i) => (i === 0 ? { ...e, at: "garbage" } : e)) };
    expect(computePaths(broken, CHARTER).variants[0].medianCycleMs).toBeNull();
  });
});

describe("computePaths — against the charter", () => {
  it("returns observed pairs the charter does not declare with declared: false", () => {
    // intake → verify skips two declared steps; the charter has no such edge.
    const report = computePaths(new LogBuilder().add("X", ["intake", "verify", "grade"], { closed: false }).log(), CHARTER);
    expect(edge(report, "intake", "verify")).toEqual({ from: "intake", to: "verify", count: 1, declared: false });
    expect(edge(report, "verify", "grade")?.declared).toBe(true);
    expect(report.variants[0].declared).toBe(false);
  });

  it("compares with the charter it is given, not a built-in one", () => {
    const log = new LogBuilder().add("A", STRAIGHT).log();
    const narrowed = { ...CHARTER, edges: CHARTER.edges.filter((e) => !(e.from === "verify" && e.to === "grade")) };
    const report = computePaths(log, narrowed);
    expect(edge(report, "verify", "grade")?.declared).toBe(false);
    expect(report.variants[0].declared).toBe(false);
    expect(computePaths(log, CHARTER).variants[0].declared).toBe(true);
  });
});

describe("reading a variant", () => {
  it("parses each token form", () => {
    expect(parsePathToken("payment")).toEqual({ token: "payment", step: "payment", info: false, skipped: false, open: false });
    expect(parsePathToken("payment~")).toMatchObject({ step: "payment", skipped: true });
    expect(parsePathToken("human_review:auto")).toMatchObject({ step: "human_review", gate: "auto", info: false });
    expect(parsePathToken("human_review:human+info")).toMatchObject({ step: "human_review", gate: "human", info: true });
    expect(parsePathToken("human_review+info")).toMatchObject({ step: "human_review", info: true });
    expect(parsePathToken("human_review+info").gate).toBeUndefined();
    expect(parsePathToken("(open)")).toEqual({ token: "(open)", info: false, skipped: false, open: true });
  });

  it("describes a variant from its tokens without judging it", () => {
    const of = (script: readonly string[], closed = true) => computePaths(new LogBuilder().add("A", script, { closed }).log(), CHARTER).variants[0].tokens;
    expect(describeVariant(of(STRAIGHT))).toBe("Straight-through at the gate");
    expect(describeVariant(of(HUMAN))).toBe("Human decision at the gate");
    expect(describeVariant(of(DENIED))).toBe("Human decision at the gate · payment skipped");
    expect(describeVariant(of([...HEAD, "gate:wait", "gate:info", "gate:human", ...TAIL_DENIED]))).toBe("Human decision after an information request · payment skipped");
    expect(describeVariant(of([...HEAD, "gate:wait", "gate:info"], false))).toBe("Information requested, no decision yet · still open");
    expect(describeVariant(of([...HEAD, "gate:wait"], false))).toBe("No gate decision yet · still open");
    expect(describeVariant(of([...STRAIGHT, "payment!", "crm_settle^", "compliance_close^", "payment", "crm_settle", "compliance_close"]))).toBe(
      "Straight-through at the gate · rework: payment ×2, crm_settle ×2, compliance_close ×2",
    );
    expect(describeVariant([])).toBe("No completed steps");
    for (const text of [describeVariant(of(STRAIGHT)), describeVariant(of(DENIED))]) expect(text.toLowerCase()).not.toContain("happy");
  });

  it("names the most common path among closed runs, and says when it is tied", () => {
    const log = new LogBuilder()
      .add("E", [...HEAD, "gate:wait"], { closed: false })
      .add("F", [...HEAD, "gate:wait"], { closed: false })
      .add("G", [...HEAD, "gate:wait"], { closed: false })
      .add("A", STRAIGHT)
      .add("B", STRAIGHT)
      .add("C", HUMAN)
      .log();
    const report = computePaths(log, CHARTER);
    // The largest variant is the open one; it is not a path anything finished on.
    expect(report.variants[0].closedCases).toBe(0);
    const top = mostCommonPath(report);
    expect(top?.variant.caseIds).toEqual(["A", "B"]);
    expect(top?.share).toEqual({ hits: 2, n: 3 });
    expect(top?.tiedWith).toBe(0);

    const tied = mostCommonPath(computePaths(new LogBuilder().add("A", STRAIGHT).add("B", HUMAN).add("C", DENIED, { outcome: "denied" }).log(), CHARTER));
    expect(tied?.share).toEqual({ hits: 1, n: 3 });
    expect(tied?.tiedWith).toBe(2);
    expect(mostCommonPath(computePaths(new LogBuilder().add("E", HEAD, { closed: false }).log(), CHARTER))).toBeUndefined();
  });

  it("tallies completions and skips per step across all cases", () => {
    const log = new LogBuilder()
      .add("A", STRAIGHT)
      .add("B", DENIED, { outcome: "denied" })
      .add("C", DENIED, { outcome: "denied" })
      .add("Q", [...HEAD, "gate:wait", "gate:info"], { closed: false })
      .add("R", [...STRAIGHT, "payment!", "crm_settle^", "compliance_close^", "payment", "crm_settle", "compliance_close"])
      .log();
    const tallies = stepTallies(computePaths(log, CHARTER));
    expect(tallies.get("intake")).toEqual({ completed: 5, skipped: 0 });
    // Four gate decisions; the unanswered information request is not a completion.
    expect(tallies.get("human_review")).toEqual({ completed: 4, skipped: 0 });
    expect(tallies.get("payment")).toEqual({ completed: 3, skipped: 2 });
    expect(tallies.get("compliance_close")).toEqual({ completed: 5, skipped: 0 });
    expect(tallies.has("(open)")).toBe(false);
  });
});

/* ───────────────────────────── Real pipeline ───────────────────────────── */

const DAY = 86_400_000;

/** Plays the five demo scenarios on a movable clock: submit on day 0, then each scripted review on its day. */
async function playDemo(withReviews: boolean) {
  let clock = TEST_NOW.getTime();
  const { meridian } = makeInsightDeps({ now: () => new Date(clock) });
  const ids = new Map<string, string>();
  for (const scenario of DEMO_SCENARIOS) ids.set(scenario.id, (await meridian.submitClaim(scenario.buildSubmission(TEST_NOW))).id);
  if (withReviews) {
    const schedule = DEMO_SCENARIOS.flatMap((s) => reviewSchedule(s).map((r) => ({ scenario: s.id, ...r }))).sort((a, b) => a.afterDays - b.afterDays);
    for (const r of schedule) {
      clock = TEST_NOW.getTime() + r.afterDays * DAY;
      const claim = (await meridian.getClaim(ids.get(r.scenario) ?? "")) as ClaimRecord;
      if (claim.status === "awaiting_human" || claim.status === "info_requested") await meridian.recordHumanReview(claim.id, r.review);
    }
  }
  const [claims, events, charter] = await Promise.all([meridian.listClaims(), meridian.listAudit(), meridian.getCharter()]);
  return { meridian, ids, report: computePaths(buildEventLog(claims, events, charter), charter) };
}

describe("Worked Paths over the five demo scenarios", () => {
  it("before any review: one finished straight-through path and one open variant holding the four claims at the gate", async () => {
    const { report, ids } = await playDemo(false);
    expect(report.caseCount).toBe(5);
    expect(report.variants.map((v) => [v.key, v.cases])).toEqual([
      ["intake>crm_open>acknowledge>verify>grade>(open)", 4],
      ["intake>crm_open>acknowledge>verify>grade>human_review:auto>decision_notice>payment>crm_settle>compliance_close", 1],
    ]);
    expect(report.variants[1].caseIds).toEqual([ids.get("clean-auto")]);
    expect(report.edges.every((e) => e.declared)).toBe(true);
  });

  it("after the scripted reviews: five variants, one case each, and nothing the charter does not declare", async () => {
    const { report, ids } = await playDemo(true);
    expect(report.caseCount).toBe(5);
    expect(report.closedCaseCount).toBe(4);
    expect(report.variants).toHaveLength(5);
    expect(report.variants.every((v) => v.cases === 1)).toBe(true);
    const keyOf = (scenario: string) => report.variants.find((v) => v.caseIds[0] === ids.get(scenario))?.key;
    const head = "intake>crm_open>acknowledge>verify>grade>";
    expect(keyOf("clean-auto")).toBe(`${head}human_review:auto>decision_notice>payment>crm_settle>compliance_close`);
    expect(keyOf("water-damage-home")).toBe(`${head}human_review:human>decision_notice>payment>crm_settle>compliance_close`);
    expect(keyOf("suspicious-theft")).toBe(`${head}human_review:human+info>decision_notice>payment~>crm_settle>compliance_close`);
    expect(keyOf("lapsed-policy")).toBe(`${head}human_review:human>decision_notice>payment~>crm_settle>compliance_close`);
    expect(keyOf("incomplete-renters")).toBe(`${head}human_review+info>(open)`);
    // A code-orchestrated run mirrors the charter: every observed pair is a declared edge, every declared edge was taken.
    expect(report.edges.every((e) => e.declared)).toBe(true);
    expect(report.untraversed).toEqual([]);
    expect(report.variants.every((v) => v.declared && v.reworkCases === 0)).toBe(true);
    // The theft claim waited 61 simulated days at the gate; the others closed on the day they were decided.
    expect(report.variants.find((v) => v.caseIds[0] === ids.get("suspicious-theft"))?.medianCycleMs).toBe(61 * DAY);
  });
});

describe("demo section", () => {
  function capture() {
    const lines: string[] = [];
    return { lines, io: createDemoIo({ write: (l) => lines.push(l), color: false }) };
  }

  it("prints the register counts and the variant table as counts, with no percentage for five claims", async () => {
    const { meridian } = await playDemo(true);
    const { lines, io } = capture();
    await demoSection(meridian, io, []);
    const out = lines.join("\n");
    expect(out).toContain("▸ Trace Register and Worked Paths");
    expect(out).toMatch(/5 cases, \d+ events/);
    expect(out).toContain("5 ledger-backed, 0 degraded");
    expect(out).toContain("1 of 5");
    expect(out).toContain("Most common path among closed runs: 1 of 4 (tied with 3 other paths).");
    expect(out).not.toContain("%");
    expect(out.toLowerCase()).not.toContain("happy path");
    expect(out.toLowerCase()).not.toContain("root cause");
    expect(out).toContain("Human decision after an information request · payment skipped");
    expect(out).toMatch(/conformance result/i);
    // One table row per variant.
    expect(lines.filter((l) => /^\s+\d+\s{2,}/.test(l))).toHaveLength(5);
  });

  it("with --export=<dir> writes the register as XES and JSON, and says the XES is not schema-validated", async () => {
    const { meridian } = await playDemo(false);
    const dir = join(mkdtempSync(join(tmpdir(), "meridian-export-")), "nested", "out");
    const { lines, io } = capture();
    await demoSection(meridian, io, ["--seed=7", `--export=${dir}`]);
    const xes = readFileSync(join(dir, "trace-register.xes"), "utf8");
    const json = JSON.parse(readFileSync(join(dir, "trace-register.json"), "utf8")) as EventLog;
    expect(xes.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xes.match(/<trace>/g)).toHaveLength(5);
    expect(xes.match(/<event>/g)).toHaveLength(json.events.length);
    expect(json.cases).toHaveLength(5);
    expect(lines.join("\n")).toMatch(/not schema-validated/);
  });

  it("writes nothing without the flag", async () => {
    const { meridian } = makeInsightDeps();
    const { lines, io } = capture();
    await demoSection(meridian, io, ["--seed=7"]);
    expect(lines.join("\n")).not.toContain("Wrote ");
  });

  it("says so when there is nothing to read", async () => {
    const { meridian } = makeInsightDeps();
    const { lines, io } = capture();
    await demoSection(meridian, io, []);
    expect(lines.join("\n")).toContain("0 cases, 0 events");
    expect(lines.join("\n")).toMatch(/no claims/i);
  });
});
