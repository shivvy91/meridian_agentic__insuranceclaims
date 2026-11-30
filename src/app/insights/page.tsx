// Import the runtime first: it loads the agent registry, which must be the root of the agent import
// graph (see src/core/runtime.ts) before anything else from that graph is evaluated.
import { getMeridian } from "@/core/runtime";
import { STEP_ORDER } from "@/agents/registry";
import type { Metadata } from "next";
import { CohortLoader, InsightsNav, ShareText, SyntheticBanner } from "@/components/insights/frame";
import { PathsCanvas } from "@/components/insights/PathsCanvas";
import { WorkedPathsTable } from "@/components/insights/WorkedPathsTable";
import { Badge, Card, EmptyState, KpiTile, PageHeader } from "@/components/ui";
import { buildEventLog, summarizeEventLog } from "@/insights/event-log";
import { MIN_RATE_N } from "@/insights/format";
import { computePaths, mostCommonPath } from "@/insights/paths";
import { formatDateTime } from "@/lib/format";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Process Insights" };

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * /insights — Worked Paths, the hub of the Process Insights pages: the Trace Register (the event log built from the
 * audit ledger), the path variants in it, and the directly-follows overlay on the charter. Read-only.
 */
export default async function WorkedPathsPage() {
  const svc = getMeridian();
  const [claims, events, charter, cohort] = await Promise.all([svc.listClaims(), svc.listAudit(), svc.getCharter(), svc.cohortStatus()]);
  const log = buildEventLog(claims, events, charter);
  const register = summarizeEventLog(log);
  const report = computePaths(log, charter);
  const top = mostCommonPath(report);
  const liveClaims = register.synthetic.n - register.synthetic.hits;
  const undeclared = report.edges.filter((e) => !e.declared).length;

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Governance · Process Insights"
        title="Worked Paths"
        subtitle="How claims actually moved through the Process Charter: the event log built from the audit ledger, the path variants in it, and how often each declared flow was taken."
        actions={
          <span className="row row-tight">
            <Badge tone="accent" keepCase>
              v{charter.version}
            </Badge>
            <span className="small muted">active charter</span>
          </span>
        }
      />

      <InsightsNav active="paths" />

      <SyntheticBanner cohort={cohort} liveClaims={liveClaims} />

      <section className="stack-sm" aria-labelledby="register-title">
        <h2 className="section-title" id="register-title">
          Trace Register
        </h2>
        <div className="kpi-grid" role="list" aria-label="Trace Register summary">
          <div role="listitem">
            <KpiTile label="Cases (claims)" value={register.cases} hint={`${register.closedCases} closed · ${register.cases - register.closedCases} open`} tone="accent" />
          </div>
          <div role="listitem">
            <KpiTile label="Events" value={register.events.toLocaleString("en-US")} hint="step-level ledger rows, in ledger order" />
          </div>
          <div role="listitem">
            <KpiTile
              label="Ledger-backed cases"
              value={<ShareText share={{ hits: register.ledgerBackedCases, n: register.cases }} />}
              hint={register.degradedCases === 0 ? "every case has step rows in the ledger" : `${plural(register.degradedCases, "degraded case")} without ledger step rows`}
              tone={register.degradedCases === 0 ? "success" : "warning"}
            />
          </div>
          <div role="listitem">
            <KpiTile label="Synthetic cases" value={<ShareText share={register.synthetic} />} hint={`${plural(liveClaims, "claim")} not from the Proving Cohort`} tone={register.synthetic.hits > 0 ? "info" : undefined} />
          </div>
        </div>
        {register.degradedCases > 0 && (
          <div className="callout callout-warning" role="note">
            <p className="callout-title">{plural(register.degradedCases, "claim")} with no step rows in the ledger</p>
            <p>
              Where <code className="mono">run.trace</code> has entries, their events were rebuilt from its end times (no start events, attempts or durations); a claim that has not started has no
              events at all. These cases are flagged rather than merged silently: <span className="mono">{log.degradedCaseIds.join(", ")}</span>.
            </p>
          </div>
        )}
        <p className="small muted">
          One event per step-level ledger row (started, completed, waiting, skipped, failed, reopened, information requested). Tool and model calls inside a step are not events. Timestamps come from
          the injected clock, so in demo and cohort data many events share a timestamp; order is the ledger sequence, never the time.
          {register.firstAt && register.lastAt ? ` Events span ${formatDateTime(register.firstAt)} to ${formatDateTime(register.lastAt)}.` : ""}
        </p>
        <p className="row">
          <a className="btn btn-secondary btn-sm" href="/api/insights/event-log?format=xes">
            Download XES
          </a>
          <a className="btn btn-secondary btn-sm" href="/api/insights/event-log?format=json">
            Download JSON
          </a>
          <span className="small muted">The XES file is checked structurally by tests, not validated against the official schema. Open it in a mining tool before relying on it.</span>
        </p>
      </section>

      <div className="callout callout-info" role="note">
        <p className="callout-title">Read this as a conformance result, not a discovery</p>
        <p>
          Meridian&rsquo;s steps are orchestrated in code, so two runs can differ only by retries, skips, reopenings and loops at the review gate. The paths and the graph below therefore mostly
          mirror the charter. What they add is evidence: which declared flows were taken and how often, and any step order the charter does not declare.
        </p>
      </div>

      {report.caseCount > 0 && report.caseCount < MIN_RATE_N && (
        <p className="callout" role="note">
          Small sample: {plural(report.caseCount, "claim")}. With this few, most paths hold one or two claims, so every share is printed as a count (&ldquo;k of n&rdquo;). A percentage is added only
          from {MIN_RATE_N} claims.
        </p>
      )}

      {report.caseCount === 0 ? (
        <Card title="Path variants">
          <EmptyState title="No claims yet">
            Load the demo claims from the Command Center, or seed the Proving Cohort (<code className="mono">npm run cohort</code>), to see how claims move through the charter.
          </EmptyState>
          <CohortLoader cohort={cohort} />
        </Card>
      ) : (
        <>
          <div className="kpi-grid" role="list" aria-label="Worked Paths summary">
            <div role="listitem">
              <KpiTile label="Path variants" value={report.variants.length} hint={`across ${plural(report.caseCount, "claim")}`} tone="accent" />
            </div>
            <div role="listitem">
              <KpiTile
                label="Most common path"
                value={top ? <ShareText share={top.share} /> : "—"}
                hint={!top ? "no claim has closed yet" : top.tiedWith > 0 ? `of closed claims · tied with ${plural(top.tiedWith, "other path")}` : "of closed claims"}
              />
            </div>
            <div role="listitem">
              <KpiTile
                label="Declared flows taken"
                value={<ShareText share={{ hits: charter.edges.length - report.untraversed.length, n: charter.edges.length }} />}
                hint={report.untraversed.length === 0 ? "every declared flow was taken" : `${plural(report.untraversed.length, "declared flow")} never taken`}
              />
            </div>
            <div role="listitem">
              <KpiTile
                label="Undeclared step orders"
                value={undeclared}
                hint={undeclared === 0 ? "every observed order is declared" : "observed pairs the charter does not declare"}
                tone={undeclared === 0 ? "success" : "warning"}
              />
            </div>
          </div>

          <Card id="variants" title="Path variants" subtitle="Each claim's completed steps in order; claims with the same sequence share a row">
            <WorkedPathsTable report={report} charter={charter} />
          </Card>

          <Card id="overlay" title="Directly-follows overlay" subtitle="How many times one completed step was directly followed by another, drawn on the charter and listed below it">
            <PathsCanvas charter={charter} report={report} order={STEP_ORDER} idPrefix="worked-paths" />
          </Card>
        </>
      )}
    </div>
  );
}
