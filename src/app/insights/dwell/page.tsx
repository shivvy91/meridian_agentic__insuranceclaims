// Import the runtime first: it loads the agent registry, which must be the root of the agent import
// graph (see src/core/runtime.ts) before anything else from that graph is evaluated.
import { getMeridian } from "@/core/runtime";
import type { Metadata } from "next";
import { DriversCard } from "@/components/insights/DriversCard";
import { BottleneckCallout, DwellTable, GatePanel } from "@/components/insights/DwellTable";
import { InsightsNav, ShareText, SyntheticBanner } from "@/components/insights/frame";
import { Badge, Card, KpiTile, PageHeader } from "@/components/ui";
import { ValidationError } from "@/core/errors";
import type { DriverTarget } from "@/core/types";
import { DEFAULT_DRIVER_TARGET, analyseDrivers, driversAsOf, parseDriverTarget } from "@/insights/drivers";
import { computeDwell } from "@/insights/dwell";
import { buildEventLog } from "@/insights/event-log";
import { MIN_RATE_N } from "@/insights/format";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Dwell and Rework" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * /insights/dwell[?target=] — Dwell and Rework Assay with the Deviation Drivers card: where claims waited, which
 * steps repeated, how long the review gate held claims (queue plus handling), and where a chosen outcome is
 * over-represented one attribute at a time. Everything is read from the Trace Register; nothing is written.
 */
export default async function DwellPage({ searchParams }: { searchParams?: SearchParams }) {
  const params = (await searchParams) ?? {};
  const svc = getMeridian();
  const [claims, events, charter, calibrations, cohort] = await Promise.all([svc.listClaims(), svc.listAudit(), svc.getCharter(), svc.listCalibrations(), svc.cohortStatus()]);
  const agentNames: Record<string, string> = Object.fromEntries(svc.agents().map((a) => [a.id, a.name]));

  const log = buildEventLog(claims, events, charter);
  const report = computeDwell(log, charter);
  // A store that mixes simulated history with live claims measures only some automated completions.
  const partlyMeasured = report.clock === "measured" && report.steps.some((s) => s.agent !== "human" && (s.processing?.n ?? 0) < s.executions);
  const cases = log.cases.length;
  const syntheticCases = log.cases.filter((c) => c.attributes.synthetic).length;
  const synthetic = syntheticCases > 0 || cohort.loaded === true;

  // An unknown ?target= cannot be a 400 on a page: show the default target and say so on the card.
  let target: DriverTarget = DEFAULT_DRIVER_TARGET;
  let unknownTarget = false;
  try {
    target = parseDriverTarget(params.target);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    unknownTarget = true;
  }
  // The request boundary is the one place the clock is read: never earlier than the cohort's simulated clock or the
  // last event in the ledger, because demo and cohort history is dated after the wall clock.
  const asOf = driversAsOf(new Date(), cohort, events);
  const analysis = analyseDrivers(log.cases, claims, calibrations, charter, target, asOf);

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Governance · Process Insights"
        title="Dwell and Rework"
        subtitle="Where claims waited, which steps ran more than once, and how long the review gate held claims. Measured from the Trace Register, the event log built from the audit ledger."
        actions={
          <span className="row row-tight">
            <Badge tone="accent" keepCase>
              v{charter.version}
            </Badge>
            <span className="small muted">active charter</span>
          </span>
        }
      />

      <InsightsNav active="dwell" />

      <SyntheticBanner cohort={cohort} liveClaims={cases - syntheticCases} />

      {cases > 0 && cases < MIN_RATE_N && (
        <p className="callout" role="note">
          Small sample: {plural(cases, "claim")}. Medians and 90th percentiles over a handful of waits are those waits, not a distribution, and every share is printed as a count (&ldquo;k of
          n&rdquo;). A percentage is added only from {MIN_RATE_N} claims.
        </p>
      )}

      {cases > 0 && (
        <>
          <div className="kpi-grid" role="list" aria-label="Dwell and Rework summary">
            <div role="listitem">
              <KpiTile label="Claims" value={cases} hint={`${log.cases.filter((c) => c.closed).length} closed · ${log.cases.filter((c) => !c.closed).length} open`} tone="accent" />
            </div>
            <div role="listitem">
              <KpiTile
                label="Claims with rework"
                value={<ShareText share={report.rework} />}
                hint={report.rework.hits === 0 ? "no step completed twice on a claim" : "a step completed more than once"}
                tone={report.rework.hits > 0 ? "warning" : undefined}
              />
            </div>
            <div role="listitem">
              <KpiTile
                label="Clock"
                value={report.clock === "frozen" ? "Simulated" : partlyMeasured ? "Partly measured" : "Measured"}
                hint={
                  report.clock === "frozen"
                    ? "automated processing time not measured"
                    : partlyMeasured
                      ? "measured for part of the runs; see the table"
                      : "processing times as the ledger recorded them"
                }
              />
            </div>
            <div role="listitem">
              <KpiTile label="Waiting at the gate" value={report.gate.open} hint="counted, not timed" tone={report.gate.open > 0 ? "warning" : undefined} />
            </div>
          </div>

          <BottleneckCallout report={report} charter={charter} />
        </>
      )}

      <Card id="steps" title="Dwell and rework per step" subtitle="One row per charter step: how often it completed, how long it took, how long claims waited for it, and whether it repeated">
        <DwellTable report={report} charter={charter} agentNames={agentNames} synthetic={synthetic} />
      </Card>

      {cases > 0 && (
        <Card id="gate" title="Review gate" subtitle="How long claims were held for a person. Dwell is queue plus handling: pick-up time is not recorded">
          <GatePanel report={report} synthetic={synthetic} />
        </Card>
      )}

      <DriversCard analysis={analysis} synthetic={synthetic} unknownTarget={unknownTarget} />

      <p className="small muted">
        The same figures as JSON: <a href="/api/insights/dwell">/api/insights/dwell</a> and <a href={`/api/insights/drivers?target=${target}`}>/api/insights/drivers?target={target}</a>. Durations in
        the API are milliseconds.
      </p>
    </div>
  );
}
