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

/** The gate scored a subset of the run (e.g. dev), so its verdicts do not describe every case counted above them. */
const partialGate = (r: EvalReportView) => r.gateSplit !== undefined && r.gateSplit !== "all" && r.gateSplit !== r.split;

/** "55 cases across all splits (dev 29 · holdout 26)": what the case count covers. */
function casesScope(r: EvalReportView): string {
  const n = `${formatCount(r.cases)}${r.split && r.split !== "all" ? ` ${r.split}` : ""} case${r.cases === 1 ? "" : "s"}`;
  const breakdown = r.bySplit.length > 1 ? ` (${r.bySplit.map((s) => `${s.split} ${formatCount(s.cases)}`).join(" · ")})` : "";
  if (r.split === "all") return `${n} across all splits${breakdown}`;
  return r.split ? n : `${n}${breakdown}`;
}

/** "3 failing, all in holdout" / "3 failing: dev 1 · holdout 2": which split the failing cases are in. */
function failingScope(r: EvalReportView): string {
  const n = r.failingCases ?? 0;
  const where = r.bySplit.filter((s) => s.failing > 0);
  if (n === 0 || where.length === 0 || where.reduce((sum, s) => sum + s.failing, 0) !== n) return `${formatCount(n)} failing`;
  if (where.length === 1) return `${formatCount(n)} failing, ${n === 1 ? "in" : "all in"} ${where[0].split}`;
  return `${formatCount(n)} failing: ${where.map((s) => `${s.split} ${formatCount(s.failing)}`).join(" · ")}`;
}

const passingOf = (s: EvalReportView["bySplit"][number]) => `${formatCount(s.cases - s.failing)} of ${formatCount(s.cases)} cases pass`;

/** Which split the threshold verdicts cover, and that the other splits are reported but not gated. */
function GateScope({ r }: { r: EvalReportView }) {
  if (!partialGate(r)) return null;
  const gated = r.bySplit.find((s) => s.split === r.gateSplit);
  const others = r.bySplit.filter((s) => s.split !== r.gateSplit);
  return (
    <p className="small muted">
      The gate scores the <strong>{r.gateSplit}</strong> split only{gated ? ` (${passingOf(gated)})` : ""}, so every thresholded row below is a {r.gateSplit} result.
      {others.length > 0 && ` Other splits are reported, not gated: ${others.map((s) => `${s.split} ${passingOf(s)}`).join("; ")}.`}
    </p>
  );
}

function MetricsTable({ metrics, gateSplit }: { metrics: EvalMetricView[]; gateSplit?: string }) {
  const shown = metrics.slice(0, MAX_METRICS);
  return (
    <div className="table-wrap">
      <table className="table">
        <caption>
          Headline metrics{gateSplit ? ` · thresholds scored on ${gateSplit === "all" ? "all splits" : `the ${gateSplit} split`}` : ""}
          {metrics.length > shown.length ? ` (${shown.length} of ${metrics.length}; thresholded metrics first)` : ""}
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
  const gateLabel = partialGate(r) ? ` (${r.gateSplit} split)` : "";
  return (
    <Card
      id="evaluation"
      title="Offline evaluation"
      subtitle={subtitle}
      actions={
        r.passed === undefined ? undefined : (
          <Badge tone={r.passed ? "success" : "danger"}>{r.passed ? `All thresholds met${gateLabel}` : `${failing || "Some"} threshold${failing === 1 ? "" : "s"} missed${gateLabel}`}</Badge>
        )
      }
    >
      <div className="stack-sm">
        <div className="ai-eval-meta small">
          {r.mode && (
            <Badge tone={/llm|claude/i.test(r.mode) ? "accent" : "neutral"} title="Execution mode the evaluation ran in">
              Mode: {r.mode}
            </Badge>
          )}
          {r.cases !== undefined && <span className="muted">{casesScope(r)}</span>}
          {r.failingCases !== undefined && <span className="muted">· {failingScope(r)}</span>}
          {r.generatedAt && (
            <span className="muted">
              · run <time dateTime={r.generatedAt}>{formatDateTime(r.generatedAt)}</time>
            </span>
          )}
        </div>
        <GateScope r={r} />
        {r.metrics.length > 0 ? (
          <MetricsTable metrics={r.metrics} gateSplit={r.gateSplit} />
        ) : (
          <p className="small muted">The report has no headline metrics this page recognizes.</p>
        )}
        <p className="small muted">
          Read from <code className="ai-code">{reportPath}</code>. Re-run <code className="ai-code">npm run eval</code> after changing an agent, a prompt or a
          threshold; <code className="ai-code">npm run eval:ci</code> fails the build when a metric drops below its threshold.
        </p>
      </div>
    </Card>
  );
}
