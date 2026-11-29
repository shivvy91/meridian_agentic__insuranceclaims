import type { EvalMetricView, EvalReportView } from "@/core/telemetry";
import { Badge, Card, EmptyState } from "@/components/ui";
import { formatDateTime, formatPercent } from "@/lib/format";
import { formatCount, formatMs } from "./format";

export type EvalLoad = { status: "ok"; report: EvalReportView } | { status: "missing" } | { status: "invalid"; reason: string };

const MAX_METRICS = 14;

function formatMetric(kind: EvalMetricView["kind"], v: number | null | undefined): string {
  if (v === undefined) return "—";
  if (v === null) return "not measured";
  if (kind === "ratio") return formatPercent(v, 1);
  if (kind === "ms") return formatMs(v);
  if (kind === "count") return formatCount(v);
  return Number.isInteger(v) ? formatCount(v) : v.toFixed(3);
}

function Verdict({ pass }: { pass?: boolean }) {
  if (pass === undefined) return <span className="muted small">no threshold</span>;
  return <Badge tone={pass ? "success" : "danger"}>{pass ? "Pass" : "Below threshold"}</Badge>;
}

function MetricsTable({ metrics }: { metrics: EvalMetricView[] }) {
  const shown = metrics.slice(0, MAX_METRICS);
  return (
    <div className="table-wrap">
      <table className="table">
        <caption>
          Headline metrics{metrics.length > shown.length ? ` (${shown.length} of ${metrics.length}; thresholded metrics first)` : ""}
        </caption>
        <thead>
          <tr>
            <th scope="col">Metric</th>
            <th scope="col" className="num">
              Value
            </th>
            <th scope="col" className="num">
              Threshold
            </th>
            <th scope="col">Verdict</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((m) => (
            <tr key={m.key}>
              <th scope="row" className="small" style={{ fontWeight: 500 }}>
                {m.label}
              </th>
              <td className="num">
                {formatMetric(m.kind, m.value)}
                {m.sample && (
                  <div className="small muted">
                    {formatCount(m.sample.hits)}/{formatCount(m.sample.total)}
                  </div>
                )}
              </td>
              <td className="num muted">
                {m.threshold === undefined ? "—" : `${m.direction === "max" ? "≤" : "≥"} ${formatMetric(m.kind, m.threshold)}`}
              </td>
              <td>
                <span className="stack-xs">
                  <Verdict pass={m.pass} />
                  {m.note && <span className="small muted">{m.note}</span>}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The "Offline evaluation" card: headline results of the last `npm run eval` (evals/reports/latest.json). */
export function EvalCard({ load, reportPath }: { load: EvalLoad; reportPath: string }) {
  const subtitle = "Golden-dataset evaluation of the agent pipeline — run offline, independent of the live claim book";
  if (load.status !== "ok") {
    return (
      <Card id="evaluation" title="Offline evaluation" subtitle={subtitle}>
        <EmptyState title={load.status === "missing" ? "No evaluation report yet" : "Evaluation report could not be read"}>
          <p>
            Run <code className="ai-code">npm run eval</code> to score the pipeline against the labeled FNOL dataset; it writes{" "}
            <code className="ai-code">{reportPath}</code>, which this card reads from disk.
          </p>
          {load.status === "invalid" && <p className="small">{load.reason}</p>}
        </EmptyState>
      </Card>
    );
  }
  const r = load.report;
  const failing = r.metrics.filter((m) => m.pass === false).length;
  return (
    <Card
      id="evaluation"
      title="Offline evaluation"
      subtitle={subtitle}
      actions={r.passed === undefined ? undefined : <Badge tone={r.passed ? "success" : "danger"}>{r.passed ? "All thresholds met" : `${failing || "Some"} threshold${failing === 1 ? "" : "s"} missed`}</Badge>}
    >
      <div className="stack-sm">
        <div className="ai-eval-meta small">
          {r.mode && (
            <Badge tone={/llm|claude/i.test(r.mode) ? "accent" : "neutral"} title="Execution mode the evaluation ran in">
              Mode: {r.mode}
            </Badge>
          )}
          {r.split && <Badge>Split: {r.split}</Badge>}
          {r.cases !== undefined && <span className="muted">{formatCount(r.cases)} cases</span>}
          {r.failingCases !== undefined && <span className="muted">· {formatCount(r.failingCases)} failing</span>}
          {r.generatedAt && (
            <span className="muted">
              · run <time dateTime={r.generatedAt}>{formatDateTime(r.generatedAt)}</time>
            </span>
          )}
        </div>
        {r.metrics.length > 0 ? <MetricsTable metrics={r.metrics} /> : <p className="small muted">The report has no headline metrics this page recognizes.</p>}
        <p className="small muted">
          Read from <code className="ai-code">{reportPath}</code>. Re-run <code className="ai-code">npm run eval</code> after changing an agent, a prompt or a
          threshold; <code className="ai-code">npm run eval:ci</code> fails the build when a metric drops below its threshold.
        </p>
      </div>
    </Card>
  );
}
