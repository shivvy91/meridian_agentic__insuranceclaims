/**
 * Deviation Drivers — where a target outcome is over-represented, one case attribute at a time (server component).
 *
 * The card is built to keep a reader from over-reading it. Both sides of every comparison are printed as counts;
 * the difference is a figure only once both sides hold enough claims to carry a percentage, and a direction in
 * words before that; thin rows are labelled "anecdotal" in text, not by colour; and the limits of a
 * single-attribute comparison are stated on the card itself, next to the table they qualify.
 *
 * Targets are plain links (`?target=`), so the card works without script and every view has a URL.
 */
import Link from "next/link";
import type { ReactElement } from "react";
import { Badge, Card, EmptyState } from "@/components/ui";
import type { DriverRow, DriverTarget } from "@/core/types";
import {
  DRIVER_TARGETS,
  driverAttributeLabel,
  driverCaveats,
  driverTargetLabel,
  driverTargetMeaning,
  driverTargetPopulation,
  driverValueLabel,
  hasContrast,
  thinTargetNote,
  type DriverAnalysis,
} from "@/insights/drivers";
import { MIN_RATE_N, MIN_SUPPORT } from "@/insights/format";
import { formatDateTime } from "@/lib/format";
import { ShareText } from "./frame";
import { InsightStyles } from "./InsightStyles";

/** Rows shown on the page; the rest are in the API payload. */
export const DRIVER_ROWS_SHOWN = 15;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function DriversStyles(): ReactElement {
  return (
    <>
      <style href="meridian-insights-drivers" precedence="default">
        {DRIVERS_CSS}
      </style>
      <InsightStyles />
    </>
  );
}

const targetHref = (basePath: string, target: DriverTarget) => `${basePath}?target=${target}#drivers`;
const apiHref = (target: DriverTarget) => `/api/insights/drivers?target=${target}`;

/** "+50 pts" / "−19.5 pts" once both sides can carry a percentage; before that only which way the counts lean. */
function DifferenceCell({ row }: { row: DriverRow }): ReactElement {
  const pts = row.differencePts;
  if (pts === 0) return <span className="muted">no difference</span>;
  const more = pts > 0;
  const figures = row.inGroup.n >= MIN_RATE_N && row.rest.n >= MIN_RATE_N;
  return (
    <span className={more ? "dr-more" : "dr-less"}>
      <span aria-hidden="true">{more ? "▲" : "▼"}</span>{" "}
      {figures ? <span className="tabular">{`${more ? "+" : "−"}${Math.abs(pts)} pts`}</span> : more ? "more often in this group" : "less often in this group"}
    </span>
  );
}

export interface DriversCardProps {
  analysis: DriverAnalysis;
  /** True when the store holds Proving Cohort claims: the effects a row can pick up are then planted. */
  synthetic?: boolean;
  /** True when `?target=` named something that is not a target; the card then shows the default and says so. */
  unknownTarget?: boolean;
  /** Path of the page the target links point at. */
  basePath?: string;
}

export function DriversCard({ analysis, synthetic, unknownTarget, basePath = "/insights/dwell" }: DriversCardProps): ReactElement {
  const { target, population, rows } = analysis;
  const label = driverTargetLabel(target);
  const shown = rows.slice(0, DRIVER_ROWS_SHOWN);
  const hidden = rows.length - shown.length;
  const anyFigures = rows.some((r) => r.inGroup.n >= MIN_RATE_N && r.rest.n >= MIN_RATE_N);
  const populationText = `${population.hits} of ${plural(population.n, "claim")}${population.n >= MIN_RATE_N ? ` (${Math.round((population.hits / population.n) * 100)}%)` : ""}`;
  const assessedOver = driverTargetPopulation(target);
  // Shown above the table it qualifies, so it is left out of the list beneath it.
  const thin = rows.length > 0 ? thinTargetNote(analysis) : undefined;
  const caveats = driverCaveats(analysis, { synthetic, formatTime: formatDateTime }).filter((sentence) => sentence !== thin);

  return (
    <Card id="drivers" title="Deviation Drivers" subtitle="Where a target outcome is over-represented, one claim attribute at a time. A place to look, not an explanation.">
      <DriversStyles />
      <div className="stack-sm">
        <nav className="tabs" aria-label="Driver target">
          {DRIVER_TARGETS.map((t) => (
            <Link key={t} href={targetHref(basePath, t)} aria-current={t === target ? "page" : undefined}>
              {driverTargetLabel(t)}
            </Link>
          ))}
        </nav>

        {unknownTarget && (
          <p className="callout callout-warning" role="note">
            That target is not one of the five listed above. Showing {label} instead.
          </p>
        )}

        <p className="dr-lede">
          <strong>{label}.</strong> {driverTargetMeaning(target)} Assessed over {assessedOver}:{" "}
          <strong className="tabular">{populationText}</strong> met the target.
          {analysis.notAssessed > 0 && (
            <>
              {" "}
              {plural(analysis.notAssessed, "claim")} left out
              {assessedOver === "every claim" ? ": no claim file was on hand." : `: the target applies to ${assessedOver} only.`}
            </>
          )}
        </p>

        {population.n === 0 ? (
          <EmptyState title="No claims to compare">
            {analysis.notAssessed > 0
              ? `None of the ${plural(analysis.notAssessed, "claim")} in the store can be assessed for this target: it applies to ${assessedOver} only.`
              : "Load the demo claims or seed the Proving Cohort; the card then compares how often the target occurs across claim attributes."}
          </EmptyState>
        ) : !hasContrast(analysis) ? (
          <div className="callout" role="note">
            <p className="callout-title">Nothing to compare</p>
            <p>
              {population.hits === 0
                ? `The target did not occur on any of the ${plural(population.n, "assessed claim")}, so no group can differ from the rest.`
                : `The target occurred on all ${plural(population.n, "assessed claim")}, so no group can differ from the rest.`}{" "}
              That is a statement about this store, not evidence that the target cannot occur.
            </p>
          </div>
        ) : rows.length === 0 ? (
          <div className="callout" role="note">
            <p className="callout-title">Nothing to compare</p>
            <p>Every attribute has a single value among the assessed claims, so there is no other group to compare with.</p>
          </div>
        ) : (
          <>
            {thin && (
              <p className="callout callout-warning" role="note">
                {thin}
              </p>
            )}
            <div className="table-wrap ins-scroll">
              <table className="table dr-table">
                <caption>
                  {label}: how often the target occurred among claims with each attribute value, against all other assessed claims. Each side reads &ldquo;claims that met the target of claims
                  on that side&rdquo;. Rows with at least {MIN_SUPPORT} claims on each side come first, largest difference first.
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Attribute and value</th>
                    <th scope="col" className="num">
                      In this group
                    </th>
                    <th scope="col" className="num">
                      In the rest
                    </th>
                    <th scope="col">Difference</th>
                    <th scope="col">Support</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((row) => (
                    <tr key={`${row.attribute}\u0000${row.value}`}>
                      <th scope="row">
                        <span className="dr-attr">{driverAttributeLabel(row.attribute)}</span> <span className="dr-value">{driverValueLabel(row.attribute, row.value)}</span>
                      </th>
                      <td className="num nowrap">
                        <ShareText share={row.inGroup} />
                      </td>
                      <td className="num nowrap">
                        <ShareText share={row.rest} />
                      </td>
                      <td className="nowrap">
                        <DifferenceCell row={row} />
                      </td>
                      <td>
                        {row.support === "indicative" ? (
                          <Badge tone="info" title={`At least ${MIN_SUPPORT} claims on each side. Not a significance claim.`}>
                            Indicative
                          </Badge>
                        ) : (
                          <Badge title={`Fewer than ${MIN_SUPPORT} claims on one side of the comparison.`}>Anecdotal</Badge>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="small muted">
              {hidden > 0 && (
                <>
                  Showing the first {shown.length} of {plural(rows.length, "row")}; {hidden} more {hidden === 1 ? "row is" : "rows are"} in the API payload.{" "}
                </>
              )}
              <a href={apiHref(target)}>All rows as JSON</a>
            </p>
          </>
        )}

        <ul className="dr-notes">
          <li>
            <strong>Anecdotal</strong> means one side of the comparison has fewer than {MIN_SUPPORT} claims. <strong>Indicative</strong> means both sides have at least {MIN_SUPPORT}. Neither word
            says the difference would hold in other data.
          </li>
          <li>
            <strong>Difference.</strong> The share in the group minus the share in the rest, in percentage points. The figure is printed only from {MIN_RATE_N} claims on each side
            {anyFigures ? "" : " (no row here has that many)"}; below that the row says only which way the counts lean.
          </li>
          {caveats.map((sentence, i) => (
            <li key={i}>{sentence}</li>
          ))}
          {analysis.excluded.length > 0 && (
            <li>
              <strong>Not compared for this target:</strong>{" "}
              {analysis.excluded.map((e, i) => (
                <span key={e.attribute}>
                  {i > 0 ? "; " : ""}
                  {driverAttributeLabel(e.attribute)} ({e.reason})
                </span>
              ))}
              .
            </li>
          )}
          {analysis.constant.length > 0 && population.n > 0 && (
            <li>
              <strong>One value only among the assessed claims, so nothing to compare with:</strong> {analysis.constant.map((a) => driverAttributeLabel(a)).join(", ")}.
            </li>
          )}
        </ul>
      </div>
    </Card>
  );
}

const DRIVERS_CSS = `
.dr-lede { margin: 0; max-width: 110ch; line-height: 1.5; }
.dr-table td, .dr-table th { vertical-align: top; }
.dr-table tbody th { font-weight: 400; text-align: left; overflow-wrap: anywhere; }
.dr-table tbody tr:nth-child(even) th { background: color-mix(in srgb, var(--panel-2) 55%, transparent); }
.dr-table tbody tr:hover th { background: var(--accent-soft); }
.dr-table tbody tr:last-child th { border-bottom: 0; }
.dr-attr { display: block; color: var(--text-muted); font-size: 0.75rem; }
.dr-value { font-weight: 600; }
.dr-more { color: var(--warning-fg); font-weight: 600; }
.dr-less { color: var(--text-muted); }
.dr-notes { margin: 0; padding-left: 18px; color: var(--text-muted); font-size: 0.8125rem; line-height: 1.5; display: grid; gap: 4px; max-width: 110ch; }
.dr-notes strong { color: var(--text); font-weight: 600; }
`;
