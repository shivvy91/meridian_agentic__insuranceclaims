/**
 * Worked Paths — the variant table (server component).
 *
 * One row per variant: the path as an ordered list of step tokens, the claims on it as "k of n", the median cycle
 * time of its closed claims, the outcome mix, and whether steps repeated or ran in an order the charter does not
 * declare. Every state has a text label; colour only reinforces it.
 */
import Link from "next/link";
import type { ReactNode } from "react";
import { formatMinutes } from "@/components/charter/governance-view";
import { Badge, EmptyState } from "@/components/ui";
import type { PathVariant, PathsReport, ProcessCharter } from "@/core/types";
import { MIN_RATE_N } from "@/insights/format";
import { describeVariant, mostCommonPath, parsePathToken, type PathToken } from "@/insights/paths";
import { ShareText } from "./frame";
import { InsightStyles } from "./InsightStyles";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Claim links listed per path before the list is cut short (the API returns every id). */
const MAX_CLAIM_LINKS = 20;

function TokenChip({ token, label }: { token: PathToken; label?: string }) {
  if (token.open) {
    return (
      <li className="wp-tok wp-tok-open" title="This claim has not closed">
        still open
      </li>
    );
  }
  const notes: string[] = [];
  if (token.gate === "auto") notes.push("straight-through");
  if (token.gate === "human") notes.push("human decision");
  if (token.info) notes.push(token.gate ? "after information request" : "information requested, undecided");
  if (token.skipped) notes.push("skipped");
  return (
    <li className={`wp-tok${token.skipped ? " wp-tok-skipped" : ""}${token.info && !token.gate ? " wp-tok-pending" : ""}`} title={label}>
      <span className="wp-tok-step">{token.step}</span>
      {notes.length > 0 && <span className="wp-tok-note">{notes.join(", ")}</span>}
    </li>
  );
}

function outcomeMix(o: PathVariant["outcomes"]): ReactNode {
  const parts = [o.approved > 0 ? `${o.approved} approved` : "", o.denied > 0 ? `${o.denied} denied` : "", o.open > 0 ? `${o.open} undecided` : ""].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "—";
}

export function WorkedPathsTable({ report, charter }: { report: PathsReport; charter: ProcessCharter }) {
  if (report.caseCount === 0) {
    return <EmptyState title="No paths yet">Load the demo claims or seed the Proving Cohort; each claim then appears on exactly one path.</EmptyState>;
  }
  const labelOf = new Map(charter.nodes.map((n) => [n.id as string, n.label]));
  const top = mostCommonPath(report);
  const single = top && top.tiedWith === 0 ? top.variant.key : undefined;

  return (
    <div className="stack-sm">
      <style href="meridian-insights-paths-table" precedence="default">
        {PATHS_TABLE_CSS}
      </style>
      <InsightStyles />
      <div className="table-wrap ins-scroll">
        <table className="table wp-table">
          <caption>
            Path variants: {plural(report.variants.length, "distinct path")} across {plural(report.caseCount, "claim")} ({report.closedCaseCount} closed), compared with charter v{charter.version}. Each claim
            is on exactly one path. Shares are counts; a percentage is added only from {MIN_RATE_N} claims.
          </caption>
          <thead>
            <tr>
              <th scope="col" className="num">
                #
              </th>
              <th scope="col">Path (completed steps, in order)</th>
              <th scope="col" className="num">
                Claims
              </th>
              <th scope="col" className="num">
                Median cycle time
              </th>
              <th scope="col">Outcomes</th>
              <th scope="col">Rework</th>
              <th scope="col">Against charter</th>
            </tr>
          </thead>
          <tbody>
            {report.variants.map((v, i) => (
              <tr key={v.key}>
                <td className="num">{i + 1}</td>
                <td>
                  <p className="wp-reading">
                    {describeVariant(v.tokens)}
                    {single === v.key && <Badge tone="accent">Most common path</Badge>}
                  </p>
                  <ol className="wp-path" aria-label={`Path ${i + 1}, steps in order`}>
                    {v.tokens.map((t, j) => {
                      const parsed = parsePathToken(t);
                      return <TokenChip key={`${t}-${j}`} token={parsed} label={parsed.step ? labelOf.get(parsed.step) : undefined} />;
                    })}
                  </ol>
                  <details className="wp-claims">
                    <summary>{plural(v.cases, "claim")} on this path</summary>
                    <ul>
                      {v.caseIds.slice(0, MAX_CLAIM_LINKS).map((id) => (
                        <li key={id}>
                          <Link href={`/claims/${encodeURIComponent(id)}`} className="mono">
                            {id}
                          </Link>
                        </li>
                      ))}
                      {v.caseIds.length > MAX_CLAIM_LINKS && <li className="muted">and {v.caseIds.length - MAX_CLAIM_LINKS} more (all ids: GET /api/insights/paths)</li>}
                    </ul>
                  </details>
                </td>
                <td className="num nowrap">
                  <ShareText share={{ hits: v.cases, n: report.caseCount }} />
                </td>
                <td className="num nowrap">
                  {v.medianCycleMs === null ? <span className="muted">not closed</span> : formatMinutes(v.medianCycleMs / 60_000)}
                  {v.closedCases > 0 && <span className="wp-sub">over {plural(v.closedCases, "closed claim")}</span>}
                </td>
                <td>{outcomeMix(v.outcomes)}</td>
                <td>
                  {v.reworkCases > 0 ? (
                    <span className="wp-flag">
                      <span aria-hidden="true">↻</span> {plural(v.reworkCases, "claim")} repeated a step
                    </span>
                  ) : (
                    <span className="muted">None</span>
                  )}
                </td>
                <td>
                  {v.declared ? (
                    <span className="wp-ok">
                      <span aria-hidden="true">✓</span> Declared order
                    </span>
                  ) : (
                    <span className="wp-flag">
                      <span aria-hidden="true">!</span> Order not declared
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="wp-notes">
        {top && top.tiedWith > 0 && (
          <li>
            No single most common path: {plural(top.tiedWith + 1, "path")} of closed claims tie at {plural(top.variant.closedCases, "claim")} each.
          </li>
        )}
        <li>
          Gate tags come from who completed the review gate (the straight-through policy or a person). Any number of information requests on one claim counts as one &ldquo;information
          request&rdquo; marker, so repeated requests do not split a path.
        </li>
        <li>Cycle time is the first to the last event of a closed claim on the injected clock; a run that finishes inside one clock tick shows as &lt; 1 s. Open claims are listed on their own paths and have no cycle time.</li>
        <li>&ldquo;Declared order&rdquo; means every consecutive pair of completed steps is an edge of the charter. Edge guards are not evaluated here.</li>
      </ul>
    </div>
  );
}

const PATHS_TABLE_CSS = `
.wp-table td { vertical-align: top; }
.wp-table th:nth-child(2) { width: 46%; }
.wp-table td:nth-child(6) { min-width: 13ch; }
.wp-reading { margin: 0 0 6px; font-weight: 600; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.wp-path { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 0; min-width: 320px; }
.wp-tok { display: inline-flex; align-items: baseline; gap: 5px; padding: 2px 7px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--panel); font-size: 0.75rem; line-height: 1.5; }
.wp-tok + .wp-tok { margin-left: 16px; position: relative; }
.wp-tok + .wp-tok::before { content: "\\203A"; position: absolute; left: -12px; color: var(--text-muted); }
.wp-tok-step { font-family: var(--font-mono); }
.wp-tok-note { color: var(--text-muted); font-size: 0.6875rem; }
.wp-tok-skipped { border-style: dashed; background: var(--panel-2); }
.wp-tok-skipped .wp-tok-step { text-decoration: line-through; }
.wp-tok-pending { border-style: dashed; border-color: var(--warning); }
.wp-tok-open { border-style: dotted; color: var(--text-muted); font-style: italic; }
.wp-claims { margin-top: 6px; font-size: 0.75rem; }
.wp-claims > summary { cursor: pointer; color: var(--text-muted); }
.wp-claims > ul { list-style: none; margin: 4px 0 0; padding: 0; display: flex; flex-wrap: wrap; gap: 2px 12px; }
.wp-sub { display: block; color: var(--text-muted); font-size: 0.75rem; }
.wp-flag { color: var(--warning-fg); font-weight: 600; }
.wp-ok { color: var(--success-fg); white-space: nowrap; }
.wp-notes { margin: 0; padding-left: 18px; color: var(--text-muted); font-size: 0.8125rem; display: grid; gap: 4px; }
`;
