/**
 * Charter Redline — the table of changes between two charter versions (server component, WP5).
 *
 * One row per change: what kind it is, the step it sits on, the control or threshold it concerns, the text before
 * and after with a word-level difference, and the amendment, resolver and version behind it. Changes that no
 * accepted amendment explains are listed separately; that list should be empty.
 *
 * Removed words are struck through and added words underlined, each inside <del> / <ins>, so the difference does
 * not depend on colour and is announced by assistive technology. All text is rendered as text: a charter is data at
 * rest and its strings are never treated as markup.
 */
import Link from "next/link";
import type { ReactElement, ReactNode } from "react";
import { Badge, EmptyState, type BadgeTone } from "@/components/ui";
import type { CharterDelta, CharterRedline, ProcessCharter } from "@/core/types";
import { deltaLabel, diffWords } from "@/insights/redline";
import { InsightStyles } from "./InsightStyles";

export function RedlineStyles(): ReactElement {
  return (
    <>
      <style href="meridian-insights-redline" precedence="default">
        {REDLINE_CSS}
      </style>
      <InsightStyles />
    </>
  );
}

const REDLINE_CSS = `
.rl-table td, .rl-table th, .rl-table .mono { overflow-wrap: break-word; }
.rl-table .rl-id, .rl-behind .mono { white-space: nowrap; }
.rl-table .rl-text { min-width: 280px; max-width: 72ch; line-height: 1.55; }
.rl-step { display: block; min-width: 11ch; font-weight: 600; color: var(--heading); }
.rl-id { display: block; font-family: var(--font-mono); font-size: 0.78rem; color: var(--text-muted); }
.rl-del { color: var(--danger-fg); background: var(--danger-soft); text-decoration: line-through; border-radius: var(--radius); padding: 0 2px; }
.rl-ins { color: var(--success-fg); background: var(--success-soft); text-decoration: underline; text-decoration-thickness: 2px; border-radius: var(--radius); padding: 0 2px; }
.rl-arrow { color: var(--text-muted); padding: 0 4px; }
.rl-behind { display: flex; flex-direction: column; gap: 3px; min-width: 150px; }
.rl-behind .small { color: var(--text-muted); }
.rl-legend { margin: 0; display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 0.8125rem; color: var(--text-muted); }
.rl-unattributed { display: flex; flex-direction: column; gap: 10px; }
.rl-unattributed h3 { margin: 0; }
`;

const KIND_TONE: Record<CharterDelta["kind"], BadgeTone> = {
  control_added: "success",
  control_changed: "warning",
  control_removed: "danger",
  threshold_changed: "accent",
  edge_added: "success",
  edge_removed: "danger",
  node_changed: "info",
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Before and after as one run of text with the differing words marked. */
function DiffText({ before, after }: { before?: string; after?: string }): ReactElement {
  if (before === undefined && after === undefined) return <span className="muted">—</span>;
  if (before === undefined) return <ins className="rl-ins">{after}</ins>;
  if (after === undefined) return <del className="rl-del">{before}</del>;
  return (
    <>
      {diffWords(before, after).map((segment, i) => (
        <span key={i}>
          {i > 0 && " "}
          {segment.op === "same" ? segment.text : segment.op === "removed" ? <del className="rl-del">{segment.text}</del> : <ins className="rl-ins">{segment.text}</ins>}
        </span>
      ))}
    </>
  );
}

/** A threshold has no sentence to compare: the two values are shown side by side, and "not governed" is said in words. */
function ThresholdText({ before, after }: { before?: string; after?: string }): ReactElement {
  const side = (value: string | undefined, added: boolean): ReactNode =>
    value === undefined ? <span className="muted">not governed by the charter</span> : added ? <ins className="rl-ins">{value}</ins> : <del className="rl-del">{value}</del>;
  return (
    <span className="tabular">
      {side(before, false)}
      <span className="rl-arrow" aria-hidden="true">
        →
      </span>
      <span className="sr-only"> changed to </span>
      {side(after, true)}
    </span>
  );
}

function Behind({ delta }: { delta: CharterDelta }): ReactElement {
  const by = delta.attributedTo;
  if (!by) return <span className="muted">No accepted amendment explains this</span>;
  return (
    <span className="rl-behind">
      {by.proposalId ? (
        <Link href={`/charter#proposal-${encodeURIComponent(by.proposalId)}`} className="mono">
          {by.proposalId}
        </Link>
      ) : (
        <span className="muted">no amendment named</span>
      )}
      <span className="small">{by.resolvedBy ? `accepted by ${by.resolvedBy}` : "resolver not recorded"}</span>
      <span>
        <Badge keepCase>v{by.version}</Badge>
      </span>
    </span>
  );
}

function Rows({ deltas, charter }: { deltas: readonly CharterDelta[]; charter?: ProcessCharter }): ReactElement {
  const labelOf = new Map((charter?.nodes ?? []).map((n) => [n.id as string, n.label]));
  return (
    <>
      {deltas.map((delta, i) => {
        const subject = delta.controlId ?? delta.thresholdKey;
        return (
          <tr key={i}>
            <td>
              <Badge tone={KIND_TONE[delta.kind]}>{deltaLabel(delta)}</Badge>
            </td>
            <td>
              {delta.node ? (
                <>
                  <span className="rl-step">{labelOf.get(delta.node) ?? delta.node}</span>
                  <span className="rl-id">{delta.node}</span>
                </>
              ) : (
                <span className="muted">Whole charter</span>
              )}
            </td>
            <td>{subject ? <span className="mono">{subject}</span> : <span className="muted">—</span>}</td>
            <td className="rl-text">{delta.kind === "threshold_changed" ? <ThresholdText before={delta.before} after={delta.after} /> : <DiffText before={delta.before} after={delta.after} />}</td>
            <td>
              <Behind delta={delta} />
            </td>
          </tr>
        );
      })}
    </>
  );
}

function Head(): ReactElement {
  return (
    <thead>
      <tr>
        <th scope="col">Change</th>
        <th scope="col">Step</th>
        <th scope="col">Control or threshold</th>
        <th scope="col">Before and after</th>
        <th scope="col">Behind it</th>
      </tr>
    </thead>
  );
}

/**
 * The redline between two versions. `charter` (the newer version, or the active charter) supplies step labels;
 * without it steps are shown by id.
 */
export function RedlineTable({ redline, charter }: { redline: CharterRedline; charter?: ProcessCharter }): ReactElement {
  const { from, to, deltas, unattributed } = redline;
  if (from === to) {
    return (
      <>
        <RedlineStyles />
        <EmptyState title="Same version on both sides">Charter v{to} compared with itself has no changes. Pick two different versions to see a redline.</EmptyState>
      </>
    );
  }

  return (
    <div className="stack-sm">
      <RedlineStyles />
      {deltas.length === 0 ? (
        <p className="callout" role="note">
          No change between v{from} and v{to} is explained by an accepted amendment.
          {unattributed.length === 0 ? " The two versions do not differ in steps, controls, governed thresholds or flows." : " Every difference found is listed as unattributed below."}
        </p>
      ) : (
        <>
          {/* ins-scroll: the visually hidden "changed to" (position: absolute) is clipped by this scroller instead of widening the page. */}
          <div className="table-wrap ins-scroll">
            <table className="table rl-table">
              <caption>
                Charter redline: {plural(deltas.length, "change")} from v{from} to v{to}, each reproduced by replaying an accepted amendment. Removed words are struck through; added words are
                underlined.
              </caption>
              <Head />
              <tbody>
                <Rows deltas={deltas} charter={charter} />
              </tbody>
            </table>
          </div>
          <p className="rl-legend">
            <span>
              <del className="rl-del">struck through</del> removed
            </span>
            <span>
              <ins className="rl-ins">underlined</ins> added
            </span>
            <span>&ldquo;Behind it&rdquo; links to the amendment on the Process Charter page and names who accepted it.</span>
          </p>
        </>
      )}

      <section className="rl-unattributed" aria-labelledby="rl-unattributed-title">
        <h3 className="section-title" id="rl-unattributed-title">
          Unattributed changes ({unattributed.length})
        </h3>
        {unattributed.length === 0 ? (
          <p className="callout callout-success" role="status">
            None. Every difference between v{from} and v{to} is reproduced by replaying the accepted amendments the changelog names. This list should stay empty.
          </p>
        ) : (
          <>
            <div className="callout callout-danger" role="alert">
              <p className="callout-title">
                {plural(unattributed.length, "change")} that no accepted amendment explains
              </p>
              <p>
                Replaying the accepted amendments named in the changelog for versions after v{from} up to v{to} does not produce {unattributed.length === 1 ? "this difference" : "these differences"}. Either a
                stored charter document was edited outside the amendment route, a changelog entry names no accepted amendment, or an accepted amendment&rsquo;s change is missing from the
                snapshot (shown as the difference between the replayed charter and the snapshot). The redline reports it; it does not repair it.
              </p>
            </div>
            <div className="table-wrap ins-scroll">
              <table className="table rl-table">
                <caption>
                  Unattributed changes from v{from} to v{to}.
                </caption>
                <Head />
                <tbody>
                  <Rows deltas={unattributed} charter={charter} />
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
