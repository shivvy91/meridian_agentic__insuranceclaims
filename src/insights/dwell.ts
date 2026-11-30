/**
 * Dwell and Rework Assay — where claims spend time, and which steps repeat (WP3).
 *
 * Read from the Trace Register (src/insights/event-log.ts), one case at a time, in ledger order:
 *
 *  - processing  = the `durationMs` the ledger recorded on a step's `complete` rows;
 *  - wait before = a `start` row's time minus the time of the latest earlier row in the case that ended or released
 *                  a step. That is the previous completion; on a denial it is the skip of the payment step, on a
 *                  retry the failure, and after a returned payout the reopening. The first start of a case has no
 *                  earlier row and gives no sample;
 *  - gate dwell  = `suspend` to the next `complete` on human_review. Reviewer pick-up time is not recorded, so this
 *                  is queue plus handling and cannot be split. A wait that is still open is counted, not timed;
 *  - self-loop   = a completed step directly followed by a completion of the same step;
 *    loop        = a repeat completion with another step completed in between;
 *    rework      = their sum, so a step's rework is its completions beyond the first in each case.
 *
 * Medians and 90th percentiles are nearest-rank (no interpolation): the value at rank ceil(p × n) of the sorted
 * samples, so every statistic printed is a duration that was actually observed.
 *
 * Frozen clock. On an injected clock that does not move inside a run (the demo, the Proving Cohort, most tests)
 * every automated step records a duration of 0 ms. Reporting "0 ms" would present an artefact of the clock as a
 * measurement, so the rule is applied claim by claim: a claim whose automated completions ALL have duration 0 ran on
 * a clock that did not move, and its automated durations are left out of the processing figures. A claim with at
 * least one non-zero automated duration ran on a moving clock, and all of its durations count, zeros included.
 * When no claim has a measured automated duration the report says `clock: "frozen"` and returns `processing: null`
 * for the automated steps. In a store that mixes simulated history with live claims (a seeded Proving Cohort plus
 * claims submitted afterwards) the report is `measured` and `processing.n` counts the live completions only, so it
 * can be far below `executions`. Time a person took at the gate spans clock moves and is always reported.
 *
 * What this cannot tell you: handling time apart from queue time, anything about a wait that has not ended, time
 * spent inside a step (tool and model calls are not events), or whether a charter target is a sensible target.
 *
 * Pure: no clock, no I/O. Events are ordered by `seq` only; timestamps are used for differences, never for order.
 */
import { formatMinutes } from "@/components/charter/governance-view";
import type { DurationStat, DwellReport, EventLog, ProcessCharter, StepDwell, StepId, TraceCase, TraceEvent } from "@/core/types";

/** The review gate: the one step whose wait is measured between `suspend` and `complete`. */
export const GATE_STEP: StepId = "human_review";

const MINUTE_MS = 60_000;

/** "< 1 s" / "42 s" / "12 min" / "3.2 h" / "2.1 d" for a span in milliseconds; "—" when there is none. */
export function formatSpan(ms: number | null | undefined): string {
  return formatMinutes(typeof ms === "number" && Number.isFinite(ms) ? ms / MINUTE_MS : null);
}

/** Value at rank ceil(n × numerator / denominator), 1-based, of an ascending list (nearest-rank percentile). */
function nearestRank(sorted: readonly number[], numerator: number, denominator: number): number {
  const rank = Math.ceil((sorted.length * numerator) / denominator);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/**
 * Nearest-rank median and 90th percentile with the sample count and the maximum; null for no samples.
 * Samples that are not finite, non-negative numbers are left out rather than guessed at.
 */
export function durationStat(samples: readonly number[]): DurationStat | null {
  const sorted = samples.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  return { n: sorted.length, medianMs: nearestRank(sorted, 1, 2), p90Ms: nearestRank(sorted, 9, 10), maxMs: sorted[sorted.length - 1] };
}

/**
 * A step's median processing time as a multiple of the charter's expected duration (1 = on target, 2 = twice the
 * target). Null when processing was not measured or the charter gives no positive target. The target is whatever
 * the charter's authors wrote: a multiple of it says how the run compares with their intent, not with a benchmark.
 */
export function expectedRatio(step: Pick<StepDwell, "processing" | "expectedMins">): number | null {
  if (!step.processing || !(step.expectedMins > 0)) return null;
  return step.processing.medianMs / MINUTE_MS / step.expectedMins;
}

/**
 * What a report's figures include and what they cannot show, as sentences. One list for the API payload, the demo
 * section and the page, so the limits travel with the numbers instead of living only in the UI.
 * `synthetic` is true when the store holds Proving Cohort claims.
 */
export function dwellCaveats(report: Pick<DwellReport, "clock"> & Partial<Pick<DwellReport, "steps">>, opts: { synthetic?: boolean } = {}): string[] {
  const out = [
    "Gate dwell is queue plus handling: it runs from the claim entering the review queue to the decision. Reviewer pick-up time is not recorded, so time spent waiting cannot be separated from time spent deciding.",
    "Claims still waiting at the review gate are counted, not timed: an open wait is not in the dwell figures until it is decided.",
    "Expected durations are targets written into the Process Charter by its authors, not benchmarks.",
    "Tool and model calls inside a step are not events, so time is not broken down below the step.",
  ];
  if (report.clock === "frozen") {
    out.push("Clock: simulated. Time does not move inside a run, so automated processing time is not measured (null). That is not the same as zero.");
  } else {
    // A store that mixes simulated history with live claims: say how much of the processing column is measured.
    const automated = (report.steps ?? []).filter((s) => s.agent !== "human");
    const completions = automated.reduce((sum, s) => sum + s.executions, 0);
    const measured = automated.reduce((sum, s) => sum + (s.processing?.n ?? 0), 0);
    if (measured < completions) {
      out.push(
        `Processing time is measured for ${measured} of ${completions} automated step completions. The others recorded no duration, or belong to claims whose automated steps all recorded 0 ms (a simulated clock that does not move inside a run): they are left out, not counted as zero, so a step's sample count (n) can be far below its runs.`,
      );
    }
  }
  if (opts.synthetic) {
    out.push("The store holds Proving Cohort claims: reviewer delays, late reviews, information requests and payout reversals are scripted, so the dwell distribution is authored, not observed.");
  }
  return out;
}

interface StepTally {
  executions: number;
  /** `durationMs` of completions by an agent or the system, from claims whose clock moved inside a run. */
  automated: number[];
  /** `durationMs` of completions by a person. */
  human: number[];
  waits: number[];
  selfLoops: number;
  loops: number;
  reworkCases: number;
}

const newTally = (): StepTally => ({ executions: 0, automated: [], human: [], waits: [], selfLoops: 0, loops: 0, reworkCases: 0 });

const timeOf = (iso: unknown): number | undefined => {
  const ms = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(ms) ? undefined : ms;
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Per-step processing, waiting and rework, the review gate's dwell, and the step with the largest median wait. */
export function computeDwell(log: EventLog, charter: ProcessCharter): DwellReport {
  // One entry per case id (a repeated id keeps the first); events of cases the log does not list are ignored.
  const cases = new Map<string, TraceCase>();
  for (const c of log.cases) if (!cases.has(c.caseId)) cases.set(c.caseId, c);
  const eventsByCase = new Map<string, { ev: TraceEvent; index: number }[]>();
  for (const id of cases.keys()) eventsByCase.set(id, []);
  log.events.forEach((ev, index) => eventsByCase.get(ev.caseId)?.push({ ev, index }));

  // One row per charter step (a repeated node id keeps the first). A Map, so a hostile activity name matches nothing.
  const nodes = charter.nodes.filter((node, i, all) => all.findIndex((n) => n.id === node.id) === i);
  const tallies = new Map<string, StepTally>(nodes.map((n) => [n.id, newTally()]));

  const gateDwell: number[] = [];
  /** Automated completions that recorded a duration, over every claim (measured or not). */
  let automatedCompletions = 0;
  let decided = 0;
  let open = 0;
  let infoLoops = 0;
  let reworkCases = 0;

  for (const caseId of cases.keys()) {
    const ordered = (eventsByCase.get(caseId) ?? []).sort((a, b) => a.ev.seq - b.ev.seq || a.index - b.index).map(({ ev }) => ev);
    const completions = new Map<string, number>();
    const repeated = new Set<string>();
    let lastCompleted: string | undefined;
    /** Time of the latest row that ended or released a step; undefined before any, or when that row's time is unreadable. */
    let releasedAt: number | undefined;
    let waiting = false;
    let suspendedAt: number | undefined;
    /** This claim's automated durations, held back until the claim is known to have run on a moving clock. */
    const automatedHere: { tally: StepTally; durationMs: number }[] = [];

    for (const ev of ordered) {
      const at = timeOf(ev.at);
      const tally = tallies.get(ev.activity);
      const gate = ev.activity === GATE_STEP;
      switch (ev.lifecycle) {
        case "start":
          if (tally && at !== undefined && releasedAt !== undefined) tally.waits.push(Math.max(0, at - releasedAt));
          break;
        case "complete": {
          const before = completions.get(ev.activity) ?? 0;
          if (before > 0) {
            repeated.add(ev.activity);
            if (tally) {
              if (lastCompleted === ev.activity) tally.selfLoops += 1;
              else tally.loops += 1;
            }
          }
          completions.set(ev.activity, before + 1);
          lastCompleted = ev.activity;
          if (tally) {
            tally.executions += 1;
            if (typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) && ev.durationMs >= 0) {
              if (ev.resourceType === "human") tally.human.push(ev.durationMs);
              else automatedHere.push({ tally, durationMs: ev.durationMs });
            }
          }
          if (gate && waiting) {
            decided += 1;
            if (at !== undefined && suspendedAt !== undefined) gateDwell.push(Math.max(0, at - suspendedAt));
            waiting = false;
            suspendedAt = undefined;
          }
          releasedAt = at;
          break;
        }
        case "skip":
        case "fail":
        case "reopen":
          // The step ended without completing (or was handed back): whatever starts next waited from here.
          // At the gate this also ends a wait without a decision; it is neither decided nor still open.
          if (gate) {
            waiting = false;
            suspendedAt = undefined;
          }
          releasedAt = at;
          break;
        case "suspend":
          // Re-polls of a waiting gate are not logged; if one ever were, the wait still began at the first suspend.
          if (gate && !waiting) {
            waiting = true;
            suspendedAt = at;
          }
          break;
        case "info_request":
          infoLoops += 1;
          break;
        default:
          break;
      }
    }

    // All-zero automated durations are the mark of a clock that did not move inside this claim's runs: they are
    // artefacts, not measurements, and must not be pooled with claims that ran on a real clock.
    automatedCompletions += automatedHere.length;
    if (automatedHere.some((sample) => sample.durationMs > 0)) for (const sample of automatedHere) sample.tally.automated.push(sample.durationMs);

    if (waiting) open += 1;
    if (repeated.size > 0) reworkCases += 1;
    for (const step of repeated) {
      const tally = tallies.get(step);
      if (tally) tally.reworkCases += 1;
    }
  }

  // Frozen: automated steps completed, and not one claim recorded a non-zero automated duration.
  const frozen = automatedCompletions > 0 && [...tallies.values()].every((t) => t.automated.length === 0);

  const steps: StepDwell[] = nodes.map((node) => {
    const t = tallies.get(node.id) ?? newTally();
    // The human step reports time a person took; a pass decided by the straight-through policy is an execution
    // without a processing sample. `automated` holds measured durations only (none at all on a frozen clock).
    const samples = node.agent === "human" ? t.human : [...t.automated, ...t.human];
    return {
      step: node.id,
      agent: node.agent,
      executions: t.executions,
      processing: durationStat(samples),
      waitBefore: durationStat(t.waits),
      expectedMins: node.expectedDurationMins,
      selfLoops: t.selfLoops,
      loops: t.loops,
      reworkCases: t.reworkCases,
    };
  });

  const dwell = durationStat(gateDwell);

  // The step with the largest median wait. For the gate the wait is its dwell (the queue is inside the step, after
  // it starts); for every other step it is the wait before it starts. Ties keep charter order; all-zero is no bottleneck.
  let bottleneck: DwellReport["bottleneck"] = null;
  let largest = 0;
  for (const s of steps) {
    const before = s.waitBefore;
    let median = before?.medianMs ?? 0;
    let basis = before ? `Median wait before start ${formatSpan(before.medianMs)} over ${plural(before.n, "start")}: the time since the previous step in the claim ended.` : "";
    if (s.step === GATE_STEP && dwell && dwell.medianMs >= median) {
      median = dwell.medianMs;
      basis = `Median gate dwell ${formatSpan(dwell.medianMs)} over ${plural(dwell.n, "decided wait")}, from the claim entering the review queue to its decision: queue plus handling, because reviewer pick-up time is not recorded.`;
    }
    if (median > largest) {
      largest = median;
      bottleneck = { step: s.step, basis };
    }
  }

  return {
    clock: frozen ? "frozen" : "measured",
    steps,
    gate: { decided, open, dwell, infoLoops },
    rework: { hits: reworkCases, n: cases.size },
    bottleneck,
  };
}
