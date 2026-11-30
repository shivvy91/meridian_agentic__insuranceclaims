/**
 * Dwell and Rework Assay — the per-step table, the review-gate panel and the bottleneck callout (server components).
 *
 * Every figure is a duration that was observed (nearest-rank median and 90th percentile) with its sample count
 * beside it. Where the clock cannot support a figure the cell says so in words ("not measured on a simulated
 * clock") instead of printing zero, and the gate's dwell is labelled "queue plus handling" wherever it appears,
 * because reviewer pick-up time is not recorded. Tints only reinforce what the text already says.
 */
import type { ReactElement } from "react";
import { durationHeat, heatStyle } from "@/components/charter/governance-view";
import { EmptyState, KpiTile } from "@/components/ui";
import type { DurationStat, DwellReport, ProcessCharter, StepDwell } from "@/core/types";
import { dwellCaveats, expectedRatio, formatSpan, GATE_STEP } from "@/insights/dwell";
import { ShareText } from "./frame";
import { InsightStyles } from "./InsightStyles";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** With fewer samples than this the nearest-rank 90th percentile is simply the largest sample. */
const P90_MIN_SAMPLES = 10;

export function DwellStyles(): ReactElement {
  return (
    <>
      <InsightStyles />
      <style href="meridian-insights-dwell" precedence="default">
        {DWELL_CSS}
      </style>
    </>
  );
}

function agentLabel(agent: StepDwell["agent"], agentNames: Readonly<Record<string, string>> | undefined): string {
  if (agent === "human") return "Human reviewer";
  const name = agentNames && Object.prototype.hasOwnProperty.call(agentNames, agent) ? agentNames[agent] : undefined;
  return typeof name === "string" && name.trim() !== "" ? name : agent;
}

function StatCell({ stat, note, runs }: { stat: DurationStat; note?: string; runs?: number }): ReactElement {
  return (
    <>
      <span className="tabular">{formatSpan(stat.medianMs)}</span>
      <span className="dw-sub">
        p90 {formatSpan(stat.p90Ms)} · n = {stat.n}
        {runs !== undefined && runs > stat.n ? ` of ${runs} runs` : ""}
      </span>
      {note && <span className="dw-sub">{note}</span>}
    </>
  );
}

/**
 * The mixed-store caveat from `dwellCaveats`: on a measured clock, how many automated completions the processing
 * figures rest on, when that is fewer than all of them (simulated history next to live claims). Undefined otherwise.
 */
function partialProcessingCaveat(report: DwellReport): string | undefined {
  if (report.clock === "frozen") return undefined;
  return dwellCaveats(report).find((c) => c.startsWith("Processing time is measured for"));
}

/** An automated step that completed but has no measured processing sample (frozen claims or no recorded duration). */
const unmeasured = (s: StepDwell): boolean => s.agent !== "human" && s.executions > 0 && s.processing === null;

/** "2.0× target", or "under 0.1× target" for a median far below it. */
function ratioText(ratio: number): string {
  return ratio < 0.1 ? "under 0.1× target" : `${ratio.toFixed(1)}× target`;
}

export interface DwellTableProps {
  report: DwellReport;
  charter: ProcessCharter;
  /** Display names by agent id (MeridianService.agents()); ids are shown when absent. */
  agentNames?: Readonly<Record<string, string>>;
  /** True when the store holds Proving Cohort claims: the waits that span a clock move are then scripted. */
  synthetic?: boolean;
}

/** One row per charter step: executions, processing time, wait before start, the charter target, and rework. */
export function DwellTable({ report, charter, agentNames, synthetic }: DwellTableProps): ReactElement {
  const cases = report.rework.n;
  if (cases === 0) {
    return <EmptyState title="No claims yet">Load the demo claims or seed the Proving Cohort; each step then shows how long claims waited for it and whether it repeated.</EmptyState>;
  }
  const labelOf = new Map(charter.nodes.map((n) => [n.id as string, n.label]));
  const frozen = report.clock === "frozen";
  const partial = partialProcessingCaveat(report);

  return (
    <div className="stack-sm">
      <DwellStyles />
      <div className="table-wrap ins-scroll">
        <table className="table dw-table">
          <caption>
            Dwell and rework per step over {plural(cases, "claim")}, against charter v{charter.version}. Durations are nearest-rank medians with the 90th percentile and the sample count beneath.{" "}
            {frozen
              ? "Clock: simulated. Time does not move inside a run, so automated processing time is not measured."
              : `Clock: measured. Processing times are the durations the ledger recorded.${partial ? " Only some automated completions have a measured duration, so a step's sample count can be below its executions (see the note on processing time)." : ""}`}
          </caption>
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col">Agent</th>
              <th scope="col" className="num">
                Executions
              </th>
              <th scope="col" className="num">
                Processing time
              </th>
              <th scope="col" className="num">
                Wait before start
              </th>
              <th scope="col" className="num">
                Against charter target
              </th>
              <th scope="col" className="num">
                Self-loops
              </th>
              <th scope="col" className="num">
                Loops
              </th>
              <th scope="col" className="num">
                Rework claims
              </th>
            </tr>
          </thead>
          <tbody>
            {report.steps.map((s) => {
              const gate = s.step === GATE_STEP;
              const ratio = expectedRatio(s);
              const heat = s.processing ? durationHeat(s.processing.medianMs / 60_000, s.expectedMins) : undefined;
              return (
                <tr key={s.step}>
                  <th scope="row">
                    {labelOf.get(s.step) ?? s.step} <span className="dw-id">{s.step}</span>
                  </th>
                  <td>{agentLabel(s.agent, agentNames)}</td>
                  <td className="num">{s.executions}</td>
                  <td className="num">
                    {s.processing ? (
                      <StatCell stat={s.processing} note={s.agent === "human" ? "queue plus handling" : undefined} runs={s.agent === "human" ? undefined : s.executions} />
                    ) : frozen && unmeasured(s) ? (
                      <span className="dw-unmeasured">not measured on a simulated clock</span>
                    ) : unmeasured(s) ? (
                      <>
                        <span className="dw-unmeasured">no measured sample</span>
                        <span className="dw-sub">{s.executions} {s.executions === 1 ? "run" : "runs"} left out, not counted as zero</span>
                      </>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td className="num">{s.waitBefore ? <StatCell stat={s.waitBefore} /> : <span className="muted">—</span>}</td>
                  <td className="num dw-ratio" style={heatStyle(heat)}>
                    {ratio === null ? <span className="muted">{frozen && unmeasured(s) ? "not measured" : "—"}</span> : <span className="tabular">{ratioText(ratio)}</span>}
                    <span className="dw-sub">target {formatSpan(s.expectedMins * 60_000)}</span>
                  </td>
                  <td className="num">{s.selfLoops}</td>
                  <td className="num">{s.loops}</td>
                  <td className="num nowrap">
                    {s.reworkCases > 0 ? (
                      <span className="dw-flag">
                        <span aria-hidden="true">↻</span> <ShareText share={{ hits: s.reworkCases, n: cases }} />
                      </span>
                    ) : (
                      <span className="muted">None</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <ul className="dw-notes">
        <li>
          <strong>Executions</strong> are completions of the step. Failed attempts and skipped steps are in the Trace Register and on Worked Paths, not in this count.
        </li>
        <li>
          <strong>Processing time</strong> is the duration the ledger recorded when the step completed.{" "}
          {frozen
            ? "On this simulated clock time does not move inside a run, so every automated step recorded 0 ms. That is an artefact of the clock and is shown as not measured, never as zero."
            : `${partial ? `${partial} ` : ""}Tool and model calls inside a step are not separate events, so the time is not broken down further.`}{" "}
          For the review gate it is the time from the gate opening to a person&rsquo;s decision: queue plus handling.
        </li>
        <li>
          <strong>Wait before start</strong> is the time from the previous step ending (completing, being skipped, failing or being reopened) to this step starting. The first step of a claim has
          nothing before it. {frozen && "Inside one run of a simulated clock this is zero by construction; only waits that span a clock move carry a real span."}
        </li>
        <li>
          <strong>Charter targets</strong> are the expected durations written into the Process Charter by its authors. They are targets, not benchmarks: a multiple of a target compares the run
          with that intent and says nothing about whether the target is right.
        </li>
        <li>
          <strong>Self-loop:</strong> the step completed twice in a row. <strong>Loop:</strong> it completed again after another step. Rework is the two together: completions beyond the first on
          a claim. A retry after a failed attempt is not rework.
        </li>
        {synthetic && (
          <li>
            <strong>Scripted in the Proving Cohort.</strong> Waits that span a clock move (the review gate, a payout re-issued after a return) follow the cohort&rsquo;s authored schedule, and the
            payout reversals behind the rework counts are planted. The table demonstrates the measurement; it is not a finding about where time goes.
          </li>
        )}
      </ul>
    </div>
  );
}

export interface GatePanelProps {
  report: DwellReport;
  /** True when the store holds Proving Cohort claims: the reviewer delays are then scripted. */
  synthetic?: boolean;
}

/** The review gate: waits decided, dwell (queue plus handling), information requests, and waits still open. */
export function GatePanel({ report, synthetic }: GatePanelProps): ReactElement {
  const { gate } = report;
  const passes = report.steps.find((s) => s.step === GATE_STEP)?.executions ?? 0;
  const unwaited = Math.max(0, passes - gate.decided);
  const dwell = gate.dwell;

  return (
    <div className="stack-sm">
      <DwellStyles />
      <div className="kpi-grid" role="list" aria-label="Review gate">
        <div role="listitem">
          <KpiTile label="Decided after waiting" value={gate.decided} hint={dwell && dwell.n < gate.decided ? `${dwell.n} with a readable wait` : "waits that ended in a decision"} />
        </div>
        <div role="listitem">
          <KpiTile label="Dwell, median" value={dwell ? formatSpan(dwell.medianMs) : "—"} hint="queue plus handling" tone={dwell ? "accent" : undefined} />
        </div>
        <div role="listitem">
          <KpiTile label="Dwell, 90th percentile" value={dwell ? formatSpan(dwell.p90Ms) : "—"} hint={dwell ? `queue plus handling · longest ${formatSpan(dwell.maxMs)}` : "queue plus handling"} />
        </div>
        <div role="listitem">
          <KpiTile label="Information requests" value={gate.infoLoops} hint="loops back to the claimant" />
        </div>
        <div role="listitem">
          <KpiTile label="Still waiting" value={gate.open} hint="counted, not timed" tone={gate.open > 0 ? "warning" : undefined} />
        </div>
      </div>
      <ul className="dw-notes">
        <li>
          <strong>Dwell is queue plus handling.</strong> It runs from the claim entering the review queue to the decision. The moment a reviewer picks a claim up is not recorded, so time spent
          waiting cannot be separated from time spent deciding.
        </li>
        <li>An information request does not restart the wait: dwell spans the whole time from the queue to the decision, including the loop back to the claimant.</li>
        <li>
          Claims still waiting have no end time yet and are left out of the dwell figures, so a long open wait is not reflected until it is decided.
          {gate.open > 0 ? ` ${plural(gate.open, "claim")} ${gate.open === 1 ? "is" : "are"} waiting now.` : ""}
        </li>
        {unwaited > 0 && (
          <li>
            {`${unwaited} gate ${unwaited === 1 ? "pass" : "passes"}`} had no recorded wait (decided in the same run, for example by the straight-through policy) and{" "}
            {unwaited === 1 ? "is" : "are"} not in these figures.
          </li>
        )}
        {dwell && dwell.n < P90_MIN_SAMPLES && <li>With fewer than {P90_MIN_SAMPLES} decided waits the 90th percentile is the longest wait.</li>}
        {synthetic && (
          <li>
            <strong>Scripted in the Proving Cohort.</strong> Reviewer delays, late reviews and information requests are authored by the cohort schedule, so this distribution demonstrates the
            measurement; it is not an observation of how long reviewers take.
          </li>
        )}
      </ul>
    </div>
  );
}

export interface BottleneckCalloutProps {
  report: DwellReport;
  charter: ProcessCharter;
}

/** The one step with the largest median wait and what that figure is based on; says so when nothing waited. */
export function BottleneckCallout({ report, charter }: BottleneckCalloutProps): ReactElement {
  const { bottleneck } = report;
  if (!bottleneck) {
    return (
      <div className="callout" role="note">
        <p className="callout-title">No step stands out</p>
        <p>Every step&apos;s median wait is zero, so no step stands out. Individual waits can still be long: the gate panel shows the 90th percentile and the longest decided wait. Claims still waiting at the review gate are counted there, not timed.</p>
      </div>
    );
  }
  const label = charter.nodes.find((n) => n.id === bottleneck.step)?.label ?? bottleneck.step;
  return (
    <div className="callout callout-info" role="note">
      <DwellStyles />
      <p className="callout-title">
        Largest median wait: {label} <span className="dw-id">{bottleneck.step}</span>
      </p>
      <p>{bottleneck.basis}</p>
      <p className="small muted">The step where the median claim waited longest, among waits that have ended. It is a measurement of where time went, not a finding about why.</p>
    </div>
  );
}

const DWELL_CSS = `
.dw-table td, .dw-table th { vertical-align: top; }
.dw-table tbody th { font-weight: 600; text-align: left; }
.dw-id { font-family: var(--font-mono); font-size: 0.75rem; font-weight: 400; color: var(--text-muted); }
.dw-sub { display: block; color: var(--text-muted); font-size: 0.75rem; font-variant-numeric: tabular-nums; }
.dw-unmeasured { color: var(--text-muted); font-style: italic; }
.dw-flag { color: var(--warning-fg); font-weight: 600; }
.dw-ratio .dw-sub { color: var(--text); }
.dw-table tbody tr:nth-child(even) th { background: color-mix(in srgb, var(--panel-2) 55%, transparent); }
.dw-table tbody tr:hover th { background: var(--accent-soft); }
.dw-table tbody tr:last-child th { border-bottom: 0; }
.dw-notes { margin: 0; padding-left: 18px; color: var(--text-muted); font-size: 0.8125rem; line-height: 1.5; display: grid; gap: 4px; max-width: 110ch; }
.dw-notes strong { color: var(--text); font-weight: 600; }
`;
