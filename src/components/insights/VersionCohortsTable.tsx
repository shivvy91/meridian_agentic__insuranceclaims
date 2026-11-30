/**
 * Version Cohorts — the claims graded under one charter version beside the claims graded under another
 * (server component, WP5).
 *
 * Every cell comes from `cohortRows`, which applies the small-sample rule in one place: while the verdict is
 * "insufficient data" every share is a count and no difference is printed. The verdict, the proving-run prediction
 * and the caveats are part of the table's reading, so they are rendered here and not left to the page.
 */
import Link from "next/link";
import type { ReactElement } from "react";
import { Badge } from "@/components/ui";
import type { VersionComparison } from "@/core/types";
import { cohortRows, predictionSentence } from "@/insights/version-cohorts";
import { InsightStyles } from "./InsightStyles";

export function VersionCohortStyles(): ReactElement {
  return (
    <>
      <style href="meridian-insights-versions" precedence="default">
        {VERSION_COHORTS_CSS}
      </style>
      <InsightStyles />
    </>
  );
}

const VERSION_COHORTS_CSS = `
.vc-verdict { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.vc-table tbody th { font-weight: 600; color: var(--heading); min-width: 170px; }
.vc-table thead th:nth-child(2), .vc-table thead th:nth-child(3) { text-transform: none; letter-spacing: 0.02em; }
.vc-table tbody tr:nth-child(even) th { background: color-mix(in srgb, var(--panel-2) 55%, transparent); }
.vc-table tbody tr:hover th { background: var(--accent-soft); }
.vc-table tbody tr:last-child th { border-bottom: 0; }
.vc-basis { display: block; font-size: 0.78rem; font-weight: 400; color: var(--text-muted); max-width: 46ch; }
.vc-prediction { margin: 0; }
.vc-caveats { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; font-size: 0.8125rem; line-height: 1.5; max-width: 96ch; overflow-wrap: anywhere; }
.vc-form { display: grid; grid-template-columns: repeat(2, minmax(180px, 1fr)) auto; gap: 12px 16px; align-items: end; }
@media (max-width: 720px) { .vc-form { grid-template-columns: 1fr; } }
.vc-versions td, .vc-versions th { overflow-wrap: break-word; padding-left: 10px; padding-right: 10px; }
.vc-versions thead th { white-space: normal; }
.vc-versions .vc-when { min-width: 13ch; }
.vc-versions .vc-change { min-width: 20ch; overflow-wrap: anywhere; }
.vc-versions .vc-id { white-space: nowrap; }
.vc-versions tbody tr:nth-child(even) th { background: color-mix(in srgb, var(--panel-2) 55%, transparent); }
.vc-versions tbody tr:hover th { background: var(--accent-soft); }
.vc-versions tbody tr:last-child th { border-bottom: 0; }
`;

export function VersionCohortsTable({ comparison }: { comparison: VersionComparison }): ReactElement {
  const { from, to, verdict, minCohort, variantDistance, predicted, caveats } = comparison;
  const same = from.version === to.version;
  const compared = verdict === "compared";
  const rows = cohortRows(comparison);
  const prediction = predictionSentence(comparison);
  const showChange = compared && !same;

  return (
    <div className="stack-sm">
      <VersionCohortStyles />
      <p className="vc-verdict">
        {compared ? <Badge tone="info">Compared</Badge> : <Badge tone="warning">Insufficient data</Badge>}
        <span>
          {compared
            ? `Both cohorts hold at least ${minCohort} graded claims, so rates are printed. That makes the two comparable in size; it does not make a difference between them an effect of the charter change.`
            : `A cohort needs at least ${minCohort} graded claims before rates are printed. v${from.version} has ${from.gradedClaims}${same ? "" : ` and v${to.version} has ${to.gradedClaims}`}, so every figure below is a count and no difference is computed. With one version bump on live data this is the expected result.`}
        </span>
      </p>

      <div className="table-wrap ins-scroll">
        <table className="table vc-table">
          <caption>
            Version cohorts: claims whose latest pre-decision grade was made under {same ? `charter v${to.version}` : `charter v${from.version} and under charter v${to.version}`}. Shares are counts (&ldquo;k
            of n&rdquo;); a percentage is added only when both cohorts hold at least {minCohort} graded claims.
          </caption>
          <thead>
            <tr>
              <th scope="col">Measure</th>
              <th scope="col" className="num">
                v{from.version}
              </th>
              {!same && (
                <th scope="col" className="num">
                  v{to.version}
                </th>
              )}
              {showChange && (
                <th scope="col" className="num">
                  Difference
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <th scope="row">
                  {row.label}
                  <span className="vc-basis">{row.basis}</span>
                </th>
                <td className="num">{row.from}</td>
                {!same && <td className="num">{row.to}</td>}
                {showChange && <td className="num">{row.change ?? <span className="muted">—</span>}</td>}
              </tr>
            ))}
            {showChange && (
              <tr>
                <th scope="row">
                  Path-mix distance
                  <span className="vc-basis">total variation distance between the two path-variant mixes: 0 = the same mix, 1 = no path in common</span>
                </th>
                <td className="num" colSpan={3}>
                  {variantDistance === null ? <span className="muted">not computed</span> : variantDistance.toFixed(2)}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {!same && (
        <div className="callout callout-info" role="note">
          <p className="callout-title">Proving-run prediction beside the observed change</p>
          {prediction && predicted ? (
            <p className="vc-prediction">
              {prediction} See{" "}
              <Link href="/insights/proving#runs" className="mono">
                {predicted.provingRunId}
              </Link>{" "}
              in the recorded proving runs. The prediction and the observation are over different claims: read them side by side, not as a test of one by the other.
            </p>
          ) : (
            <p className="vc-prediction">No proving-run prediction is available for v{to.version}. The reason is in the list below.</p>
          )}
        </div>
      )}

      <div className="callout callout-warning" role="note">
        <p className="callout-title">Read this with care</p>
        <ul className="vc-caveats">
          {caveats.map((caveat, i) => (
            <li key={i}>{caveat}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}
