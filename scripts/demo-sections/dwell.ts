/**
 * Demo section — Dwell and Rework Assay with Deviation Drivers (WP3).
 *
 * Reads the Trace Register (the event log built from the audit ledger) and prints, per charter step, how often it
 * completed, how long it took, how long claims waited for it and whether it repeated; then the review gate's dwell
 * and one line per driver target. Every share is "k of n" (formatShare adds a percentage only from 30); a duration
 * the clock cannot support is printed as "not measured", never as zero; and the gate's dwell is labelled queue plus
 * handling wherever it appears. Read-only: nothing is written to the store.
 */
// The runtime first: it is the root of the agent import graph. The section needs it only for the service's clock.
import { insightDepsOf } from "@/core/runtime";
import type { MeridianService } from "@/core/service";
import type { DriverRow, DurationStat, StepDwell } from "@/core/types";
import {
  DRIVER_TARGETS,
  analyseDrivers,
  driverAttributeLabel,
  driverCaveats,
  driverTargetLabel,
  driverValueLabel,
  driversAsOf,
  hasContrast,
  thinTargetNote,
  type DriverAnalysis,
} from "@/insights/drivers";
import { computeDwell, dwellCaveats, expectedRatio, formatSpan } from "@/insights/dwell";
import { buildEventLog } from "@/insights/event-log";
import { MIN_RATE_N, MIN_SUPPORT, formatShare } from "@/insights/format";
import type { DemoSection } from "./io";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The service's own (injected) clock, so a demo that time-travels evaluates open clocks where its timeline ended.
 * A service that is not a Meridian runtime has no clock to hand out; the evaluation time then comes from the data
 * alone (the cohort's simulated clock and the last ledger event), never from the wall clock.
 */
function serviceClock(meridian: MeridianService): Date {
  try {
    return insightDepsOf(meridian).now();
  } catch {
    return new Date(0);
  }
}

const stat = (s: DurationStat | null): string => (s ? `${formatSpan(s.medianMs)} / ${formatSpan(s.p90Ms)} (n=${s.n})` : "—");

function processingCell(s: StepDwell, frozen: boolean): string {
  if (s.processing) return stat(s.processing);
  return frozen && s.agent !== "human" && s.executions > 0 ? "not measured" : "—";
}

function targetCell(s: StepDwell): string {
  const ratio = expectedRatio(s);
  const target = formatSpan(s.expectedMins * 60_000);
  return ratio === null ? target : `${target} (${ratio < 0.1 ? "under 0.1" : ratio.toFixed(1)}× target)`;
}

/** The first row that leans towards the target, in the analysis's own order (rows with enough support come first). */
const leadingRow = (analysis: DriverAnalysis): DriverRow | undefined => analysis.rows.find((r) => r.differencePts > 0);

function driverLine(analysis: DriverAnalysis): string[] {
  const met = formatShare(analysis.population) + (analysis.notAssessed > 0 ? ` (${analysis.notAssessed} not assessed)` : "");
  const label = driverTargetLabel(analysis.target);
  if (analysis.population.n === 0) return [label, met, "no claim can be assessed", "", "", ""];
  if (!hasContrast(analysis)) return [label, met, analysis.population.hits === 0 ? "did not occur: nothing to compare" : "occurred on every claim: nothing to compare", "", "", ""];
  const row = leadingRow(analysis);
  if (!row) return [label, met, "no attribute separates the claims", "", "", ""];
  const figures = row.inGroup.n >= MIN_RATE_N && row.rest.n >= MIN_RATE_N;
  return [
    label,
    met,
    `${driverAttributeLabel(row.attribute)}: ${driverValueLabel(row.attribute, row.value)}${figures ? ` (+${row.differencePts} pts)` : ""}`,
    formatShare(row.inGroup),
    formatShare(row.rest),
    row.support,
  ];
}

export const demoSection: DemoSection = async (meridian, io) => {
  const [claims, events, charter, calibrations, cohort] = await Promise.all([
    meridian.listClaims(),
    meridian.listAudit(),
    meridian.getCharter(),
    meridian.listCalibrations(),
    meridian.cohortStatus(),
  ]);
  const log = buildEventLog(claims, events, charter);
  const report = computeDwell(log, charter);
  const cases = log.cases.length;
  const synthetic = log.cases.some((c) => c.attributes.synthetic) || cohort.loaded === true;
  const frozen = report.clock === "frozen";
  const labelOf = new Map(charter.nodes.map((n) => [n.id as string, n.label]));

  io.section("Dwell and Rework Assay");
  if (cases === 0) {
    io.line("No claims in the store yet: load the demo claims or the Proving Cohort to see where claims wait.");
    return;
  }

  io.line(
    `${plural(cases, "claim")}, charter v${charter.version}. Clock: ${
      frozen ? "simulated (time does not move inside a run), so automated processing time is not measured" : "measured (processing times as the ledger recorded them)"
    }.`,
  );
  io.table(
    ["Step", "Agent", "Runs", "Processing med / p90", "Wait before med / p90", "Charter target", "Self-loops", "Loops", "Rework claims"],
    report.steps.map((s) => [
      s.step,
      s.agent,
      String(s.executions),
      processingCell(s, frozen),
      stat(s.waitBefore),
      targetCell(s),
      String(s.selfLoops),
      String(s.loops),
      s.reworkCases > 0 ? formatShare({ hits: s.reworkCases, n: cases }) : "none",
    ]),
    new Set([2, 6, 7]),
  );

  const { gate } = report;
  io.line(
    `Review gate: ${gate.decided} decided after waiting` +
      (gate.dwell ? `, dwell median ${formatSpan(gate.dwell.medianMs)}, p90 ${formatSpan(gate.dwell.p90Ms)}, longest ${formatSpan(gate.dwell.maxMs)} (queue plus handling)` : "") +
      `; ${plural(gate.infoLoops, "information request")}; ${gate.open} still waiting (counted, not timed).`,
  );
  io.line(`Rework: ${formatShare(report.rework)} claims completed a step more than once (self-loop = twice in a row, loop = again after another step).`);
  if (report.bottleneck) {
    io.line(`Largest median wait: ${labelOf.get(report.bottleneck.step) ?? report.bottleneck.step} (${report.bottleneck.step}). ${report.bottleneck.basis}`);
  } else {
    io.line("Largest median wait: none. Every step's median wait is zero, so no step stands out; single waits can still be long (see the review gate line).");
  }
  for (const caveat of dwellCaveats(report, { synthetic })) io.line(io.dim(caveat));

  const asOf = driversAsOf(serviceClock(meridian), cohort, events);
  const analyses = DRIVER_TARGETS.map((target) => analyseDrivers(log.cases, claims, calibrations, charter, target, asOf));

  io.section("Deviation Drivers");
  io.line("For each target: how many assessed claims met it, and the attribute value where it is most over-represented against all other claims.");
  io.table(["Target", "Met by", "Leans most towards", "In that group", "In the rest", "Support"], analyses.map(driverLine), new Set([1, 3, 4]));
  io.line(io.dim(`Support: anecdotal = fewer than ${MIN_SUPPORT} claims on one side; indicative = at least ${MIN_SUPPORT} on each. A difference in points is printed only from ${MIN_RATE_N} claims a side.`));
  const thin = analyses.filter((a) => a.rows.length > 0 && thinTargetNote(a) !== undefined);
  if (thin.length > 0) {
    io.line(
      io.dim(
        `Rare or near-universal targets (fewer than ${MIN_SUPPORT} claims on the smaller side, so every difference rests on those claims whatever the support label says): ` +
          `${thin.map((a) => `${driverTargetLabel(a.target)} (${formatShare(a.population)})`).join(", ")}.`,
      ),
    );
  }
  // The sentences every target shares, plus the evaluation time (the first target is a time-dependent one).
  for (const caveat of driverCaveats({ target: analyses[0].target, asOf: analyses[0].asOf }, { synthetic })) io.line(io.dim(caveat));
};
