/**
 * Conformance heatmap across every claim: per step, how often it was attempted (skipped runs and claims still
 * waiting at the gate included), how many deviations were pinned to it, and its average duration against the
 * step's target — tinted so hot spots stand out.
 */
import type { ProcessCharter, StepId } from "@/core/types";
import { EmptyState } from "@/components/ui";
import { titleCase } from "@/lib/format";
import { deviationHeat, durationHeat, formatMinutes, heatStyle } from "./governance-view";
import { CharterStyles } from "./CharterStyles";

export interface ConformanceRow {
  step: StepId;
  deviations: number;
  avgDurationMins: number | null;
  /** Handler attempts (aggregateConformance), not completions: /insights/dwell counts completions. */
  executions: number;
}

export function ConformanceHeatmap({ rows, charter, claimCount }: { rows: ConformanceRow[]; charter: ProcessCharter; claimCount: number }) {
  if (claimCount === 0) return <EmptyState title="No claims yet">Load the demo claims to see conformance across runs.</EmptyState>;
  const maxDeviations = Math.max(0, ...rows.map((r) => r.deviations));
  const node = (id: StepId) => charter.nodes.find((n) => n.id === id);
  return (
    <div className="stack-sm">
      <CharterStyles />
      <div className="table-wrap">
        <table className="table row-head-table">
          <caption>
            {claimCount} claim{claimCount === 1 ? "" : "s"} replayed against charter v{charter.version}.
          </caption>
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col" className="num">
                Attempts
              </th>
              <th scope="col" className="num">
                Deviations
              </th>
              <th scope="col" className="num">
                Per attempt
              </th>
              <th scope="col" className="num">
                Avg duration
              </th>
              <th scope="col" className="num">
                Target
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const n = node(r.step);
              const rate = r.executions > 0 ? r.deviations / r.executions : null;
              return (
                <tr key={r.step}>
                  <th scope="row">
                    {n?.label ?? titleCase(r.step)}
                    {n && <span className="fact-sub">{n.lane}</span>}
                  </th>
                  <td className="num heat-cell">{r.executions}</td>
                  <td className="num heat-cell" style={heatStyle(deviationHeat(r.deviations, maxDeviations))}>
                    {r.deviations}
                  </td>
                  <td className="num heat-cell">{rate === null ? "—" : rate.toFixed(2)}</td>
                  <td className="num heat-cell" style={heatStyle(durationHeat(r.avgDurationMins, n?.expectedDurationMins))}>
                    {formatMinutes(r.avgDurationMins)}
                  </td>
                  <td className="num heat-cell muted">{formatMinutes(n?.expectedDurationMins)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="heat-legend">
        <span>
          <i className="heat-swatch" style={heatStyle({ tone: "success", intensity: 0.5 })} aria-hidden="true" /> Avg duration within target
        </span>
        <span>
          <i className="heat-swatch" style={heatStyle({ tone: "warning", intensity: 0.7 })} aria-hidden="true" /> Up to 2× target
        </span>
        <span>
          <i className="heat-swatch" style={heatStyle({ tone: "danger", intensity: 0.9 })} aria-hidden="true" /> Beyond 2× target / deviation hot spot
        </span>
      </p>
    </div>
  );
}
